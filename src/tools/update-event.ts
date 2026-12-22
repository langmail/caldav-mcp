import type { McpServer } from "@modelcontextprotocol/server";
import type { Alarm, Event } from "ts-caldav";
import { z } from "zod";
import type { AccessLevel } from "../access.js";
import { noSendNote, refuseAttendees } from "../access.js";
import type { Accounts } from "../accounts.js";
import {
	assertOrganizerForAttendees,
	emailAddressOrEmptySchema,
	emailAddressSchema,
	hasAttendees,
	readScheduling,
	toCalAddress,
} from "./calendar-address.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import {
	reminderBeforeSchema,
	transparentSchema,
	updatedAlarms,
	updatedCustomFields,
} from "./event-extras.js";
import {
	chooseTimeZone,
	timeZoneDescription,
	timeZoneSchema,
	utcSeriesNote,
} from "./event-time-zone.js";
import { eventsByUid } from "./find-by-uid.js";
import type { RecurrenceRuleInput } from "./recurrence-rule.js";
import {
	mergeRecurrenceRule,
	recurrenceRuleSchema,
} from "./recurrence-rule.js";
import { writableAlarms } from "./reminder.js";
import type { SeriesChange } from "./series-overrides.js";
import { inheritToOverrides } from "./series-overrides.js";
import { formatterFor, instantOfWallClock, wallClockIn } from "./time-zone.js";
import {
	carryOverWholeDayDates,
	eventEndSchema,
	eventStartSchema,
	toEventDate,
} from "./whole-day-date.js";

interface UpdateEventInput {
	attendees?: string[] | undefined;
	calendarUrl: string;
	description?: string | undefined;
	end?: string | undefined;
	location?: string | undefined;
	organizer?: string | undefined;
	recurrenceRule?: RecurrenceRuleInput | undefined;
	reminderBefore?: string | null | undefined;
	start?: string | undefined;
	summary?: string | undefined;
	timeZone?: string | undefined;
	transparent?: boolean | null | undefined;
	uid: string;
	wholeDay?: boolean | undefined;
}

export const updateEventDefinition = {
	annotations: {
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: true,
		readOnlyHint: false,
	},
	description:
		"Changes an existing event; only the fields provided change. Use it to rename, move or edit an event found with list_events. For a recurring event (`recurring: true` in list_events) the uid names the whole series and no tool changes or removes a single occurrence, so when the user asks for one, tell them so and ask how to go on instead of acting on the series. To remove an event use delete_event, and for tasks use update_todo. Returns the event's `uid`. For a one-day full-day event, set `wholeDay` to true and set `start` and `end` to the same calendar day. Any update of an event with attendees rewrites them as bare addresses, dropping their names and replies (accepted/declined). A change to a series applies to every occurrence, and a new `start` or `end` moves the series' first occurrence, so passing one occurrence's dates from list_events drops every earlier occurrence.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		description: z.string().optional(),
		end: eventEndSchema.optional(),
		location: z.string().optional(),
		organizer: emailAddressOrEmptySchema
			.optional()
			.describe(
				"Organizer email (no mailto:); pass to set or change ORGANIZER, or an empty string to remove it (only when the event has no attendees). Omit to leave it as stored."
			),
		recurrenceRule: recurrenceRuleSchema
			.optional()
			.describe(
				"With `freq`, replaces the stored repeat rule as a whole: fields left out are not kept. Without `freq`, changes only the fields passed and keeps the stored rule's other fields, e.g. `{interval: 2}` makes a weekly series repeat every other week on the same days, keeping its `count` or `until`; a passed `count` replaces a stored `until` and the other way round. Stored rule parts without a field here (such as BYSETPOS) are dropped either way. An event that does not repeat needs `freq`."
			),
		reminderBefore: reminderBeforeSchema
			.nullable()
			.optional()
			.describe(
				"Display reminder before the event start, as ISO 8601 duration in weeks, days, hours, minutes or seconds (e.g. P3D, PT30M). Replaces the event's existing display reminders; email and audio reminders are kept. Pass null to remove the display reminders."
			),
		start: eventStartSchema.optional(),
		attendees: z
			.array(emailAddressSchema)
			.optional()
			.describe(
				"The complete new attendee list (no mailto:): it replaces the stored one, so get the current attendees from list_events and include everyone who should stay. On a recurring event it replaces the attendees of every occurrence, including occurrences that list_events shows with their own attendees. An empty list removes all attendees. Omit to leave them as stored. Requires an organizer."
			),
		summary: z.string().optional(),
		timeZone: timeZoneSchema
			.optional()
			.describe(
				timeZoneDescription(
					"Sets or changes the zone the event is stored in and keeps its times as instants; with a new `start`, `start` must carry the zone's offset on that date. Omit it to keep the event's zone: a new `start` is then written as local time in that zone."
				)
			),
		transparent: transparentSchema
			.nullable()
			.optional()
			.describe(
				"Mark the event as free (true) or busy (false). Pass null to clear the free/busy status."
			),
		uid: z
			.string()
			.describe(
				"Unique identifier of the event to update (obtained from list_events)"
			),
		wholeDay: z
			.boolean()
			.optional()
			.describe("Update whether this is a whole-day event"),
	},
	name: "update_event",
	returns:
		"The unique ID of the updated event. When `attendees` removed or added anyone on occurrences of a series that had their own attendees, a further text item names each such occurrence by its start, with who was removed and added there. When a call that sets `start` or `recurrenceRule` without `timeZone` leaves a repeating timed event without a time zone, a last text item says so and how to keep its local time.",
} as const;

