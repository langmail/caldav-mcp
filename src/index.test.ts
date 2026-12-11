import { beforeAll, describe, expect, it, vi } from "vitest";

// Mock all dependencies before any imports
vi.mock("ts-caldav");
// The host runtime's TLS library must not add a stderr line to these tests.
vi.mock("./tls-check.js", () => ({ postQuantumWarning: () => undefined }));
vi.mock("@modelcontextprotocol/server/stdio");
vi.mock("./server.js");

// Records whether stdio mode loads the HTTP stack (SDK streamableHttp and
// @hono/node-server); it should only be imported with --http.
const httpModule = vi.hoisted(() => ({ imported: false }));
vi.mock("./http-server.js", () => {
	httpModule.imported = true;
	return { startHttpServer: vi.fn() };
});

describe("MCP Server Console Output", () => {
	// Vitest clears mock calls before each test (clearMocks defaults to true),
	// so the spies' calls from beforeAll are copied here before the tests run.
	let consoleLogCalls: unknown[][];
	let consoleErrorCalls: unknown[][];
	let exitCalls: unknown[][];

	beforeAll(async () => {
		// Setup environment variables
		process.env.CALDAV_BASE_URL = "https://example.com/caldav";
		process.env.CALDAV_USERNAME = "testuser";
		process.env.CALDAV_PASSWORD = "testpassword";

		// Create spies before importing the module
		const consoleLogSpy = vi
			.spyOn(console, "log")
			.mockImplementation(() => undefined);
		const consoleErrorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const exitSpy = vi
			.spyOn(process, "exit")
			.mockImplementation(() => undefined as never);

		// Mock successful CalDAV client
		const { CalDAVClient } = await import("ts-caldav");
		vi.mocked(CalDAVClient.create).mockResolvedValue({
			getCalendars: vi.fn().mockResolvedValue([
				{
					displayName: "Test Calendar",
					url: "https://example.com/caldav/calendar",
				},
			]),
		} as unknown as Awaited<ReturnType<typeof CalDAVClient.create>>);

		// Mock the MCP server factory
		const { createServer } = await import("./server.js");
		vi.mocked(createServer).mockReturnValue({
			connect: vi.fn().mockResolvedValue(undefined),
		} as unknown as ReturnType<typeof createServer>);

		// Now import the main module which will execute
		await import("./index.js");

		// Wait a bit for async operations
		await new Promise((resolve) => setTimeout(resolve, 100));

		consoleLogCalls = [...consoleLogSpy.mock.calls];
		consoleErrorCalls = [...consoleErrorSpy.mock.calls];
		exitCalls = [...exitSpy.mock.calls];
	});

	it("should not write to console in success case", () => {
		// stdout carries the MCP protocol in stdio mode, and a successful start
		// has nothing to report on stderr.
		expect(consoleLogCalls).toEqual([]);
		expect(consoleErrorCalls).toEqual([]);
	});

	it("does not load the HTTP server module in stdio mode", () => {
		expect(httpModule.imported).toBe(false);
	});

	it("MCP server was initialized successfully", () => {
		// main() exits on any startup failure.
		expect(exitCalls).toEqual([]);
	});
});
