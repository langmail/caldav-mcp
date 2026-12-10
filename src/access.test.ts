import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CalDAVClient } from "ts-caldav";
import { CalDAVError } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import type { AccessLevel } from "./access.js";
import { parseAccess } from "./access.js";
import { singleAccount } from "./accounts.js";
import { createServer } from "./server.js";
import { createEventDefinition } from "./tools/create-event.js";
import { deleteEventDefinition } from "./tools/delete-event.js";
import { updateEventDefinition } from "./tools/update-event.js";

const CALENDAR = "https://dav.example.com/cal/";

const ATTENDED_EVENT = {
	customFields: {
		attendee: "mailto:alex@example.com",
		organizer: "mailto:sam@example.com",
	},
	end: new Date("2026-12-08T10:00:00Z"),
	start: new Date("2026-12-08T09:00:00Z"),
	summary: "Team sync",
	uid: "event-1",
};

function fakeCalDAV(events: unknown[] = []) {
	return {
		baseUrl: "https://dav.example.com",
		createEvent: vi.fn().mockResolvedValue({ uid: "new-uid" }),
		deleteEvent: vi.fn().mockResolvedValue(undefined),
		getCalendars: vi.fn().mockResolvedValue([]),
		getETag: vi.fn().mockResolvedValue('"etag"'),
		getEventsByHref: vi.fn().mockResolvedValue(events),
		updateEvent: vi.fn().mockResolvedValue({ uid: "event-1" }),
	};
}

async function connect(access: AccessLevel, caldav = fakeCalDAV()) {
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await createServer(
		singleAccount(caldav as unknown as CalDAVClient),
		access
	).connect(serverTransport);
	const client = new Client({ name: "test", version: "0.0.0" });
	await client.connect(clientTransport);
	return client;
}

const textOf = (result: { content: unknown }) =>
	(result.content as { text: string }[]).map((c) => c.text).join("");

describe("parseAccess", () => {
	it("defaults to everything", () => {
		expect(parseAccess([], {})).toBe("everything");
	});

	it("reads MCP_ACCESS", () => {
		expect(parseAccess([], { MCP_ACCESS: "read-only" })).toBe("read-only");
	});

	it("reads --access, which wins over MCP_ACCESS", () => {
		expect(
			parseAccess(["--http", "--access", "no-send"], {
				MCP_ACCESS: "read-only",
			})
		).toBe("no-send");
		expect(parseAccess(["--access=read-only"], {})).toBe("read-only");
	});

	it("rejects an unknown level, listing the valid ones", () => {
		expect(() => parseAccess(["--access", "readonly"], {})).toThrow(
			'MCP_ACCESS (--access): "readonly" is not an access level; use read-only, no-send, everything'
		);
		expect(() => parseAccess([], { MCP_ACCESS: "all" })).toThrow(
			"not an access level"
		);
	});
});

describe("read-only", () => {
	it("tells the agent it can only read", async () => {
		const client = await connect("read-only");
		expect(client.getInstructions()).toContain("read-only access level");
	});

	it("lists only the tools that read", async () => {
		const client = await connect("read-only");
		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name).sort()).toEqual([
			"list_calendars",
			"list_events",
			"list_todos",
		]);
	});

	it("refuses a call to a tool that writes, without touching the server", async () => {
		const caldav = fakeCalDAV([ATTENDED_EVENT]);
		const client = await connect("read-only", caldav);
		const result = await client.callTool({
			arguments: { calendarUrl: CALENDAR, uid: "event-1" },
			name: "delete_event",
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("read-only access level");
		expect(textOf(result)).toContain("Nothing was changed.");
		expect(caldav.deleteEvent).not.toHaveBeenCalled();
		expect(caldav.getETag).not.toHaveBeenCalled();
	});
});

