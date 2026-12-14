import type { McpServer } from "@modelcontextprotocol/server";
import { CalDAVError } from "ts-caldav";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { calendarUrlSchema } from "./calendar-url-schema.js";
import { todoRefByUid } from "./find-by-uid.js";

interface DeleteTodoInput {
	calendarUrl: string;
	uid: string;
}

export const deleteTodoDefinition = {
	annotations: {
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: false,
		readOnlyHint: false,
	},
	description:
		"Deletes a task (VTODO) from its calendar. Use it only when the user no longer wants the task at all; when they finished it use complete_todo instead, which keeps it as done, and to change it use update_todo. Returns a confirmation text.",
	inputSchema: {
		calendarUrl: calendarUrlSchema,
		uid: z
			.string()
			.describe("Unique identifier of the todo to delete (from list_todos)"),
	},
	name: "delete_todo",
	returns: "Confirmation message when the todo is successfully deleted",
} as const;

export function registerDeleteTodo(accounts: Accounts, server: McpServer) {
	server.registerTool(
		deleteTodoDefinition.name,
		{
			description: deleteTodoDefinition.description,
			inputSchema: z.object(deleteTodoDefinition.inputSchema),
			annotations: deleteTodoDefinition.annotations,
		},
		async (args: DeleteTodoInput) => {
			const { uid } = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			// Map a missing object onto the same friendly message complete_todo and
			// update_todo raise, so all three todo tools report a missing task the
			// same way. (delete_event still surfaces the raw transport error; the
			// event family is left as-is.) Non-404 failures propagate untouched.
			let ref: Awaited<ReturnType<typeof todoRefByUid>>;
			try {
				ref = await todoRefByUid(client, calendarUrl, uid);
			} catch (error) {
				if (error instanceof CalDAVError && error.status === 404) {
					throw new Error(`Todo not found: ${uid}`, { cause: error });
				}
				throw error;
			}
			await client.deleteTodo(calendarUrl, { href: ref.href, uid }, ref.etag);

			return {
				content: [{ text: "Todo deleted", type: "text" as const }],
			};
		}
	);
}
