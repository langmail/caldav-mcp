import type { CalDAVClient } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { Accounts, NOT_CONFIGURED, singleAccount } from "./accounts.js";

const ENDS_WITH_NEXT_STEP = /restart the server\.$/u;
const LANGMAIL = /langmail/iu;

function client(baseUrl: string, paths: string[], calendarHome?: string) {
	return {
		baseUrl,
		calendarHome,
		getCalendars: vi
			.fn()
			.mockResolvedValue(paths.map((url) => ({ displayName: url, url }))),
	};
}

function twoAccounts() {
	const personal = client("https://cal.example.com/dav", [
		"/dav/calendars/alex/home/",
	]);
	const family = client("https://family.example.org/dav", [
		"/dav/calendars/household/shared/",
	]);
	const accounts = new Accounts([
		{ client: personal as unknown as CalDAVClient, name: "personal" },
		{ client: family as unknown as CalDAVClient, name: "family" },
	]);
	return { accounts, family, personal };
}

describe("Accounts with one account", () => {
	it("lists calendars with absolute URLs and no account name", async () => {
		const only = client("https://cal.example.com/dav", ["/dav/cal/home/"]);
		const accounts = singleAccount(only as unknown as CalDAVClient);

		expect(await accounts.listCalendars()).toEqual({
			calendars: [
				{
					displayName: "/dav/cal/home/",
					url: "https://cal.example.com/dav/cal/home/",
				},
			],
			failures: [],
		});
	});

	it("passes any calendar URL to its client without looking it up", async () => {
		const only = client("https://cal.example.com/dav", []);
		const accounts = singleAccount(only as unknown as CalDAVClient);

		const target = await accounts.forCalendar(
			"https://cal.example.com/dav/cal/unlisted/"
		);

		expect(target.client).toBe(only);
		expect(target.calendarUrl).toBe("/dav/cal/unlisted/");
		expect(only.getCalendars).not.toHaveBeenCalled();
	});

	it("lists the calendars of an explicit calendar home as well", async () => {
		const only = client("https://cal.example.com/dav", [
			"/dav/calendars/alex/home/",
		]);
		const extra = client(
			"https://cal.example.com/dav",
			["/family/shared/"],
			"https://cal.example.com/family/"
		);
		const accounts = new Accounts([
			{
				calendarHomes: [extra as unknown as CalDAVClient],
				client: only as unknown as CalDAVClient,
			},
		]);

		expect(await accounts.listCalendars()).toEqual({
			calendars: [
				{
					displayName: "/dav/calendars/alex/home/",
					url: "https://cal.example.com/dav/calendars/alex/home/",
				},
				{
					displayName: "/family/shared/",
					url: "https://cal.example.com/family/shared/",
				},
			],
			failures: [],
		});
	});

	it("reads the calendars of an explicit calendar home in calls across every calendar", async () => {
		const only = client("https://cal.example.com/dav", []);
		only.getCalendars.mockResolvedValue([
			{
				displayName: "Home",
				supportedComponents: ["VEVENT"],
				url: "/dav/calendars/alex/home/",
			},
		]);
		const extra = client("https://cal.example.com/dav", [], "/family/");
		extra.getCalendars.mockResolvedValue([
			{
				displayName: "Family",
				supportedComponents: ["VEVENT"],
				url: "/family/shared/",
			},
			{
				displayName: "Chores",
				supportedComponents: ["VTODO"],
				url: "/family/chores/",
			},
		]);
		const accounts = new Accounts([
			{
				calendarHomes: [extra as unknown as CalDAVClient],
				client: only as unknown as CalDAVClient,
			},
		]);

		const { calendars, failures } = await accounts.calendarsTaking("VEVENT");

		expect(failures).toEqual([]);
		expect(calendars.map(({ label }) => label)).toEqual([
			{
				calendar: "Home",
				calendarUrl: "https://cal.example.com/dav/calendars/alex/home/",
			},
			{
				calendar: "Family",
				calendarUrl: "https://cal.example.com/family/shared/",
			},
		]);
		// Read through the account's own client, by the server-relative path.
		expect(calendars[1]?.target()).toEqual({
			calendarUrl: "/family/shared/",
			client: only,
		});
	});

	it("names the account's own calendar home when only it fails", async () => {
		const only = client("https://cal.example.com/dav", []);
		only.getCalendars.mockRejectedValue(new Error("HTTP 503"));
		const extra = client(
			"https://cal.example.com/dav",
			["/family/shared/"],
			"https://cal.example.com/family/"
		);
		const accounts = new Accounts([
			{
				calendarHomes: [extra as unknown as CalDAVClient],
				client: only as unknown as CalDAVClient,
			},
		]);

		expect(await accounts.listCalendars()).toEqual({
			calendars: [
				{
					displayName: "/family/shared/",
					url: "https://cal.example.com/family/shared/",
				},
			],
			failures: [
				"Could not list the calendars in the account's calendar home: HTTP 503",
			],
		});
	});

	it("lists a calendar once when the home and an explicit entry both return it", async () => {
		const only = client("https://cal.example.com/dav", ["/dav/family/shared/"]);
		const extra = client(
			"https://cal.example.com/dav",
			["/dav/family/shared/"],
			"https://cal.example.com/dav/family/"
		);
		const accounts = new Accounts([
			{
				calendarHomes: [extra as unknown as CalDAVClient],
				client: only as unknown as CalDAVClient,
			},
		]);

		const { calendars } = await accounts.listCalendars();

		expect(calendars).toEqual([
			{
				displayName: "/dav/family/shared/",
				url: "https://cal.example.com/dav/family/shared/",
			},
		]);
	});

	it("lists the calendars of several explicit entries in order", async () => {
		const only = client("https://cal.example.com/dav", []);
		const first = client(
			"https://cal.example.com/dav",
			["/family/one/"],
			"https://cal.example.com/family/"
		);
		const second = client(
			"https://cal.example.com/dav",
			["/family/two/"],
			"https://cal.example.com/family/"
		);
		const accounts = new Accounts([
			{
				calendarHomes: [
					first as unknown as CalDAVClient,
					second as unknown as CalDAVClient,
				],
				client: only as unknown as CalDAVClient,
			},
		]);

		const { calendars } = await accounts.listCalendars();

		expect(calendars.map((calendar) => calendar.url)).toEqual([
			"https://cal.example.com/family/one/",
			"https://cal.example.com/family/two/",
		]);
	});

	it("still passes an unlisted URL to its client with calendar homes set", async () => {
		const only = client("https://cal.example.com/dav", []);
		const extra = client(
			"https://cal.example.com/dav",
			[],
			"https://cal.example.com/family/"
		);
		const accounts = new Accounts([
			{
				calendarHomes: [extra as unknown as CalDAVClient],
				client: only as unknown as CalDAVClient,
			},
		]);

		const target = await accounts.forCalendar(
			"https://cal.example.com/dav/cal/unlisted/"
		);

		expect(target.client).toBe(only);
		expect(target.calendarUrl).toBe("/dav/cal/unlisted/");
	});
});

