import type { Accounts, CalendarLabel, CalendarTarget } from "../accounts.js";

/** One calendar's entries, with the label they carry. */
interface Read<T> {
	label: CalendarLabel;
	value: T;
}

/**
 * Reads every calendar of every account that takes `component`, in
 * list_calendars order. Returns what each readable calendar gave, and one note
 * per account or calendar that could not be read, for the tool's further text
 * items. Throws when every calendar fails.
 */
export async function readEach<T>(
	accounts: Accounts,
	component: "VEVENT" | "VTODO",
	noun: string,
	read: (target: CalendarTarget, label: CalendarLabel) => Promise<T>
): Promise<{ notes: string[]; read: Read<T>[] }> {
	const { calendars, failures } = await accounts.calendarsTaking(component);
	const results = await Promise.allSettled(
		calendars.map(async ({ label, target }) => ({
			label,
			// An async wrapper, so a calendar `target` throws for fails alone.
			value: await read(target(), label),
		}))
	);
	const unread = results.flatMap((result, i) =>
		result.status === "rejected"
			? [{ error: result.reason, label: calendars[i]?.label }]
			: []
	);
	const [first] = unread;
	if (first && unread.length === results.length) {
		throw first.error;
	}
	return {
		notes: [
			...failures,
			...unread.map(
				({ error, label }) =>
					`Could not list the ${noun} of calendar ${label?.calendar} (${label?.calendarUrl}): ${error instanceof Error ? error.message : String(error)}`
			),
		],
		read: results.flatMap((result) =>
			result.status === "fulfilled" ? [result.value] : []
		),
	};
}
