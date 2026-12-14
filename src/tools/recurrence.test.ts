import ICAL from "ical.js";
import type { Event } from "ts-caldav";
import { CalDAVClient } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { expandEvents } from "./recurrence.js";

// Tests run in Europe/Berlin (vitest.config.ts), which is where whole-day and
// daylight saving mistakes show.

const BERLIN = [
	"BEGIN:VTIMEZONE",
	"TZID:Europe/Berlin",
	"BEGIN:DAYLIGHT",
	"TZOFFSETFROM:+0100",
	"TZOFFSETTO:+0200",
	"TZNAME:CEST",
	"DTSTART:19700329T020000",
	"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
	"END:DAYLIGHT",
	"BEGIN:STANDARD",
	"TZOFFSETFROM:+0200",
	"TZOFFSETTO:+0100",
	"TZNAME:CET",
	"DTSTART:19701025T030000",
	"RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
	"END:STANDARD",
	"END:VTIMEZONE",
];

/** A calendar resource: one VEVENT per entry, each a list of properties. */
function resource(...vevents: string[][]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example Corp//Calendar//EN",
		...BERLIN,
		...vevents.flatMap((properties) => [
			"BEGIN:VEVENT",
			"DTSTAMP:20260101T000000Z",
			...(properties.some((p) => p.startsWith("SUMMARY:"))
				? []
				: ["SUMMARY:Test"]),
			...properties,
			"END:VEVENT",
		]),
		"END:VCALENDAR",
	].join("\r\n");
}