describe("Accounts with several accounts", () => {
	it("lists the calendars of every account, tagged with its name", async () => {
		const { accounts } = twoAccounts();

		expect(await accounts.listCalendars()).toEqual({
			calendars: [
				{
					account: "personal",
					displayName: "/dav/calendars/alex/home/",
					url: "https://cal.example.com/dav/calendars/alex/home/",
				},
				{
					account: "family",
					displayName: "/dav/calendars/household/shared/",
					url: "https://family.example.org/dav/calendars/household/shared/",
				},
			],
			failures: [],
		});
	});

	it("lists the accounts that answer and names the one that doesn't", async () => {
		const { accounts, family } = twoAccounts();
		family.getCalendars.mockRejectedValue(new Error("HTTP 503"));

		const { calendars, failures } = await accounts.listCalendars();

		expect(calendars.map((c) => c.account)).toEqual(["personal"]);
		expect(failures).toEqual([
			"Could not list the calendars of account family: HTTP 503",
		]);
	});

	it("fails when no account answers", async () => {
		const { accounts, family, personal } = twoAccounts();
		family.getCalendars.mockRejectedValue(new Error("HTTP 503"));
		personal.getCalendars.mockRejectedValue(new Error("HTTP 401"));

		await expect(accounts.listCalendars()).rejects.toThrow("HTTP 401");
	});

	it("routes to an account while another one is unreachable", async () => {
		const { accounts, family } = twoAccounts();
		family.getCalendars.mockRejectedValue(new Error("HTTP 503"));

		const target = await accounts.forCalendar(
			"https://cal.example.com/dav/calendars/alex/home/"
		);

		expect(target.calendarUrl).toBe("/dav/calendars/alex/home/");
	});

	it("routes a calendar URL to the account that lists it", async () => {
		const { accounts, family } = twoAccounts();

		const target = await accounts.forCalendar(
			"https://family.example.org/dav/calendars/household/shared"
		);

		expect(target.client).toBe(family);
		expect(target.calendarUrl).toBe("/dav/calendars/household/shared");
	});

	it("tells apart two servers that serve the same calendar path", async () => {
		const first = client("https://one.example.com", ["/alex/home/"]);
		const second = client("https://two.example.com", ["/alex/home/"]);
		const accounts = new Accounts([
			{ client: first as unknown as CalDAVClient, name: "one" },
			{ client: second as unknown as CalDAVClient, name: "two" },
		]);

		const target = await accounts.forCalendar(
			"https://two.example.com/alex/home/"
		);

		expect(target.client).toBe(second);
		expect(target.calendarUrl).toBe("/alex/home/");
	});

	it("reuses the calendar lists until a URL is not in them", async () => {
		const { accounts, family, personal } = twoAccounts();
		await accounts.listCalendars();

		await accounts.forCalendar(
			"https://cal.example.com/dav/calendars/alex/home/"
		);
		expect(personal.getCalendars).toHaveBeenCalledTimes(1);

		family.getCalendars.mockResolvedValue([
			{ displayName: "new", url: "/dav/calendars/household/new/" },
		]);
		const target = await accounts.forCalendar(
			"https://family.example.org/dav/calendars/household/new/"
		);
		expect(target.client).toBe(family);
		expect(family.getCalendars).toHaveBeenCalledTimes(2);
	});

	it("rejects a URL that belongs to no account", async () => {
		const { accounts } = twoAccounts();

		await expect(
			accounts.forCalendar("https://other.example.net/dav/cal/")
		).rejects.toThrow(
			"No configured account has a calendar at https://other.example.net/dav/cal/. Call list_calendars and pass a calendar's url unchanged."
		);
	});

	it("rejects a URL that belongs to no account without echoing its credentials", async () => {
		const { accounts } = twoAccounts();
		await expect(
			accounts.forCalendar("https://alex:s3cret@other.example.net/dav/cal/")
		).rejects.toThrow(
			"No configured account has a calendar at https://other.example.net/dav/cal/. Call list_calendars and pass a calendar's url unchanged."
		);
	});

	it("routes a known calendar's URL with credentials added", async () => {
		const { accounts, family } = twoAccounts();

		const target = await accounts.forCalendar(
			"https://alex:s3cret@family.example.org/dav/calendars/household/shared/"
		);

		expect(target.client).toBe(family);
		expect(target.calendarUrl).toBe("/dav/calendars/household/shared/");
	});

	it("lists and routes a calendar outside every calendar home", async () => {
		const personal = client("https://cal.example.com/dav", [
			"/dav/calendars/alex/home/",
		]);
		const family = client("https://family.example.org/dav", [
			"/dav/calendars/household/home/",
		]);
		const familyExtra = client(
			"https://family.example.org/dav",
			["/dav/family/shared/"],
			"https://family.example.org/dav/family/"
		);
		const accounts = new Accounts([
			{
				client: personal as unknown as CalDAVClient,
				name: "personal",
			},
			{
				calendarHomes: [familyExtra as unknown as CalDAVClient],
				client: family as unknown as CalDAVClient,
				name: "family",
			},
		]);

		const { calendars } = await accounts.listCalendars();
		const target = await accounts.forCalendar(
			"https://family.example.org/dav/family/shared/"
		);

		expect(calendars).toContainEqual({
			account: "family",
			displayName: "/dav/family/shared/",
			url: "https://family.example.org/dav/family/shared/",
		});
		expect(target.client).toBe(family);
		expect(target.calendarUrl).toBe("/dav/family/shared/");
	});

	it("keeps the other calendars when an explicit calendar home fails", async () => {
		const personal = client("https://cal.example.com/dav", [
			"/dav/calendars/alex/home/",
		]);
		const extra = client(
			"https://cal.example.com/dav",
			[],
			"https://cal.example.com/dav/family/"
		);
		extra.getCalendars.mockRejectedValue(new Error("HTTP 403"));
		const accounts = new Accounts([
			{
				calendarHomes: [extra as unknown as CalDAVClient],
				client: personal as unknown as CalDAVClient,
				name: "personal",
			},
		]);

		const { calendars, failures } = await accounts.listCalendars();

		expect(calendars.map((calendar) => calendar.url)).toEqual([
			"https://cal.example.com/dav/calendars/alex/home/",
		]);
		expect(failures).toEqual([
			"Could not list the calendars at https://cal.example.com/dav/family/: HTTP 403",
		]);
	});

	it("names the account of a failing calendar home when there are several", async () => {
		const { family, personal } = twoAccounts();
		const extra = client(
			"https://cal.example.com/dav",
			[],
			"https://cal.example.com/dav/family/"
		);
		extra.getCalendars.mockRejectedValue(new Error("HTTP 403"));
		const accounts = new Accounts([
			{
				calendarHomes: [extra as unknown as CalDAVClient],
				client: personal as unknown as CalDAVClient,
				name: "personal",
			},
			{ client: family as unknown as CalDAVClient, name: "family" },
		]);

		const { failures } = await accounts.listCalendars();

		expect(failures).toEqual([
			"Could not list the calendars at https://cal.example.com/dav/family/ of account personal: HTTP 403",
		]);
	});

	it("reports an explicit calendar home that names no calendars", async () => {
		const personal = client("https://cal.example.com/dav", [
			"/dav/calendars/alex/home/",
		]);
		const principal = client(
			"https://cal.example.com/dav",
			[],
			"https://cal.example.com/dav/principals/"
		);
		const accounts = new Accounts([
			{
				calendarHomes: [principal as unknown as CalDAVClient],
				client: personal as unknown as CalDAVClient,
				name: "personal",
			},
		]);

		const { failures } = await accounts.listCalendars();

		expect(failures).toEqual([
			"No calendars found at https://cal.example.com/dav/principals/: a calendar home holds calendars, and a single calendar supports events or tasks.",
		]);
	});
});

describe("Accounts with no account", () => {
	const accounts = new Accounts([]);

	it("fails every call a tool starts with, naming the variables to set", async () => {
		await expect(accounts.listCalendars()).rejects.toThrow(NOT_CONFIGURED);
		await expect(accounts.calendarsTaking("VEVENT")).rejects.toThrow(
			NOT_CONFIGURED
		);
		await expect(
			accounts.forCalendar("https://cal.example.com/dav/cal/home/")
		).rejects.toThrow(NOT_CONFIGURED);
		for (const variable of [
			"CALDAV_BASE_URL",
			"CALDAV_USERNAME",
			"CALDAV_PASSWORD",
			"CALDAV_ACCOUNTS",
		]) {
			expect(NOT_CONFIGURED).toContain(variable);
		}
		expect(NOT_CONFIGURED).toMatch(ENDS_WITH_NEXT_STEP);
		expect(NOT_CONFIGURED).not.toMatch(LANGMAIL);
	});
});
