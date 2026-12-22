import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import { isoDateTime } from "./iso-datetime.js";
import { reminderAlarm } from "./reminder.js";
import { createTextFields } from "./text-fields.js";
import type { TodoStatus } from "./todo-status.js";
import { todoStatusSchema, todoStatusValues } from "./todo-status.js";

interface CreateTodoInput {
	calendarUrl: string;
	description?: string | undefined;
	due?: string | undefined;
	location?: string | undefined;
	reminderAt?: string | undefined;
	start?: string | undefined;
	status?: TodoStatus | undefined;
	summary: string;
}

export const createTodoDefinition = {
	annotations: {
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
		readOnlyHint: false,
	},
	description:
		'Creates a task (VTODO) in one calendar. Use it for something to do, with or without a deadline, and whenever the user asks to be reminded to do something ("remind me to call the plumber on Friday at 9"); for a meeting or appointment that blocks time use create_event instead. Returns the new task\'s `uid`. Only `summary` is required; a task may have no dates. Use `due` for a deadline and `start` for when work should begin. Use `reminderAt` when the user wants to be reminded ("remind me tomorrow at 9"); a task without it gets no reminder.',
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		description: createTextFields.description,
		due: isoDateTime("Due datetime").optional(),
		location: createTextFields.location,
		reminderAt: isoDateTime(
			"When the user's devices should notify about the task: a clock time, not an offset from the due date. For \"an hour before it's due\", pass the due time minus one hour"
		).optional(),
		start: isoDateTime("Start datetime").optional(),
		status: todoStatusSchema
			.optional()
			.describe(`${todoStatusValues}. Defaults to NEEDS-ACTION when omitted`),
		summary: createTextFields.summary,
	},
	name: "create_todo",
	returns: "The unique ID of the created todo",
} as const;

export function registerCreateTodo(accounts: Accounts, server: McpServer) {
	server.registerTool(
		createTodoDefinition.name,
		{
			description: createTodoDefinition.description,
			inputSchema: z.object(createTodoDefinition.inputSchema),
			annotations: createTodoDefinition.annotations,
		},
		async (args: CreateTodoInput) => {
			const { summary, due, start, description, location, reminderAt, status } =
				args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			const todo = await client.createTodo(calendarUrl, {
				summary,
				...(due !== undefined && { due: new Date(due) }),
				...(start !== undefined && { start: new Date(start) }),
				...(description !== undefined && { description }),
				...(location !== undefined && { location }),
				...(status !== undefined && { status }),
				...(reminderAt !== undefined && {
					alarms: [reminderAlarm(reminderAt, summary)],
				}),
			});

			return {
				content: [{ text: todo.uid, type: "text" as const }],
			};
		}
	);
}
