import { McpServer } from "@modelcontextprotocol/server";
import type { CalDAVClient, Todo } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { singleAccount } from "../accounts.js";
import { registerCompleteTodo } from "./complete-todo.js";
import {
	override,
	resource,
	seriesMaster,
	text,
	writtenTodos,
} from "./todo-resource.test-support.js";

type ToolHandler = (params: {
	uid: string;
	calendarUrl: string;
}) => Promise<{ content: { type: string; text: string }[] }>;

const existingTodo: Todo = {
	etag: '"abc123"',
	href: "/f/tasks/todo-123.ics",
	status: "NEEDS-ACTION",
	summary: "Finish report",
	uid: "todo-123",
};

function makeServer() {
	let toolHandler: ToolHandler | null = null;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	const originalRegisterTool = server.registerTool.bind(server);
	server.registerTool = vi.fn(
		(name: string, config: unknown, handler: ToolHandler) => {
			if (name === "complete_todo") {
				toolHandler = handler;
			}
			return originalRegisterTool(name, config, handler);
		}
	) as typeof server.registerTool;
	return { getHandler: () => toolHandler, server };
}

describe("registerCompleteTodo", () => {
	it("sets status COMPLETED and a completed timestamp", async () => {
		const mockClient = {
			getTodosByHref: vi.fn().mockResolvedValue([existingTodo]),
			updateTodo: vi.fn().mockResolvedValue({
				etag: '"new"',
				href: existingTodo.href,
				newCtag: "",
				uid: "todo-123",
			}),
		};
		const { server, getHandler } = makeServer();
		registerCompleteTodo(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		const result = await handler({ calendarUrl: "/f/tasks/", uid: "todo-123" });

		expect(result.content[0].text).toBe("todo-123");
		const passed = mockClient.updateTodo.mock.calls[0]?.[1];
		expect(passed.status).toBe("COMPLETED");
		expect(passed.completed).toBeInstanceOf(Date);
		expect(passed.summary).toBe("Finish report");
	});

	it("keeps the first completion time when the task is already completed", async () => {
		const firstCompleted = new Date("2026-01-02T03:04:05Z");
		const mockClient = {
			getTodosByHref: vi
				.fn()
				.mockResolvedValue([
					{ ...existingTodo, completed: firstCompleted, status: "COMPLETED" },
				]),
			updateTodo: vi.fn().mockResolvedValue({
				etag: '"new"',
				href: existingTodo.href,
				newCtag: "",
				uid: "todo-123",
			}),
		};
		const { server, getHandler } = makeServer();
		registerCompleteTodo(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({ calendarUrl: "/f/tasks/", uid: "todo-123" });

		const passed = mockClient.updateTodo.mock.calls[0]?.[1];
		expect(passed.status).toBe("COMPLETED");
		expect(passed.completed).toEqual(firstCompleted);
	});

	it("records a new completion time for a reopened task", async () => {
		const stale = new Date("2026-01-02T03:04:05Z");
		const mockClient = {
			getTodosByHref: vi
				.fn()
				.mockResolvedValue([{ ...existingTodo, completed: stale }]),
			updateTodo: vi.fn().mockResolvedValue({
				etag: '"new"',
				href: existingTodo.href,
				newCtag: "",
				uid: "todo-123",
			}),
		};
		const { server, getHandler } = makeServer();
		registerCompleteTodo(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({ calendarUrl: "/f/tasks/", uid: "todo-123" });

		const passed = mockClient.updateTodo.mock.calls[0]?.[1];
		expect(passed.completed).not.toEqual(stale);
		expect(passed.completed).toBeInstanceOf(Date);
	});

	it("throws when the todo is not found", async () => {
		const mockClient = {
			getTodos: vi.fn().mockResolvedValue([]),
			getTodosByHref: vi.fn().mockResolvedValue([]),
			updateTodo: vi.fn(),
		};
		const { server, getHandler } = makeServer();
		registerCompleteTodo(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await expect(
			handler({ calendarUrl: "/f/tasks/", uid: "missing" })
		).rejects.toThrow("Todo not found: missing");
		expect(mockClient.updateTodo).not.toHaveBeenCalled();
	});

	it("keeps an absolute reminder writable", async () => {
		const mockClient = {
			getTodosByHref: vi.fn().mockResolvedValue([
				{
					...existingTodo,
					alarms: [{ action: "DISPLAY", trigger: "2026-11-27T08:00:00Z" }],
				},
			]),
			updateTodo: vi.fn().mockResolvedValue({ uid: "todo-123" }),
		};
		const { server, getHandler } = makeServer();
		registerCompleteTodo(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({ calendarUrl: "/f/tasks/", uid: "todo-123" });

		const passed = mockClient.updateTodo.mock.calls[0]?.[1];
		expect(typeof passed.alarms[0].trigger).not.toBe("string");
		expect(String(passed.alarms[0].trigger)).toBe("2026-11-27T08:00:00Z");
	});

	it("completes a task stored under a filename other than its uid", async () => {
		const stored = {
			...existingTodo,
			href: "/f/tasks/abc.ics",
			uid: "abc@example",
		};
		const mockClient = {
			getTodos: vi
				.fn()
				.mockResolvedValue([{ ...existingTodo, uid: "other" }, stored]),
			getTodosByHref: vi.fn().mockResolvedValue([]),
			updateTodo: vi.fn().mockResolvedValue({ uid: "abc@example" }),
		};
		const { server, getHandler } = makeServer();
		registerCompleteTodo(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({ calendarUrl: "/f/tasks/", uid: "abc@example" });

		expect(mockClient.getTodosByHref).toHaveBeenCalledWith("/f/tasks/", [
			"/f/tasks/abc@example.ics",
		]);
		expect(mockClient.updateTodo).toHaveBeenCalledWith(
			"/f/tasks/",
			expect.objectContaining({
				href: "/f/tasks/abc.ics",
				status: "COMPLETED",
				uid: "abc@example",
			})
		);
	});

	it("does not list the calendar when the task is at its uid's href", async () => {
		const mockClient = {
			getTodos: vi.fn(),
			getTodosByHref: vi.fn().mockResolvedValue([existingTodo]),
			updateTodo: vi.fn().mockResolvedValue({ uid: "todo-123" }),
		};
		const { server, getHandler } = makeServer();
		registerCompleteTodo(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({ calendarUrl: "/f/tasks/", uid: "todo-123" });

		expect(mockClient.getTodos).not.toHaveBeenCalled();
	});
});

describe("complete_todo on a recurring task", () => {
	it.each([
		["the override first", resource(override, seriesMaster)],
		["the master first", resource(seriesMaster, override)],
	])("completes the series with %s", async (_order, stored) => {
		const vtodos = await writtenTodos(registerCompleteTodo, stored, {});

		expect(Object.keys(vtodos).sort()).toEqual([
			"2026-12-10T09:00:00Z",
			"master",
		]);
		expect(text(vtodos.master, "status")).toBe("COMPLETED");
		expect(vtodos.master?.hasProperty("completed")).toBe(true);
		expect(text(vtodos.master, "rrule")).toBe("FREQ=WEEKLY");
		const occurrence = vtodos["2026-12-10T09:00:00Z"];
		expect(text(occurrence, "status")).toBe("NEEDS-ACTION");
		expect(occurrence?.hasProperty("completed")).toBe(false);
		expect(text(occurrence, "summary")).toBe("Water plants (this week)");
		expect(occurrence?.hasProperty("rrule")).toBe(false);
	});

	it("keeps a series end written in the old extended form", async () => {
		const master = seriesMaster.map((line) =>
			line.startsWith("RRULE:")
				? "RRULE:FREQ=WEEKLY;UNTIL=2026-12-31T00:00:00Z"
				: line
		);
		const vtodos = await writtenTodos(
			registerCompleteTodo,
			resource(override, master),
			{}
		);

		expect(text(vtodos.master, "status")).toBe("COMPLETED");
		expect(text(vtodos.master, "rrule")).toBe(
			"FREQ=WEEKLY;UNTIL=20261231T000000Z"
		);
	});

	it("completes a resource that holds only an override", async () => {
		const vtodos = await writtenTodos(
			registerCompleteTodo,
			resource(override),
			{}
		);

		const occurrence = vtodos["2026-12-10T09:00:00Z"];
		expect(text(occurrence, "status")).toBe("COMPLETED");
		expect(occurrence?.hasProperty("completed")).toBe(true);
	});
});
