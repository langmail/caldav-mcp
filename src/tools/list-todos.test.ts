import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CalDAVClient, Todo } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { Accounts, singleAccount } from "../accounts.js";
import {
	compareTodos,
	listTodosDefinition,
	registerListTodos,
} from "./list-todos.js";

function todo(partial: Partial<Todo> & { uid: string; summary: string }): Todo {
	return {
		href: `/f/tasks/${partial.uid}.ics`,
		...partial,
	} as Todo;
}

type ToolHandler = (params: {
	calendarUrl?: string;
	status?: string;
	due_before?: string;
	due_after?: string;
	limit?: number;
	offset?: number;
}) => Promise<{ content: { type: string; text: string }[] }>;

function makeServer() {
	let toolHandler: ToolHandler | null = null;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	const originalRegisterTool = server.registerTool.bind(server);
	server.registerTool = vi.fn(
		(name: string, config: unknown, handler: ToolHandler) => {
			if (name === "list_todos") {
				toolHandler = handler;
			}
			return originalRegisterTool(name, config, handler);
		}
	) as typeof server.registerTool;
	return { getHandler: () => toolHandler, server };
}

function setup(todos: Todo[]) {
	const mockClient = { getTodos: vi.fn().mockResolvedValue(todos) };
	const { server, getHandler } = makeServer();
	registerListTodos(
		singleAccount(mockClient as unknown as CalDAVClient),
		server
	);
	const handler = getHandler();
	if (!handler) {
		throw new Error("handler not registered");
	}
	return { handler, mockClient };
}

function parse(result: { content: { text: string }[] }) {
	return JSON.parse(result.content[0].text) as {
		todos: Array<{
			uid: string;
			status: string;
			due?: string;
			reminders: string[];
		}>;
		total: number;
		limit: number;
		offset: number;
	};
}

describe("compareTodos", () => {
	it("orders by sortOrder asc, then due asc, then summary", () => {
		const a = todo({ sortOrder: 2, summary: "A", uid: "a" });
		const b = todo({ sortOrder: 1, summary: "B", uid: "b" });
		const c = todo({ due: new Date("2026-01-01"), summary: "C", uid: "c" });
		const d = todo({ due: new Date("2026-02-01"), summary: "D", uid: "d" });
		const e = todo({ summary: "E", uid: "e" });

		const sorted = [e, d, c, b, a].sort(compareTodos).map((t) => t.uid);
		// b,a have sortOrder so come first (1 then 2); then due-sorted c,d; then undated e
		expect(sorted).toEqual(["b", "a", "c", "d", "e"]);
	});

	it("sortOrder wins over due when both are present", () => {
		// a has the earlier sortOrder but the later due; sortOrder must win,
		// proving precedence and not a due-first regression.
		const a = todo({
			due: new Date("2026-12-01"),
			sortOrder: 1,
			summary: "A",
			uid: "a",
		});
		const b = todo({
			due: new Date("2026-01-01"),
			sortOrder: 2,
			summary: "B",
			uid: "b",
		});
		const sorted = [b, a].sort(compareTodos).map((t) => t.uid);
		expect(sorted).toEqual(["a", "b"]);
	});

	it("undated tasks sort after dated ones; summary breaks final tie", () => {
		const x = todo({ summary: "Zebra", uid: "x" });
		const y = todo({ summary: "Apple", uid: "y" });
		const sorted = [x, y].sort(compareTodos).map((t) => t.uid);
		expect(sorted).toEqual(["y", "x"]);
	});
});

