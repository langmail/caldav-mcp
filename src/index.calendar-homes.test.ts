import type { CalDAVClient as CalDAVClientType } from "ts-caldav";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Accounts } from "./accounts.js";

// Covers the wiring in connect(): the extra clients built from
// CALDAV_CALENDAR_HOMES, the startup probe, and the account they are handed
// to. One entry fails, which must warn and leave the server running.
// Arguments are captured inside the mock implementations, because the
// histories of these module-level mocks are not visible to the tests.

vi.mock("ts-caldav");
// The host runtime's TLS library must not add a stderr line to these tests.
vi.mock("./tls-check.js", () => ({ postQuantumWarning: () => undefined }));
vi.mock("@modelcontextprotocol/server/stdio");
vi.mock("./server.js");

function listing(...calendars: { displayName: string; url: string }[]) {
	return vi.fn().mockResolvedValue(calendars);
}

describe("startup with CALDAV_CALENDAR_HOMES", () => {
	const baseUrl = "https://cal.example.com/dav";
	let accounts: Accounts | undefined;
	const createdWith: unknown[] = [];
	const homesRequested: string[] = [];
	const logged: unknown[][] = [];

	function started(): Accounts {
		if (!accounts) {
			throw new Error("the server has not been created yet");
		}
		return accounts;
	}

	beforeAll(async () => {
		process.env.CALDAV_BASE_URL = "https://alice:urlsecret@cal.example.com/dav";
		process.env.CALDAV_USERNAME = "alex";
		process.env.CALDAV_PASSWORD = "testpassword";
		process.env.CALDAV_CALENDAR_HOMES =
			"https://alice:urlsecret@cal.example.com/family/,/broken/";
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(args);
		});
		vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

		const { CalDAVClient } = await import("ts-caldav");
		vi.mocked(CalDAVClient.create).mockImplementation((options) => {
			createdWith.push(options);
			return Promise.resolve({
				baseUrl,
				calendarHome: `${baseUrl}/calendars/alex/`,
				getCalendars: listing({
					displayName: "Personal",
					url: "/dav/calendars/alex/home/",
				}),
				userPrincipal: "https://cal.example.com/principals/alex/",
			} as unknown as CalDAVClientType);
		});
		vi.mocked(CalDAVClient.createFromCache).mockImplementation(
			(options, cache) => {
				const calendarHome = String(cache.calendarHome);
				homesRequested.push(calendarHome);
				return {
					baseUrl: options.baseUrl,
					calendarHome,
					getCalendars: calendarHome.includes("/broken/")
						? vi.fn().mockRejectedValue(new Error("HTTP 403"))
						: listing({ displayName: "Shared", url: "/family/shared/" }),
				} as unknown as CalDAVClientType;
			}
		);

		const { createServer } = await import("./server.js");
		vi.mocked(createServer).mockImplementation((serverAccounts) => {
			accounts = serverAccounts;
			return {
				connect: vi.fn().mockResolvedValue(undefined),
			} as unknown as ReturnType<typeof createServer>;
		});

		// serveStdio builds a server per client; build one to get its accounts.
		const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
		vi.mocked(serveStdio).mockImplementation((factory) => {
			factory();
			return undefined as unknown as ReturnType<typeof serveStdio>;
		});

		await import("./index.js");
		await vi.waitFor(() => {
			if (!accounts) {
				throw new Error("the server has not been created yet");
			}
		});
	});

	it("authenticates with the account's credentials, not those in the base URL", () => {
		expect(createdWith).toEqual([
			{
				auth: { password: "testpassword", type: "basic", username: "alex" },
				baseUrl,
			},
		]);
		expect(homesRequested).toEqual([
			"https://cal.example.com/family/",
			"https://cal.example.com/broken/",
		]);
	});

	it("starts although one entry cannot be read, warning without credentials", () => {
		const output = logged.flat().join(" ");
		expect(output).toContain(
			"Could not list the calendars at https://cal.example.com/broken/:"
		);
		expect(output).not.toContain("urlsecret");
		expect(output).not.toContain("alice");
		expect(process.exit).not.toHaveBeenCalled();
	});

	it("lists the reachable calendars and names the unreachable entry", async () => {
		const { calendars, failures } = await started().listCalendars();

		expect(calendars.map((calendar) => calendar.url)).toEqual([
			`${baseUrl}/calendars/alex/home/`,
			"https://cal.example.com/family/shared/",
		]);
		expect(failures).toEqual([
			"Could not list the calendars at https://cal.example.com/broken/: HTTP 403",
		]);
		expect(JSON.stringify({ calendars, failures })).not.toContain("urlsecret");
	});
});
