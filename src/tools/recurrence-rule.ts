import ICAL from "ical.js";
import type { Event, RecurrenceRule } from "ts-caldav";
import { z } from "zod";
import { isoDateTime } from "./iso-datetime.js";
import { normalizeUntil } from "./recurrence.js";
import { localDayToWholeDayDate, toWholeDayDate } from "./whole-day-date.js";

export interface RecurrenceRuleInput {
	byday?: string[] | undefined;
	bymonth?: number[] | undefined;
	bymonthday?: number[] | undefined;
	count?: number | undefined;
	freq?: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY" | undefined;
	interval?: number | undefined;
	until?: string | undefined;
}

export function toRecurrenceRule(
	r: RecurrenceRuleInput,
	wholeDay?: boolean
): RecurrenceRule {
	const out: RecurrenceRule = {};
	if (r.freq !== undefined) {
		out.freq = r.freq;
	}
	if (r.interval !== undefined) {
		out.interval = r.interval;
	}
	if (r.count !== undefined) {
		out.count = r.count;
	}
	if (r.until !== undefined) {
		out.until = wholeDay ? toWholeDayDate(r.until) : new Date(r.until);
	}
	if (r.byday !== undefined) {
		out.byday = r.byday;
	}
	if (r.bymonthday !== undefined) {
		out.bymonthday = r.bymonthday;
	}
	if (r.bymonth !== undefined) {
		out.bymonth = r.bymonth;
	}
	return out;
}

const FREQUENCIES = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] as const;

// ts-caldav 0.4.7 reads an RRULE into a `RecurrenceRule` that has no room
// for BYSETPOS, BYHOUR, BYMINUTE, BYWEEKNO, BYYEARDAY or an HOURLY, MINUTELY
// or SECONDLY frequency, and writes a changed rule back from that reading,
// dropping those parts or writing `FREQ=null`
// (https://github.com/langmail/caldav-mcp/issues/334). Its `amend` keeps the
// stored RRULE line as long as the rule it is handed equals its own reading
// of that line. So `update_event` edits the RRULE in the stored resource and
// hands over ts-caldav's reading of the edited line: the line is written as
// it is, every part included.

/**
 * ts-caldav's `parseRecurrence`, so its `amend` sees no change to the rule.
 * Parts it leaves undefined are left out, which its comparison treats alike.
 */
function readRecurrence(recur: ICAL.Recur): RecurrenceRule {
	const freqs: readonly string[] = FREQUENCIES;
	const parts = recur.parts as Record<string, (string | number)[] | undefined>;
	const read = {
		freq: freqs.includes(recur.freq) ? recur.freq : undefined,
		interval: recur.interval,
		count: recur.count || undefined,
		until: recur.until?.toJSDate(),
		wkst:
			typeof recur.wkst === "number"
				? ICAL.Recur.numericDayToIcalDay(recur.wkst)
				: undefined,
		byday: parts.BYDAY?.map(String),
		bymonthday: parts.BYMONTHDAY?.map(Number),
		bymonth: parts.BYMONTH?.map(Number),
	};
	return Object.fromEntries(
		Object.entries(read).filter(([, value]) => value !== undefined)
	) as RecurrenceRule;
}

/** The parts of `input` written into the stored rule, the rest kept. */
function editRecur(
	recur: ICAL.Recur,
	input: RecurrenceRuleInput,
	wholeDay: boolean
) {
	if (input.interval !== undefined) {
		recur.interval = input.interval;
	}
	// A rule may have only one of COUNT and UNTIL.
	if (input.count !== undefined) {
		recur.count = input.count;
		recur.until = null;
	}
	if (input.until !== undefined) {
		recur.until = wholeDay
			? ICAL.Time.fromDateString(input.until.slice(0, 10))
			: ICAL.Time.fromJSDate(new Date(input.until), true);
		recur.count = null;
	}
	const byParts = [
		["BYDAY", input.byday],
		["BYMONTHDAY", input.bymonthday],
		["BYMONTH", input.bymonth],
	] as const;
	for (const [name, values] of byParts) {
		if (values !== undefined) {
			recur.setComponent(name, values);
		}
	}
}