function multistatus(resources: string[]): string {
	const responses = resources.map(
		(ics, index) => `<d:response>
		<d:href>/f/test-calendar/event-${index}.ics</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"etag-${index}"</d:getetag>
				<cal:calendar-data>${ics}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>`
	);
	return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	${responses.join("\n")}
</d:multistatus>`;
}

/** Reads the resources through ts-caldav's own parser, HTTP stubbed. */
async function eventsFrom(...resources: string[]): Promise<Event[]> {
	const client = new CalDAVClient({
		auth: { password: "secret", type: "basic", username: "user" },
		baseUrl: "https://caldav.example.com",
	});
	vi.spyOn(client, "report").mockResolvedValue(multistatus(resources));
	return await client.getEvents("/f/test-calendar/");
}

async function expand(
	start: string,
	end: string,
	...resources: string[]
): Promise<string[]> {
	const events = await eventsFrom(...resources);
	return expandEvents(events, new Date(start), new Date(end)).map(
		(o) => `${o.start.toISOString()}/${o.end.toISOString()}`
	);
}

describe("expandEvents", () => {
	it("lists the occurrences of a series that began years earlier", async () => {
		const weekly = resource([
			"UID:weekly",
			"DTSTART;TZID=Europe/Berlin:20240910T140000",
			"DTEND;TZID=Europe/Berlin:20240910T150000",
			"RRULE:FREQ=WEEKLY;BYDAY=TU,TH",
		]);
		expect(
			await expand("2026-08-16T22:00:00Z", "2026-08-23T22:00:00Z", weekly)
		).toEqual([
			"2026-08-18T12:00:00.000Z/2026-08-18T13:00:00.000Z",
			"2026-08-20T12:00:00.000Z/2026-08-20T13:00:00.000Z",
		]);
		// 14:00 in Berlin stays 14:00 after the change to winter time.
		expect(
			await expand("2026-12-21T00:00:00Z", "2026-12-25T00:00:00Z", weekly)
		).toEqual([
			"2026-12-22T13:00:00.000Z/2026-12-22T14:00:00.000Z",
			"2026-12-24T13:00:00.000Z/2026-12-24T14:00:00.000Z",
		]);
	});

	it("keeps the last occurrence of a series bounded by a UTC UNTIL", async () => {
		expect(
			await expand(
				"2026-08-01T00:00:00Z",
				"2026-09-01T00:00:00Z",
				resource([
					"UID:until",
					"DTSTART;TZID=Europe/Berlin:20260807T143000",
					"DTEND;TZID=Europe/Berlin:20260807T153000",
					"RRULE:FREQ=WEEKLY;UNTIL=20260821T123000Z",
				])
			)
		).toEqual([
			"2026-08-07T12:30:00.000Z/2026-08-07T13:30:00.000Z",
			"2026-08-14T12:30:00.000Z/2026-08-14T13:30:00.000Z",
			"2026-08-21T12:30:00.000Z/2026-08-21T13:30:00.000Z",
		]);
	});

	it("keeps the last day of a whole-day series bounded by a date", async () => {
		expect(
			await expand(
				"2026-08-16T22:00:00Z",
				"2026-08-23T22:00:00Z",
				resource([
					"UID:days",
					"DTSTART;VALUE=DATE:20260817",
					"DTEND;VALUE=DATE:20260818",
					"RRULE:FREQ=DAILY;UNTIL=20260819",
				])
			)
		).toEqual([
			"2026-08-16T22:00:00.000Z/2026-08-17T22:00:00.000Z",
			"2026-08-17T22:00:00.000Z/2026-08-18T22:00:00.000Z",
			"2026-08-18T22:00:00.000Z/2026-08-19T22:00:00.000Z",
		]);
	});

	it("reads the extended-form UNTIL older ts-caldav versions wrote", async () => {
		expect(
			await expand(
				"2026-08-16T22:00:00Z",
				"2026-08-23T22:00:00Z",
				resource([
					"UID:legacy",
					"DTSTART:20260817T090000Z",
					"DTEND:20260817T100000Z",
					"RRULE:FREQ=DAILY;UNTIL=2026-08-18T09:00:00Z",
				])
			)
		).toEqual([
			"2026-08-17T09:00:00.000Z/2026-08-17T10:00:00.000Z",
			"2026-08-18T09:00:00.000Z/2026-08-18T10:00:00.000Z",
		]);
	});

	it("ends a whole-day occurrence at midnight on a daylight saving day", async () => {
		// 25 October 2026 has 25 hours in Berlin.
		expect(
			await expand(
				"2026-10-24T22:00:00Z",
				"2026-10-25T23:00:00Z",
				resource([
					"UID:daily",
					"DTSTART;VALUE=DATE:20261001",
					"DTEND;VALUE=DATE:20261002",
					"RRULE:FREQ=DAILY",
				])
			)
		).toEqual(["2026-10-24T22:00:00.000Z/2026-10-25T23:00:00.000Z"]);
	});

	it("walks a UTC series in UTC across a daylight saving change", async () => {
		expect(
			await expand(
				"2026-10-20T00:00:00Z",
				"2026-11-01T00:00:00Z",
				resource([
					"UID:utc",
					"DTSTART:20261016T123000Z",
					"DTEND:20261016T133000Z",
					"RRULE:FREQ=WEEKLY",
				])
			)
		).toEqual([
			"2026-10-23T12:30:00.000Z/2026-10-23T13:30:00.000Z",
			"2026-10-30T12:30:00.000Z/2026-10-30T13:30:00.000Z",
		]);
	});

	it("drops an occurrence cancelled by a UTC EXDATE", async () => {
		expect(
			await expand(
				"2026-08-17T00:00:00Z",
				"2026-08-31T00:00:00Z",
				resource([
					"UID:exdate",
					"DTSTART;TZID=Europe/Berlin:20260807T143000",
					"DTEND;TZID=Europe/Berlin:20260807T153000",
					"RRULE:FREQ=WEEKLY",
					"EXDATE:20260821T123000Z",
				])
			)
		).toEqual(["2026-08-28T12:30:00.000Z/2026-08-28T13:30:00.000Z"]);
	});

	it("applies every part of the rule, BYSETPOS included", async () => {
		// The first weekday of each month.
		expect(
			await expand(
				"2026-08-01T00:00:00Z",
				"2026-11-01T00:00:00Z",
				resource([
					"UID:setpos",
					"DTSTART;TZID=Europe/Berlin:20260803T090000",
					"DTEND;TZID=Europe/Berlin:20260803T100000",
					"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1",
				])
			)
		).toEqual([
			"2026-08-03T07:00:00.000Z/2026-08-03T08:00:00.000Z",
			"2026-09-01T07:00:00.000Z/2026-09-01T08:00:00.000Z",
			"2026-10-01T07:00:00.000Z/2026-10-01T08:00:00.000Z",
		]);
	});

	it("skips 29 February in years without one", async () => {
		const timed = resource([
			"UID:leap",
			"DTSTART:20240229T100000Z",
			"DTEND:20240229T110000Z",
			"RRULE:FREQ=YEARLY",
		]);
		expect(
			await expand("2027-02-01T00:00:00Z", "2029-04-01T00:00:00Z", timed)
		).toEqual(["2028-02-29T10:00:00.000Z/2028-02-29T11:00:00.000Z"]);
		const wholeDay = resource([
			"UID:leap-day",
			"DTSTART;VALUE=DATE:20240229",
			"DTEND;VALUE=DATE:20240301",
			"RRULE:FREQ=YEARLY",
		]);
		expect(
			await expand("2027-02-01T00:00:00Z", "2029-04-01T00:00:00Z", wholeDay)
		).toEqual(["2028-02-28T23:00:00.000Z/2028-02-29T23:00:00.000Z"]);
	});

	it("counts only real 29 Februaries towards COUNT", async () => {
		expect(
			await expand(
				"2024-01-01T00:00:00Z",
				"2034-01-01T00:00:00Z",
				resource([
					"UID:leap-count",
					"DTSTART:20240229T100000Z",
					"DTEND:20240229T110000Z",
					"RRULE:FREQ=YEARLY;COUNT=2",
				])
			)
		).toEqual([
			"2024-02-29T10:00:00.000Z/2024-02-29T11:00:00.000Z",
			"2028-02-29T10:00:00.000Z/2028-02-29T11:00:00.000Z",
		]);
	});

	it("keeps the days of a yearly series that starts on any other day", async () => {
		const window = ["2026-01-01T00:00:00Z", "2029-01-01T00:00:00Z"] as const;
		// Wall clock in Berlin: 15 March stays 15 March across the years.
		expect(
			await expand(
				...window,
				resource([
					"UID:yearly",
					"DTSTART;TZID=Europe/Berlin:20250315T090000",
					"DTEND;TZID=Europe/Berlin:20250315T100000",
					"RRULE:FREQ=YEARLY",
				])
			)
		).toEqual([
			"2026-03-15T08:00:00.000Z/2026-03-15T09:00:00.000Z",
			"2027-03-15T08:00:00.000Z/2027-03-15T09:00:00.000Z",
			"2028-03-15T08:00:00.000Z/2028-03-15T09:00:00.000Z",
		]);
		// Parts of its own: the last Sunday of March, as a time zone rule has.
		expect(
			await expand(
				...window,
				resource([
					"UID:yearly-byday",
					"DTSTART:20250330T010000Z",
					"DTEND:20250330T020000Z",
					"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
				])
			)
		).toEqual([
			"2026-03-29T01:00:00.000Z/2026-03-29T02:00:00.000Z",
			"2027-03-28T01:00:00.000Z/2027-03-28T02:00:00.000Z",
			"2028-03-26T01:00:00.000Z/2028-03-26T02:00:00.000Z",
		]);
	});

	it("lists an RDATE inside the window of an event that began before it", async () => {
		expect(
			await expand(
				"2026-08-17T00:00:00Z",
				"2026-08-24T00:00:00Z",
				resource([
					"UID:rdate",
					"DTSTART:20260105T100000Z",
					"DTEND:20260105T110000Z",
					"RDATE:20260821T100000Z",
				])
			)
		).toEqual(["2026-08-21T10:00:00.000Z/2026-08-21T11:00:00.000Z"]);
	});

	it("keeps DTSTART as the first instance of an RDATE-only series", async () => {
		expect(
			await expand(
				"2026-12-01T00:00:00Z",
				"2026-12-10T00:00:00Z",
				resource([
					"UID:rdates",
					"DTSTART;TZID=Europe/Berlin:20261201T090000",
					"DTEND;TZID=Europe/Berlin:20261201T100000",
					"RDATE;TZID=Europe/Berlin:20261203T150000",
				])
			)
		).toEqual([
			"2026-12-01T08:00:00.000Z/2026-12-01T09:00:00.000Z",
			"2026-12-03T14:00:00.000Z/2026-12-03T15:00:00.000Z",
		]);
	});

	it("lists an RDATE period with its own end", async () => {
		expect(
			await expand(
				"2026-01-01T00:00:00Z",
				"2026-01-10T00:00:00Z",
				resource([
					"UID:period",
					"DTSTART:20260101T100000Z",
					"DTEND:20260101T110000Z",
					"RRULE:FREQ=WEEKLY;COUNT=1",
					"RDATE;VALUE=PERIOD:20260105T150000Z/20260105T180000Z",
				])
			)
		).toEqual([
			"2026-01-01T10:00:00.000Z/2026-01-01T11:00:00.000Z",
			"2026-01-05T15:00:00.000Z/2026-01-05T18:00:00.000Z",
		]);
	});

	it("lists a series it cannot reach in time as the server sent it", async () => {
		// COUNT counts from DTSTART, so this rule walks from there.
		const events = await eventsFrom(
			resource([
				"UID:hourly",
				"DTSTART:19900101T000000Z",
				"DTEND:19900101T001500Z",
				"RRULE:FREQ=HOURLY;COUNT=1000000",
			])
		);
		const occurrences = expandEvents(
			events,
			new Date("2026-08-17T00:00:00Z"),
			new Date("2026-08-18T00:00:00Z")
		);
		expect(
			occurrences.map((o) => [o.start.toISOString(), o.recurring])
		).toEqual([["1990-01-01T00:00:00.000Z", true]]);
	});

	it("lists a moved occurrence once, at its new time", async () => {
		const series = resource(
			[
				"UID:moved",
				"DTSTART;TZID=Europe/Berlin:20260807T143000",
				"DTEND;TZID=Europe/Berlin:20260807T151500",
				"RRULE:FREQ=WEEKLY",
			],
			[
				"UID:moved",
				// A UTC RECURRENCE-ID, as RFC 4791 servers write it.
				"RECURRENCE-ID:20260821T123000Z",
				"DTSTART;TZID=Europe/Berlin:20260821T170000",
				"DTEND;TZID=Europe/Berlin:20260821T174500",
				"SUMMARY:Moved",
			],
			[
				"UID:moved",
				// Moved from the following week into this one.
				"RECURRENCE-ID;TZID=Europe/Berlin:20260828T143000",
				"DTSTART;TZID=Europe/Berlin:20260819T090000",
				"DTEND;TZID=Europe/Berlin:20260819T094500",
			]
		);
		const events = await eventsFrom(series);
		const occurrences = expandEvents(
			events,
			new Date("2026-08-16T22:00:00Z"),
			new Date("2026-08-23T22:00:00Z")
		);
		expect(
			occurrences.map((o) => [
				o.start.toISOString(),
				o.event.summary,
				o.recurring,
			])
		).toEqual([
			["2026-08-19T07:00:00.000Z", "Test", true],
			["2026-08-21T15:00:00.000Z", "Moved", true],
		]);
	});

	it("keeps an occurrence still running when the window opens", async () => {
		expect(
			await expand(
				"2026-08-21T00:00:00Z",
				"2026-08-22T00:00:00Z",
				resource([
					"UID:night",
					"DTSTART:20260801T230000Z",
					"DTEND:20260802T010000Z",
					"RRULE:FREQ=DAILY",
				])
			)
		).toEqual([
			"2026-08-20T23:00:00.000Z/2026-08-21T01:00:00.000Z",
			"2026-08-21T23:00:00.000Z/2026-08-22T01:00:00.000Z",
		]);
	});

	it("resolves a TZID the resource has no VTIMEZONE for by name", async () => {
		const ics = resource([
			"UID:named",
			"DTSTART;TZID=America/New_York:20260803T090000",
			"DTEND;TZID=America/New_York:20260803T100000",
			"RRULE:FREQ=WEEKLY",
		]);
		expect(
			await expand("2026-11-02T00:00:00Z", "2026-11-03T00:00:00Z", ics)
		).toEqual(["2026-11-02T14:00:00.000Z/2026-11-02T15:00:00.000Z"]);
	});

	it("lists events that do not recur as the server returned them", async () => {
		// The server's time-range filter already decided these overlap.
		const events = await eventsFrom(
			resource([
				"UID:conference",
				"DTSTART:20260820T090000Z",
				"DTEND:20260822T090000Z",
			]),
			resource([
				"UID:lunch",
				"DTSTART:20260821T120000Z",
				"DTEND:20260821T130000Z",
			])
		);
		const occurrences = expandEvents(
			events,
			new Date("2026-08-21T00:00:00Z"),
			new Date("2026-08-22T00:00:00Z")
		);
		expect(occurrences.map((o) => [o.event.uid, o.recurring])).toEqual([
			["conference", false],
			["lunch", false],
		]);
	});

	it("lists an event without calendar data as it is", () => {
		const event = {
			end: new Date("2026-08-21T13:00:00Z"),
			etag: "",
			href: "",
			start: new Date("2026-08-21T12:00:00Z"),
			summary: "Mock",
			uid: "mock",
		} as Event;
		expect(
			expandEvents(
				[event],
				new Date("2026-09-01T00:00:00Z"),
				new Date("2026-09-02T00:00:00Z")
			)
		).toEqual([
			{ end: event.end, event, recurring: false, start: event.start },
		]);
	});

	it("sorts occurrences of several series by start", async () => {
		expect(
			await expand(
				"2026-08-17T00:00:00Z",
				"2026-08-19T00:00:00Z",
				resource([
					"UID:late",
					"DTSTART:20260801T150000Z",
					"DTEND:20260801T160000Z",
					"RRULE:FREQ=DAILY",
				]),
				resource([
					"UID:early",
					"DTSTART:20260801T080000Z",
					"DTEND:20260801T090000Z",
					"RRULE:FREQ=DAILY",
				])
			)
		).toEqual([
			"2026-08-17T08:00:00.000Z/2026-08-17T09:00:00.000Z",
			"2026-08-17T15:00:00.000Z/2026-08-17T16:00:00.000Z",
			"2026-08-18T08:00:00.000Z/2026-08-18T09:00:00.000Z",
			"2026-08-18T15:00:00.000Z/2026-08-18T16:00:00.000Z",
		]);
	});

	it("leaves out an occurrence cancelled by an override", async () => {
		expect(
			await expand(
				"2026-11-30T00:00:00Z",
				"2026-12-22T00:00:00Z",
				resource(
					[
						"UID:standup",
						"DTSTART;TZID=Europe/Berlin:20261130T093000",
						"DTEND;TZID=Europe/Berlin:20261130T094500",
						"RRULE:FREQ=WEEKLY;BYDAY=MO",
					],
					[
						"UID:standup",
						"RECURRENCE-ID;TZID=Europe/Berlin:20261207T093000",
						"DTSTART;TZID=Europe/Berlin:20261207T093000",
						"DTEND;TZID=Europe/Berlin:20261207T094500",
						"STATUS:CANCELLED",
					]
				)
			)
		).toEqual([
			"2026-11-30T08:30:00.000Z/2026-11-30T08:45:00.000Z",
			"2026-12-14T08:30:00.000Z/2026-12-14T08:45:00.000Z",
			"2026-12-21T08:30:00.000Z/2026-12-21T08:45:00.000Z",
		]);
	});

	it("leaves out a cancelled event that does not recur", async () => {
		expect(
			await expand(
				"2026-12-01T00:00:00Z",
				"2026-12-02T00:00:00Z",
				resource([
					"UID:cancelled",
					"DTSTART:20261201T100000Z",
					"DTEND:20261201T110000Z",
					"STATUS:CANCELLED",
				]),
				resource([
					"UID:confirmed",
					"DTSTART:20261201T120000Z",
					"DTEND:20261201T130000Z",
					"STATUS:CONFIRMED",
				])
			)
		).toEqual(["2026-12-01T12:00:00.000Z/2026-12-01T13:00:00.000Z"]);
	});

	it("applies a this-and-following change to every later occurrence", async () => {
		const events = await eventsFrom(
			resource(
				[
					"UID:sync",
					"SUMMARY:Daily sync",
					"DTSTART;TZID=Europe/Berlin:20261130T090000",
					"DTEND;TZID=Europe/Berlin:20261130T093000",
					"RRULE:FREQ=DAILY",
					"EXDATE;TZID=Europe/Berlin:20261205T090000",
				],
				[
					"UID:sync",
					"SUMMARY:Afternoon sync",
					"RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=Europe/Berlin:20261202T090000",
					"DTSTART;TZID=Europe/Berlin:20261202T140000",
					"DTEND;TZID=Europe/Berlin:20261202T150000",
				],
				[
					"UID:sync",
					"SUMMARY:Sync with guests",
					"RECURRENCE-ID;TZID=Europe/Berlin:20261204T090000",
					"DTSTART;TZID=Europe/Berlin:20261204T160000",
					"DTEND;TZID=Europe/Berlin:20261204T170000",
				]
			)
		);
		expect(
			expandEvents(
				events,
				new Date("2026-11-30T23:00:00Z"),
				new Date("2026-12-06T23:00:00Z")
			).map(
				(o) =>
					`${o.start.toISOString()}/${o.end.toISOString()} ${o.event.summary}`
			)
		).toEqual([
			"2026-12-01T08:00:00.000Z/2026-12-01T08:30:00.000Z Daily sync",
			"2026-12-02T13:00:00.000Z/2026-12-02T14:00:00.000Z Afternoon sync",
			"2026-12-03T13:00:00.000Z/2026-12-03T14:00:00.000Z Afternoon sync",
			"2026-12-04T15:00:00.000Z/2026-12-04T16:00:00.000Z Sync with guests",
			"2026-12-06T13:00:00.000Z/2026-12-06T14:00:00.000Z Afternoon sync",
		]);
	});

	it("lists a this-and-following change that moves occurrences into the window", async () => {
		expect(
			await expand(
				"2026-12-10T12:00:00Z",
				"2026-12-11T00:00:00Z",
				resource(
					[
						"UID:moved",
						"DTSTART:20261201T090000Z",
						"DTEND:20261201T100000Z",
						"RRULE:FREQ=WEEKLY",
					],
					[
						"UID:moved",
						"RECURRENCE-ID;RANGE=THISANDFUTURE:20261201T090000Z",
						"DTSTART:20261203T150000Z",
						"DTEND:20261203T160000Z",
					]
				)
			)
		).toEqual(["2026-12-10T15:00:00.000Z/2026-12-10T16:00:00.000Z"]);
	});

	it("reads a UTC RECURRENCE-ID of a this-and-following change in its zone", async () => {
		const series = (tzid: string, recurrenceId: string) =>
			resource(
				[
					`UID:utc-${tzid}`,
					`DTSTART;TZID=${tzid}:20261020T090000`,
					`DTEND;TZID=${tzid}:20261020T093000`,
					"RRULE:FREQ=DAILY",
				],
				[
					`UID:utc-${tzid}`,
					`RECURRENCE-ID;RANGE=THISANDFUTURE:${recurrenceId}`,
					`DTSTART;TZID=${tzid}:20261022T140000`,
					`DTEND;TZID=${tzid}:20261022T143000`,
				]
			);
		// Berlin has a VTIMEZONE in the resource, Tokyo is resolved by name.
		expect(
			await expand(
				"2026-10-21T00:00:00Z",
				"2026-10-27T00:00:00Z",
				series("Europe/Berlin", "20261022T070000Z")
			)
		).toEqual([
			"2026-10-21T07:00:00.000Z/2026-10-21T07:30:00.000Z",
			"2026-10-22T12:00:00.000Z/2026-10-22T12:30:00.000Z",
			"2026-10-23T12:00:00.000Z/2026-10-23T12:30:00.000Z",
			"2026-10-24T12:00:00.000Z/2026-10-24T12:30:00.000Z",
			// 14:00 in Berlin stays 14:00 after the change to winter time.
			"2026-10-25T13:00:00.000Z/2026-10-25T13:30:00.000Z",
			"2026-10-26T13:00:00.000Z/2026-10-26T13:30:00.000Z",
		]);
		expect(
			await expand(
				"2026-10-20T12:00:00Z",
				"2026-10-24T00:00:00Z",
				series("Asia/Tokyo", "20261022T000000Z")
			)
		).toEqual([
			"2026-10-21T00:00:00.000Z/2026-10-21T00:30:00.000Z",
			"2026-10-22T05:00:00.000Z/2026-10-22T05:30:00.000Z",
			"2026-10-23T05:00:00.000Z/2026-10-23T05:30:00.000Z",
		]);
	});

	it("hands over from one this-and-following change to the next", async () => {
		expect(
			await expand(
				"2026-12-01T00:00:00Z",
				"2026-12-06T00:00:00Z",
				resource(
					[
						"UID:twice",
						"DTSTART:20261201T120000Z",
						"DTEND:20261201T130000Z",
						"RRULE:FREQ=DAILY",
					],
					[
						"UID:twice",
						"RECURRENCE-ID;RANGE=THISANDFUTURE:20261202T120000Z",
						"DTSTART:20261202T080000Z",
						"DTEND:20261202T090000Z",
					],
					[
						"UID:twice",
						"RECURRENCE-ID;RANGE=THISANDFUTURE:20261204T120000Z",
						"DTSTART:20261204T160000Z",
						"DTEND:20261204T170000Z",
					]
				)
			)
		).toEqual([
			"2026-12-01T12:00:00.000Z/2026-12-01T13:00:00.000Z",
			"2026-12-02T08:00:00.000Z/2026-12-02T09:00:00.000Z",
			"2026-12-03T08:00:00.000Z/2026-12-03T09:00:00.000Z",
			"2026-12-04T16:00:00.000Z/2026-12-04T17:00:00.000Z",
			"2026-12-05T16:00:00.000Z/2026-12-05T17:00:00.000Z",
		]);
	});
});

describe("expandEvents for a series that began long ago", () => {
	/** The occurrences and the steps ical.js took to find them. */
	async function counted(start: string, end: string, ics: string) {
		const events = await eventsFrom(ics);
		const next = vi.spyOn(ICAL.RecurExpansion.prototype, "next");
		try {
			const occurrences = expandEvents(events, new Date(start), new Date(end));
			return {
				starts: occurrences.map((o) => o.start.toISOString()),
				steps: next.mock.calls.length,
			};
		} finally {
			next.mockRestore();
		}
	}

	const daily = (since: string) =>
		resource([
			`UID:daily-${since}`,
			`DTSTART;TZID=Europe/Berlin:${since}T090000`,
			`DTEND;TZID=Europe/Berlin:${since}T093000`,
			"RRULE:FREQ=DAILY",
		]);

	it("reaches a week in 2026 of a daily series from 1990 in as many steps as one from 2025", async () => {
		const week = ["2026-08-16T22:00:00Z", "2026-08-23T22:00:00Z"] as const;
		const old = await counted(...week, daily("19900101"));
		const recent = await counted(...week, daily("20250101"));
		expect(old.starts).toEqual([
			"2026-08-17T07:00:00.000Z",
			"2026-08-18T07:00:00.000Z",
			"2026-08-19T07:00:00.000Z",
			"2026-08-20T07:00:00.000Z",
			"2026-08-21T07:00:00.000Z",
			"2026-08-22T07:00:00.000Z",
			"2026-08-23T07:00:00.000Z",
		]);
		expect(recent.starts).toEqual(old.starts);
		expect(old.steps).toBe(recent.steps);
		expect(old.steps).toBeLessThan(20);
	});

	it("lists a day of an hourly series from 2010", async () => {
		const { starts } = await counted(
			"2026-08-17T00:00:00Z",
			"2026-08-18T00:00:00Z",
			resource([
				"UID:hourly",
				"DTSTART:20100101T000000Z",
				"DTEND:20100101T001500Z",
				"RRULE:FREQ=HOURLY",
			])
		);
		expect(starts).toHaveLength(24);
		expect(starts[0]).toBe("2026-08-17T00:00:00.000Z");
		expect(starts.at(-1)).toBe("2026-08-17T23:00:00.000Z");
	});

	/**
	 * Every start in the window, walking the rule from DTSTART without limit.
	 * ical.js reads a TZID here by the process zone, which vitest sets to
	 * Europe/Berlin, the only zone these cases use.
	 */
	function fullWalk(ics: string, start: string, end: string): string[] {
		const vevent = new ICAL.Component(ICAL.parse(ics)).getFirstSubcomponent(
			"vevent"
		);
		if (!vevent) {
			throw new Error("no VEVENT");
		}
		const series = new ICAL.Event(vevent);
		const durationMs =
			series.endDate.toJSDate().getTime() -
			series.startDate.toJSDate().getTime();
		const [from, to] = [new Date(start).getTime(), new Date(end).getTime()];
		const iterator = series.iterator();
		const starts: string[] = [];
		for (let next = iterator.next(); next; next = iterator.next()) {
			const at = next.toJSDate().getTime();
			if (at >= to) {
				break;
			}
			if (at + durationMs > from) {
				starts.push(new Date(at).toISOString());
			}
		}
		return starts;
	}

	// Each window covers a daylight saving change in Berlin.
	const rules: [string, string[], string, string][] = [
		[
			"daily",
			[
				"DTSTART;TZID=Europe/Berlin:19900101T090000",
				"DTEND;TZID=Europe/Berlin:19900101T100000",
				"RRULE:FREQ=DAILY",
			],
			"2026-03-20T00:00:00Z",
			"2026-04-05T00:00:00Z",
		],
		[
			"daily, whole days",
			[
				"DTSTART;VALUE=DATE:19900103",
				"DTEND;VALUE=DATE:19900104",
				"RRULE:FREQ=DAILY;INTERVAL=3",
			],
			"2026-10-20T00:00:00Z",
			"2026-11-05T00:00:00Z",
		],
		[
			"weekly with BYDAY and INTERVAL=2",
			[
				// A Wednesday; the Monday of its week comes before it.
				"DTSTART;TZID=Europe/Berlin:19900103T180000",
				"DTEND;TZID=Europe/Berlin:19900103T190000",
				"RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR",
			],
			"2026-03-01T00:00:00Z",
			"2026-04-15T00:00:00Z",
		],
		[
			"weekly with BYDAY the start does not fall on",
			[
				// A Thursday, outside BYDAY: only DTSTART itself is on a Thursday.
				"DTSTART:19950105T120000Z",
				"DTEND:19950105T130000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=TU",
			],
			"2026-03-01T00:00:00Z",
			"2026-04-15T00:00:00Z",
		],
		[
			"hourly with INTERVAL=3",
			[
				"DTSTART;TZID=Europe/Berlin:20100101T010000",
				"DTEND;TZID=Europe/Berlin:20100101T011500",
				"RRULE:FREQ=HOURLY;INTERVAL=3",
			],
			"2026-03-28T00:00:00Z",
			"2026-03-31T00:00:00Z",
		],
		[
			"hourly with INTERVAL=5 through the spring-forward gap",
			[
				"DTSTART;TZID=Europe/Berlin:20100101T023000",
				"DTEND;TZID=Europe/Berlin:20100101T024500",
				"RRULE:FREQ=HOURLY;INTERVAL=5",
			],
			"2026-03-27T00:00:00Z",
			"2026-03-31T00:00:00Z",
		],
		[
			"daily with an RDATE between DTSTART and the window",
			[
				"DTSTART:20000101T120000Z",
				"DTEND:20000101T130000Z",
				"RRULE:FREQ=DAILY;INTERVAL=4",
				"RDATE:20150615T080000Z",
				"RDATE:20260818T080000Z",
			],
			"2026-08-15T00:00:00Z",
			"2026-08-25T00:00:00Z",
		],
		[
			"minutely with BYHOUR",
			[
				"DTSTART:20200101T083000Z",
				"DTEND:20200101T083100Z",
				"RRULE:FREQ=MINUTELY;INTERVAL=45;BYHOUR=8,9",
			],
			"2026-10-24T00:00:00Z",
			"2026-10-27T00:00:00Z",
		],
	];

	it.each(rules)(
		"finds the same occurrences as a full walk from DTSTART: %s",
		async (name, properties, start, end) => {
			const ics = resource([`UID:${name}`, ...properties]);
			const { starts, steps } = await counted(start, end, ics);
			expect(starts.length).toBeGreaterThan(0);
			expect(starts).toEqual(fullWalk(ics, start, end));
			// The walk started near the window, not at DTSTART.
			expect(steps).toBeLessThan(starts.length + 200);
		}
	);

	it("applies EXDATE, UNTIL and moved occurrences to a series from 1990", async () => {
		const { starts } = await counted(
			"2026-08-16T22:00:00Z",
			"2026-08-23T22:00:00Z",
			resource(
				[
					"UID:old",
					"DTSTART;TZID=Europe/Berlin:19900101T090000",
					"DTEND;TZID=Europe/Berlin:19900101T093000",
					"RRULE:FREQ=DAILY;UNTIL=20260821T235959Z",
					"EXDATE;TZID=Europe/Berlin:20260818T090000",
				],
				[
					"UID:old",
					"RECURRENCE-ID;TZID=Europe/Berlin:20260819T090000",
					"DTSTART;TZID=Europe/Berlin:20260819T160000",
					"DTEND;TZID=Europe/Berlin:20260819T163000",
				]
			)
		);
		expect(starts).toEqual([
			"2026-08-17T07:00:00.000Z",
			"2026-08-19T14:00:00.000Z",
			"2026-08-20T07:00:00.000Z",
			"2026-08-21T07:00:00.000Z",
		]);
	});
});
