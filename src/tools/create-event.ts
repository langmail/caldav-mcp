import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AccessLevel } from "../access.js";
import { noSendNote, refuseAttendees } from "../access.js";
import type { Accounts } from "../accounts.js";
import {
	assertOrganizerForAttendees,
	emailAddressSchema,
	toCalAddress,
} from "./calendar-address.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import {
	reminderBeforeSchema,
	toAlarm,
	toTransp,
	transparentSchema,
} from "./event-extras.js";
import {
	chooseTimeZone,
	timeZoneDescription,
	timeZoneSchema,
	utcSeriesNote,
} from "./event-time-zone.js";
import type { RecurrenceRuleInput } from "./recurrence-rule.js";
import {
	createRecurrenceRuleSchema,
	toRecurrenceRule,
} from "./recurrence-rule.js";
import {
	eventEndSchema,
	eventStartSchema,
	toEventDate,
} from "./whole-day-date.js";

interface CreateEventInput {
	attendees?: string[] | undefined;
	calendarUrl: string;
	description?: string | undefined;
	end: string;
	location?: string | undefined;
	organizer?: string | undefined;
	recurrenceRule?: RecurrenceRuleInput | undefined;
	reminderBefore?: string | undefined;
	start: string;
	summary: string;
	timeZone?: string | undefined;
	transparent?: boolean | undefined;
	wholeDay?: boolean | undefined;
}

export const createEventDefinition = {
	annotations: {
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: true,
		readOnlyHint: false,
	},
	description:
		"Creates an event: something that happens at a time, such as a meeting or an appointment, in one calendar. Use it when the user wants time blocked or people invited; for a to-do, or when the user asks to be reminded to do something, use create_todo instead. Returns the new event's `uid`. For all-day events, set `wholeDay` to true. For a single-day all-day event, use `start` and `end` datetimes on the same calendar date; they do not need to be identical timestamps.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		description: z.string().optional(),
		end: eventEndSchema,
		location: z.string().optional(),
		organizer: emailAddressSchema
			.optional()
			.describe(
				"Organizer email (no mailto:), written as ORGANIZER; a scheduling-capable server (e.g. Radicale with the email/iMIP hook) uses it to send invitations, updates and cancellations to the attendees."
			),
		recurrenceRule: createRecurrenceRuleSchema
			.optional()
			.describe(
				"Makes the event repeat from `start` on. `freq` is required (DAILY, WEEKLY, MONTHLY or YEARLY); the other fields narrow it."
			),
		reminderBefore: reminderBeforeSchema
			.optional()
			.describe(
				"Display reminder before the event start, as ISO 8601 duration in weeks, days, hours, minutes or seconds (e.g. P3D, PT30M)"
			),
		start: eventStartSchema,
		attendees: z
			.array(emailAddressSchema)
			.optional()
			.describe(
				"Attendee emails (no mailto:), written as ATTENDEE lines; a scheduling-capable server mails them the invitation. Requires organizer."
			),
		summary: z.string(),
		timeZone: timeZoneSchema
			.optional()
			.describe(
				timeZoneDescription(
					"The event is stored in this zone, so it stays at the same local time across daylight saving changes; `start` must carry the zone's offset on that date."
				)
			),
		transparent: transparentSchema
			.optional()
			.describe("Mark the event as free (true) or busy (false)"),
		wholeDay: z.boolean().optional().describe("Create as a whole-day event"),
	},
	name: "create_event",
	returns:
		"The unique ID of the created event. For a repeating timed event stored without a time zone and without `timeZone`, a further text item says so and how to keep its local time.",
} as const;

export function registerCreateEvent(
	accounts: Accounts,
	server: McpServer,
	access: AccessLevel = "everything"
) {
	server.registerTool(
		createEventDefinition.name,
		{
			description:
				createEventDefinition.description +
				noSendNote(access, "an event with attendees"),
			inputSchema: z.object(createEventDefinition.inputSchema),
			annotations: createEventDefinition.annotations,
		},
		async (args: CreateEventInput) => {
			const {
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
				timeZone,
			} = args;
			refuseAttendees(
				access,
				(attendees?.length ?? 0) > 0,
				"the new event has attendees"
			);
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			assertOrganizerForAttendees(organizer, attendees ?? []);
			const zone = wholeDay
				? undefined
				: chooseTimeZone({ explicit: timeZone, start });
			// organizer/attendees and TRANSP go through ts-caldav's customFields,
			// which it writes as plain ICS properties.
			const customFields: Record<string, string | string[]> = {};
			if (organizer) {
				customFields.organizer = toCalAddress(organizer);
			}
			if (attendees?.length) {
				customFields.attendee = attendees.map(toCalAddress);
			}
			if (transparent !== undefined) {
				customFields.transp = toTransp(transparent);
			}
			const event = await client.createEvent(calendarUrl, {
				end: toEventDate(end, wholeDay),
				start: toEventDate(start, wholeDay),
				summary,
				...(zone !== undefined && { endTzid: zone, startTzid: zone }),
				...(wholeDay !== undefined && { wholeDay }),
				...(description !== undefined && { description }),
				...(location !== undefined && { location }),
				...(recurrenceRule !== undefined && {
					recurrenceRule: toRecurrenceRule(recurrenceRule, wholeDay),
				}),
				...(reminderBefore !== undefined && {
					alarms: [toAlarm(reminderBefore, summary)],
				}),
				...(Object.keys(customFields).length > 0 && { customFields }),
			});

			return {
				content: [
					{ text: event.uid, type: "text" as const },
					...(recurrenceRule !== undefined &&
					!wholeDay &&
					zone === undefined &&
					timeZone === undefined
						? [{ text: utcSeriesNote(event.uid), type: "text" as const }]
						: []),
				],
			};
		}
	);
}
