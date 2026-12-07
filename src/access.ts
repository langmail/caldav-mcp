// Access levels: what an agent may do through this server, set by the user
// with --access or MCP_ACCESS (the names, values and default are imap-mcp's).
// Each level allows what the levels below it allow.
//
//   read-only    reads the calendars.
//   no-send      also changes them, but never in a way that may email other
//                people: an event write that involves attendees is refused.
//   everything   also changes events with attendees, which a scheduling
//                server may email.
//
// A tool outside the level is left out of the tool list. A client may still
// call it from a list it cached at a higher level; that call gets an in-band
// `isError` result that says why, rather than the SDK's "Tool X disabled",
// which gives the agent no reason and no next step.
import { parseArgs } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const ACCESS_LEVELS = ["read-only", "no-send", "everything"] as const;

export type AccessLevel = (typeof ACCESS_LEVELS)[number];

const DEFAULT_ACCESS: AccessLevel = "everything";

// The level of every tool. Registering a tool that has none here fails, so
// every test that builds the server fails until it gets one.
const TOOL_ACCESS: Record<string, AccessLevel> = {
	complete_todo: "no-send",
	create_event: "no-send",
	create_todo: "no-send",
	delete_event: "no-send",
	delete_todo: "no-send",
	list_calendars: "read-only",
	list_events: "read-only",
	list_todos: "read-only",
	update_event: "no-send",
	update_todo: "no-send",
};

const isAccessLevel = (raw: string): raw is AccessLevel =>
	(ACCESS_LEVELS as readonly string[]).includes(raw);

/** Reads the level from `--access`, else `MCP_ACCESS`, else the default. */
export function parseAccess(
	argv: readonly string[],
	env: NodeJS.ProcessEnv
): AccessLevel {
	// Not strict: the server takes other arguments, such as --http.
	const { values } = parseArgs({
		allowPositionals: true,
		args: [...argv],
		options: { access: { type: "string" } },
		strict: false,
	});
	// A bare `--access` comes back as true: an empty level, not an unset one.
	let flag: string | undefined;
	if (values.access !== undefined) {
		flag = typeof values.access === "string" ? values.access.trim() : "";
	}
	const raw = flag ?? (env.MCP_ACCESS?.trim() || DEFAULT_ACCESS);
	if (isAccessLevel(raw)) {
		return raw;
	}
	throw new Error(
		`MCP_ACCESS (--access): "${raw}" is not an access level; use ${ACCESS_LEVELS.join(", ")}`
	);
}

const allows = (level: AccessLevel, tool: string): boolean =>
	ACCESS_LEVELS.indexOf(TOOL_ACCESS[tool] ?? "everything") <=
	ACCESS_LEVELS.indexOf(level);

const RESTART_HINT =
	"The user can change the access level by restarting caldav-mcp with another --access or MCP_ACCESS value.";

function refusalText(tool: string, level: AccessLevel): string {
	return `${tool} is not available: the user started caldav-mcp with the ${level} access level, which lets the agent read calendars and tasks but not change anything. Nothing was changed. ${RESTART_HINT}`;
}

/**
 * Offers only the tools `level` allows. Call right after constructing the
 * server, before any tool is registered.
 */
export function restrictToAccess(server: McpServer, level: AccessLevel): void {
	const excluded = new Set<string>();
	const register = server.registerTool.bind(server);
	// A tool outside the level is still registered, but disabled, so the SDK
	// leaves it out of tools/list.
	server.registerTool = ((name: string, ...rest: unknown[]) => {
		if (!Object.hasOwn(TOOL_ACCESS, name)) {
			throw new Error(
				`Tool ${name} has no access level: add it to TOOL_ACCESS in src/access.ts`
			);
		}
		const registered = (register as (...args: unknown[]) => unknown)(
			name,
			...rest
		) as ReturnType<McpServer["registerTool"]>;
		if (!allows(level, name)) {
			excluded.add(name);
			registered.disable();
		}
		return registered;
	}) as McpServer["registerTool"];

	// McpServer installs its tools/call handler with the first tool. Wrap it as
	// it is installed, so a call to an excluded tool is answered here.
	const lowLevel = server.server;
	const setRequestHandler = lowLevel.setRequestHandler.bind(lowLevel);
	lowLevel.setRequestHandler = ((schema: unknown, handler: unknown) => {
		if (schema !== CallToolRequestSchema) {
			return (setRequestHandler as (...args: unknown[]) => unknown)(
				schema,
				handler
			);
		}
		const call = handler as (
			request: { params?: { name?: unknown } },
			extra: unknown
		) => unknown;
		return setRequestHandler(CallToolRequestSchema, (request, extra) => {
			const { name } = request.params;
			if (excluded.has(name)) {
				const result: CallToolResult = {
					content: [{ text: refusalText(name, level), type: "text" }],
					isError: true,
				};
				return result;
			}
			return call(request, extra) as Promise<CallToolResult>;
		});
	}) as typeof lowLevel.setRequestHandler;
}

/**
 * The sentence the event tools' descriptions gain under `no-send`, or
 * nothing at other levels.
 */
export function noSendNote(level: AccessLevel, refused: string): string {
	return level === "no-send"
		? ` Under this server's no-send access level, ${refused} is refused, because the CalDAV server may email the other people on the event; the user can make such a change in their calendar app.`
		: "";
}

/**
 * Under `no-send`, refuses an event write that involves attendees, before
 * anything reaches the CalDAV server.
 */
export function refuseAttendees(
	level: AccessLevel,
	hasAttendees: boolean,
	reason: string
): void {
	if (level !== "no-send" || !hasAttendees) {
		return;
	}
	throw new Error(
		`Refused: ${reason}, and the user started caldav-mcp with the no-send access level, under which no change may email other people. Nothing was changed or sent. The user can make this change in their calendar app. ${RESTART_HINT}`
	);
}
