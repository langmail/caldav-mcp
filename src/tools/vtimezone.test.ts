import ICAL from "ical.js";
import { CalDAVClient } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { formatterFor, wallClockMs } from "./time-zone.js";
import {
	addMissingVtimezones,
	buildVtimezone,
	writeVtimezones,
} from "./vtimezone.js";

const HOUR = 60 * 60 * 1000;

describe("buildVtimezone", () => {
	it.each([
		"Europe/Berlin",
		"America/New_York",
		"Australia/Sydney",
		"Europe/London",
		"Asia/Tokyo",
		"Asia/Kolkata",
	])("gives ical.js the instants Intl gives for %s", (tzid) => {
		const vtimezone = buildVtimezone(tzid, 2027);
		if (!vtimezone) {
			throw new Error("no VTIMEZONE");
		}
		const zone = new ICAL.Timezone(vtimezone);
		const formatter = formatterFor(tzid) as Intl.DateTimeFormat;
		const wrong: string[] = [];
		// Every 7 hours over four years: each hour of the day, both changes.
		for (
			let t = Date.UTC(2026, 0, 1);
			t < Date.UTC(2030, 0, 1);
			t += 7 * HOUR
		) {
			const wall = new Date(wallClockMs(formatter, new Date(t)));
			const time = ICAL.Time.fromData(
				{
					day: wall.getUTCDate(),
					hour: wall.getUTCHours(),
					minute: wall.getUTCMinutes(),
					month: wall.getUTCMonth() + 1,
					second: 0,
					year: wall.getUTCFullYear(),
				},
				zone
			);
			// The hour repeated when clocks go back is ambiguous; skip it.
			const instant = time.toUnixTime() * 1000;
			if (instant !== t && Math.abs(instant - t) !== HOUR) {
				wrong.push(new Date(t).toISOString());
			} else if (instant !== t) {
				const other = new Date(instant);
				if (wallClockMs(formatter, other) !== wall.getTime()) {
					wrong.push(new Date(t).toISOString());
				}
			}
		}
		expect(wrong).toEqual([]);
	});

	it("writes Europe/Berlin's rules the way calendar apps do", () => {
		const text = buildVtimezone("Europe/Berlin", 2027)?.toString();
		expect(text).toContain(
			[
				"BEGIN:DAYLIGHT",
				"DTSTART:19700329T020000",
				"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
				"TZOFFSETFROM:+0100",
				"TZOFFSETTO:+0200",
				"END:DAYLIGHT",
			].join("\r\n")
		);
		expect(text).toContain(
			[
				"BEGIN:STANDARD",
				"DTSTART:19701025T030000",
				"RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
				"TZOFFSETFROM:+0200",
				"TZOFFSETTO:+0100",
				"END:STANDARD",
			].join("\r\n")
		);
	});

	it("is undefined for a zone Intl does not know", () => {
		expect(buildVtimezone("Mars/Olympus_Mons", 2027)).toBeUndefined();
	});
});

const ZONED = [
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"PRODID:-//test//EN",
	"BEGIN:VEVENT",
	"UID:zoned",
	"DTSTAMP:20261201T000000Z",
	"DTSTART;TZID=Europe/Berlin:20270301T090000",
	"DTEND;TZID=Europe/Berlin:20270301T093000",
	"END:VEVENT",
	"END:VCALENDAR",
	"",
].join("\r\n");

describe("addMissingVtimezones", () => {
	it("adds the VTIMEZONE a TZID needs, before the event", () => {
		const root = new ICAL.Component(ICAL.parse(addMissingVtimezones(ZONED)));
		const [first, second] = root.getAllSubcomponents();
		expect(first?.name).toBe("vtimezone");
		expect(first?.getFirstPropertyValue("tzid")).toBe("Europe/Berlin");
		expect(second?.name).toBe("vevent");
	});

	it("leaves data that needs nothing as it is", () => {
		const once = addMissingVtimezones(ZONED);
		expect(addMissingVtimezones(once)).toBe(once);
		const utc = ZONED.replaceAll(";TZID=Europe/Berlin:", ":").replaceAll(
			"T090000",
			"T080000Z"
		);
		expect(addMissingVtimezones(utc)).toBe(utc);
		const unknown = ZONED.replaceAll("Europe/Berlin", "Mars/Olympus_Mons");
		expect(addMissingVtimezones(unknown)).toBe(unknown);
	});
});

describe("writeVtimezones", () => {
	it("adds the VTIMEZONE to what a ts-caldav client writes", async () => {
		const client = new CalDAVClient({
			auth: { password: "secret", type: "basic", username: "user" },
			baseUrl: "https://caldav.example.com",
		});
		vi.spyOn(client, "getCtag").mockResolvedValue("ctag");
		const put = vi
			.spyOn(client, "mkIcsPut")
			.mockResolvedValue({ data: "", headers: {}, status: 201 });
		writeVtimezones(client);
		writeVtimezones(client);

		await client.createEvent("/f/cal/", {
			end: new Date("2027-03-01T08:30:00Z"),
			endTzid: "Europe/Berlin",
			start: new Date("2027-03-01T08:00:00Z"),
			startTzid: "Europe/Berlin",
			summary: "Team sync",
		});

		const written = String(put.mock.calls[0]?.[1]);
		expect(written).toContain("DTSTART;TZID=Europe/Berlin:20270301T090000");
		expect(written.match(/BEGIN:VTIMEZONE/gu)).toHaveLength(1);
	});
});
