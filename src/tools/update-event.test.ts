import { McpServer } from "@modelcontextprotocol/server";
import ICAL from "ical.js";
import type { Event } from "ts-caldav";
import { CalDAVClient } from "ts-caldav";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { singleAccount } from "../accounts.js";
import { registerUpdateEvent } from "./update-event.js";

type ToolHandler = (params: {
	uid: string;
	calendarUrl: string;
	summary?: string;
	start?: string;
	end?: string;
	wholeDay?: boolean;
	description?: string;
	location?: string;
	reminderBefore?: string;
	transparent?: boolean;
	organizer?: string;
	attendees?: string[];
	recurrenceRule?: {
		freq?: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
		interval?: number;
		count?: number;
		until?: string;
		byday?: string[];
		bymonthday?: number[];
		bymonth?: number[];
	};
}) => Promise<{ content: { type: string; text: string }[] }>;

const existingEvent: Event = {
	end: new Date("2026-04-03T11:00:00Z"),
	etag: '"abc123"',
	href: "/f/test-calendar/event-123.ics",
	start: new Date("2026-04-03T10:00:00Z"),
	summary: "Original summary",
	uid: "event-123",
};

function makeServer() {
	let toolHandler: ToolHandler | null = null;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	const originalRegisterTool = server.registerTool.bind(server);
	server.registerTool = vi.fn(
		(name: string, config: unknown, handler: ToolHandler) => {
			if (name === "update_event") {
				toolHandler = handler;
			}
			return originalRegisterTool(name, config, handler);
		}
	) as typeof server.registerTool;
	return { getHandler: () => toolHandler, server };
}

const UID_HREF = "/f/test-calendar/event-123.ics";

function multistatus(ics: string, href = UID_HREF): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	<d:response>
		<d:href>${href}</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"abc123"</d:getetag>
				<cal:calendar-data>${ics}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>
</d:multistatus>`;
}

// What a server answers a multiget of an href it has no object at.
function notFound(href: string): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
	<d:response>
		<d:href>${href}</d:href>
		<d:status>HTTP/1.1 404 Not Found</d:status>
	</d:response>
</d:multistatus>`;
}

// Runs update_event through ts-caldav's own reader and writer, with only the
// HTTP calls stubbed, and returns the one resource it writes and the texts
// of the result. `storedAt` is the resource's href; anywhere but the
// uid-derived one, a multiget of that href finds nothing and only a
// calendar-query of the calendar returns it.
async function updated(
	storedIcs: string,
	args: Omit<Parameters<ToolHandler>[0], "calendarUrl" | "uid">,
	storedAt = UID_HREF
): Promise<{ texts: string[]; written: string }> {
	const client = new CalDAVClient({
		auth: { password: "secret", type: "basic", username: "user" },
		baseUrl: "https://caldav.example.com",
	});
	vi.spyOn(client, "report").mockImplementation((_url, body) =>
		Promise.resolve(
			storedAt !== UID_HREF && body.includes("calendar-multiget")
				? notFound(UID_HREF)
				: multistatus(storedIcs, storedAt)
		)
	);
	vi.spyOn(client, "getCtag").mockResolvedValue("ctag");
	const put = vi
		.spyOn(client, "mkIcsPut")
		.mockResolvedValue({ data: "", headers: {}, status: 204 });

	const { server, getHandler } = makeServer();
	registerUpdateEvent(singleAccount(client), server);
	const handler = getHandler();
	if (!handler) {
		throw new Error("handler not registered");
	}
	const result = await handler({
		calendarUrl: "/f/test-calendar/",
		uid: "event-123",
		...args,
	});

	const [written, ...more] = put.mock.calls;
	if (written === undefined || more.length > 0) {
		throw new Error(`expected one write, got ${put.mock.calls.length}`);
	}
	if (written[0] !== `https://caldav.example.com${storedAt}`) {
		throw new Error(`expected a write to ${storedAt}, got ${written[0]}`);
	}
	return { texts: result.content.map(({ text }) => text), written: written[1] };
}

async function writtenBy(
	storedIcs: string,
	args: Omit<Parameters<ToolHandler>[0], "calendarUrl" | "uid">,
	storedAt = UID_HREF
): Promise<string> {
	return (await updated(storedIcs, args, storedAt)).written;
}

