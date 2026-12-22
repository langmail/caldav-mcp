import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { CalDAVClient } from "ts-caldav";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { singleAccount } from "./accounts.js";
import { createServer } from "./server.js";

const findKey = (node: unknown, key: string, path = "$"): string[] => {
	if (node === null || typeof node !== "object") {
		return [];
	}
	return Object.entries(node).flatMap(([k, v]) => [
		...(k === key ? [`${path}.${k}`] : []),
		...findKey(v, key, `${path}.${k}`),
	]);
};

interface JsonSchema {
	anyOf?: JsonSchema[];
	description?: string;
	items?: JsonSchema;
	properties?: Record<string, JsonSchema>;
}

// The path of every property, at any depth (inside array items and nullable
// `anyOf` wrappers too), that has no non-empty description of its own.
const undescribedArguments = (schema: JsonSchema, path: string): string[] => [
	...Object.entries(schema.properties ?? {}).flatMap(([name, property]) => [
		...(property.description?.trim() ? [] : [`${path}.${name}`]),
		...undescribedArguments(property, `${path}.${name}`),
	]),
	...(schema.items ? undescribedArguments(schema.items, `${path}[]`) : []),
	...(schema.anyOf ?? []).flatMap((member) =>
		undescribedArguments(member, path)
	),
];

describe("createServer", () => {
	let mcpClient: Client;

	beforeEach(async () => {
		const client = {
			baseUrl: "https://dav.example.com",
			getCalendars: vi.fn().mockResolvedValue([]),
		} as unknown as CalDAVClient;
		const [clientTransport, serverTransport] =
			InMemoryTransport.createLinkedPair();
		await createServer(singleAccount(client)).connect(serverTransport);
		mcpClient = new Client({ name: "test", version: "0.0.0" });
		await mcpClient.connect(clientTransport);
	});

	afterEach(async () => {
		await mcpClient.close();
	});

	it("registers all tools", async () => {
		const { tools } = await mcpClient.listTools();

		expect(tools.map((tool) => tool.name).sort()).toEqual([
			"complete_todo",
			"create_event",
			"create_todo",
			"delete_event",
			"delete_todo",
			"list_calendars",
			"list_events",
			"list_todos",
			"update_event",
			"update_todo",
		]);
	});

	// Clients ask for confirmation by these hints; the spec treats a tool
	// without them as destructive.
	it("annotates each tool's risk", async () => {
		const { tools } = await mcpClient.listTools();
		const hints = Object.fromEntries(
			tools.map((tool) => [
				tool.name,
				[
					tool.annotations?.readOnlyHint,
					tool.annotations?.destructiveHint,
					tool.annotations?.idempotentHint,
					tool.annotations?.openWorldHint,
				],
			])
		);

		// [readOnly, destructive, idempotent, openWorld]
		expect(hints).toEqual({
			complete_todo: [false, false, true, false],
			create_event: [false, false, false, true],
			create_todo: [false, false, false, false],
			delete_event: [false, true, true, true],
			delete_todo: [false, true, true, false],
			list_calendars: [true, false, true, false],
			list_events: [true, false, true, false],
			list_todos: [true, false, true, false],
			update_event: [false, true, true, true],
			update_todo: [false, true, true, false],
		});
	});

	it("describes calendarUrl wherever a tool takes it", async () => {
		const { tools } = await mcpClient.listTools();
		const takers = tools.filter(
			(tool) => tool.inputSchema.properties?.calendarUrl
		);

		expect(takers).toHaveLength(9);
		for (const tool of takers) {
			const field = tool.inputSchema.properties?.calendarUrl as {
				description?: string;
			};
			expect(field.description, tool.name).toContain("list_calendars");
		}
	});

	it("describes every argument of every tool, nested ones included", async () => {
		const { tools } = await mcpClient.listTools();

		expect(
			tools.flatMap((tool) => undescribedArguments(tool.inputSchema, tool.name))
		).toEqual([]);
	});

	// Grammar-constrained clients (llama.cpp) fail to compile the regex zod
	// emits for `.datetime()`, see issue #171.
	it("advertises no regex pattern in any input schema", async () => {
		const { tools } = await mcpClient.listTools();

		const patterns = tools.flatMap((tool) =>
			findKey(tool.inputSchema, "pattern", tool.name)
		);

		expect(patterns).toEqual([]);
	});

	it("describes every datetime field with its format and an example", async () => {
		const { tools } = await mcpClient.listTools();
		const schema = (name: string) =>
			tools.find((tool) => tool.name === name)?.inputSchema as {
				properties: Record<string, Record<string, unknown>>;
			};
		const fields = [
			schema("create_event").properties.start,
			schema("create_event").properties.end,
			schema("create_event").properties.recurrenceRule.properties,
			schema("update_event").properties.start,
			schema("update_event").properties.end,
			schema("update_event").properties.recurrenceRule.properties,
			schema("create_todo").properties.due,
			schema("create_todo").properties.reminderAt,
			schema("create_todo").properties.start,
			schema("update_todo").properties.due,
			schema("update_todo").properties.start,
			schema("list_todos").properties.due_after,
			schema("list_todos").properties.due_before,
		].map((field) =>
			"until" in field ? (field.until as Record<string, unknown>) : field
		);

		for (const field of fields) {
			expect(field).toMatchObject({ type: "string" });
			expect(field.description).toContain(
				"ISO 8601 with an offset, e.g. 2026-05-01T09:00:00+02:00"
			);
		}
	});

	it("rejects an invalid datetime with an error naming the field", async () => {
		const result = await mcpClient.callTool({
			arguments: {
				calendarUrl: "https://dav.example.com/cal/",
				end: "2026-05-01T10:00:00+02:00",
				start: "2026-05-01T09:00:00",
				summary: "Dentist",
			},
			name: "create_event",
		});

		expect(result.isError).toBe(true);
		const [content] = result.content as { text: string; type: string }[];
		expect(content.text).toContain("start: Invalid datetime");
		expect(content.text).toContain("2026-05-01T09:00:00+02:00");
	});

	// Issue #325: without a frequency ts-caldav writes `RRULE:FREQ=null`.
	it("refuses a new event's repeat rule without freq, naming its values", async () => {
		const result = await mcpClient.callTool({
			arguments: {
				calendarUrl: "https://dav.example.com/cal/",
				end: "2026-05-01T10:00:00+02:00",
				recurrenceRule: { interval: 2 },
				start: "2026-05-01T09:00:00+02:00",
				summary: "Weekly sync",
			},
			name: "create_event",
		});

		expect(result.isError).toBe(true);
		const [content] = result.content as { text: string; type: string }[];
		expect(content.text).toContain("recurrenceRule.freq");
		expect(content.text).toContain('"DAILY"|"WEEKLY"|"MONTHLY"|"YEARLY"');
	});
});