type CustomFields = Record<string, string | string[]>;

// Merge organizer/attendees into the event's stored customFields (ts-caldav
// keeps properties it doesn't model there) without touching other fields.
// An empty organizer or attendee list removes the stored value.
function mergeSchedulingFields(
	stored: CustomFields | undefined,
	organizer: string | undefined,
	attendees: string[] | undefined
): CustomFields {
	const current = readScheduling(stored);
	const nextOrganizer = organizer ?? current.organizer;
	const nextAttendees = attendees ?? current.attendees;
	assertOrganizerForAttendees(nextOrganizer, nextAttendees);

	const { organizer: _organizer, attendee: _attendee, ...rest } = stored ?? {};
	return {
		...rest,
		...(nextOrganizer && { organizer: toCalAddress(nextOrganizer) }),
		...(nextAttendees.length > 0 && {
			attendee: nextAttendees.map(toCalAddress),
		}),
	};
}

// The scheduling fields, then TRANSP, applied to the stored customFields.
function nextCustomFields(
	stored: CustomFields | undefined,
	organizer: string | undefined,
	attendees: string[] | undefined,
	transparent: boolean | null | undefined
): CustomFields | undefined {
	const scheduled =
		organizer !== undefined || attendees !== undefined
			? mergeSchedulingFields(stored, organizer, attendees)
			: stored;
	return updatedCustomFields(scheduled, transparent) ?? scheduled;
}

// What this call changes on the series, for the overrides that showed the
// master's old value and, for the attendees, for every override
// (`inheritToOverrides`). Times and the recurrence rule
// stay with each override.
function seriesChange(
	args: UpdateEventInput,
	alarms: Alarm[] | undefined,
	customFields: CustomFields | undefined
): SeriesChange {
	const { summary, description, location, reminderBefore } = args;
	const changedCustom = [
		args.organizer !== undefined && "organizer",
		args.attendees !== undefined && "attendee",
		args.transparent !== undefined && "transp",
	].filter((name) => name !== false);
	return {
		...(summary !== undefined && { summary }),
		...(description !== undefined && { description }),
		...(location !== undefined && { location }),
		...(reminderBefore !== undefined && { alarms }),
		...(args.attendees !== undefined && {
			seriesOrganizer: customFields?.organizer,
		}),
		...(customFields !== undefined &&
			changedCustom.length > 0 && {
				customFields: Object.fromEntries(
					changedCustom.map((name) => [name, customFields[name]])
				),
			}),
	};
}

/**
 * The EXDATEs of a series that moves from one zone to another, each moved
 * with its slot: the slots keep their wall-clock distance from DTSTART, whose
 * instant stays, so a slot whose date has another offset in the new zone
 * moves to another instant.
 */
function shiftedExdates(
	existing: Event,
	zone: string | undefined
): Date[] | undefined {
	if (!existing.exdates?.length) {
		return existing.exdates;
	}
	const from = existing.startTzid
		? formatterFor(existing.startTzid)
		: undefined;
	const to = zone ? formatterFor(zone) : undefined;
	const shift =
		wallClockIn(to, existing.start) - wallClockIn(from, existing.start);
	return existing.exdates.map((date) =>
		instantOfWallClock(to, wallClockIn(from, date) + shift)
	);
}

/**
 * The zone this call writes the event's times in (issue #342): the caller's
 * `timeZone`, else the stored zone, else, with a new `start`, the process
 * zone (`chooseTimeZone`). A series with occurrences changed one by one keeps
 * its zone, and an explicit change of it is refused: their RECURRENCE-IDs
 * would no longer name their slots (issue #344).
 */
function zoneFor(
	events: Event[],
	existing: Event,
	args: UpdateEventInput
): string | undefined {
	const zone = chooseTimeZone({
		explicit: args.timeZone,
		start: args.start,
		stored: existing.startTzid,
	});
	if (
		zone === existing.startTzid ||
		!events.some((event) => event.recurrenceId)
	) {
		return zone;
	}
	if (args.timeZone !== undefined) {
		throw new Error(
			"This series has occurrences that were changed one by one, and update_event cannot move such a series to another time zone yet. Nothing was saved. Leave out timeZone to keep the series' current zone."
		);
	}
	return existing.startTzid;
}