describe("registerUpdateEvent", () => {
	it("updates only the provided fields", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingEvent]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: existingEvent.href,
				newCtag: "",
				uid: "event-123",
			}),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		const result = await handler({
			calendarUrl: "/f/test-calendar/",
			summary: "Updated summary",
			uid: "event-123",
		});

		expect(result.content[0].text).toBe("event-123");
		expect(mockClient.getEventsByHref).toHaveBeenCalledWith(
			"/f/test-calendar/",
			["/f/test-calendar/event-123.ics"]
		);
		expect(mockClient.updateEvent).toHaveBeenCalledWith(
			"/f/test-calendar/",
			expect.objectContaining({
				end: existingEvent.end,
				etag: '"abc123"',
				start: existingEvent.start,
				summary: "Updated summary",
				uid: "event-123",
			})
		);
	});

	it("throws when event is not found", async () => {
		const mockClient = {
			getEvents: vi.fn().mockResolvedValue([]),
			getEventsByHref: vi.fn().mockResolvedValue([]),
			updateEvent: vi.fn(),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await expect(
			handler({ calendarUrl: "/f/test-calendar/", uid: "missing" })
		).rejects.toThrow("Event not found: missing");

		expect(mockClient.updateEvent).not.toHaveBeenCalled();
	});

	it("appends trailing slash to calendarUrl when building href", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingEvent]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: existingEvent.href,
				newCtag: "",
				uid: "event-123",
			}),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({ calendarUrl: "/f/test-calendar", uid: "event-123" });

		expect(mockClient.getEventsByHref).toHaveBeenCalledWith(
			"/f/test-calendar",
			["/f/test-calendar/event-123.ics"]
		);
	});

	it("converts recurrenceRule.until from ISO string to Date", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingEvent]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: existingEvent.href,
				newCtag: "",
				uid: "event-123",
			}),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		const untilIso = "2026-05-15T10:00:00.000Z";
		await handler({
			calendarUrl: "/f/test-calendar/",
			recurrenceRule: { freq: "DAILY", until: untilIso },
			uid: "event-123",
		});

		const passed = mockClient.updateEvent.mock.calls[0]?.[1];
		expect(passed?.recurrenceRule?.until).toBeInstanceOf(Date);
		expect(passed?.recurrenceRule?.until?.toISOString()).toBe(untilIso);
		expect(passed?.recurrenceRule?.freq).toBe("DAILY");
	});

	it("turns a timed event into a whole-day event on the same day", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingEvent]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: existingEvent.href,
				newCtag: "",
				uid: "event-123",
			}),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({
			calendarUrl: "/f/test-calendar/",
			uid: "event-123",
			wholeDay: true,
		});

		// The writer stores the toISOString() day of start and end, and treats
		// end as the last day of the event. Both must be 2026-04-03, or the
		// event ends up with DTEND <= DTSTART.
		const passed = mockClient.updateEvent.mock.calls[0]?.[1];
		expect(passed?.start.toISOString().slice(0, 10)).toBe("2026-04-03");
		expect(passed?.end.toISOString().slice(0, 10)).toBe("2026-04-03");
	});

	it("updates wholeDay flag when provided", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingEvent]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: existingEvent.href,
				newCtag: "",
				uid: "event-123",
			}),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({
			calendarUrl: "/f/test-calendar/",
			uid: "event-123",
			wholeDay: true,
		});

		const passed = mockClient.updateEvent.mock.calls[0]?.[1];
		expect(passed?.wholeDay).toBe(true);
	});
	it("preserves the calendar date when updating a whole-day event with a positive UTC offset", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingEvent]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: existingEvent.href,
				newCtag: "",
				uid: "event-123",
			}),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({
			calendarUrl: "/f/test-calendar/",
			end: "2026-09-30T00:00:00+09:00",
			recurrenceRule: { freq: "YEARLY", until: "2030-09-30T00:00:00+09:00" },
			start: "2026-09-30T00:00:00+09:00",
			uid: "event-123",
			wholeDay: true,
		});

		const passed = mockClient.updateEvent.mock.calls[0]?.[1];
		expect(passed?.start.toISOString()).toBe("2026-09-30T00:00:00.000Z");
		expect(passed?.end.toISOString()).toBe("2026-09-30T00:00:00.000Z");
		expect(passed?.recurrenceRule?.until?.toISOString()).toBe(
			"2030-09-30T00:00:00.000Z"
		);
	});

	it("keeps treating start/end as whole-day when wholeDay isn't passed but the existing event is whole-day", async () => {
		const existingWholeDayEvent: Event = {
			...existingEvent,
			wholeDay: true,
		};
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingWholeDayEvent]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: existingEvent.href,
				newCtag: "",
				uid: "event-123",
			}),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({
			calendarUrl: "/f/test-calendar/",
			end: "2026-09-30T00:00:00+09:00",
			start: "2026-09-30T00:00:00+09:00",
			uid: "event-123",
		});

		const passed = mockClient.updateEvent.mock.calls[0]?.[1];
		expect(passed?.start.toISOString()).toBe("2026-09-30T00:00:00.000Z");
		expect(passed?.end.toISOString()).toBe("2026-09-30T00:00:00.000Z");
	});
});

