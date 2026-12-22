import ICAL from "ical.js";
import type { CalDAVClient } from "ts-caldav";
import {
	formatOffset,
	formatterFor,
	isUtcName,
	offsetMinutes,
} from "./time-zone.js";

// ts-caldav 0.4 writes `DTSTART;TZID=…` for an event with `startTzid`, but no
// VTIMEZONE for it, which RFC 5545 (3.6.5) requires. Without one, ical.js and
// so `list_events` read the times as floating and compare a UTC UNTIL or
// EXDATE against the wrong instant (the shape of issue #232). This module
// adds the missing VTIMEZONE, built from `Intl`, to every calendar resource
// the client writes. It works around a ts-caldav defect; issue #343 reports
// it upstream.

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const HAS_TZID = /;TZID=/iu;
const NOT_ICS = /[-:]/gu;

interface Transition {
	at: number;
	from: number;
	to: number;
}

/** The first instant in `(low, high]` at which the offset is `to`. */
function bisect(
	formatter: Intl.DateTimeFormat,
	low: number,
	high: number,
	to: number
): number {
	let lo = low;
	let hi = high;
	while (hi - lo > MINUTE_MS) {
		const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
		if (offsetMinutes(formatter, new Date(mid)) === to) {
			hi = mid;
		} else {
			lo = mid;
		}
	}
	return hi;
}

/** The changes of the zone's offset during one calendar year. */
function transitionsIn(
	formatter: Intl.DateTimeFormat,
	year: number
): Transition[] {
	const found: Transition[] = [];
	const end = Date.UTC(year + 1, 0, 1);
	let at = Date.UTC(year, 0, 1);
	let offset = offsetMinutes(formatter, new Date(at));
	while (at < end) {
		const next = at + DAY_MS;
		const nextOffset = offsetMinutes(formatter, new Date(next));
		if (nextOffset !== offset) {
			found.push({
				at: bisect(formatter, at, next, nextOffset),
				from: offset,
				to: nextOffset,
			});
		}
		at = next;
		offset = nextOffset;
	}
	return found;
}

/** An ICS local date-time, such as 19700329T020000. */
function localTime(wall: Date): string {
	return wall.toISOString().slice(0, 19).replace(NOT_ICS, "");
}

/** The yearly rule a transition repeats on, and its first date in 1970. */
function yearlyRule(transition: Transition): { rule: string; start: string } {
	// The wall clock just before the change, as RFC 5545 writes DTSTART.
	const wall = new Date(transition.at + transition.from * MINUTE_MS);
	const month = wall.getUTCMonth();
	const day = wall.getUTCDate();
	const weekday = wall.getUTCDay();
	const daysInMonth = new Date(Date.UTC(2001, month + 1, 0)).getUTCDate();
	const nth = day + 7 > daysInMonth ? -1 : Math.ceil(day / 7);

	// The same weekday of the same week of the month, in 1970.
	let first: Date;
	if (nth === -1) {
		first = new Date(Date.UTC(1970, month + 1, 0));
		while (first.getUTCDay() !== weekday) {
			first.setUTCDate(first.getUTCDate() - 1);
		}
	} else {
		first = new Date(Date.UTC(1970, month, 1));
		while (first.getUTCDay() !== weekday) {
			first.setUTCDate(first.getUTCDate() + 1);
		}
		first.setUTCDate(first.getUTCDate() + (nth - 1) * 7);
	}
	first.setUTCHours(wall.getUTCHours(), wall.getUTCMinutes());
	return {
		rule: `FREQ=YEARLY;BYMONTH=${month + 1};BYDAY=${nth}${WEEKDAYS[weekday]}`,
		start: localTime(first),
	};
}

/**
 * A VTIMEZONE for `tzid` from the offsets `Intl` gives in `year`, its
 * changes written as yearly rules. Undefined for a zone `Intl` does not know.
 * Zones whose rules changed over the years get this year's rules for every
 * year, which is right for the dates people schedule.
 */
