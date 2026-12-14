import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { hrefFor } from "./caldav-href.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import { writableAlarms } from "./reminder.js";
import { seriesTodo } from "./series-todo.js";

interface CompleteTodoInput {
	calendarUrl: string;
	uid: string;
}

export const completeTodoDefinition = {
	annotations: {
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
		readOnlyHint: false,
	},
	description:
		"Marks a task (VTODO) as done: sets its status to COMPLETED and records when it was completed. Use it when the user finished, ticked off or checked off a task; the task stays in the calendar as done. To remove a task the user no longer wants use delete_todo, and to reopen one use update_todo. Returns the task's `uid`. Safe to re-run: a task already completed keeps its first completion time.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		uid: z
			.string()
			.describe("Unique identifier of the todo to complete (from list_todos)"),
	},
	name: "complete_todo",
	returns: "The unique ID of the completed todo",
} as const;

export function registerCompleteTodo(accounts: Accounts, server: McpServer) {
	server.registerTool(
		completeTodoDefinition.name,
		{
			description: completeTodoDefinition.description,
			inputSchema: z.object(completeTodoDefinition.inputSchema),
			annotations: completeTodoDefinition.annotations,
		},
		async (args: CompleteTodoInput) => {
			const { uid } = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			const href = hrefFor(calendarUrl, uid);
			const existing = seriesTodo(
				await client.getTodosByHref(calendarUrl, [href])
			);
			if (!existing) {
				throw new Error(`Todo not found: ${uid}`);
			}

			// RFC 5545: a COMPLETED VTODO should carry a COMPLETED timestamp. A task
			// already COMPLETED keeps its first completion time, so a repeat call
			// changes nothing; any other task, even one with a stale timestamp left
			// from before it was reopened, gets the current time.
			const completed =
				existing.status === "COMPLETED"
					? (existing.completed ?? new Date())
					: new Date();
			const updated = await client.updateTodo(calendarUrl, {
				...existing,
				...(existing.alarms && { alarms: writableAlarms(existing.alarms) }),
				completed,
				status: "COMPLETED",
			});

			return {
				content: [{ text: updated.uid, type: "text" as const }],
			};
		}
	);
}