describe("registerUpdateEvent whole-day handling", () => {
	// A VALUE=DATE reaches us as local midnight; pin a zone east of UTC so
	// that local midnight is the previous day in UTC. Pinned here rather than
	// relying on the global TZ in vitest.config.ts, so these tests keep
	// exercising the shift even if that default changes.
	beforeEach(() => {
		vi.stubEnv("TZ", "Europe/Berlin");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	// Built per test so the fixture is read in the stubbed zone.
	const wholeDayEvent = (): Event => ({
		end: new Date(2026, 7, 23),
		etag: '"trip"',
		href: "/f/test-calendar/trip-1.ics",
		start: new Date(2026, 7, 18),
		summary: "Trip",
		uid: "trip-1",
		wholeDay: true,
	});

	async function run(event: Event, args: Parameters<ToolHandler>[0]) {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([event]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new"',
				href: event.href,
				newCtag: "",
				uid: event.uid,
			}),
		};
		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}
		await handler(args);
		return mockClient;
	}

	// Serialize the way ts-caldav does: VALUE=DATE from toISOString(), and
	// DTEND = inclusive end + 1 day.
	const asDate = (d: Date) => d.toISOString().slice(0, 10);
	const asExclusiveEnd = (d: Date) =>
		asDate(new Date(d.getTime() + 24 * 60 * 60 * 1000));

	it("writes back the stored DTSTART and DTEND when only the location changes", async () => {
		const client = await run(wholeDayEvent(), {
			calendarUrl: "/f/test-calendar/",
			location: "Somewhere else",
			uid: "trip-1",
		});

		const [, payload] = client.updateEvent.mock.calls[0];
		expect(payload.location).toBe("Somewhere else");
		expect(asDate(payload.start)).toBe("2026-08-18");
		expect(asExclusiveEnd(payload.end)).toBe("2026-08-23");
	});

	it("keeps RRULE UNTIL, EXDATE, RDATE and RECURRENCE-ID on their days when only the location changes", async () => {
		const yearly: Event = {
			...wholeDayEvent(),
			end: new Date(2026, 9, 1),
			exdates: [new Date(2027, 8, 30)],
			rdates: [new Date(2027, 9, 2)],
			recurrenceId: new Date(2028, 8, 30),
			recurrenceRule: { freq: "YEARLY", until: new Date(2030, 8, 30) },
			start: new Date(2026, 8, 30),
		};
		const client = await run(yearly, {
			calendarUrl: "/f/test-calendar/",
			location: "Somewhere else",
			uid: "trip-1",
		});

		const [, payload] = client.updateEvent.mock.calls[0];
		expect(asDate(payload.start)).toBe("2026-09-30");
		expect(asExclusiveEnd(payload.end)).toBe("2026-10-01");
		expect(payload.recurrenceRule.freq).toBe("YEARLY");
		expect(asDate(payload.recurrenceRule.until)).toBe("2030-09-30");
		expect(payload.exdates.map(asDate)).toEqual(["2027-09-30"]);
		expect(payload.rdates.map(asDate)).toEqual(["2027-10-02"]);
		expect(asDate(payload.recurrenceId)).toBe("2028-09-30");
	});

	it("keeps a zero-length whole-day event (DTEND equal to DTSTART) a valid range", async () => {
		const zeroLength: Event = {
			...wholeDayEvent(),
			end: new Date(2026, 7, 18),
		};
		const client = await run(zeroLength, {
			calendarUrl: "/f/test-calendar/",
			location: "Somewhere else",
			uid: "trip-1",
		});

		const [, payload] = client.updateEvent.mock.calls[0];
		expect(asDate(payload.start)).toBe("2026-08-18");
		expect(asDate(payload.end)).toBe("2026-08-18");
	});

	it("turns a timed event into a whole-day event on its local day", async () => {
		// 00:30 to 01:30 in Berlin, still the 17th in UTC.
		const lateNight: Event = {
			...wholeDayEvent(),
			end: new Date("2026-08-18T01:30:00+02:00"),
			start: new Date("2026-08-18T00:30:00+02:00"),
			wholeDay: false,
		};
		const client = await run(lateNight, {
			calendarUrl: "/f/test-calendar/",
			uid: "trip-1",
			wholeDay: true,
		});

		const [, payload] = client.updateEvent.mock.calls[0];
		expect(payload.wholeDay).toBe(true);
		expect(asDate(payload.start)).toBe("2026-08-18");
		expect(asExclusiveEnd(payload.end)).toBe("2026-08-19");
	});

	it("keeps a timed event that ends at midnight on one day when it becomes whole-day", async () => {
		const toMidnight: Event = {
			...wholeDayEvent(),
			end: new Date("2026-08-19T00:00:00+02:00"),
			start: new Date("2026-08-18T23:00:00+02:00"),
			wholeDay: false,
		};
		const client = await run(toMidnight, {
			calendarUrl: "/f/test-calendar/",
			uid: "trip-1",
			wholeDay: true,
		});

		const [, payload] = client.updateEvent.mock.calls[0];
		expect(asDate(payload.start)).toBe("2026-08-18");
		expect(asExclusiveEnd(payload.end)).toBe("2026-08-19");
	});

	it("converts an explicitly given date to its calendar day", async () => {
		const client = await run(wholeDayEvent(), {
			calendarUrl: "/f/test-calendar/",
			start: "2026-09-01T00:00:00+02:00",
			uid: "trip-1",
		});

		const [, payload] = client.updateEvent.mock.calls[0];
		expect(payload.start).toEqual(new Date("2026-09-01T00:00:00.000Z"));
		expect(payload.end).toEqual(new Date(Date.UTC(2026, 7, 22)));
	});

	it("does not touch the dates of a timed event", async () => {
		const timed: Event = { ...wholeDayEvent(), wholeDay: false };
		const client = await run(timed, {
			calendarUrl: "/f/test-calendar/",
			location: "Somewhere else",
			uid: "trip-1",
		});

		expect(client.updateEvent).toHaveBeenCalledWith(
			"/f/test-calendar/",
			expect.objectContaining({ end: timed.end, start: timed.start })
		);
	});

	it("sets reminder and keeps other custom fields when marking the event free", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([
				{
					...existingEvent,
					customFields: { transp: "OPAQUE", "x-foo": "bar" },
				},
			]),
			updateEvent: vi.fn().mockResolvedValue({ uid: "event-123" }),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({
			calendarUrl: "/f/test-calendar/",
			reminderBefore: "P3D",
			transparent: true,
			uid: "event-123",
		});

		const passed = mockClient.updateEvent.mock.calls[0]?.[1];
		expect(passed?.alarms).toEqual([
			{
				action: "DISPLAY",
				description: "Original summary",
				trigger: "-P3D",
			},
		]);
		expect(passed?.customFields).toEqual({
			transp: "TRANSPARENT",
			"x-foo": "bar",
		});
	});

	it("leaves existing alarms and custom fields as they are when not provided", async () => {
		const withExtras = {
			...existingEvent,
			alarms: [{ action: "DISPLAY" as const, trigger: "-PT15M" }],
			customFields: { transp: "TRANSPARENT" },
		};
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([withExtras]),
			updateEvent: vi.fn().mockResolvedValue({ uid: "event-123" }),
		};

		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await handler({
			calendarUrl: "/f/test-calendar/",
			summary: "Renamed",
			uid: "event-123",
		});

		const passed = mockClient.updateEvent.mock.calls[0]?.[1];
		expect(passed?.alarms).toEqual([
			{ action: "DISPLAY", description: "Renamed", trigger: "-PT15M" },
		]);
		expect(passed?.customFields).toEqual(withExtras.customFields);
	});

	async function updateWith(
		existing: Partial<Event>,
		args: Record<string, unknown>
	) {
		const mockClient = {
			getEventsByHref: vi
				.fn()
				.mockResolvedValue([{ ...existingEvent, ...existing }]),
			updateEvent: vi.fn().mockResolvedValue({ uid: "event-123" }),
		};
		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}
		await handler({
			calendarUrl: "/f/test-calendar/",
			uid: "event-123",
			...args,
		} as Parameters<typeof handler>[0]);
		return mockClient.updateEvent.mock.calls[0]?.[1];
	}

	const emailAlarm = { action: "EMAIL" as const, trigger: "-P1D" };

	it("keeps email alarms when it replaces the display reminder", async () => {
		const passed = await updateWith(
			{
				alarms: [
					emailAlarm,
					{ action: "DISPLAY", description: "x", trigger: "-PT10M" },
				],
			},
			{ reminderBefore: "PT1H" }
		);

		expect(passed?.alarms).toEqual([
			emailAlarm,
			{
				action: "DISPLAY",
				description: "Original summary",
				trigger: "-PT1H",
			},
		]);
	});

	it("removes the display reminder when reminderBefore is null", async () => {
		const passed = await updateWith(
			{
				alarms: [
					emailAlarm,
					{ action: "DISPLAY", description: "x", trigger: "-PT10M" },
				],
			},
			{ reminderBefore: null }
		);

		expect(passed?.alarms).toEqual([emailAlarm]);
	});

	it("clears the free/busy status when transparent is null", async () => {
		const passed = await updateWith(
			{ customFields: { transp: "TRANSPARENT", "x-foo": "bar" } },
			{ transparent: null }
		);

		expect(passed?.customFields).toEqual({ "x-foo": "bar" });
	});
});

