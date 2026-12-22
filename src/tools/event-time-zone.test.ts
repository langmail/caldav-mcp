import { McpServer } from "@modelcontextprotocol/server";
import type { Event } from "ts-caldav";
import { CalDAVClient } from "ts-caldav";
import { afterEach, describe, expect, it, vi } from "vitest";
import { singleAccount } from "../accounts.js";
import { registerCreateEvent } from "./create-event.js";
import { expandEvents } from "./recurrence.js";
import { registerUpdateEvent } from "./update-event.js";

// Issue #342: events created and updated through the tools keep their local
// time across daylight saving changes. Everything here runs through
// ts-caldav's own writer and reader, with only HTTP stubbed, so the stored
// data is what a server would get. Tests run in Europe/Berlin
// (vitest.config.ts), which the process-zone fallback reads.

type Args = Record<string, unknown>;
type Handler = (
	args: Args
) => Promise<{ content: { type: string; text: string }[] }>;

const CALENDAR = "/f/test-calendar/";
const HREF = "/f/test-calendar/stored.ics";

function multistatus(ics: string): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	<d:response>
		<d:href>${HREF}</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"etag"</d:getetag>
				<cal:calendar-data>${ics}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>
</d:multistatus>`;
}

/** A client whose server holds `stored`, if anything, and records writes. */
function fakeServer(stored?: string) {
	const client = new CalDAVClient({
		auth: { password: "secret", type: "basic", username: "user" },
		baseUrl: "https://caldav.example.com",
	});
	vi.spyOn(client, "report").mockImplementation(() =>
		Promise.resolve(multistatus(stored ?? ""))
	);
	vi.spyOn(client, "getCtag").mockResolvedValue("ctag");
	const put = vi
		.spyOn(client, "mkIcsPut")
		.mockResolvedValue({ data: "", headers: {}, status: 201 });
	const writes = () => put.mock.calls.map((call) => String(call[1]));
	return { client, writes };
}

function handlerOf(
	register: typeof registerCreateEvent | typeof registerUpdateEvent,
	client: CalDAVClient
): Handler {
	let handler: Handler | undefined;
	const server = new McpServer({ name: "test", version: "0" });
	const original = server.registerTool.bind(server);
	server.registerTool = ((name: string, config: never, h: Handler) => {
		handler = h;
		return original(name, config, h);
	}) as typeof server.registerTool;
	register(singleAccount(client), server);
	if (!handler) {
		throw new Error("no handler");
	}
	return handler;
}

/** Reads calendar data the way list_events does. */
async function read(ics: string): Promise<Event[]> {
	const { client } = fakeServer(ics);
	return await client.getEvents(CALENDAR);
}

async function starts(ics: string, from: string, to: string) {
	return expandEvents(await read(ics), new Date(from), new Date(to)).map((o) =>
		o.start.toISOString()
	);
}

const WEEKLY_BERLIN = {
	calendarUrl: CALENDAR,
	end: "2027-03-01T09:30:00+01:00",
	recurrenceRule: { count: 30, freq: "WEEKLY" },
	start: "2027-03-01T09:00:00+01:00",
	summary: "Team sync",
	timeZone: "Europe/Berlin",
};

async function create(args: Args) {
	const server = fakeServer();
	const result = await handlerOf(registerCreateEvent, server.client)(args);
	return { result, writes: server.writes() };
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("create_event with a time zone", () => {
	it("stores a weekly series at 09:00 Berlin time on both sides of the change", async () => {
		const { result, writes } = await create(WEEKLY_BERLIN);
		const [ics] = writes;
		expect(writes).toHaveLength(1);
		expect(ics).toContain("DTSTART;TZID=Europe/Berlin:20270301T090000");
		expect(ics).toContain("DTEND;TZID=Europe/Berlin:20270301T093000");
		expect(ics).toContain("BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin");
		expect(result.content).toHaveLength(1);

		const listed = await starts(
			String(ics),
			"2027-03-22T00:00:00Z",
			"2027-03-30T00:00:00Z"
		);
		expect(listed).toEqual([
			"2027-03-22T08:00:00.000Z",
			"2027-03-29T07:00:00.000Z",
		]);
	});

	it("keeps the last occurrence of a series with a UTC UNTIL", async () => {
		const { writes } = await create({
			...WEEKLY_BERLIN,
			recurrenceRule: { freq: "WEEKLY", until: "2027-04-05T07:00:00Z" },
		});
		const [ics] = writes;
		expect(ics).toContain("UNTIL=20270405T070000Z");
		const listed = await starts(
			String(ics),
			"2027-03-29T00:00:00Z",
			"2027-04-30T00:00:00Z"
		);
		expect(listed).toEqual([
			"2027-03-29T07:00:00.000Z",
			"2027-04-05T07:00:00.000Z",
		]);
	});

	it("leaves out an occurrence a UTC EXDATE cancels", async () => {
		const { writes } = await create(WEEKLY_BERLIN);
		const [master] = await read(String(writes[0]));
		const server = fakeServer(writes[0]);
		await server.client.updateEvent(CALENDAR, {
			...(master as Event),
			exdates: [new Date("2027-04-05T07:00:00Z")],
		});
		const [ics] = server.writes();
		expect(ics).toContain("EXDATE:20270405T070000Z");
		const listed = await starts(
			String(ics),
			"2027-03-29T00:00:00Z",
			"2027-04-13T00:00:00Z"
		);
		expect(listed).toEqual([
			"2027-03-29T07:00:00.000Z",
			"2027-04-12T07:00:00.000Z",
		]);
	});

	it("refuses a zone whose offset differs from start's, writing nothing", async () => {
		const server = fakeServer();
		await expect(
			handlerOf(
				registerCreateEvent,
				server.client
			)({
				...WEEKLY_BERLIN,
				end: "2027-06-01T09:30:00+01:00",
				start: "2027-06-01T09:00:00+01:00",
			})
		).rejects.toThrow(
			"Europe/Berlin is at +02:00 on 2027-06-01, but start has +01:00"
		);
		expect(server.writes()).toEqual([]);
	});

	it("refuses an unknown zone with an example of a valid one", async () => {
		const server = fakeServer();
		await expect(
			handlerOf(
				registerCreateEvent,
				server.client
			)({ ...WEEKLY_BERLIN, timeZone: "Berlin" })
		).rejects.toThrow(
			'Unknown time zone "Berlin". Nothing was saved. Pass an IANA time zone name, such as Europe/Berlin.'
		);
		expect(server.writes()).toEqual([]);
	});

	it("uses the server's zone when start carries its offset", async () => {
		const { writes } = await create({ ...WEEKLY_BERLIN, timeZone: undefined });
		expect(writes[0]).toContain("DTSTART;TZID=Europe/Berlin:20270301T090000");
	});

	it("stores in UTC and says so when no zone applies", async () => {
		const { result, writes } = await create({
			...WEEKLY_BERLIN,
			end: "2027-03-01T08:30:00-05:00",
			start: "2027-03-01T08:00:00-05:00",
			timeZone: undefined,
		});
		expect(writes[0]).toContain("DTSTART:20270301T130000Z");
		expect(writes[0]).not.toContain("VTIMEZONE");
		expect(result.content[1]?.text).toContain(
			"stored in UTC, with no time zone"
		);
		expect(result.content[1]?.text).toContain("update_event");
	});

	it("stores in UTC when the server runs in UTC", async () => {
		vi.stubEnv("TZ", "UTC");
		const { result, writes } = await create({
			...WEEKLY_BERLIN,
			timeZone: undefined,
		});
		expect(writes[0]).toContain("DTSTART:20270301T080000Z");
		expect(result.content).toHaveLength(2);
	});

	it("stores a whole-day event as before", async () => {
		const { result, writes } = await create({
			...WEEKLY_BERLIN,
			end: "2027-03-01",
			start: "2027-03-01",
			wholeDay: true,
		});
		expect(writes[0]).toContain("DTSTART;VALUE=DATE:20270301");
		expect(writes[0]).not.toContain("TZID");
		expect(result.content).toHaveLength(1);
	});
});

describe("update_event and the stored time zone", () => {
	async function stored(args: Args = {}) {
		const { writes } = await create({ ...WEEKLY_BERLIN, ...args });
		return String(writes[0]);
	}

	async function update(ics: string, args: Args) {
		const [event] = await read(ics);
		const server = fakeServer(ics);
		const result = await handlerOf(
			registerUpdateEvent,
			server.client
		)({
			calendarUrl: CALENDAR,
			uid: event?.uid,
			...args,
		});
		return { ics: String(server.writes()[0]), result };
	}

	it("keeps the TZID and VTIMEZONE when only the summary changes", async () => {
		const { ics } = await update(await stored(), { summary: "Renamed" });
		expect(ics).toContain("SUMMARY:Renamed");
		expect(ics).toContain("DTSTART;TZID=Europe/Berlin:20270301T090000");
		expect(ics.match(/BEGIN:VTIMEZONE/gu)).toHaveLength(1);
	});

	it("writes a new start as wall-clock time in the stored zone", async () => {
		const { ics, result } = await update(await stored(), {
			end: "2027-03-02T10:30:00+01:00",
			start: "2027-03-02T10:00:00+01:00",
		});
		expect(ics).toContain("DTSTART;TZID=Europe/Berlin:20270302T100000");
		expect(ics).toContain("DTEND;TZID=Europe/Berlin:20270302T103000");
		expect(result.content).toHaveLength(1);
	});

	it("moves an event stored in UTC to a zone and keeps its instants", async () => {
		const utc = await stored({
			end: "2027-03-01T08:30:00Z",
			start: "2027-03-01T08:00:00Z",
			timeZone: "UTC",
		});
		expect(utc).toContain("DTSTART:20270301T080000Z");
		const { ics } = await update(utc, { timeZone: "America/New_York" });
		expect(ics).toContain("DTSTART;TZID=America/New_York:20270301T030000");
		expect(ics).toContain("BEGIN:VTIMEZONE\r\nTZID:America/New_York");
		const listed = await starts(
			ics,
			"2027-03-01T00:00:00Z",
			"2027-03-16T00:00:00Z"
		);
		// New York changes on 14 March: 03:00 local stays, the instant moves.
		expect(listed).toEqual([
			"2027-03-01T08:00:00.000Z",
			"2027-03-08T08:00:00.000Z",
			"2027-03-15T07:00:00.000Z",
		]);
	});

	it("leaves an event stored in UTC as it is when no start is given", async () => {
		const utc = await stored({
			end: "2027-03-01T08:30:00Z",
			start: "2027-03-01T08:00:00Z",
			timeZone: "UTC",
		});
		const { ics, result } = await update(utc, { summary: "Renamed" });
		expect(ics).toContain("DTSTART:20270301T080000Z");
		expect(result.content).toHaveLength(1);
	});

	async function withExdate(ics: string, exdate: string): Promise<string> {
		const [master] = await read(ics);
		const server = fakeServer(ics);
		await server.client.updateEvent(CALENDAR, {
			...(master as Event),
			exdates: [new Date(exdate)],
		});
		return String(server.writes()[0]);
	}

	it("moves the EXDATEs with their slots when the zone changes", async () => {
		const utc = await withExdate(
			await stored({
				end: "2027-03-01T08:30:00Z",
				start: "2027-03-01T08:00:00Z",
				timeZone: "UTC",
			}),
			"2027-04-05T08:00:00Z"
		);
		const { ics } = await update(utc, { timeZone: "Europe/Berlin" });
		expect(ics).toContain("EXDATE:20270405T070000Z");
		const listed = await starts(
			ics,
			"2027-03-29T00:00:00Z",
			"2027-04-13T00:00:00Z"
		);
		expect(listed).toEqual([
			"2027-03-29T07:00:00.000Z",
			"2027-04-12T07:00:00.000Z",
		]);
	});

	it("refuses to change the zone of a series with a changed occurrence", async () => {
		const ics = (await stored()).replace(
			"END:VCALENDAR",
			[
				"BEGIN:VEVENT",
				"UID:moved",
				"DTSTAMP:20261201T000000Z",
				"RECURRENCE-ID;TZID=Europe/Berlin:20270405T090000",
				"DTSTART;TZID=Europe/Berlin:20270405T120000",
				"DTEND;TZID=Europe/Berlin:20270405T123000",
				"SUMMARY:Team sync",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n")
		);
		const [master] = await read(ics);
		const withOverride = ics.replaceAll("UID:moved", `UID:${master?.uid}`);
		const server = fakeServer(withOverride);
		await expect(
			handlerOf(
				registerUpdateEvent,
				server.client
			)({
				calendarUrl: CALENDAR,
				timeZone: "America/New_York",
				uid: master?.uid,
			})
		).rejects.toThrow("Nothing was saved");
		expect(server.writes()).toEqual([]);
	});
});
