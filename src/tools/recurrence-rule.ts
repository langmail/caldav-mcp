import type { RecurrenceRule } from "ts-caldav";
import { z } from "zod";
import { isoDateTime } from "./iso-datetime.js";
import { toWholeDayDate } from "./whole-day-date.js";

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

const recurrenceRuleSchema = z.object({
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
			"Number of occurrences, after which the series ends. Pass either count or until, not both; with neither the series never ends"
		),
	freq: z
		.enum(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"])
		.optional()
		.describe("How often it repeats. Pass it in every rule"),
	interval: z
		.number()
		.optional()
		.describe(
			"Repeats every this many days, weeks, months or years (as `freq` says), e.g. 2 with WEEKLY for every other week. Defaults to 1"
		),
	until: isoDateTime("Last occurrence at or before this datetime").optional(),
});

/** create_event's rule: the series starts at the event's `start`. */
export const newRecurrenceRuleSchema = recurrenceRuleSchema
	.optional()
	.describe(
		"Makes the event repeat, from its `start` on. Omit for a one-off event."
	);

/** update_event's rule: it replaces the stored rule as a whole. */
export const replacedRecurrenceRuleSchema = recurrenceRuleSchema
	.optional()
	.describe(
		"The event's new repeat rule. It replaces the stored rule as a whole: a field left out is not kept from it, so always pass `freq`. Passing it to a one-off event makes it repeat. Omit to keep the stored rule. No tool turns a series back into a one-off event."
	);