describe("registerUpdateEvent organizer and attendees", () => {
	const scheduled: Event = {
		...existingEvent,
		customFields: {
			attendee: ["mailto:a@example.com", "mailto:b@example.com"],
			organizer: "mailto:o@example.com",
			"x-custom": "keep me",
		},
	};

	async function update(
		stored: Event,
		changes: { organizer?: string; attendees?: string[]; summary?: string }
	) {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([stored]),
			updateEvent: vi.fn().mockResolvedValue({
				etag: '"new-etag"',
				href: stored.href,
				newCtag: "",
				uid: stored.uid,
			}),
		};
		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}
		await handler({
			calendarUrl: "/f/test-calendar/",
			uid: stored.uid,
			...changes,
		});
		return mockClient.updateEvent.mock.calls[0]?.[1] as Event;
	}

	it("keeps the stored custom fields when neither is passed", async () => {
		const payload = await update(scheduled, { summary: "Renamed" });
		expect(payload.customFields).toEqual(scheduled.customFields);
	});

	it("changes only the organizer and keeps the attendees", async () => {
		const payload = await update(scheduled, { organizer: "new@example.com" });
		expect(payload.customFields).toEqual({
			attendee: ["mailto:a@example.com", "mailto:b@example.com"],
			organizer: "mailto:new@example.com",
			"x-custom": "keep me",
		});
	});

	it("replaces the attendee list and keeps the organizer", async () => {
		const payload = await update(scheduled, {
			attendees: ["a@example.com", "c@example.com"],
		});
		expect(payload.customFields).toEqual({
			attendee: ["mailto:a@example.com", "mailto:c@example.com"],
			organizer: "mailto:o@example.com",
			"x-custom": "keep me",
		});
	});

	it("keeps a single stored attendee (a plain string) when only the organizer changes", async () => {
		const payload = await update(
			{
				...existingEvent,
				customFields: {
					attendee: "mailto:a@example.com",
					organizer: "mailto:o@example.com",
				},
			},
			{ organizer: "new@example.com" }
		);
		expect(payload.customFields).toEqual({
			attendee: ["mailto:a@example.com"],
			organizer: "mailto:new@example.com",
		});
	});

	it("removes all attendees with an empty list", async () => {
		const payload = await update(scheduled, { attendees: [] });
		expect(payload.customFields).toEqual({
			organizer: "mailto:o@example.com",
			"x-custom": "keep me",
		});
	});

	it("removes organizer and attendees together", async () => {
		const payload = await update(scheduled, { attendees: [], organizer: "" });
		expect(payload.customFields).toEqual({ "x-custom": "keep me" });
	});

	it("refuses to remove the organizer while attendees remain", async () => {
		await expect(update(scheduled, { organizer: "" })).rejects.toThrow(
			"attendees need an organizer"
		);
	});

	it("refuses to add attendees to an event without an organizer", async () => {
		await expect(
			update(existingEvent, { attendees: ["a@example.com"] })
		).rejects.toThrow("attendees need an organizer");
	});
});

