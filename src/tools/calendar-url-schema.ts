import { z } from "zod";

/** The `calendarUrl` input every calendar-scoped tool takes. */
export const calendarUrlSchema = z
	.string()
	.describe(
		"The calendar's `url` as list_calendars returns it, passed unchanged"
	);