describe("registerListTodos", () => {
	const mixed = [
		todo({ status: "NEEDS-ACTION", summary: "Open", uid: "open1" }),
		todo({ status: "IN-PROCESS", summary: "Working", uid: "prog" }),
		todo({ status: "COMPLETED", summary: "Done", uid: "done" }),
		todo({ status: "CANCELLED", summary: "Cancelled", uid: "cancel" }),
		todo({ summary: "No status", uid: "nostatus" }),
	];

	it("defaults to open: includes NEEDS-ACTION, IN-PROCESS, and missing status", async () => {
		const { mockClient, handler } = setup(mixed);
		const out = parse(await handler({ calendarUrl: "/f/tasks/" }));
		expect(mockClient.getTodos).toHaveBeenCalledWith("/f/tasks/", {
			all: true,
		});
		expect(out.todos.map((t) => t.uid).sort()).toEqual([
			"nostatus",
			"open1",
			"prog",
		]);
	});

	it("status=COMPLETED returns only completed", async () => {
		const { handler } = setup(mixed);
		const out = parse(
			await handler({ calendarUrl: "/f/tasks/", status: "COMPLETED" })
		);
		expect(out.todos.map((t) => t.uid)).toEqual(["done"]);
	});

	it("an exact status filter matches only that status", async () => {
		const { handler } = setup(mixed);
		const out = parse(
			await handler({ calendarUrl: "/f/tasks/", status: "CANCELLED" })
		);
		expect(out.todos.map((t) => t.uid)).toEqual(["cancel"]);
	});

	it("status=ALL returns everything", async () => {
		const { handler } = setup(mixed);
		const out = parse(
			await handler({ calendarUrl: "/f/tasks/", status: "ALL" })
		);
		expect(out.total).toBe(5);
	});

	it("due window excludes undated tasks and out-of-range dates", async () => {
		const items = [
			todo({ due: new Date("2026-01-01"), summary: "Early", uid: "early" }),
			todo({
				due: new Date("2026-06-15"),
				summary: "In range",
				uid: "inrange",
			}),
			todo({ summary: "Undated", uid: "undated" }),
		];
		const { handler } = setup(items);
		const out = parse(
			await handler({
				calendarUrl: "/f/tasks/",
				due_after: "2026-06-01T00:00:00.000Z",
				due_before: "2026-06-30T00:00:00.000Z",
				status: "ALL",
			})
		);
		expect(out.todos.map((t) => t.uid)).toEqual(["inrange"]);
	});

	it("paginates with limit/offset and reports pre-pagination total", async () => {
		const items = Array.from({ length: 5 }, (_, i) =>
			todo({
				sortOrder: i,
				status: "NEEDS-ACTION",
				summary: `T${i}`,
				uid: `t${i}`,
			})
		);
		const { handler } = setup(items);
		const out = parse(
			await handler({ calendarUrl: "/f/tasks/", limit: 2, offset: 2 })
		);
		expect(out.todos.map((t) => t.uid)).toEqual(["t2", "t3"]);
		expect(out).toMatchObject({ limit: 2, offset: 2, total: 5 });
	});
});

describe("listTodosDefinition.inputSchema", () => {
	const { status, limit } = listTodosDefinition.inputSchema;

	it("limit is bounded to an upper cap", () => {
		expect(limit.safeParse(500).success).toBe(true);
		expect(limit.safeParse(501).success).toBe(false);
	});

	it("status accepts the keywords and raw statuses but not lowercase aliases", () => {
		for (const ok of ["OPEN", "ALL", "COMPLETED", "NEEDS-ACTION"]) {
			expect(status.safeParse(ok).success).toBe(true);
		}
		// `completed`/`open` were redundant lowercase aliases; only the raw status
		// and the OPEN/ALL keywords remain.
		for (const bad of ["completed", "open", "all"]) {
			expect(status.safeParse(bad).success).toBe(false);
		}
	});

	it("shows each task's reminder times", async () => {
		const { handler } = setup([
			todo({
				alarms: [{ action: "DISPLAY", trigger: "2026-11-27T08:00:00Z" }],
				summary: "With reminder",
				uid: "r",
			}),
			todo({ summary: "Without", uid: "n" }),
		]);

		const out = parse(await handler({ calendarUrl: "/f/tasks/" }));

		expect(out.todos.find((t) => t.uid === "r")?.reminders).toEqual([
			"2026-11-27T08:00:00.000Z",
		]);
		expect(out.todos.find((t) => t.uid === "n")?.reminders).toEqual([]);
	});
});