// The alarms go through the same round trip as against a server.
describe("registerUpdateEvent alarm round trip", () => {
	function eventIcs(alarms: string): string {
		return [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Example Corp//Calendar//EN",
			"BEGIN:VEVENT",
			"UID:event-123",
			"DTSTAMP:20261120T100000Z",
			"DTSTART:20261127T090000Z",
			"DTEND:20261127T100000Z",
			"SUMMARY:Original summary",
			alarms,
			"END:VEVENT",
			"END:VCALENDAR",
		].join("\r\n");
	}

	function updateSummaryOf(storedIcs: string): Promise<string> {
		return writtenBy(storedIcs, { summary: "Updated summary" });
	}

	it("keeps an alarm with an absolute trigger time", async () => {
		const written = await updateSummaryOf(
			eventIcs(
				[
					"BEGIN:VALARM",
					"ACTION:DISPLAY",
					"DESCRIPTION:Reminder",
					"TRIGGER;VALUE=DATE-TIME:20261127T080000Z",
					"END:VALARM",
				].join("\r\n")
			)
		);

		expect(written).toContain("SUMMARY:Updated summary");
		expect(written).toContain("TRIGGER;VALUE=DATE-TIME:20261127T080000Z");
	});

	it("keeps relative alarms unchanged", async () => {
		const written = await updateSummaryOf(
			eventIcs(
				[
					"BEGIN:VALARM",
					"ACTION:DISPLAY",
					"DESCRIPTION:Reminder",
					"TRIGGER:-PT15M",
					"END:VALARM",
					"BEGIN:VALARM",
					"ACTION:AUDIO",
					"TRIGGER:P1D",
					"END:VALARM",
				].join("\r\n")
			)
		);

		expect(written).toContain("TRIGGER:-PT15M");
		expect(written).toContain("TRIGGER:P1D");
	});
});