describe("serveStdio with createServer", () => {
	it.each([
		{ protocolVersion: "2025-11-25", versionNegotiation: undefined },
		{
			protocolVersion: "2026-07-28",
			versionNegotiation: { mode: { pin: "2026-07-28" } },
		},
	] as const)(
		"lists tools and calls list_calendars on $protocolVersion",
		async ({ protocolVersion, versionNegotiation }) => {
			const caldav = {
				baseUrl: "https://dav.example.com",
				getCalendars: vi
					.fn()
					.mockResolvedValue([{ displayName: "Work", url: "/cal/work/" }]),
			} as unknown as CalDAVClient;
			const [clientTransport, serverTransport] =
				InMemoryTransport.createLinkedPair();
			const stdio = serveStdio(() => createServer(singleAccount(caldav)), {
				transport: serverTransport,
			});
			const mcpClient = new Client(
				{ name: "test", version: "0.0.0" },
				versionNegotiation ? { versionNegotiation } : {}
			);
			await mcpClient.connect(clientTransport);

			const { tools } = await mcpClient.listTools();
			const result = (await mcpClient.callTool({
				arguments: {},
				name: "list_calendars",
			})) as { content: { text: string }[] };

			expect(tools).toHaveLength(10);
			expect(JSON.parse(result.content[0]?.text ?? "")).toEqual([
				{ displayName: "Work", url: "https://dav.example.com/cal/work/" },
			]);
			expect(mcpClient.getNegotiatedProtocolVersion()).toBe(protocolVersion);
			await mcpClient.close();
			await stdio.close();
		}
	);
});
