import { McpServer } from "@modelcontextprotocol/server";
import type { CalDAVClient } from "ts-caldav";
import { CalDAVError } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { singleAccount } from "../accounts.js";
import { registerDeleteEvent } from "./delete-event.js";

type ToolHandler = (params: {
	calendarUrl: string;
	uid: string;
}) => Promise<{ content: { type: string; text: string }[] }>;

function handlerFor(client: object): ToolHandler {
	let toolHandler: ToolHandler | null = null;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	const originalRegisterTool = server.registerTool.bind(server);
	server.registerTool = vi.fn(
		(name: string, config: unknown, handler: ToolHandler) => {
			if (name === "delete_event") {
				toolHandler = handler;
			}
			return originalRegisterTool(name, config, handler);
		}
	) as typeof server.registerTool;
	registerDeleteEvent(singleAccount(client as CalDAVClient), server);
	if (!toolHandler) {
		throw new Error("handler not registered");
	}
	return toolHandler;
}

describe("registerDeleteEvent", () => {
	it("successfully deletes event when server returns 204", async () => {
		const mockClient = {
			deleteEvent: vi.fn().mockResolvedValue(undefined),
			getETag: vi.fn().mockResolvedValue('"abc123"'),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({
			name: "test-server",
			version: "0.1.0",
		});

		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "delete_event") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerDeleteEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);

		expect(toolHandler).toBeDefined();

		const result = await toolHandler({
			calendarUrl: "/f/test-calendar/",
			uid: "event-123",
		});

		expect(result.content[0].text).toBe("Event deleted");
		expect(mockClient.getETag).toHaveBeenCalledWith(
			"/f/test-calendar/event-123.ics"
		);
		expect(mockClient.deleteEvent).toHaveBeenCalledWith(
			"/f/test-calendar/",
			{ href: "/f/test-calendar/event-123.ics", uid: "event-123" },
			'"abc123"'
		);
	});

	it("fetches etag before deleting and passes it to deleteEvent", async () => {
		const mockClient = {
			deleteEvent: vi.fn().mockResolvedValue(undefined),
			getETag: vi.fn().mockResolvedValue('"etag-from-server"'),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({
			name: "test-server",
			version: "0.1.0",
		});

		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "delete_event") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerDeleteEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);

		await toolHandler({
			calendarUrl: "/cal/work/",
			uid: "meeting-42",
		});

		// etag must be fetched from the constructed href
		expect(mockClient.getETag).toHaveBeenCalledWith("/cal/work/meeting-42.ics");

		// the fetched etag is forwarded to deleteEvent (not "*")
		expect(mockClient.deleteEvent).toHaveBeenCalledWith(
			"/cal/work/",
			{ href: "/cal/work/meeting-42.ics", uid: "meeting-42" },
			'"etag-from-server"'
		);

		// getETag is called before deleteEvent
		const [etagOrder] = mockClient.getETag.mock.invocationCallOrder;
		const [deleteOrder] = mockClient.deleteEvent.mock.invocationCallOrder;
		expect(etagOrder).toBeLessThan(deleteOrder);
	});

	it("successfully deletes event when server returns 200", async () => {
		const mockClient = {
			deleteEvent: vi.fn().mockResolvedValue(undefined),
			getETag: vi.fn().mockResolvedValue('"def456"'),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({
			name: "test-server",
			version: "0.1.0",
		});

		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "delete_event") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerDeleteEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);

		expect(toolHandler).toBeDefined();

		const result = await toolHandler({
			calendarUrl: "/f/test-calendar",
			uid: "event-456",
		});

		expect(result.content[0].text).toBe("Event deleted");
		expect(mockClient.getETag).toHaveBeenCalledWith(
			"/f/test-calendar/event-456.ics"
		);
		expect(mockClient.deleteEvent).toHaveBeenCalledWith(
			"/f/test-calendar",
			{ href: "/f/test-calendar/event-456.ics", uid: "event-456" },
			'"def456"'
		);
	});

	it("deletes an event stored under a filename other than its uid", async () => {
		const notFound = new CalDAVError("Failed to retrieve ETag.", 404);
		const mockClient = {
			deleteEvent: vi.fn().mockResolvedValue(undefined),
			getETag: vi.fn().mockRejectedValue(notFound),
			getEvents: vi.fn().mockResolvedValue([
				{ etag: '"other"', href: "/cal/other.ics", uid: "other" },
				{ etag: '"etag-abc"', href: "/cal/abc.ics", uid: "abc@example" },
			]),
		};
		const toolHandler = handlerFor(mockClient);

		const result = await toolHandler({
			calendarUrl: "/cal/",
			uid: "abc@example",
		});

		expect(mockClient.getEvents).toHaveBeenCalledWith("/cal/", { all: true });
		expect(mockClient.deleteEvent).toHaveBeenCalledTimes(1);
		expect(mockClient.deleteEvent).toHaveBeenCalledWith(
			"/cal/",
			{ href: "/cal/abc.ics", uid: "abc@example" },
			'"etag-abc"'
		);
		expect(result.content[0].text).toBe("Event deleted");
	});

	it("rethrows the 404 when no event in the calendar has the uid", async () => {
		const notFound = new CalDAVError("Failed to retrieve ETag.", 404);
		const mockClient = {
			deleteEvent: vi.fn(),
			getETag: vi.fn().mockRejectedValue(notFound),
			getEvents: vi
				.fn()
				.mockResolvedValue([
					{ etag: '"other"', href: "/cal/other.ics", uid: "other" },
				]),
		};
		const toolHandler = handlerFor(mockClient);

		await expect(
			toolHandler({ calendarUrl: "/cal/", uid: "missing" })
		).rejects.toBe(notFound);
		expect(mockClient.deleteEvent).not.toHaveBeenCalled();
	});
});
