import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Accounts } from "./accounts.js";

// Mock all dependencies before any imports
vi.mock("ts-caldav");
vi.mock("@modelcontextprotocol/sdk/server/stdio.js");
vi.mock("./server.js");

// Records whether stdio mode loads the HTTP stack (SDK streamableHttp and
// @hono/node-server); it should only be imported with --http.
const httpModule = vi.hoisted(() => ({ imported: false }));
vi.mock("./http-server.js", () => {
	httpModule.imported = true;
	return { startHttpServer: vi.fn() };
});

describe("MCP Server Console Output", () => {
	let consoleLogSpy: ReturnType<typeof vi.spyOn>;
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

	beforeAll(async () => {
		// Setup environment variables
		process.env.CALDAV_BASE_URL = "https://example.com/caldav";
		process.env.CALDAV_USERNAME = "testuser";
		process.env.CALDAV_PASSWORD = "testpassword";

		// Create spies before importing the module
		consoleLogSpy = vi
			.spyOn(console, "log")
			.mockImplementation(() => undefined);
		consoleErrorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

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
	});

	it("should not write to console in success case", () => {
		// The main assertion: in a success case, there should be no console output
		// This test will FAIL if console.log or console.error is called
		expect(consoleLogSpy).not.toHaveBeenCalled();
		expect(consoleErrorSpy).not.toHaveBeenCalled();
	});

	it("does not load the HTTP server module in stdio mode", () => {
		expect(httpModule.imported).toBe(false);
	});

	it("MCP server was initialized successfully", () => {
		// This test passes if the server started without errors
		// The fact that we reached this point means the server initialized
		expect(consoleErrorSpy).not.toHaveBeenCalled();
	});
});

describe("Startup with no account configured", () => {
	const errorLines: unknown[][] = [];
	let exitSpy: ReturnType<typeof vi.spyOn>;
	let accounts: Accounts | undefined;

	beforeAll(async () => {
		for (const variable of [
			"CALDAV_ACCOUNTS",
			"CALDAV_BASE_URL",
			"CALDAV_USERNAME",
			"CALDAV_PASSWORD",
		]) {
			delete process.env[variable];
		}
		vi.resetModules();
		vi.spyOn(console, "error").mockImplementation((...line) => {
			errorLines.push(line);
		});
		exitSpy = vi
			.spyOn(process, "exit")
			.mockImplementation(() => undefined as never);
		exitSpy.mockClear();

		const { CalDAVClient } = await import("ts-caldav");
		vi.mocked(CalDAVClient.create).mockClear();
		const { createServer } = await import("./server.js");
		vi.mocked(createServer).mockImplementation((given) => {
			accounts = given;
			return {
				connect: vi.fn().mockResolvedValue(undefined),
			} as unknown as ReturnType<typeof createServer>;
		});

		await import("./index.js");
		await new Promise((resolve) => setTimeout(resolve, 100));
	});

	it("starts the server without connecting anywhere", async () => {
		const { CalDAVClient } = await import("ts-caldav");
		expect(exitSpy).not.toHaveBeenCalled();
		expect(CalDAVClient.create).not.toHaveBeenCalled();
		expect(accounts).toBeDefined();
	});

	it("prints one line saying no account is configured", () => {
		expect(errorLines).toHaveLength(1);
		const [line] = errorLines[0] as [string];
		expect(line).toContain("no CalDAV account is configured");
		expect(line).not.toContain("\n");
	});

	it("fails tool calls with what to configure", async () => {
		await expect(accounts?.listCalendars()).rejects.toThrow(
			"No CalDAV account is configured"
		);
	});
});
