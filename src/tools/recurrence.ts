import ICAL from "ical.js";
import type { Event } from "ts-caldav";

/**
 * Client side expansion of recurring events.
 *
 * A calendar-query with a time range returns every resource with an instance
 * in the range, but a server that does not expand answers with the master
 * component, so a series that began years ago is reported at its first
 * DTSTART. Open-Xchange (and so mailbox.org) ignores RFC 4791 `<C:expand>`
 * too, so the expansion happens here.
 *
 * It runs on the resource's own iCalendar data (`Event.ics`) through ical.js,
 * which applies the full RRULE, RDATE, EXDATE and the VTIMEZONE definitions.
 * The instants come out the way ts-caldav reads DTSTART, so occurrences and
 * the events ts-caldav returns compare as equals.
 */

/**
 * Stops a rule that would take too long to reach the window. A rule that
 * `seedFor` does not start near the window walks from DTSTART, where this
 * covers about 55 years of a daily rule with COUNT.
 */
const MAX_STEPS = 20_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The length of one period, for the frequencies whose period is fixed. */
const PERIOD_SECONDS: Partial<Record<string, number>> = {
	DAILY: 24 * 60 * 60,
	HOURLY: 60 * 60,
	MINUTELY: 60,
	SECONDLY: 1,
	WEEKLY: 7 * 24 * 60 * 60,
};

/**
 * ts-caldav before 0.4.5 wrote UNTIL in ISO 8601 extended form, which ical.js
 * misreads. ts-caldav repairs it before parsing but hands `ics` over as
 * stored, so the same repair is needed here.
 */
const EXTENDED_UNTIL =
	/^(?<head>RRULE[^\r\n]*?;?UNTIL=)(?<date>\d{4}-\d{2}-\d{2})(?:T(?<time>\d{2}:\d{2}:\d{2})(?<utc>Z?))?/gmu;

interface UntilParts {
	date: string;
	head: string;
	time?: string;
	utc?: string;
}

export function normalizeUntil(ics: string): string {
	if (!ics.includes("UNTIL=")) {
		return ics;
	}
	return ics.replace(/\r?\n[ \t]/gu, "").replace(EXTENDED_UNTIL, (...args) => {
		const { date, head, time, utc } = args.at(-1) as UntilParts;
		const basic = date.replaceAll("-", "");
		return time === undefined
			? `${head}${basic}`
			: `${head}${basic}T${time.replaceAll(":", "")}${utc}`;
	});
}