/** What `update_event` hands ts-caldav for the series' repeat rule. */
export interface RuleUpdate {
	/** The resource to amend, when the call edited it: `ics` or its RRULE. */
	ics?: string | undefined;
	/** The rule to write, when it is not the one the event carries over. */
	recurrenceRule?: RecurrenceRule;
}

/**
 * The repeat rule `update_event` writes. With `freq` the passed rule replaces
 * the stored one as a whole. Without it, the passed parts change the stored
 * RRULE in the resource and every other part is kept, so `{interval: 2}` turns a
 * "last weekday of the month" series into an every-other-month one. A passed
 * `count` drops a stored `until` and the other way round. An event that does
 * not repeat has no rule to change, so it is refused. Without
 * `recurrenceRule`, the stored reading is handed back so ts-caldav keeps the
 * RRULE line, unless it rebuilds the rule anyway because `wholeDay` changes.
 *
 * `edited` is the resource `inheritToOverrides` edited, if it did;
 * `wholeDay` is the event's after the call.
 */
export function updateRecurrence(
	existing: Event,
	edited: string | undefined,
	input: RecurrenceRuleInput | undefined,
	wholeDay: boolean | undefined
): RuleUpdate {
	const ics = edited ?? existing.ics;
	const wholeDayChanges = Boolean(wholeDay) !== Boolean(existing.wholeDay);
	if (input === undefined) {
		return ics && !wholeDayChanges && existing.recurrenceRule
			? { ics: edited, recurrenceRule: existing.recurrenceRule }
			: { ics: edited };
	}
	if (input.freq !== undefined) {
		return { ics: edited, recurrenceRule: toRecurrenceRule(input, wholeDay) };
	}
	const vcalendar =
		ics && !existing.recurrenceId
			? new ICAL.Component(ICAL.parse(normalizeUntil(ics)))
			: undefined;
	const master = vcalendar
		?.getAllSubcomponents("vevent")
		.find(
			(vevent) =>
				vevent.getFirstPropertyValue("uid") === existing.uid &&
				!vevent.hasProperty("recurrence-id")
		);
	const rrule = master?.getFirstProperty("rrule");
	const recur = rrule?.getFirstValue();
	if (!(vcalendar && rrule && recur instanceof ICAL.Recur)) {
		throw new Error(
			`This event does not repeat, so recurrenceRule needs freq (${FREQUENCIES.join(", ")}). Nothing was changed.`
		);
	}
	editRecur(recur, input, Boolean(wholeDay));
	rrule.setValue(recur);
	const recurrenceRule = readRecurrence(
		ICAL.Recur.fromString(recur.toString())
	);
	// A change of `wholeDay` makes ts-caldav rebuild the rule from this
	// reading; anchor UNTIL's day the way `carryOverWholeDayDates` does.
	if (wholeDayChanges && wholeDay && recurrenceRule.until) {
		recurrenceRule.until = localDayToWholeDayDate(recurrenceRule.until);
	}
	return { ics: vcalendar.toString(), recurrenceRule };
}

export const recurrenceRuleSchema = z.object({
	byday: z.array(z.string()).optional(), // e.g. ["MO", "TU"]
	bymonth: z.array(z.number()).optional(),
	bymonthday: z.array(z.number()).optional(),
	count: z.number().optional(),
	freq: z.enum(FREQUENCIES).optional(),
	interval: z.number().optional(),
	until: isoDateTime("Last occurrence at or before this datetime").optional(),
});

/** `create_event` has no stored rule to keep, so `freq` is required. */
export const createRecurrenceRuleSchema = recurrenceRuleSchema.extend({
	freq: z.enum(FREQUENCIES),
});
