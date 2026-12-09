import { describe, expect, it } from "vitest";
import { parseAccountsConfig } from "./account-config.js";

const personal = {
	CALDAV_PERSONAL_BASE_URL: "https://cal.example.com/dav",
	CALDAV_PERSONAL_PASSWORD: "secret-1",
	CALDAV_PERSONAL_USERNAME: "alex",
};
const family = {
	CALDAV_FAMILY_BASE_URL: "https://family.example.org/dav",
	CALDAV_FAMILY_PASSWORD: "secret-2",
	CALDAV_FAMILY_USERNAME: "household",
};

/** The message of the error `run` throws, or "" when it throws nothing. */
function thrownMessage(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "";
}

describe("parseAccountsConfig", () => {
	it("reads one unnamed account from the plain variables", () => {
		expect(
			parseAccountsConfig({
				CALDAV_BASE_URL: "https://cal.example.com/dav",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
			})
		).toEqual([
			{
				baseUrl: "https://cal.example.com/dav",
				password: "secret",
				username: "alex",
			},
		]);
	});

	it("reads every account named in CALDAV_ACCOUNTS, keeping the names as written", () => {
		expect(
			parseAccountsConfig({
				CALDAV_ACCOUNTS: "personal, Family",
				CALDAV_BASE_URL: "https://ignored.example.com",
				...personal,
				...family,
			})
		).toEqual([
			{
				baseUrl: "https://cal.example.com/dav",
				name: "personal",
				password: "secret-1",
				username: "alex",
			},
			{
				baseUrl: "https://family.example.org/dav",
				name: "Family",
				password: "secret-2",
				username: "household",
			},
		]);
	});

	it("treats a blank CALDAV_ACCOUNTS as unset", () => {
		expect(
			parseAccountsConfig({
				CALDAV_ACCOUNTS: " ",
				CALDAV_BASE_URL: "https://cal.example.com/dav",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
			})
		).toEqual([
			{
				baseUrl: "https://cal.example.com/dav",
				password: "secret",
				username: "alex",
			},
		]);
	});

	it("reads no account when nothing is set", () => {
		expect(parseAccountsConfig({})).toEqual([]);
		expect(
			parseAccountsConfig({
				CALDAV_ACCOUNTS: "",
				CALDAV_BASE_URL: "",
				CALDAV_PASSWORD: "",
				CALDAV_USERNAME: "",
			})
		).toEqual([]);
	});

	it("names the missing variables of a partly set account", () => {
		expect(() =>
			parseAccountsConfig({ CALDAV_ACCOUNTS: " ", CALDAV_USERNAME: "alex" })
		).toThrow("These variables are missing: CALDAV_BASE_URL, CALDAV_PASSWORD.");
	});

	it("names every missing variable of a named account", () => {
		const { CALDAV_FAMILY_PASSWORD: _, ...withoutPassword } = family;
		expect(() =>
			parseAccountsConfig({
				CALDAV_ACCOUNTS: "personal,family,work",
				...personal,
				...withoutPassword,
				CALDAV_WORK_BASE_URL: "https://work.example.com",
				CALDAV_WORK_USERNAME: "",
			})
		).toThrow(
			"CALDAV_ACCOUNTS is set, but these variables are missing: CALDAV_FAMILY_PASSWORD, CALDAV_WORK_USERNAME, CALDAV_WORK_PASSWORD"
		);
	});

	it("rejects a name that cannot be part of a variable name", () => {
		expect(() =>
			parseAccountsConfig({ CALDAV_ACCOUNTS: "my-calendar" })
		).toThrow('invalid account name "my-calendar"');
	});

	it("rejects a name listed twice, ignoring case", () => {
		expect(() =>
			parseAccountsConfig({ CALDAV_ACCOUNTS: "personal,PERSONAL", ...personal })
		).toThrow('account "PERSONAL" is listed twice');
	});

	it("lists calendars outside the calendar home for the plain account", () => {
		expect(
			parseAccountsConfig({
				CALDAV_BASE_URL: "https://cal.example.com/dav",
				CALDAV_CALENDAR_HOMES:
					"/family/, https://cal.example.com/dav/family/shared/",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
			})
		).toEqual([
			{
				baseUrl: "https://cal.example.com/dav",
				calendarHomes: [
					"https://cal.example.com/family/",
					"https://cal.example.com/dav/family/shared/",
				],
				password: "secret",
				username: "alex",
			},
		]);
	});

	it("lists calendars outside the calendar home of a named account", () => {
		expect(
			parseAccountsConfig({
				CALDAV_ACCOUNTS: "personal,family",
				CALDAV_FAMILY_CALENDAR_HOMES: "/family/",
				...personal,
				...family,
			})
		).toEqual([
			{
				baseUrl: "https://cal.example.com/dav",
				name: "personal",
				password: "secret-1",
				username: "alex",
			},
			{
				baseUrl: "https://family.example.org/dav",
				calendarHomes: ["https://family.example.org/family/"],
				name: "family",
				password: "secret-2",
				username: "household",
			},
		]);
	});

	it("rejects CALDAV_CALENDAR_HOMES without an account", () => {
		expect(() =>
			parseAccountsConfig({ CALDAV_CALENDAR_HOMES: "/family/" })
		).toThrow(
			"CALDAV_CALENDAR_HOMES is set, but no account is: set CALDAV_BASE_URL, CALDAV_USERNAME and CALDAV_PASSWORD too."
		);
	});

	it("treats a blank CALDAV_CALENDAR_HOMES as unset", () => {
		expect(
			parseAccountsConfig({
				CALDAV_BASE_URL: "https://cal.example.com/dav",
				CALDAV_CALENDAR_HOMES: " , ",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
			})
		).toEqual([
			{
				baseUrl: "https://cal.example.com/dav",
				password: "secret",
				username: "alex",
			},
		]);
	});

	it("rejects a calendar home on another origin, naming it", () => {
		expect(() =>
			parseAccountsConfig({
				CALDAV_BASE_URL: "https://cal.example.com/dav",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
				CALDAV_CALENDAR_HOMES: "https://evil.example.net/family/",
			})
		).toThrow(
			'CALDAV_CALENDAR_HOMES: "https://evil.example.net/family/" is not on the account\'s server https://cal.example.com. Credentials go only to the configured CalDAV server.'
		);
	});

	it("rejects CALDAV_CALENDAR_HOMES when CALDAV_ACCOUNTS names accounts", () => {
		expect(() =>
			parseAccountsConfig({
				CALDAV_ACCOUNTS: "personal",
				CALDAV_CALENDAR_HOMES: "/family/",
				...personal,
			})
		).toThrow(
			"CALDAV_CALENDAR_HOMES is only for the single-account setup; set CALDAV_<NAME>_CALENDAR_HOMES for each named account"
		);
	});

	it("rejects an entry on another origin without echoing its credentials", () => {
		const message = thrownMessage(() =>
			parseAccountsConfig({
				CALDAV_BASE_URL: "https://cal.example.com/dav",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
				CALDAV_CALENDAR_HOMES:
					"https://alice:urlsecret@evil.example.net/family/",
			})
		);

		// The host still identifies the rejected entry; the credentials in it
		// must not reach stderr, where the error is printed.
		expect(message).toContain(
			"is not on the account's server https://cal.example.com"
		);
		expect(message).toContain("https://evil.example.net/family/");
		expect(message).not.toContain("urlsecret");
		expect(message).not.toContain("alice");
	});

	it("rejects an entry that is not a URL without echoing its credentials", () => {
		const message = thrownMessage(() =>
			parseAccountsConfig({
				CALDAV_BASE_URL: "https://cal.example.com/dav",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
				CALDAV_CALENDAR_HOMES: "https://alice:urlsecret@cal example.com/x",
			})
		);

		expect(message).toContain("is not a URL or path");
		expect(message).not.toContain("urlsecret");
		expect(message).not.toContain("alice");
	});

	it("redacts credentials in a base URL it cannot parse", () => {
		const message = thrownMessage(() =>
			parseAccountsConfig({
				CALDAV_BASE_URL: "https://alice:urlsecret@cal example.com/dav",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
				CALDAV_CALENDAR_HOMES: "/family/",
			})
		);

		expect(message).toContain("CALDAV_BASE_URL is not an absolute URL");
		expect(message).not.toContain("urlsecret");
		expect(message).not.toContain("alice");
	});

	it("drops credentials embedded in a calendar home, which would be shown to the model", () => {
		const [account] = parseAccountsConfig({
			CALDAV_BASE_URL: "https://cal.example.com/dav",
			CALDAV_CALENDAR_HOMES:
				"/one/,https://alice:urlsecret@cal.example.com/two/",
			CALDAV_PASSWORD: "secret",
			CALDAV_USERNAME: "alex",
		});

		// Entries authenticate with CALDAV_USERNAME and CALDAV_PASSWORD, so a
		// userinfo is ignored; it must not be stored, logged or listed.
		expect(account?.calendarHomes).toEqual([
			"https://cal.example.com/one/",
			"https://cal.example.com/two/",
		]);
		expect(JSON.stringify(account)).not.toContain("urlsecret");
	});

	it("drops credentials from the base URL, which a path entry inherits", () => {
		const [account] = parseAccountsConfig({
			CALDAV_BASE_URL: "https://alice:urlsecret@cal.example.com/dav",
			CALDAV_PASSWORD: "secret",
			CALDAV_USERNAME: "alex",
			CALDAV_CALENDAR_HOMES: "/family/",
		});

		expect(account?.baseUrl).toBe("https://cal.example.com/dav");
		expect(account?.calendarHomes).toEqual(["https://cal.example.com/family/"]);
	});

	it("drops credentials from a named account's base URL", () => {
		expect(
			parseAccountsConfig({
				CALDAV_ACCOUNTS: "personal",
				...personal,
				CALDAV_PERSONAL_BASE_URL: "https://alice:urlsecret@cal.example.com/dav",
				CALDAV_PERSONAL_CALENDAR_HOMES: "/two/",
			})
		).toEqual([
			{
				baseUrl: "https://cal.example.com/dav",
				calendarHomes: ["https://cal.example.com/two/"],
				name: "personal",
				password: personal.CALDAV_PERSONAL_PASSWORD,
				username: "alex",
			},
		]);
	});
});