/**
 * The stored event with its times in the zone this call chooses (`zoneFor`).
 * `utcSeries` is true when a call that sets `start` or `recurrenceRule`
 * without `timeZone` leaves a repeating timed event in UTC.
 */
function inZone(
	events: Event[],
	existing: Event,
	args: UpdateEventInput,
	wholeDay: boolean | undefined
): { event: Event; utcSeries: boolean } {
	if (wholeDay) {
		return { event: existing, utcSeries: false };
	}
	const zone = zoneFor(events, existing, args);
	const repeats =
		args.recurrenceRule !== undefined || existing.recurrenceRule !== undefined;
	const utcSeries =
		zone === undefined &&
		args.timeZone === undefined &&
		repeats &&
		(args.start !== undefined || args.recurrenceRule !== undefined);
	if (zone === existing.startTzid) {
		return { event: existing, utcSeries };
	}
	const {
		endTzid: _end,
		startTzid: _start,
		exdates: _exdates,
		...rest
	} = existing;
	const exdates = shiftedExdates(existing, zone);
	return {
		event: {
			...rest,
			...(zone !== undefined && { endTzid: zone, startTzid: zone }),
			...(exdates !== undefined && { exdates }),
		},
		utcSeries,
	};
}

/** The tool result: the uid, then what the caller should know. */
function updateResult(
	uid: string,
	attendeeChanges: string[],
	utcSeries: boolean
) {
	const notes = [
		...(attendeeChanges.length > 0
			? [
					`These occurrences had their own attendees and now have the series' list:\n${attendeeChanges.join("\n")}`,
				]
			: []),
		...(utcSeries ? [utcSeriesNote(uid)] : []),
	];
	return {
		content: [uid, ...notes].map((text) => ({ text, type: "text" as const })),
	};
}

export function registerUpdateEvent(
	accounts: Accounts,
	server: McpServer,
	access: AccessLevel = "everything"
) {
	server.registerTool(
		updateEventDefinition.name,
		{
			description:
				updateEventDefinition.description +
				noSendNote(
					access,
					"a change to an event that has attendees, or one that sets or clears `attendees`,"
				),
			inputSchema: z.object(updateEventDefinition.inputSchema),
			annotations: updateEventDefinition.annotations,
		},
		async (args: UpdateEventInput) => {
			const {
				uid,
				summary,
				start,
				end,
				wholeDay,
				description,
				location,
				recurrenceRule,
				reminderBefore,
				transparent,
				organizer,
				attendees,
			} = args;
			refuseAttendees(
				access,
				attendees !== undefined,
				"the call sets or clears the event's attendees"
			);
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);

			// A recurring series' resource also holds its overrides (VEVENTs with
			// a RECURRENCE-ID), in any order. `uid` names the series, so the master
			// is the one to update; a resource with only an override (an
			// invitation to one occurrence) updates that one, as before.
			const events = await eventsByUid(client, calendarUrl, uid);
			const existing = events.find((event) => !event.recurrenceId) ?? events[0];
			if (!existing) {
				throw new Error(`Event not found: ${uid}`);
			}
			// Overrides count too: an attendee of one occurrence is emailed as well.
			refuseAttendees(
				access,
				events.some(hasAttendees),
				"the event has attendees"
			);

			const effectiveWholeDay = wholeDay ?? existing.wholeDay;
			const { event: zoned, utcSeries } = inZone(
				events,
				existing,
				args,
				effectiveWholeDay
			);
			const alarms = updatedAlarms(
				existing.alarms && writableAlarms(existing.alarms),
				reminderBefore,
				summary ?? existing.summary
			);
			const customFields = nextCustomFields(
				existing.customFields,
				organizer,
				attendees,
				transparent
			);

			const { attendeeChanges, ics } = inheritToOverrides(
				events,
				existing,
				seriesChange(args, alarms, customFields)
			);

			const updated = await client.updateEvent(calendarUrl, {
				...zoned,
				// Dates the caller doesn't pass are carried over; reshape them so the
				// writer stores the same days. Explicit values below override these.
				...(effectiveWholeDay && carryOverWholeDayDates(existing)),
				...(summary !== undefined && { summary }),
				...(start !== undefined && {
					start: toEventDate(start, effectiveWholeDay),
				}),
				...(end !== undefined && {
					end: toEventDate(end, effectiveWholeDay),
				}),
				...(wholeDay !== undefined && { wholeDay }),
				...(description !== undefined && { description }),
				...(location !== undefined && { location }),
				...(recurrenceRule !== undefined && {
					recurrenceRule: mergeRecurrenceRule(
						existing,
						recurrenceRule,
						effectiveWholeDay
					),
				}),
				...(alarms !== undefined && { alarms }),
				...(customFields !== undefined && { customFields }),
				...(ics !== undefined && { ics }),
			});

			return updateResult(updated.uid, attendeeChanges, utcSeries);
		}
	);
}