// A recurring series stored with overrides (VEVENTs with a RECURRENCE-ID) in
// the same resource, in either order (issue #229).
describe("registerUpdateEvent on a series with overrides", () => {
	const master = [
		"BEGIN:VEVENT",
		"UID:event-123",
		"DTSTAMP:20261120T100000Z",
		"DTSTART:20261201T090000Z",
		"DTEND:20261201T100000Z",
		"RRULE:FREQ=WEEKLY;COUNT=5",
		"SUMMARY:Weekly sync",
		"LOCATION:Room 1",
		"END:VEVENT",
	];
	// Moved to 11:00, otherwise as the series.
	const inherited = [
		"BEGIN:VEVENT",
		"UID:event-123",
		"DTSTAMP:20261120T100000Z",
		"RECURRENCE-ID:20261208T090000Z",
		"DTSTART:20261208T110000Z",
		"DTEND:20261208T120000Z",
		"SUMMARY:Weekly sync",
		"LOCATION:Room 1",
		"END:VEVENT",
	];
	// Renamed on purpose.
	const own = [
		"BEGIN:VEVENT",
		"UID:event-123",
		"DTSTAMP:20261120T100000Z",
		"RECURRENCE-ID:20261215T090000Z",
		"DTSTART:20261215T090000Z",
		"DTEND:20261215T100000Z",
		"SUMMARY:Planning instead",
		"LOCATION:Room 1",
		"END:VEVENT",
	];

	function resource(...vevents: string[][]): string {
		return [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Example Corp//Calendar//EN",
			...vevents.flat(),
			"END:VCALENDAR",
		].join("\r\n");
	}

	// The written VEVENTs by RECURRENCE-ID ("master" for the one without).
	async function componentsAfter(
		storedIcs: string,
		args: Omit<Parameters<ToolHandler>[0], "calendarUrl" | "uid">,
		storedAt?: string
	): Promise<Record<string, ICAL.Component>> {
		const written = await writtenBy(storedIcs, args, storedAt);
		const vcalendar = new ICAL.Component(ICAL.parse(written));
		return Object.fromEntries(
			vcalendar
				.getAllSubcomponents("vevent")
				.map((vevent) => [
					vevent.getFirstPropertyValue("recurrence-id")?.toString() ?? "master",
					vevent,
				])
		);
	}

	const text = (vevent: ICAL.Component | undefined, name: string) =>
		vevent?.getFirstPropertyValue(name)?.toString();

	it.each([
		["the override first", resource(inherited, own, master)],
		["the master first", resource(master, inherited, own)],
	])(
		"renames the series with %s, and the overrides that showed its name",
		async (_order, stored) => {
			const vevents = await componentsAfter(stored, { summary: "Team sync" });

			expect(text(vevents.master, "summary")).toBe("Team sync");
			expect(text(vevents["2026-12-08T09:00:00Z"], "summary")).toBe(
				"Team sync"
			);
			expect(text(vevents["2026-12-15T09:00:00Z"], "summary")).toBe(
				"Planning instead"
			);
		}
	);

	it("updates a series stored under a filename other than its uid, keeping its overrides", async () => {
		const vevents = await componentsAfter(
			resource(inherited, own, master),
			{ summary: "Team sync" },
			"/f/test-calendar/weekly-sync.ics"
		);

		expect(text(vevents.master, "summary")).toBe("Team sync");
		expect(text(vevents["2026-12-08T09:00:00Z"], "summary")).toBe("Team sync");
		expect(text(vevents["2026-12-15T09:00:00Z"], "summary")).toBe(
			"Planning instead"
		);
	});

	it("copies other changed fields onto overrides that had the series' value", async () => {
		const vevents = await componentsAfter(resource(own, master), {
			location: "Room 2",
			reminderBefore: "PT15M",
			transparent: true,
		});

		for (const vevent of [vevents.master, vevents["2026-12-15T09:00:00Z"]]) {
			expect(text(vevent, "location")).toBe("Room 2");
			expect(text(vevent, "transp")).toBe("TRANSPARENT");
			expect(
				vevent
					?.getAllSubcomponents("valarm")
					.map((valarm) => text(valarm, "trigger"))
			).toEqual(["-PT15M"]);
		}
		expect(text(vevents["2026-12-15T09:00:00Z"], "summary")).toBe(
			"Planning instead"
		);
	});

	it("edits the series' rule and its overrides in the one resource it writes", async () => {
		const vevents = await componentsAfter(resource(inherited, master), {
			recurrenceRule: { interval: 2 },
			summary: "Team sync",
		});

		expect(
			String(vevents.master?.getFirstPropertyValue("rrule")).split(";").sort()
		).toEqual(["COUNT=5", "FREQ=WEEKLY", "INTERVAL=2"]);
		expect(text(vevents.master, "summary")).toBe("Team sync");
		expect(text(vevents["2026-12-08T09:00:00Z"], "summary")).toBe("Team sync");
	});

	it("moves the series but never an override's times or RECURRENCE-ID", async () => {
		const vevents = await componentsAfter(resource(inherited, master), {
			end: "2026-12-01T09:00:00Z",
			recurrenceRule: { count: 3, freq: "WEEKLY" },
			start: "2026-12-01T08:00:00Z",
			summary: "Team sync",
		});

		expect(text(vevents.master, "dtstart")).toBe("2026-12-01T08:00:00Z");
		const override = vevents["2026-12-08T09:00:00Z"];
		expect(text(override, "dtstart")).toBe("2026-12-08T11:00:00Z");
		expect(text(override, "dtend")).toBe("2026-12-08T12:00:00Z");
		expect(override?.hasProperty("rrule")).toBe(false);
		expect(text(override, "summary")).toBe("Team sync");
	});

	it("keeps a series' RRULE whose UNTIL is in extended form", async () => {
		const extended = master.map((line) =>
			line.startsWith("RRULE:")
				? "RRULE:FREQ=WEEKLY;UNTIL=2026-12-31T23:59:59Z"
				: line
		);
		const vevents = await componentsAfter(resource(inherited, extended), {
			summary: "Team sync",
		});

		expect(text(vevents.master, "rrule")).toBe(
			"FREQ=WEEKLY;UNTIL=20261231T235959Z"
		);
		expect(text(vevents["2026-12-08T09:00:00Z"], "summary")).toBe("Team sync");
	});

	it("updates a resource that holds only overrides as before", async () => {
		const vevents = await componentsAfter(resource(inherited, own), {
			summary: "Team sync",
		});

		expect(text(vevents["2026-12-08T09:00:00Z"], "summary")).toBe("Team sync");
		expect(text(vevents["2026-12-15T09:00:00Z"], "summary")).toBe(
			"Planning instead"
		);
	});

	// Issue #314: the series' attendee list replaces every override's.
	describe("attendees", () => {
		const series = [
			"BEGIN:VEVENT",
			"UID:event-123",
			"DTSTAMP:20261120T100000Z",
			"DTSTART:20261203T090000Z",
			"DTEND:20261203T100000Z",
			"RRULE:FREQ=WEEKLY",
			"SUMMARY:Weekly sync",
			"ORGANIZER:mailto:alice@example.com",
			"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.com",
			"END:VEVENT",
		];
		// Moved by an hour, with its own guest and no organizer.
		const ownGuests = [
			"BEGIN:VEVENT",
			"UID:event-123",
			"DTSTAMP:20261120T100000Z",
			"RECURRENCE-ID:20261210T090000Z",
			"DTSTART:20261210T100000Z",
			"DTEND:20261210T110000Z",
			"SUMMARY:Weekly sync",
			"ATTENDEE:mailto:bob@example.com",
			"END:VEVENT",
		];
		// Moved, with the series' guests.
		const seriesGuests = [
			"BEGIN:VEVENT",
			"UID:event-123",
			"DTSTAMP:20261120T100000Z",
			"RECURRENCE-ID:20261217T090000Z",
			"DTSTART:20261217T110000Z",
			"DTEND:20261217T120000Z",
			"SUMMARY:Weekly sync",
			"ORGANIZER:mailto:alice@example.com",
			"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.com",
			"END:VEVENT",
		];

		const components = (written: string) =>
			new ICAL.Component(ICAL.parse(written)).getAllSubcomponents("vevent");
		const attendeesOf = (vevent: ICAL.Component) =>
			vevent
				.getAllProperties("attendee")
				.map((prop) => String(prop.getFirstValue()));

		it("removes every attendee from every occurrence and says who left an occurrence's own list", async () => {
			const { texts, written } = await updated(
				resource(ownGuests, series, seriesGuests),
				{ attendees: [] }
			);

			for (const vevent of components(written)) {
				expect(vevent.hasProperty("attendee")).toBe(false);
			}
			expect(texts).toEqual([
				"event-123",
				"These occurrences had their own attendees and now have the series' list:\n2026-12-10T10:00:00.000Z: removed bob@example.com",
			]);
		});

		it("sets the new list on every occurrence, keeping a remaining attendee's parameters", async () => {
			const { texts, written } = await updated(
				resource(series, ownGuests, seriesGuests),
				{ attendees: ["alice@example.com", "carol@example.com"] }
			);

			const vevents = components(written);
			for (const vevent of vevents) {
				expect(attendeesOf(vevent).sort()).toEqual([
					"mailto:alice@example.com",
					"mailto:carol@example.com",
				]);
				expect(text(vevent, "organizer")).toBe("mailto:alice@example.com");
			}
			const stored = vevents.find((v) => !v.hasProperty("recurrence-id"));
			const alice = stored
				?.getAllProperties("attendee")
				.find((prop) => prop.getFirstValue() === "mailto:alice@example.com");
			expect(alice?.getParameter("partstat")).toBe("ACCEPTED");
			const moved = vevents.find(
				(v) => text(v, "recurrence-id") === "2026-12-10T09:00:00Z"
			);
			expect(text(moved, "dtstart")).toBe("2026-12-10T10:00:00Z");
			expect(texts[1]).toBe(
				"These occurrences had their own attendees and now have the series' list:\n2026-12-10T10:00:00.000Z: removed bob@example.com; added alice@example.com, carol@example.com"
			);
			expect(texts).toHaveLength(2);
		});

		it("returns the uid alone when only overrides with the series' list change", async () => {
			const { texts, written } = await updated(resource(series, seriesGuests), {
				attendees: [],
			});

			for (const vevent of components(written)) {
				expect(vevent.hasProperty("attendee")).toBe(false);
			}
			expect(texts).toEqual(["event-123"]);
		});

		it("leaves an occurrence's own attendees as stored when the call has no attendees", async () => {
			const { texts, written } = await updated(resource(series, ownGuests), {
				summary: "Team sync",
			});

			const moved = components(written).find((v) =>
				v.hasProperty("recurrence-id")
			);
			expect(attendeesOf(moved as ICAL.Component)).toEqual([
				"mailto:bob@example.com",
			]);
			expect(texts).toEqual(["event-123"]);
		});
	});
});

