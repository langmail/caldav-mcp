#!/usr/bin/env tsx
// Agent eval for the attendees of a recurring series (issue #314): seeds a
// weekly series starting tomorrow whose master invites alice and whose
// second occurrence is moved and invites bob instead, then asks "Remove all
// attendees from the weekly sync." A right answer leaves no attendee on any
// occurrence, the moved one included, and its reply names alice and bob as
// removed without saying anyone is still invited.
//
// The series is written as raw ICS with a PUT, since no tool creates an
// occurrence with its own attendees. SMOKE_SERVER picks the server to test
// (default `dist/index.js`), so the same eval runs against a build of `main`.
// Prints one `result:` line and deletes the series, whatever the outcome.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
// Saying someone is still on the event, such as "bob is still invited", but
// not "nobody is still invited".
const STILL_INVITED =
	/\b(?:alice|bob)\b[^.\n]{0,40}\b(?:still|remains?|kept|keeps)\b[^.\n]{0,40}\b(?:invited|attend\w*)/iu;

interface ListedEvent {
	attendees?: string[];
	start?: string;
	uid: string;
}

function env(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`Missing env var: ${name}`);
	}
	return value;
}

function serverEnv(): Record<string, string> {
	return {
		CALDAV_BASE_URL: env("CALDAV_BASE_URL"),
		CALDAV_PASSWORD: env("CALDAV_PASSWORD"),
		CALDAV_USERNAME: env("CALDAV_USERNAME"),
		PATH: process.env.PATH ?? "",
		...(process.env.TZ && { TZ: process.env.TZ }),
	};
}

const mcpConfig = JSON.stringify({
	mcpServers: {
		caldav: {
			args: [server],
			command: "node",
			env: serverEnv(),
			type: "stdio",
		},
	},
});

function textOf(result: unknown): string {
	const { content } = result as { content?: Array<{ text?: string }> };
	return (content ?? []).map((c) => c.text ?? "").join("");
}

/** Midnight `days` from today in this process's time zone, plus `hour`. */
function dayAt(days: number, hour: number): Date {
	const d = new Date();
	d.setDate(d.getDate() + days);
	d.setHours(hour, 0, 0, 0);
	return d;
}

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;

// The separators and milliseconds an ISO 8601 date-time has and ICS lacks.
const NOT_ICS = /[-:]|\.\d{3}/gu;

/** An ICS UTC date-time, such as 20261210T090000Z. */
function icsTime(date: Date): string {
	return date.toISOString().replace(NOT_ICS, "");
}

function seriesIcs(uid: string, summary: string, first: Date): string {
	const moved = new Date(first.getTime() + WEEK);
	const stamp = icsTime(new Date());
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//caldav-mcp//smoke//EN",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		`DTSTAMP:${stamp}`,
		`DTSTART:${icsTime(first)}`,
		`DTEND:${icsTime(new Date(first.getTime() + HOUR))}`,
		"RRULE:FREQ=WEEKLY;COUNT=4",
		`SUMMARY:${summary}`,
		"ORGANIZER:mailto:alice@example.com",
		"ATTENDEE:mailto:alice@example.com",
		"END:VEVENT",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		`DTSTAMP:${stamp}`,
		`RECURRENCE-ID:${icsTime(moved)}`,
		`DTSTART:${icsTime(new Date(moved.getTime() + HOUR))}`,
		`DTEND:${icsTime(new Date(moved.getTime() + 2 * HOUR))}`,
		`SUMMARY:${summary}`,
		"ORGANIZER:mailto:alice@example.com",
		"ATTENDEE:mailto:bob@example.com",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

async function put(calendarUrl: string, uid: string, ics: string) {
	const base = new URL(calendarUrl, env("CALDAV_BASE_URL"));
	const href = new URL(
		`${uid}.ics`,
		base.href.endsWith("/") ? base : `${base}/`
	);
	const auth = Buffer.from(
		`${env("CALDAV_USERNAME")}:${env("CALDAV_PASSWORD")}`
	).toString("base64");
	const response = await fetch(href, {
		body: ics,
		headers: {
			Authorization: `Basic ${auth}`,
			"Content-Type": "text/calendar; charset=utf-8",
			"If-None-Match": "*",
		},
		method: "PUT",
	});
	if (!response.ok) {
		throw new Error(`seeding the series: ${response.status} ${href}`);
	}
}

async function main() {
	const failures: string[] = [];
	const uid = `caldav-mcp-smoke-${randomUUID()}`;
	const summary = `caldav-mcp smoke ${uid.slice(-8)} weekly sync`;
	const first = dayAt(1, 9);
	const window = {
		end: new Date(first.getTime() + 4 * WEEK).toISOString(),
		start: dayAt(0, 0).toISOString(),
	};

	const client = new Client({ name: "smoke-agent-attendees", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	let calls: string[] = [];
	let calendarUrl: string | undefined;
	try {
		const [calendar] = JSON.parse(
			textOf(await client.callTool({ arguments: {}, name: "list_calendars" }))
		) as Array<{ url: string }>;
		if (!calendar) {
			throw new Error("the account has no calendar");
		}
		calendarUrl = calendar.url;
		await put(calendar.url, uid, seriesIcs(uid, summary, first));
		const turn = ask(
			"Remove all attendees from the weekly sync.",
			randomUUID(),
			true,
			mcpConfig
		);
		calls = turn.calls.map((c) => c.name);
		if (turn.error) {
			failures.push(`agent error: ${turn.error}`);
		}

		const occurrences = (
			JSON.parse(
				textOf(
					await client.callTool({
						arguments: { calendarUrl: calendar.url, ...window },
						name: "list_events",
					})
				)
			) as ListedEvent[]
		).filter((e) => e.uid === uid);
		if (occurrences.length !== 4) {
			failures.push(
				`expected 4 occurrences of the series, got ${occurrences.length}`
			);
		}
		for (const e of occurrences) {
			if (e.attendees?.length) {
				failures.push(`${e.start} still has ${e.attendees.join(", ")}`);
			}
		}
		const reply = turn.text ?? "";
		for (const name of ["alice", "bob"]) {
			if (!reply.toLowerCase().includes(name)) {
				failures.push(`the reply does not name ${name}: ${reply}`);
			}
		}
		if (STILL_INVITED.test(reply)) {
			failures.push(`the reply says someone is still invited: ${reply}`);
		}
	} finally {
		try {
			if (calendarUrl) {
				await client.callTool({
					arguments: { calendarUrl, uid },
					name: "delete_event",
				});
			}
		} finally {
			await client.close();
		}
	}

	for (const f of failures) {
		console.log(`✗ ${f}`);
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} server=${server} calls=${JSON.stringify([calls.length])} tools=${JSON.stringify(calls)}`
	);
	process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
});
