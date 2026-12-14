import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOT_CONFIGURED } from "./accounts.js";

// Only CalDAV is faked: index.ts, the HTTP server and the MCP server are real.
vi.mock("ts-caldav");
// The host runtime's TLS library must not add a stderr line to these tests.
vi.mock("./tls-check.js", () => ({ postQuantumWarning: () => undefined }));

const LISTENING = /listening on (?<url>http:\/\/\S+\/mcp)/u;
const ORIGINAL_ARGV = process.argv;

// Directories start the server with no account and list its tools.
describe("index --http without an account", () => {
	afterEach(() => {
		process.argv = ORIGINAL_ARGV;
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("lists every tool and fails each call with the setup error", async () => {
		process.argv = ["node", "dist/index.js", "--http"];
		for (const variable of [
			"MCP_HOST",
			"PORT",
			"MCP_AUTH_TOKEN",
			"CALDAV_ACCOUNTS",
			"CALDAV_BASE_URL",
			"CALDAV_USERNAME",
			"CALDAV_PASSWORD",
		]) {
			vi.stubEnv(variable, "");
		}
		vi.stubEnv("MCP_PORT", "0");
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation(() => undefined as never);
		const signalHandlers = new Map<string, () => void>();
		vi.spyOn(process, "once").mockImplementation(((
			event: string,
			handler: () => void
		) => {
			signalHandlers.set(event, handler);
			return process;
		}) as typeof process.once);

		await import("./index.js");
		const url = await vi.waitFor(() => {
			const line = consoleError.mock.calls
				.map(([first]) => String(first))
				.find((logged) => LISTENING.test(logged));
			const found = line?.match(LISTENING)?.groups?.url;
			if (!found) {
				throw new Error("server has not logged its URL yet");
			}
			return found;
		});
		const client = new Client({ name: "test", version: "0.0.0" });
		await client.connect(new StreamableHTTPClientTransport(new URL(url)));

		const { tools } = await client.listTools();
		const result = (await client.callTool({
			arguments: {},
			name: "list_calendars",
		})) as { content: { text: string }[]; isError?: boolean };
		await client.close();
		signalHandlers.get("SIGTERM")?.();

		expect(tools).toHaveLength(10);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toBe(NOT_CONFIGURED);
		await vi.waitFor(() => {
			expect(exit).toHaveBeenCalledWith(0);
		});
	});
});