export function buildVtimezone(
	tzid: string,
	year: number
): ICAL.Component | undefined {
	const formatter = formatterFor(tzid);
	if (!formatter) {
		return undefined;
	}
	const lines = ["BEGIN:VTIMEZONE", `TZID:${tzid}`];
	const transitions = transitionsIn(formatter, year);
	if (transitions.length === 0) {
		const offset = formatOffset(
			offsetMinutes(formatter, new Date(Date.UTC(year, 0, 1))),
			""
		);
		lines.push(
			"BEGIN:STANDARD",
			"DTSTART:19700101T000000",
			`TZOFFSETFROM:${offset}`,
			`TZOFFSETTO:${offset}`,
			"END:STANDARD"
		);
	}
	for (const transition of transitions) {
		const kind = transition.to > transition.from ? "DAYLIGHT" : "STANDARD";
		const { rule, start } = yearlyRule(transition);
		lines.push(
			`BEGIN:${kind}`,
			`DTSTART:${start}`,
			`RRULE:${rule}`,
			`TZOFFSETFROM:${formatOffset(transition.from, "")}`,
			`TZOFFSETTO:${formatOffset(transition.to, "")}`,
			`END:${kind}`
		);
	}
	lines.push("END:VTIMEZONE");
	return new ICAL.Component(ICAL.parse(lines.join("\r\n")));
}

/** Each TZID the components use, with the year of its first value. */
function usedZones(component: ICAL.Component, found: Map<string, number>) {
	for (const property of component.getAllProperties()) {
		const tzid = property.getParameter("tzid");
		if (typeof tzid !== "string" || found.has(tzid)) {
			continue;
		}
		const value = property.getFirstValue();
		found.set(
			tzid,
			value instanceof ICAL.Time ? value.year : new Date().getUTCFullYear()
		);
	}
	for (const sub of component.getAllSubcomponents()) {
		if (sub.name !== "vtimezone") {
			usedZones(sub, found);
		}
	}
}

/**
 * Adds a VTIMEZONE for every TZID the calendar data uses and does not define,
 * for zones `Intl` knows. Returns `ics` unchanged when nothing is missing or
 * it cannot be parsed.
 */
export function addMissingVtimezones(ics: string): string {
	if (!HAS_TZID.test(ics)) {
		return ics;
	}
	let root: ICAL.Component;
	try {
		root = new ICAL.Component(ICAL.parse(ics));
	} catch {
		return ics;
	}
	const used = new Map<string, number>();
	usedZones(root, used);
	const defined = new Set(
		root
			.getAllSubcomponents("vtimezone")
			.map((vtimezone) => vtimezone.getFirstPropertyValue("tzid"))
	);
	const added = [...used]
		.filter(([tzid]) => !(defined.has(tzid) || isUtcName(tzid)))
		.map(([tzid, year]) => buildVtimezone(tzid, year))
		.filter((vtimezone) => vtimezone !== undefined);
	if (added.length === 0) {
		return ics;
	}
	// Definitions first, the way calendar apps write them.
	const rest = [...root.getAllSubcomponents()];
	for (const sub of rest) {
		root.removeSubcomponent(sub);
	}
	for (const sub of [...added, ...rest]) {
		root.addSubcomponent(sub);
	}
	return root.toString();
}

type IcsPut = (href: string, ics: string, ...rest: unknown[]) => unknown;

const writing = new WeakSet<object>();

/**
 * Makes `client` add the missing VTIMEZONEs to everything it writes. Every
 * write of ts-caldav (createEvent, updateEvent, the occurrence edits) goes
 * through its private `mkIcsPut`, and createEvent takes no calendar data of
 * its own, so this is the one place that keeps a create a single PUT.
 * `vtimezone.test.ts` fails if a ts-caldav release renames it.
 */
export function writeVtimezones(client: CalDAVClient): void {
	const target = client as unknown as { mkIcsPut?: IcsPut };
	const put = target.mkIcsPut;
	if (typeof put !== "function" || writing.has(client)) {
		return;
	}
	writing.add(client);
	target.mkIcsPut = (href, ics, ...rest) =>
		put.call(client, href, addMissingVtimezones(ics), ...rest);
}