describe("no-send", () => {
	it("tells the agent which event changes are refused", async () => {
		const client = await connect("no-send");
		expect(client.getInstructions()).toContain("no-send access level");
	});

	it("lists every tool, and notes the refusal in the event write tools", async () => {
		const client = await connect("no-send");
		const { tools } = await client.listTools();
		expect(tools).toHaveLength(10);
		const descriptions = Object.fromEntries(
			tools.map((tool) => [tool.name, tool.description])
		);
		for (const definition of [
			createEventDefinition,
			updateEventDefinition,
			deleteEventDefinition,
		]) {
			expect(descriptions[definition.name]).toMatch(
				new RegExp(
					`^${definition.description.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} Under this server's no-send access level, .+ is refused`,
					"u"
				)
			);
		}
	});

	it("refuses create_event with attendees before writing", async () => {
		const caldav = fakeCalDAV();
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: {
				attendees: ["alex@example.com"],
				calendarUrl: CALENDAR,
				end: "2026-12-08T10:00:00Z",
				organizer: "sam@example.com",
				start: "2026-12-08T09:00:00Z",
				summary: "Team sync",
			},
			name: "create_event",
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("the new event has attendees");
		expect(textOf(result)).toContain("Nothing was changed or sent.");
		expect(textOf(result)).toContain("calendar app");
		expect(caldav.createEvent).not.toHaveBeenCalled();
	});

	it("creates an event without attendees", async () => {
		const caldav = fakeCalDAV();
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: {
				calendarUrl: CALENDAR,
				end: "2026-12-08T10:00:00Z",
				organizer: "sam@example.com",
				start: "2026-12-08T09:00:00Z",
				summary: "Dentist",
			},
			name: "create_event",
		});
		expect(result.isError).toBeFalsy();
		expect(caldav.createEvent).toHaveBeenCalled();
	});

	it.each([
		["sets", ["alex@example.com"]],
		["clears", []],
	])("refuses update_event that %s attendees", async (_, attendees) => {
		const caldav = fakeCalDAV([{ ...ATTENDED_EVENT, customFields: {} }]);
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: { attendees, calendarUrl: CALENDAR, uid: "event-1" },
			name: "update_event",
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("sets or clears the event's attendees");
		expect(caldav.updateEvent).not.toHaveBeenCalled();
	});

	it.each([
		["the master", [ATTENDED_EVENT]],
		[
			"an override",
			[
				{ ...ATTENDED_EVENT, customFields: {} },
				{ ...ATTENDED_EVENT, recurrenceId: new Date("2026-12-15T09:00:00Z") },
			],
		],
	])("refuses update_event when %s has attendees", async (_, events) => {
		const caldav = fakeCalDAV(events);
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: {
				calendarUrl: CALENDAR,
				start: "2026-12-08T15:00:00Z",
				uid: "event-1",
			},
			name: "update_event",
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Nothing was changed or sent.");
		expect(caldav.updateEvent).not.toHaveBeenCalled();
	});

	it("updates a stored event without attendees", async () => {
		const caldav = fakeCalDAV([
			{
				...ATTENDED_EVENT,
				customFields: { organizer: "mailto:sam@example.com" },
			},
		]);
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: {
				calendarUrl: CALENDAR,
				start: "2026-12-08T15:00:00Z",
				uid: "event-1",
			},
			name: "update_event",
		});
		expect(result.isError).toBeFalsy();
		expect(caldav.updateEvent).toHaveBeenCalled();
	});

	it.each([
		["the master", [ATTENDED_EVENT]],
		[
			"an override",
			[
				{ ...ATTENDED_EVENT, customFields: {} },
				{ ...ATTENDED_EVENT, recurrenceId: new Date("2026-12-15T09:00:00Z") },
			],
		],
	])("refuses delete_event when %s has attendees", async (_, events) => {
		const caldav = fakeCalDAV(events);
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: { calendarUrl: CALENDAR, uid: "event-1" },
			name: "delete_event",
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("the event has attendees");
		expect(textOf(result)).toContain("calendar app");
		expect(caldav.getEventsByHref).toHaveBeenCalledWith("/cal/", [
			"/cal/event-1.ics",
		]);
		expect(caldav.deleteEvent).not.toHaveBeenCalled();
	});

	it("refuses delete_event for an attended event stored under another filename", async () => {
		// No `.ics`: ts-caldav's multiget skips such an href.
		const stored = { ...ATTENDED_EVENT, etag: '"e"', href: "/cal/sync" };
		const caldav = {
			...fakeCalDAV(),
			getETag: vi
				.fn()
				.mockRejectedValue(new CalDAVError("Failed to retrieve ETag.", 404)),
			getEvents: vi.fn().mockResolvedValue([stored]),
			getEventsByHref: vi.fn().mockResolvedValue([]),
		};
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: { calendarUrl: CALENDAR, uid: "event-1" },
			name: "delete_event",
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("the event has attendees");
		expect(caldav.deleteEvent).not.toHaveBeenCalled();
	});

	it("refuses update_event for an attended event stored under another filename", async () => {
		const caldav = {
			...fakeCalDAV(),
			getEvents: vi
				.fn()
				.mockResolvedValue([{ ...ATTENDED_EVENT, href: "/cal/sync.ics" }]),
		};
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: {
				calendarUrl: CALENDAR,
				start: "2026-12-08T15:00:00Z",
				uid: "event-1",
			},
			name: "update_event",
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Nothing was changed or sent.");
		expect(caldav.getEvents).toHaveBeenCalled();
		expect(caldav.updateEvent).not.toHaveBeenCalled();
	});

	it("deletes a stored event without attendees", async () => {
		const caldav = fakeCalDAV([{ ...ATTENDED_EVENT, customFields: {} }]);
		const client = await connect("no-send", caldav);
		const result = await client.callTool({
			arguments: { calendarUrl: CALENDAR, uid: "event-1" },
			name: "delete_event",
		});
		expect(result.isError).toBeFalsy();
		expect(caldav.deleteEvent).toHaveBeenCalled();
	});
});

describe("everything", () => {
	it("sends no instructions", async () => {
		const client = await connect("everything");
		expect(client.getInstructions()).toBeUndefined();
	});

	it("keeps the event tools' descriptions and allows attendees", async () => {
		const caldav = fakeCalDAV([ATTENDED_EVENT]);
		const client = await connect("everything", caldav);
		const { tools } = await client.listTools();
		const deleteTool = tools.find((tool) => tool.name === "delete_event");
		expect(deleteTool?.description).toBe(deleteEventDefinition.description);

		const result = await client.callTool({
			arguments: { calendarUrl: CALENDAR, uid: "event-1" },
			name: "delete_event",
		});
		expect(result.isError).toBeFalsy();
		expect(caldav.getEventsByHref).not.toHaveBeenCalled();
		expect(caldav.deleteEvent).toHaveBeenCalled();
	});
});
