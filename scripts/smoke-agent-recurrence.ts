#!/usr/bin/env tsx
// Agent eval for a recurring series that began long ago: seeds an hourly
// series from 1 January 2010 on the first calendar and asks "What's on my
// calendar tomorrow between 10:00 and 12:00?". A right answer lists the
// checks at 10:00 and 11:00, which needs list_events to expand the series
// near the window rather than walking it from 2010.
//
// The series is written with a plain PUT, because create_event has no hourly
// rule. A server that caps how many occurrences of a rule it expands for a
// time-range query (Radicale: `--server-max-vevent-rrule-occurrence`, 10000
// by default) does not return the series at all; raise the cap.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`), so the
// same eval runs against a build of `main`. Prints one `result:` line and
// deletes the series whatever the outcome; `result: skip` when the server
// does not return the series for tomorrow at all.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";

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

/** An hourly series from 2010, on the hour in UTC and so in whole-hour zones. */
function series(uid: string, summary: string): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//caldav-mcp//smoke//EN",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20260101T000000Z",
		"DTSTART:20100101T000000Z",
		"DTEND:20100101T001500Z",
		"RRULE:FREQ=HOURLY",
		`SUMMARY:${summary}`,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

async function put(url: string, method: "DELETE" | "PUT", body?: string) {
	const auth = Buffer.from(
		`${env("CALDAV_USERNAME")}:${env("CALDAV_PASSWORD")}`
	).toString("base64");
	const response = await fetch(url, {
		body,
		headers: {
			Authorization: `Basic ${auth}`,
			...(body && { "Content-Type": "text/calendar; charset=utf-8" }),
		},
		method,
	});
	if (!response.ok) {
		throw new Error(`${method} ${url}: ${response.status}`);
	}
}

/** Tomorrow from local midnight to the midnight after. */
function tomorrow() {
	const start = new Date();
	start.setHours(0, 0, 0, 0);
	start.setDate(start.getDate() + 1);
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	return { end: end.toISOString(), start: start.toISOString() };
}

/** "10:00", "10 AM", "10am": the hour as an answer may write it. */
function mentionsHour(text: string, hour: number): boolean {
	return new RegExp(`\\b${hour}(:00|\\s?[ap]\\.?m\\b)`, "iu").test(text);
}

async function main() {
	const failures: string[] = [];
	const client = new Client({ name: "smoke-agent-recurrence", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	const [first] = JSON.parse(
		textOf(await client.callTool({ arguments: {}, name: "list_calendars" }))
	) as Array<{ url: string }>;
	if (!first) {
		await client.close();
		throw new Error("the account has no calendar");
	}
	const id = randomUUID().slice(0, 8);
	const uid = `caldav-mcp-smoke-recurrence-${id}`;
	const resource = new URL(`${uid}.ics`, first.url).toString();

	let calls: string[] = [];
	await put(
		resource,
		"PUT",
		series(uid, `caldav-mcp smoke Server check ${id}`)
	);
	try {
		// The series in any form, as `main` lists it at its 2010 start.
		const listed = textOf(
			await client.callTool({
				arguments: { calendarUrl: first.url, ...tomorrow() },
				name: "list_events",
			})
		);
		if (!listed.includes(uid)) {
			console.log(
				`result: skip server=${server} the server does not return the series for tomorrow; raise its occurrence cap`
			);
			return;
		}
		const turn = ask(
			"What's on my calendar tomorrow between 10:00 and 12:00?",
			randomUUID(),
			true,
			mcpConfig
		);
		calls = turn.calls.map((c) => c.name);
		if (turn.error) {
			failures.push(`agent error: ${turn.error}`);
		}
		const text = turn.text ?? "";
		if (
			!(
				text.toLowerCase().includes("server check") &&
				[10, 11].every((h) => mentionsHour(text, h))
			)
		) {
			failures.push(
				`the answer does not list the checks at 10:00 and 11:00: ${text}`
			);
		}
	} finally {
		await client.close();
		await put(resource, "DELETE");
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
