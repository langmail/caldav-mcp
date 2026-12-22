import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import { todosByUid } from "./find-by-uid.js";
import { isoDateTime } from "./iso-datetime.js";
import { updatedAlarms } from "./reminder.js";
import { seriesTodo } from "./series-todo.js";
import { updateTextFields } from "./text-fields.js";
import type { TodoStatus } from "./todo-status.js";
import { todoStatusSchema, todoStatusValues } from "./todo-status.js";

interface UpdateTodoInput {
	calendarUrl: string;
	description?: string | undefined;
	due?: string | undefined;
	location?: string | undefined;
	reminderAt?: string | null | undefined;
	start?: string | undefined;
	status?: TodoStatus | undefined;
	summary?: string | undefined;
	uid: string;
}

// `.nullable()` wraps the schema, so the description is set again on the
// wrapper for clients and the generated docs to see it.
const reminderAtSchema = isoDateTime(
	"When the user's devices should notify about the task: a clock time, not an offset from the due date. For \"an hour before it's due\", pass the due time minus one hour. Replaces all existing reminders; `null` removes them; omit to keep them"
);

export const updateTodoDefinition = {
	annotations: {
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: false,
		readOnlyHint: false,
	},
	description:
		"Changes an existing task (VTODO); only the fields provided change. Use it to rename or reschedule a task, set or remove its reminder, or reopen it; to mark a task done use complete_todo, and to remove it use delete_todo. Returns the task's `uid`. `reminderAt` replaces the task's reminders with one at that time, `null` removes all of them, and omitting it keeps them.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		description: updateTextFields.description,
		due: isoDateTime("New due datetime").optional(),
		location: updateTextFields.location,
		reminderAt: reminderAtSchema
			.nullable()
			.optional()
			.describe(reminderAtSchema.description ?? ""),
		start: isoDateTime("New start datetime").optional(),
		status: todoStatusSchema
			.optional()
			.describe(
				`New status: ${todoStatusValues}. To mark a task done use complete_todo. Setting COMPLETED records when the task was completed, unless a completion time is already stored; changing from COMPLETED to another status clears that time. Omit to keep the status.`
			),
		summary: updateTextFields.summary,
		uid: z
			.string()
			.describe("Unique identifier of the todo to update (from list_todos)"),
	},
	name: "update_todo",
	returns: "The unique ID of the updated todo",
} as const;

export function registerUpdateTodo(accounts: Accounts, server: McpServer) {
	server.registerTool(
		updateTodoDefinition.name,
		{
			description: updateTodoDefinition.description,
			inputSchema: z.object(updateTodoDefinition.inputSchema),
			annotations: updateTodoDefinition.annotations,
		},
		async (args: UpdateTodoInput) => {
			const {
				uid,
				summary,
				due,
				start,
				description,
				location,
				reminderAt,
				status,
			} = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);

			const existing = seriesTodo(await todosByUid(client, calendarUrl, uid));
			if (!existing) {
				throw new Error(`Todo not found: ${uid}`);
			}

			// RFC 5545: a COMPLETED VTODO carries a COMPLETED timestamp. Keep status
			// and that timestamp consistent so updating status here can't leave the
			// task in the RFC-incomplete state complete_todo guards against. An
			// existing completion time is preserved (completion happened once);
			// transitioning away drops it. `completed` is pulled out of `existing`
			// so the cleared case omits the property entirely rather than setting it
			// undefined (which exactOptionalPropertyTypes forbids).
			const { completed: priorCompleted, ...base } = existing;
			let completed: Date | undefined;
			if (status === undefined) {
				completed = priorCompleted;
			} else if (status === "COMPLETED") {
				completed = priorCompleted ?? new Date();
			}

			const alarms = updatedAlarms(base.alarms, reminderAt, {
				after: summary ?? base.summary,
				before: base.summary,
			});

			const updated = await client.updateTodo(calendarUrl, {
				...base,
				...(summary !== undefined && { summary }),
				...(due !== undefined && { due: new Date(due) }),
				...(start !== undefined && { start: new Date(start) }),
				...(description !== undefined && { description }),
				...(location !== undefined && { location }),
				...(status !== undefined && { status }),
				...(completed !== undefined && { completed }),
				...(alarms !== undefined && { alarms }),
			});

			return {
				content: [{ text: updated.uid, type: "text" as const }],
			};
		}
	);
}
