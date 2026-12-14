import type { CalDAVClient as CalDAVClientType } from "ts-caldav";
import { beforeAll, describe, expect, it, vi } from "vitest";

// Covers the wiring of CALDAV_INSECURE_TLS in index.ts: every account's
// client and every calendar-home client gets rejectUnauthorized: false, and
// one warning goes to stderr, never to stdout (the stdio protocol).

vi.mock("ts-caldav");
vi.mock("@modelcontextprotocol/server/stdio");
vi.mock("./server.js");
// The host runtime's TLS library must not add a stderr line to these tests.
vi.mock("./tls-check.js", () => ({ postQuantumWarning: () => undefined }));

describe("startup with CALDAV_INSECURE_TLS=true", () => {
	const createdWith: unknown[] = [];
	const cachedWith: unknown[] = [];
	let stderr: unknown[][] = [];
	let stdoutWrites = 0;
	let exits = 0;

	beforeAll(async () => {
		process.env.CALDAV_INSECURE_TLS = "true";
		process.env.CALDAV_ACCOUNTS = "work,home";
		process.env.CALDAV_WORK_BASE_URL = "https://192.0.2.10/dav";
		process.env.CALDAV_WORK_USERNAME = "alex";
		process.env.CALDAV_WORK_PASSWORD = "secret1";
		process.env.CALDAV_WORK_CALENDAR_HOMES = "/family/";
		process.env.CALDAV_HOME_BASE_URL = "https://192.0.2.11/dav";
		process.env.CALDAV_HOME_USERNAME = "sam";
		process.env.CALDAV_HOME_PASSWORD = "secret2";
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const consoleLog = vi
			.spyOn(console, "log")
			.mockImplementation(() => undefined);
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation(() => undefined as never);

		const { CalDAVClient } = await import("ts-caldav");
		vi.mocked(CalDAVClient.create).mockImplementation((options) => {
			createdWith.push(options);
			return Promise.resolve({
				baseUrl: options.baseUrl,
				getCalendars: vi.fn().mockResolvedValue([]),
				userPrincipal: `${options.baseUrl}/principals/me/`,
			} as unknown as CalDAVClientType);
		});
		vi.mocked(CalDAVClient.createFromCache).mockImplementation((options) => {
			cachedWith.push(options);
			return {
				baseUrl: options.baseUrl,
				getCalendars: vi.fn().mockResolvedValue([]),
			} as unknown as CalDAVClientType;
		});

		const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
		await import("./index.js");
		await vi.waitFor(() => {
			if (vi.mocked(serveStdio).mock.calls.length === 0) {
				throw new Error("stdio is not served yet");
			}
		});

		stderr = [...consoleError.mock.calls];
		stdoutWrites = consoleLog.mock.calls.length;
		exits = exit.mock.calls.length;
	});

	it("turns certificate checks off for every account and calendar home", () => {
		expect(createdWith).toHaveLength(2);
		expect(cachedWith).toHaveLength(1);
		for (const options of [...createdWith, ...cachedWith]) {
			expect(options).toMatchObject({ rejectUnauthorized: false });
		}
		expect(exits).toBe(0);
	});

	it("warns once on stderr, naming the setting, and writes nothing to stdout", () => {
		expect(stderr).toHaveLength(1);
		const warning = String(stderr[0]?.[0]);
		expect(warning).toContain("CALDAV_INSECURE_TLS");
		expect(warning).toContain(
			"certificate checks are off for the CalDAV connection"
		);
		expect(stdoutWrites).toBe(0);
	});

	it("leaves the process-wide TLS setting alone", () => {
		expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
	});
});