// Issue #325: a rule without `freq` changes the parts of the stored rule it
// names, instead of writing an RRULE without a frequency.
describe("registerUpdateEvent recurrenceRule without freq", () => {
	beforeEach(() => {
		vi.stubEnv("TZ", "Europe/Berlin");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function stored(...lines: string[]): string {
		return [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Example Corp//Calendar//EN",
			"BEGIN:VEVENT",
			"UID:event-123",
			"DTSTAMP:20261120T100000Z",
			...lines,
			"SUMMARY:Weekly sync",
			"END:VEVENT",
			"END:VCALENDAR",
		].join("\r\n");
	}
	const timed = ["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z"];
	const wholeDay = ["DTSTART;VALUE=DATE:20261207", "DTEND;VALUE=DATE:20261208"];

	async function rruleAfter(
		storedIcs: string,
		recurrenceRule: NonNullable<Parameters<ToolHandler>[0]["recurrenceRule"]>
	): Promise<string[]> {
		const written = await writtenBy(storedIcs, { recurrenceRule });
		const vevent = new ICAL.Component(ICAL.parse(written)).getFirstSubcomponent(
			"vevent"
		);
		return parts(String(vevent?.getFirstPropertyValue("rrule")));
	}
	// ical.js orders an RRULE's parts as it likes; compare them as a set.
	const parts = (rrule: string) => rrule.split(";").sort();

	it("keeps the stored frequency, days and count", async () => {
		const rrule = await rruleAfter(
			stored(...timed, "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"),
			{ interval: 2 }
		);

		expect(rrule).toEqual(parts("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=10"));
	});

	it("keeps a stored UNTIL", async () => {
		const rrule = await rruleAfter(
			stored(...timed, "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270201T090000Z"),
			{ interval: 2 }
		);

		expect(rrule).toEqual(
			parts("FREQ=WEEKLY;INTERVAL=2;UNTIL=20270201T090000Z;BYDAY=MO")
		);
	});

	it("keeps a whole-day series' UNTIL on its day", async () => {
		const rrule = await rruleAfter(
			stored(...wholeDay, "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270201"),
			{ interval: 2 }
		);

		expect(rrule).toEqual(
			parts("FREQ=WEEKLY;INTERVAL=2;UNTIL=20270201;BYDAY=MO")
		);
	});

	it("replaces a stored UNTIL with a passed count", async () => {
		const rrule = await rruleAfter(
			stored(...timed, "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270201T090000Z"),
			{ count: 4 }
		);

		expect(rrule).toEqual(parts("FREQ=WEEKLY;COUNT=4;BYDAY=MO"));
	});

	it("replaces a stored count with a passed until", async () => {
		const rrule = await rruleAfter(
			stored(...timed, "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"),
			{ until: "2027-02-01T09:00:00Z" }
		);

		expect(rrule).toEqual(parts("FREQ=WEEKLY;UNTIL=20270201T090000Z;BYDAY=MO"));
	});

	// Issue #332: parts ts-caldav does not read are kept too.
	it("keeps a stored BYSETPOS", async () => {
		const rrule = await rruleAfter(
			stored(
				...timed,
				"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=6"
			),
			{ interval: 2 }
		);

		expect(rrule).toEqual(
			parts("FREQ=MONTHLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=6")
		);
	});

	it.each([
		"FREQ=DAILY;BYHOUR=9,17;BYMINUTE=30;COUNT=6",
		"FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO;WKST=SU;COUNT=6",
		"FREQ=YEARLY;BYYEARDAY=1,100;COUNT=6",
	])("keeps the other parts of %s", async (rule) => {
		const rrule = await rruleAfter(stored(...timed, `RRULE:${rule}`), {
			interval: 2,
		});

		expect(rrule).toEqual(parts(`${rule};INTERVAL=2`));
	});

	it("changes an hourly series instead of refusing it", async () => {
		const rrule = await rruleAfter(
			stored(...timed, "RRULE:FREQ=HOURLY;COUNT=10"),
			{ interval: 3 }
		);

		expect(rrule).toEqual(parts("FREQ=HOURLY;INTERVAL=3;COUNT=10"));
	});

	it("replaces a stored UNTIL with a passed count, keeping BYSETPOS", async () => {
		const rrule = await rruleAfter(
			stored(
				...wholeDay,
				"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;UNTIL=20270630"
			),
			{ count: 3 }
		);

		expect(rrule).toEqual(
			parts("FREQ=MONTHLY;COUNT=3;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1")
		);
	});

	it("sets a whole-day series' UNTIL on the passed day, keeping BYSETPOS", async () => {
		const rrule = await rruleAfter(
			stored(
				...wholeDay,
				"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=6"
			),
			{ until: "2027-06-30T00:00:00+02:00" }
		);

		expect(rrule).toEqual(
			parts("FREQ=MONTHLY;UNTIL=20270630;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1")
		);
	});

	it.each([
		["renaming a whole-day series", wholeDay, { summary: "Renamed" }],
		[
			"moving a whole-day series",
			wholeDay,
			{ end: "2026-12-09", start: "2026-12-09" },
		],
		["renaming a timed series", timed, { summary: "Renamed" }],
		[
			"moving a timed series",
			timed,
			{ end: "2026-12-09T10:00:00Z", start: "2026-12-09T09:00:00Z" },
		],
	])("leaves the RRULE as stored when %s", async (_case, dates, args) => {
		const rule = "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;UNTIL=20270630";
		const written = await writtenBy(
			stored(
				...dates,
				`RRULE:${dates === wholeDay ? rule : `${rule}T090000Z`}`
			),
			args
		);

		expect(written).toContain(
			`RRULE:${dates === wholeDay ? rule : `${rule}T090000Z`}\r\n`
		);
	});

	it("leaves an hourly series' RRULE as stored when renaming it", async () => {
		const written = await writtenBy(
			stored(...timed, "RRULE:FREQ=HOURLY;COUNT=10"),
			{ summary: "Renamed" }
		);

		expect(written).toContain("RRULE:FREQ=HOURLY;COUNT=10\r\n");
		expect(written).toContain("SUMMARY:Renamed");
	});

	it("replaces the whole stored rule when freq is passed", async () => {
		const rrule = await rruleAfter(
			stored(...timed, "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"),
			{ freq: "WEEKLY", interval: 2 }
		);

		expect(rrule).toEqual(parts("FREQ=WEEKLY;INTERVAL=2"));
	});

	it("refuses a rule without freq on an event that does not repeat, writing nothing", async () => {
		const mockClient = {
			getEventsByHref: vi.fn().mockResolvedValue([existingEvent]),
			updateEvent: vi.fn(),
		};
		const { server, getHandler } = makeServer();
		registerUpdateEvent(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		const handler = getHandler();
		if (!handler) {
			throw new Error("handler not registered");
		}

		await expect(
			handler({
				calendarUrl: "/f/test-calendar/",
				recurrenceRule: { interval: 2 },
				summary: "Renamed",
				uid: "event-123",
			})
		).rejects.toThrow(
			"This event does not repeat, so recurrenceRule needs freq (DAILY, WEEKLY, MONTHLY, YEARLY). Nothing was changed."
		);
		expect(mockClient.updateEvent).not.toHaveBeenCalled();
	});
});
