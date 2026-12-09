import { describe, expect, it } from "vitest";
import {
	hrefFor,
	redactCredentials,
	toAbsoluteUrl,
	toCalendarPath,
} from "./caldav-href.js";

describe("hrefFor", () => {
	it("builds the .ics href from a calendar URL with trailing slash", () => {
		expect(hrefFor("/f/cal/", "abc")).toBe("/f/cal/abc.ics");
	});

	it("appends a trailing slash when the calendar URL lacks one", () => {
		expect(hrefFor("/f/cal", "abc")).toBe("/f/cal/abc.ics");
	});
});

const calendarPath = "/remote.php/dav/calendars/user/personal/";

describe("toAbsoluteUrl", () => {
	it.each([
		"https://cloud.example.com/remote.php/dav",
		"https://cloud.example.com/remote.php/dav/",
		"https://cloud.example.com",
	])("resolves a server-relative href against base %s", (baseUrl) => {
		expect(toAbsoluteUrl(calendarPath, baseUrl)).toBe(
			`https://cloud.example.com${calendarPath}`
		);
	});

	it("keeps the port of the base URL", () => {
		expect(toAbsoluteUrl("/cal/", "http://localhost:5232/")).toBe(
			"http://localhost:5232/cal/"
		);
	});

	it("drops credentials embedded in the base URL", () => {
		expect(
			toAbsoluteUrl(calendarPath, "https://alice:s3cret@cloud.example.com/")
		).toBe(`https://cloud.example.com${calendarPath}`);
	});

	it("leaves an already absolute href untouched", () => {
		const href = "https://other.example.com/cal/";
		expect(toAbsoluteUrl(href, "https://cloud.example.com")).toBe(href);
	});

	it("leaves the href untouched without a base URL", () => {
		expect(toAbsoluteUrl(calendarPath, undefined)).toBe(calendarPath);
		expect(toAbsoluteUrl(calendarPath, "")).toBe(calendarPath);
	});

	it("leaves an empty href empty", () => {
		expect(toAbsoluteUrl("", "https://cloud.example.com")).toBe("");
	});
});

describe("toCalendarPath", () => {
	const baseUrl = "https://cloud.example.com/remote.php/dav";

	it("turns an absolute URL on the configured server into its path", () => {
		expect(
			toCalendarPath(`https://cloud.example.com${calendarPath}`, baseUrl)
		).toBe(calendarPath);
	});

	it("passes a server-relative path through unchanged", () => {
		expect(toCalendarPath(calendarPath, baseUrl)).toBe(calendarPath);
	});

	it("rejects a URL on another origin", () => {
		for (const url of [
			"https://other.example.com/cal/",
			"http://cloud.example.com/cal/",
			"https://cloud.example.com:8443/cal/",
		]) {
			expect(() => toCalendarPath(url, baseUrl)).toThrow(
				"not on the configured CalDAV server"
			);
		}
	});

	it("rejects a URL on another origin without echoing its credentials", () => {
		const call = () =>
			toCalendarPath("https://alex:s3cret@other.example.com/cal/", baseUrl);

		expect(call).toThrow(
			"https://other.example.com/cal/ is not on the configured CalDAV server. Call list_calendars"
		);
		expect(call).not.toThrow("alex");
		expect(call).not.toThrow("s3cret");
	});

	it("turns a URL with credentials on the configured server into its path", () => {
		expect(
			toCalendarPath(
				`https://alex:s3cret@cloud.example.com${calendarPath}`,
				baseUrl
			)
		).toBe(calendarPath);
	});

	it("keeps a URL on the calendar home absolute, without credentials", () => {
		const home = "https://home.example.org/dav/calendars/alex/";

		expect(
			toCalendarPath(
				"https://alex:s3cret@home.example.org/dav/calendars/alex/work/",
				baseUrl,
				home
			)
		).toBe("https://home.example.org/dav/calendars/alex/work/");
	});

	it("leaves the input untouched without a base URL", () => {
		const url = `https://cloud.example.com${calendarPath}`;
		expect(toCalendarPath(url, undefined)).toBe(url);
	});

	it("round-trips with toAbsoluteUrl", () => {
		expect(toCalendarPath(toAbsoluteUrl(calendarPath, baseUrl), baseUrl)).toBe(
			calendarPath
		);
	});
});

describe("redactCredentials", () => {
	it.each([
		[
			"an absolute URL",
			"https://alice:urlsecret@cal.example.com/dav",
			"https://cal.example.com/dav",
		],
		[
			"a protocol-relative URL",
			"//alice:urlsecret@cal.example.com/dav",
			"//cal.example.com/dav",
		],
		[
			"a username without a password",
			"https://alice@cal.example.com/dav",
			"https://cal.example.com/dav",
		],
		[
			"a password containing an @",
			"https://alice:p@ss@cal.example.com/dav",
			"https://cal.example.com/dav",
		],
		[
			"a URL the parser rejects",
			"https://alice:urlsecret@cal example.com/dav",
			"https://cal example.com/dav",
		],
		["a bare authority", "alice:urlsecret@cal.example.com", "cal.example.com"],
	])("drops the credentials of %s", (_, value, redacted) => {
		expect(redactCredentials(value)).toBe(redacted);
	});

	it("keeps the host after a backslash, where the URL parser ends the authority", () => {
		// The parser reads this as host evil.example, so the message must too.
		expect(redactCredentials("https://evil.example\\@cal.example.com/x")).toBe(
			"https://evil.example\\@cal.example.com/x"
		);
	});

	it("leaves a URL without credentials alone", () => {
		for (const value of [
			"https://cal.example.com/dav",
			"http://127.0.0.1:5232/",
			"/dav/alice@example.com/",
			"",
		]) {
			expect(redactCredentials(value)).toBe(value);
		}
	});

	it("drops a percent-encoded password", () => {
		expect(
			redactCredentials("https://alice:url%40secret@cal.example.com/dav")
		).toBe("https://cal.example.com/dav");
	});
});
