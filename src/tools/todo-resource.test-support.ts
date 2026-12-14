import { McpServer } from "@modelcontextprotocol/server";
import ICAL from "ical.js";
import { CalDAVClient } from "ts-caldav";
import { vi } from "vitest";
import type { Accounts } from "../accounts.js";
import { singleAccount } from "../accounts.js";

// A recurring task stored as one resource: a weekly series and an override
// of one occurrence (issue #313).

export const seriesMaster = [
	"BEGIN:VTODO",
	"UID:todo-1",
	"DTSTAMP:20261201T090000Z",
	"DTSTART:20261203T090000Z",
	"RRULE:FREQ=WEEKLY",
	"SUMMARY:Water plants",
	"STATUS:NEEDS-ACTION",
	"END:VTODO",
];

export const override = [
	"BEGIN:VTODO",
	"UID:todo-1",
	"DTSTAMP:20261201T090000Z",
	"RECURRENCE-ID:20261210T090000Z",
	"DTSTART:20261210T090000Z",
	"SUMMARY:Water plants (this week)",
	"STATUS:NEEDS-ACTION",
	"END:VTODO",
];

export function resource(...vtodos: string[][]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example Corp//Calendar//EN",
		...vtodos.flat(),
		"END:VCALENDAR",
	].join("\r\n");
}

function multistatus(ics: string): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	<d:response>
		<d:href>/f/tasks/todo-1.ics</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"abc123"</d:getetag>
				<cal:calendar-data>${ics}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>
</d:multistatus>`;
}

type Handler = (args: { calendarUrl: string; uid: string }) => Promise<unknown>;

/**
 * Runs a todo tool through ts-caldav's own reader and writer, with only the
 * HTTP calls stubbed, and returns the VTODOs of the one resource it writes by
 * RECURRENCE-ID ("master" for the one without).
 */
export async function writtenTodos<Args extends object>(
	register: (accounts: Accounts, server: McpServer) => void,
	storedIcs: string,
	args: Args
): Promise<Record<string, ICAL.Component>> {
	const client = new CalDAVClient({
		auth: { password: "secret", type: "basic", username: "user" },
		baseUrl: "https://caldav.example.com",
	});
	vi.spyOn(client, "report").mockResolvedValue(multistatus(storedIcs));
	vi.spyOn(client, "getCtag").mockResolvedValue("ctag");
	const put = vi
		.spyOn(client, "mkIcsPut")
		.mockResolvedValue({ data: "", headers: {}, status: 204 });

	let handler: Handler | undefined;
	const server = new McpServer({ name: "test-server", version: "0.1.0" });
	server.registerTool = vi.fn((_name: string, _config: unknown, h: Handler) => {
		handler = h;
	}) as unknown as typeof server.registerTool;
	register(singleAccount(client), server);
	if (!handler) {
		throw new Error("handler not registered");
	}
	await handler({ calendarUrl: "/f/tasks/", uid: "todo-1", ...args });

	const [written, ...more] = put.mock.calls.map((call) => call[1]);
	if (written === undefined || more.length > 0) {
		throw new Error(`expected one write, got ${put.mock.calls.length}`);
	}
	const vcalendar = new ICAL.Component(ICAL.parse(written));
	return Object.fromEntries(
		vcalendar
			.getAllSubcomponents("vtodo")
			.map((vtodo) => [
				vtodo.getFirstPropertyValue("recurrence-id")?.toString() ?? "master",
				vtodo,
			])
	);
}

export const text = (vtodo: ICAL.Component | undefined, name: string) =>
	vtodo?.getFirstPropertyValue(name)?.toString();
