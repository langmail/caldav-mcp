import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("ts-caldav");
// The host runtime's TLS library must not add a stderr line to these tests.
vi.mock("./tls-check.js", () => ({ postQuantumWarning: () => undefined }));
vi.mock("@modelcontextprotocol/server/stdio");
vi.mock("./server.js");

const ONE_LINE_NO_ACCOUNT = /^caldav-mcp: no CalDAV account configured[^\n]*$/u;

// Directories such as Glama and the Docker MCP Catalog start the server with
// no account and call tools/list, so it has to start anyway.
describe("Starting without an account", () => {
	// Copied in beforeAll: the spies' calls are cleared before each test.
	let stderr: unknown[][] = [];
	let exits = 0;
	let stdioServed = 0;
	let clientsCreated = 0;

	beforeAll(async () => {
		for (const variable of [
			"CALDAV_ACCOUNTS",
			"CALDAV_BASE_URL",
			"CALDAV_USERNAME",
			"CALDAV_PASSWORD",
		]) {
			delete process.env[variable];
		}
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation(() => undefined as never);

		await import("./index.js");
		await new Promise((resolve) => setTimeout(resolve, 100));

		const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
		const { CalDAVClient } = await import("ts-caldav");
		stderr = [...consoleError.mock.calls];
		exits = exit.mock.calls.length;
		stdioServed = vi.mocked(serveStdio).mock.calls.length;
		clientsCreated = vi.mocked(CalDAVClient.create).mock.calls.length;
	});

	it("serves stdio without connecting to a CalDAV server", () => {
		expect(exits).toBe(0);
		expect(stdioServed).toBe(1);
		expect(clientsCreated).toBe(0);
	});

	it("says on one stderr line that no account is configured", () => {
		expect(stderr).toHaveLength(1);
		expect(stderr[0]?.[0]).toMatch(ONE_LINE_NO_ACCOUNT);
	});
});
