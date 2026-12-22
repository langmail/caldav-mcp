import type { Event, RecurrenceRule } from "ts-caldav";
import { z } from "zod";
import { isoDateTime } from "./iso-datetime.js";
import { carryOverWholeDayDates, toWholeDayDate } from "./whole-day-date.js";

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

/**
 * The rule `update_event` writes. With `freq` the passed rule replaces the
 * stored one as a whole. Without it, the passed parts change the stored rule
 * and the rest is kept, so `{interval: 2}` turns a weekly series into an
 * every-other-week one that keeps its days and its count or until. Parts
 * ts-caldav does not read, such as BYSETPOS, are lost (#332). A passed `count`
 * drops a stored `until` and the other way round, since a rule may have only
 * one of them. ts-caldav would write a rule without a frequency as
 * `FREQ=null`, so an event without one to keep is refused.
 */
export function mergeRecurrenceRule(
	existing: Event,
	input: RecurrenceRuleInput,
	wholeDay: boolean | undefined
): RecurrenceRule {
	const given = toRecurrenceRule(input, wholeDay);
	if (input.freq !== undefined) {
		return given;
	}
	// A whole-day series' UNTIL comes back as local midnight; reshape it so
	// the writer stores the same day again.
	const stored =
		(wholeDay && carryOverWholeDayDates(existing).recurrenceRule) ||
		existing.recurrenceRule;
	if (!stored?.freq) {
		throw new Error(
			`This event has no daily, weekly, monthly or yearly repeat rule to change, so recurrenceRule needs freq (${FREQUENCIES.join(", ")}). Nothing was changed.`
		);
	}
	const { count, until, ...rest } = stored;
	return {
		...rest,
		...(input.until === undefined && count !== undefined && { count }),
		...(input.count === undefined && until !== undefined && { until }),
		...given,
	};
}

export const recurrenceRuleSchema = z.object({
	byday: z
		.array(z.string())
		.optional()
		.describe(
			'Weekdays it repeats on, as MO, TU, WE, TH, FR, SA, SU (e.g. ["MO", "WE"]); with MONTHLY a number in front picks one of them in the month (with YEARLY, in the year unless bymonth is set), e.g. 1MO for the first Monday, -1FR for the last Friday'
		),
	bymonth: z
		.array(z.number())
		.optional()
		.describe("Months it repeats in, 1 (January) to 12 (December)"),
	bymonthday: z
		.array(z.number())
		.optional()
		.describe(
			"Days of the month it repeats on, 1 to 31, or negative to count from the month's end (-1 is the last day)"
		),
	count: z
		.number()
		.optional()
		.describe(
			"Number of occurrences, after which the series ends. Pass either count or until, not both. With neither the series never ends, except that update_event without `freq` keeps the stored end"
		),
	freq: z.enum(FREQUENCIES).optional().describe("How often it repeats"),
	interval: z
		.number()
		.optional()
		.describe(
			"Repeats every this many days, weeks, months or years (as `freq` says), e.g. 2 with WEEKLY for every other week. Left out, it is 1, except that update_event without `freq` keeps the stored interval"
		),
	until: isoDateTime("Last occurrence at or before this datetime").optional(),
});

/** `create_event` has no stored rule to keep, so `freq` is required. */
export const createRecurrenceRuleSchema = recurrenceRuleSchema.extend({
	freq: z.enum(FREQUENCIES).describe("How often it repeats"),
});
