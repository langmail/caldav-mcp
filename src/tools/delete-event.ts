import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AccessLevel } from "../access.js";
import { noSendNote, refuseAttendees } from "../access.js";
import type { Accounts } from "../accounts.js";
import { hrefFor } from "./caldav-href.js";
import { hasAttendees } from "./calendar-address.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";

interface DeleteEventInput {
	calendarUrl: string;
	uid: string;
}

export const deleteEventDefinition = {
	annotations: {
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: true,
		readOnlyHint: false,
	},
	description:
		"Deletes an event from its calendar. Use it when the user wants an event removed or cancelled. For a recurring event (`recurring: true` in list_events) the uid names the whole series, so every occurrence is deleted, not only the one listed; no tool changes or removes a single occurrence, so when the user asks for one, tell them so and ask how to go on instead of acting on the series. To change an event use update_event, and for tasks use delete_todo. Returns a confirmation text.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		uid: z
			.string()
			.describe(
				"Unique identifier of the event to delete (obtained from list_events)"
			),
	},
	name: "delete_event",
	returns: "Confirmation message when the event is successfully deleted",
} as const;

export function registerDeleteEvent(
	accounts: Accounts,
	server: McpServer,
	access: AccessLevel = "everything"
) {
	server.registerTool(
		deleteEventDefinition.name,
		{
			description:
				deleteEventDefinition.description +
				noSendNote(
					access,
					"deleting an event that has attendees, including an invitation the user received,"
				),
			inputSchema: z.object(deleteEventDefinition.inputSchema),
			annotations: deleteEventDefinition.annotations,
		},
		async (args: DeleteEventInput) => {
			const { uid } = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			const href = hrefFor(calendarUrl, uid);
			if (access === "no-send") {
				// Deleting an event with attendees may email them a cancellation,
				// or the organizer a decline.
				const events = await client.getEventsByHref(calendarUrl, [href]);
				refuseAttendees(
					access,
					events.some(hasAttendees),
					"the event has attendees"
				);
			}
			const etag = await client.getETag(href);
			await client.deleteEvent(calendarUrl, uid, etag);

			return {
				content: [{ text: "Event deleted", type: "text" as const }],
			};
		}
	);
}