describe("registerListTodos names each task's calendar", () => {
	function calendar(url: string, displayName: string, components = ["VTODO"]) {
		return { displayName, supportedComponents: components, url };
	}

	/** A client whose calendars return the tasks listed for their path. */
	function client(
		baseUrl: string,
		calendars: ReturnType<typeof calendar>[],
		todos: Record<string, Todo[] | Error>
	) {
		return {
			baseUrl,
			getCalendars: vi.fn().mockResolvedValue(calendars),
			getTodos: vi.fn((path: string) => {
				const found = todos[path];
				return found instanceof Error
					? Promise.reject(found)
					: Promise.resolve(found ?? []);
			}),
		};
	}

	function handler(accounts: Accounts): ToolHandler {
		const { server, getHandler } = makeServer();
		registerListTodos(accounts, server);
		const h = getHandler();
		if (!h) {
			throw new Error("handler not registered");
		}
		return h;
	}

	const open = (uid: string, sortOrder?: number) =>
		todo({ sortOrder, status: "NEEDS-ACTION", summary: uid, uid });

	it("adds the calendar's name and listed url to every task", async () => {
		const only = client(
			"https://cal.example.com",
			[calendar("/dav/chores/", "Chores")],
			{ "/dav/chores/": [open("milk")] }
		);
		const list = handler(singleAccount(only as unknown as CalDAVClient));

		const out = parse(
			await list({ calendarUrl: "https://cal.example.com/dav/chores/" })
		);

		expect(out.todos).toEqual([
			expect.objectContaining({
				calendar: "Chores",
				calendarUrl: "https://cal.example.com/dav/chores/",
				uid: "milk",
			}),
		]);
		expect(out.todos[0]).not.toHaveProperty("account");
	});

	it("without calendarUrl lists every task calendar of every account, grouped by calendar", async () => {
		const personal = client(
			"https://cal.example.com",
			[
				calendar("/dav/chores/", "Chores"),
				calendar("/dav/work/", "Work", ["VEVENT"]),
				calendar("/dav/both/", "Both", ["VEVENT", "VTODO"]),
			],
			{
				"/dav/both/": [open("b1")],
				"/dav/chores/": [open("c2", 2), open("c1", 1)],
				"/dav/work/": [open("never")],
			}
		);
		const family = client(
			"https://family.example.org",
			[calendar("/dav/school/", "School")],
			{
				"/dav/school/": [
					open("s1", 0),
					todo({ status: "COMPLETED", summary: "done", uid: "done" }),
				],
			}
		);
		const list = handler(
			new Accounts([
				{ client: personal as unknown as CalDAVClient, name: "personal" },
				{ client: family as unknown as CalDAVClient, name: "family" },
			])
		);

		const result = await list({});
		const out = parse(result);

		// The event-only calendar is never read, and sortOrder 0 in School does
		// not move its task ahead of another calendar's.
		expect(personal.getTodos).not.toHaveBeenCalledWith(
			"/dav/work/",
			expect.anything()
		);
		expect(out.todos).toEqual([
			expect.objectContaining({
				account: "personal",
				calendar: "Chores",
				uid: "c1",
			}),
			expect.objectContaining({
				account: "personal",
				calendar: "Chores",
				uid: "c2",
			}),
			expect.objectContaining({
				account: "personal",
				calendar: "Both",
				uid: "b1",
			}),
			expect.objectContaining({
				account: "family",
				calendar: "School",
				calendarUrl: "https://family.example.org/dav/school/",
				uid: "s1",
			}),
		]);
		expect(out.total).toBe(4);
		expect(result.content).toHaveLength(1);
	});

	it("pages across a calendar boundary and counts every calendar's tasks", async () => {
		const only = client(
			"https://cal.example.com",
			[calendar("/dav/a/", "A"), calendar("/dav/b/", "B")],
			{
				"/dav/a/": [open("a1", 1), open("a2", 2)],
				"/dav/b/": [open("b1", 1), open("b2", 2)],
			}
		);
		const list = handler(singleAccount(only as unknown as CalDAVClient));

		const out = parse(await list({ limit: 2, offset: 1 }));

		expect(out.todos.map((t) => t.uid)).toEqual(["a2", "b1"]);
		expect(out).toMatchObject({ limit: 2, offset: 1, total: 4 });
	});

	it("names an account that could not be listed and still returns the others", async () => {
		const personal = client("https://cal.example.com", [], {});
		personal.getCalendars.mockRejectedValue(new Error("401 Unauthorized"));
		const family = client(
			"https://family.example.org",
			[calendar("/dav/school/", "School")],
			{ "/dav/school/": [open("homework")] }
		);
		const list = handler(
			new Accounts([
				{ client: personal as unknown as CalDAVClient, name: "personal" },
				{ client: family as unknown as CalDAVClient, name: "family" },
			])
		);

		const result = await list({});

		expect(parse(result).todos).toEqual([
			expect.objectContaining({ account: "family", uid: "homework" }),
		]);
		expect(result.content[1]?.text).toBe(
			"Could not list the calendars of account personal: 401 Unauthorized"
		);
		expect(result.content).toHaveLength(2);
	});

	it("names a calendar that could not be read and still returns the others", async () => {
		const only = client(
			"https://cal.example.com",
			[calendar("/dav/chores/", "Chores"), calendar("/dav/school/", "School")],
			{
				"/dav/chores/": [open("milk")],
				"/dav/school/": new Error("403 Forbidden"),
			}
		);
		const list = handler(singleAccount(only as unknown as CalDAVClient));

		const result = await list({});

		expect(parse(result).todos).toEqual([
			expect.objectContaining({ calendar: "Chores", uid: "milk" }),
		]);
		expect(result.content[1]?.text).toBe(
			"Could not list the tasks of calendar School (https://cal.example.com/dav/school/): 403 Forbidden"
		);
		expect(result.content).toHaveLength(2);
	});

	it("fails when no calendar could be read", async () => {
		const only = client(
			"https://cal.example.com",
			[calendar("/dav/chores/", "Chores")],
			{ "/dav/chores/": new Error("403 Forbidden") }
		);
		const list = handler(singleAccount(only as unknown as CalDAVClient));

		await expect(list({})).rejects.toThrow("403 Forbidden");
	});
});