export interface Occurrence {
	end: Date;
	/** The event whose details describe this occurrence: the series, or the
	 * replacement of this one instance. */
	event: Event;
	/** True when the occurrence belongs to a recurring series. */
	recurring: boolean;
	start: Date;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat | undefined>();

function formatterFor(tzid: string): Intl.DateTimeFormat | undefined {
	if (!zoneFormatters.has(tzid)) {
		let formatter: Intl.DateTimeFormat | undefined;
		try {
			formatter = new Intl.DateTimeFormat("en-US", {
				day: "numeric",
				hour: "numeric",
				hourCycle: "h23",
				minute: "numeric",
				month: "numeric",
				second: "numeric",
				timeZone: tzid,
				year: "numeric",
			});
		} catch {
			formatter = undefined;
		}
		zoneFormatters.set(tzid, formatter);
	}
	return zoneFormatters.get(tzid);
}

function wallClockMs(formatter: Intl.DateTimeFormat, instant: Date): number {
	const parts = formatter.formatToParts(instant);
	const part = (type: Intl.DateTimeFormatPartTypes) =>
		Number(parts.find((p) => p.type === type)?.value);
	return Date.UTC(
		part("year"),
		part("month") - 1,
		part("day"),
		part("hour"),
		part("minute"),
		part("second")
	);
}

/**
 * The instant a time denotes, read the way ts-caldav reads DTSTART: a TZID
 * that the resource carries no VTIMEZONE for is resolved by name, anything
 * else by ical.js (floating and whole-day values as local time).
 */
function toInstant(time: ICAL.Time, tzid: string | undefined): Date {
	const formatter =
		tzid && !time.isDate && time.zone === ICAL.Timezone.localTimezone
			? formatterFor(tzid)
			: undefined;
	if (!formatter) {
		return time.toJSDate();
	}
	const wall = Date.UTC(
		time.year,
		time.month - 1,
		time.day,
		time.hour,
		time.minute,
		time.second
	);
	let instant = wall - (wallClockMs(formatter, new Date(wall)) - wall);
	instant -= wallClockMs(formatter, new Date(instant)) - wall;
	return new Date(instant);
}

// RFC 4791 time-range overlap; an instant (zero duration) counts at its start.
function overlaps(
	start: Date,
	end: Date,
	windowStart: Date,
	windowEnd: Date
): boolean {
	if (end.getTime() > start.getTime()) {
		return start < windowEnd && end > windowStart;
	}
	return start >= windowStart && start < windowEnd;
}

const asListed = (event: Event): Occurrence => ({
	end: event.end,
	event,
	recurring:
		event.recurrenceId !== undefined ||
		event.recurrenceRule !== undefined ||
		(event.rdates?.length ?? 0) > 0,
	start: event.start,
});

/** The parts that already say on which days of the year a rule falls. */
const YEARLY_DAY_PARTS = [
	"BYMONTH",
	"BYMONTHDAY",
	"BYDAY",
	"BYYEARDAY",
	"BYWEEKNO",
	"BYSETPOS",
] as const;

/**
 * ical.js 2.2.1 moves a plain yearly series that starts on 29 February to
 * 1 March in other years, where RFC 5545 3.3.10 skips those years. Naming the
 * month and day of DTSTART, which the RFC takes as implied, makes ical.js
 * skip them. Fixed upstream by https://github.com/kewisch/ical.js/pull/1004,
 * not released yet; issue #238 removes this once it is.
 */
function pinYearlyDate(vevent: ICAL.Component, start: ICAL.Time): void {
	for (const property of vevent.getAllProperties("rrule")) {
		const rule = property.getFirstValue();
		if (
			rule instanceof ICAL.Recur &&
			rule.freq === "YEARLY" &&
			YEARLY_DAY_PARTS.every((part) => rule.parts[part] === undefined)
		) {
			rule.parts.BYMONTH = [start.month];
			rule.parts.BYMONTHDAY = [start.day];
		}
	}
}

function parseMaster(master: Event & { ics: string }): ICAL.Event | undefined {
	try {
		const root = new ICAL.Component(ICAL.parse(normalizeUntil(master.ics)));
		const component = root
			.getAllSubcomponents("vevent")
			.find(
				(vevent) =>
					vevent.getFirstPropertyValue("uid") === master.uid &&
					!vevent.hasProperty("recurrence-id")
			);
		if (!component) {
			return undefined;
		}
		const series = new ICAL.Event(component);
		pinYearlyDate(component, series.startDate);
		return series;
	} catch {
		// Calendar data ts-caldav could read but ical.js cannot is listed as is.
		return undefined;
	}
}

/**
 * Where to start walking a series so that the walk takes as many steps for a
 * series that began in 1990 as for one that began last year: DTSTART plus the
 * whole periods of the rule that end before the window. Undefined when the
 * walk starts at DTSTART: rules with COUNT, which counts from DTSTART, rules
 * whose period has no fixed length (MONTHLY, YEARLY), several RRULEs, and
 * series that began shortly before the window.
 *
 * ical.js documents no start other than DTSTART for `ICAL.Event#iterator`.
 * Seeded with DTSTART plus whole periods, it walks the same slots;
 * `recurrence.test.ts` compares both walks, so an ical.js release that
 * changes this fails there. The seed itself is always yielded first, whether
 * the rule matches it or not, so it lies a period before `lower`, where the
 * walk drops it.
 */
function seedFor(series: ICAL.Event, lower: number): ICAL.Time | undefined {
	const rules = series.component.getAllProperties("rrule");
	const rule = rules[0]?.getFirstValue();
	if (rules.length !== 1 || !(rule instanceof ICAL.Recur) || rule.count) {
		return undefined;
	}
	const unit = PERIOD_SECONDS[rule.freq];
	if (unit === undefined) {
		return undefined;
	}
	const start = series.startDate;
	// Wall clock read as UTC, as ical.js steps through the rule: a whole
	// period is the same wall-clock span across a daylight saving change.
	const wallStart = Date.UTC(
		start.year,
		start.month - 1,
		start.day,
		start.hour,
		start.minute,
		start.second
	);
	const periodMs = unit * (rule.interval || 1) * 1000;
	// `lower` already carries a day of margin, which covers the zone offset
	// between wall clock and instant; one more period keeps the seed before it.
	const periods = Math.floor((lower - wallStart) / periodMs) - 1;
	if (periods <= 0) {
		return undefined;
	}
	const seed = start.clone();
	const seconds = periods * (periodMs / 1000);
	const days = Math.floor(seconds / (24 * 60 * 60));
	seed.adjust(days, 0, 0, seconds - days * 24 * 60 * 60);
	return seed;
}

/**
 * ical.js 2.2.1 moves the slots after a RANGE=THISANDFUTURE replacement by its
 * DTSTART minus its RECURRENCE-ID read in DTSTART's zone, so a UTC
 * RECURRENCE-ID (as in RFC 5545 3.8.4.4) next to a zoned DTSTART shifts every
 * later slot by the zone's offset. Restating the RECURRENCE-ID in DTSTART's
 * zone avoids that; issue #305 tracks the upstream report.
 */
function alignRangeIds(series: ICAL.Event): void {
	for (const [, id] of series.rangeExceptions) {
		const exception = series.exceptions[id] as ICAL.Event;
		const { recurrenceId, startDate } = exception;
		if (
			recurrenceId.zone !== ICAL.Timezone.utcTimezone ||
			startDate.zone === ICAL.Timezone.utcTimezone ||
			startDate.isDate
		) {
			continue;
		}
		const tzid = exception.component
			.getFirstProperty("dtstart")
			?.getParameter("tzid");
		const formatter =
			typeof tzid === "string" && startDate.zone === ICAL.Timezone.localTimezone
				? formatterFor(tzid)
				: undefined;
		if (!formatter) {
			exception.recurrenceId = recurrenceId.convertToZone(startDate.zone);
			continue;
		}
		const wall = new Date(wallClockMs(formatter, recurrenceId.toJSDate()));
		const local = startDate.clone();
		local.year = wall.getUTCFullYear();
		local.month = wall.getUTCMonth() + 1;
		local.day = wall.getUTCDate();
		local.hour = wall.getUTCHours();
		local.minute = wall.getUTCMinutes();
		local.second = wall.getUTCSeconds();
		exception.recurrenceId = local;
	}
}

/**
 * How far past its slot a RANGE=THISANDFUTURE replacement can reach: its
 * move plus its duration. ical.js applies these replacements to every later
 * slot, until the next one takes over.
 */
function rangeReachMs(series: ICAL.Event): number {
	const reaches = series.rangeExceptions.map(([, id]) => {
		const exception = series.exceptions[id] as ICAL.Event;
		const { endDate, recurrenceId, startDate } = exception;
		const moved = Math.abs(startDate.toUnixTime() - recurrenceId.toUnixTime());
		const duration = Math.max(endDate.toUnixTime() - startDate.toUnixTime(), 0);
		return (moved + duration) * 1000;
	});
	return Math.max(0, ...reaches);
}

/**
 * The occurrence of one slot, with the details of the master or of the
 * RANGE=THISANDFUTURE replacement that governs the slot.
 */
function occurrenceAt(
	series: ICAL.Event,
	master: Event,
	replacements: readonly Event[],
	next: ICAL.Time | ICAL.Period
): Occurrence {
	const slot = next instanceof ICAL.Period ? next.start : next;
	const details = series.getOccurrenceDetails(slot);
	if (details.item === series) {
		const end = next instanceof ICAL.Period ? next.getEnd() : details.endDate;
		return {
			end: toInstant(end, master.endTzid ?? master.startTzid),
			event: master,
			recurring: true,
			start: toInstant(slot, master.startTzid),
		};
	}
	const id = toInstant(details.item.recurrenceId, master.startTzid).getTime();
	const event =
		replacements.find((r) => r.recurrenceId?.getTime() === id) ?? master;
	return {
		end: toInstant(details.endDate, event.endTzid ?? event.startTzid),
		event,
		recurring: true,
		start: toInstant(details.startDate, event.startTzid),
	};
}

/**
 * The occurrences of one series that overlap the window, except the slots a
 * replacement stands in for. Undefined when the rule takes too many steps to
 * reach the window.
 */
function walkSeries(
	series: ICAL.Event,
	master: Event,
	replacements: readonly Event[],
	windowStart: Date,
	windowEnd: Date
): Occurrence[] | undefined {
	// A replacement stands in for the slot its RECURRENCE-ID names.
	const replaced = new Set(
		replacements.map((event) => event.recurrenceId?.getTime())
	);
	alignRangeIds(series);
	const reach = rangeReachMs(series);
	const durationMs = Math.max(
		master.end.getTime() - master.start.getTime(),
		reach
	);
	// ical.js reads floating and whole-day times as UTC here; a day of margin
	// covers every zone offset before the exact comparison below.
	const lower = windowStart.getTime() - DAY_MS;
	const upper = windowEnd.getTime() + DAY_MS + reach;

	const found: Occurrence[] = [];
	const iterator = series.iterator(seedFor(series, lower - durationMs));
	for (let step = 0; step < MAX_STEPS; step += 1) {
		const next: ICAL.Time | ICAL.Period | null = iterator.next();
		if (!next) {
			return found;
		}
		// An RDATE can name a period, which carries its own end.
		const slot = next instanceof ICAL.Period ? next.start : next;
		const rough = slot.toUnixTime() * 1000;
		if (rough >= upper) {
			return found;
		}
		if (rough + durationMs < lower) {
			continue;
		}
		if (replaced.has(toInstant(slot, master.startTzid).getTime())) {
			continue;
		}
		const occurrence = occurrenceAt(series, master, replacements, next);
		if (overlaps(occurrence.start, occurrence.end, windowStart, windowEnd)) {
			found.push(occurrence);
		}
	}
	return undefined;
}

/**
 * One series: the master and the replacements of single instances that the
 * server returned with it. Returns undefined when the series cannot be
 * walked, so the caller lists the events as the server sent them.
 */
function expandSeries(
	master: Event & { ics: string },
	replacements: readonly Event[],
	windowStart: Date,
	windowEnd: Date
): Occurrence[] | undefined {
	if (!(master.recurrenceRule || master.rdates?.length)) {
		return undefined;
	}
	const series = parseMaster(master);
	if (!series?.isRecurring()) {
		return undefined;
	}
	let found: Occurrence[] | undefined;
	try {
		found = walkSeries(series, master, replacements, windowStart, windowEnd);
	} catch {
		// A rule ical.js cannot walk lists the series as the server sent it,
		// rather than failing the whole calendar.
		return undefined;
	}
	if (!found) {
		return undefined;
	}
	// Without an RRULE, ical.js yields the RDATEs only, but DTSTART is always
	// the first instance (RFC 5545 3.8.5.2).
	const first = master.start.getTime();
	if (
		!(
			master.recurrenceRule ||
			replacements.some((event) => event.recurrenceId?.getTime() === first) ||
			found.some((o) => o.start.getTime() === first)
		) &&
		overlaps(master.start, master.end, windowStart, windowEnd)
	) {
		found.push({ ...asListed(master), recurring: true });
	}
	for (const replacement of replacements) {
		if (overlaps(replacement.start, replacement.end, windowStart, windowEnd)) {
			found.push(asListed(replacement));
		}
	}
	return found;
}

/**
 * Expands the events of a calendar query into the occurrences inside
 * `[windowStart, windowEnd)`, earliest first.
 *
 * A series arrives as a master with its rule plus one event per instance that
 * was moved or changed, all sharing a uid and carrying RECURRENCE-ID. Each
 * replacement is listed in place of the slot it stands in for. Events that do
 * not recur are listed as the server returned them. Cancelled events and
 * occurrences (STATUS:CANCELLED) are left out.
 */
export function expandEvents(
	events: readonly Event[],
	windowStart: Date,
	windowEnd: Date
): Occurrence[] {
	// The events of one series come from one calendar resource (href).
	const resources = new Map<string, Event[]>();
	const out: Occurrence[] = [];
	for (const event of events) {
		if (!event.ics) {
			out.push(asListed(event));
			continue;
		}
		const key = `${event.href}\n${event.uid}`;
		const group = resources.get(key);
		if (group) {
			group.push(event);
		} else {
			resources.set(key, [event]);
		}
	}

	for (const group of resources.values()) {
		const master = group.find((event) => event.recurrenceId === undefined);
		const replacements = group.filter((event) => event !== master);
		const expanded =
			master?.ics === undefined
				? undefined
				: expandSeries(
						{ ...master, ics: master.ics },
						replacements,
						windowStart,
						windowEnd
					);
		out.push(...(expanded ?? group.map(asListed)));
	}

	// A cancelled event, series or occurrence does not take place, so it is
	// left out the way an EXDATE leaves a slot out.
	return out
		.filter(({ event }) => event.status !== "CANCELLED")
		.sort((a, b) => a.start.getTime() - b.start.getTime());
}
