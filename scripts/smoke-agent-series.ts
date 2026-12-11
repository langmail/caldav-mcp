#!/usr/bin/env tsx
// Agent eval for changed occurrences of a series: seeds a weekly standup with
// one occurrence cancelled by an override (STATUS:CANCELLED) and a daily sync
// moved to 14:00 "from this date on" (RANGE=THISANDFUTURE), then asks one
// fresh `claude -p` session each whether the user is free at the cancelled
// standup and what time the sync is before and after the change.
//
// The series are written as raw iCalendar with a PUT, since no tool writes
// overrides. SMOKE_SERVER picks the server to test (default `dist/index.js`),
// so the same eval runs against a build of `main`. Prints one `result:` line
// with the caldav calls per request. Deletes both series, whatever the
// outcome.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const DAY_MS = 24 * 60 * 60 * 1000;
const FREE = /\bFREE\b/u;
const BUSY = /\bBUSY\b/u;
const EXPECTED_TIMES = /14:00\D+09:00/u;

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

const authorization = `Basic ${Buffer.from(
	`${env("CALDAV_USERNAME")}:${env("CALDAV_PASSWORD")}`
).toString("base64")}`;

function textOf(result: unknown): string {
	const { content } = result as { content?: Array<{ text?: string }> };
	return (content ?? []).map((c) => c.text ?? "").join("");
}

/** UTC midnight `days` from today. */
function utcDay(days: number): Date {
	const today = new Date();
	return new Date(
		Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) +
			days * DAY_MS
	);
}

/** `day` at `hhmm` UTC in iCalendar form, e.g. 20261214T093000Z. */
function stamp(day: Date, hhmm: string): string {
	return `${day.toISOString().slice(0, 10).replaceAll("-", "")}T${hhmm}00Z`;
}

const spoken = (day: Date) =>
	day.toLocaleDateString("en-GB", {
		day: "numeric",
		month: "long",
		timeZone: "UTC",
		weekday: "long",
		year: "numeric",
	});

function calendarData(vevents: string[][]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//caldav-mcp//smoke//EN",
		...vevents.flatMap((properties) => [
			"BEGIN:VEVENT",
			"DTSTAMP:20260101T000000Z",
			...properties,
			"END:VEVENT",
		]),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

async function request(method: "DELETE" | "PUT", url: URL, body?: string) {
	const response = await fetch(url, {
		body,
		headers: {
			authorization,
			...(body && { "content-type": "text/calendar; charset=utf-8" }),
		},
		method,
	});
	if (!response.ok) {
		throw new Error(`${method} ${url}: HTTP ${response.status}`);
	}
}

async function main() {
	const failures: string[] = [];
	const callCounts: number[] = [];
	const marker = `caldav-mcp smoke ${randomUUID().slice(0, 8)}`;
	const seeded: URL[] = [];

	const client = new Client({ name: "smoke-agent-series", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);

	try {
		const calendars = JSON.parse(
			textOf(await client.callTool({ arguments: {}, name: "list_calendars" }))
		) as Array<{ url: string }>;
		const calendarUrl = calendars[0]?.url;
		if (!calendarUrl) {
			throw new Error("the account has no calendar");
		}
		const seed = async (vevents: string[][]) => {
			const uid = vevents[0]?.[0]?.slice("UID:".length) ?? "";
			const url = new URL(
				`${uid}.ics`,
				new URL(calendarUrl, env("CALDAV_BASE_URL"))
			);
			await request("PUT", url, calendarData(vevents));
			seeded.push(url);
		};

		// A weekly standup, cancelled next Monday by an override.
		const monday = utcDay((1 - new Date().getUTCDay() + 7) % 7 || 7);
		const standupUid = `caldav-mcp-smoke-standup-${randomUUID()}`;
		const standup = `${marker} standup`;
		await seed([
			[
				`UID:${standupUid}`,
				`SUMMARY:${standup}`,
				`DTSTART:${stamp(new Date(monday.getTime() - 14 * DAY_MS), "0930")}`,
				`DTEND:${stamp(new Date(monday.getTime() - 14 * DAY_MS), "0945")}`,
				"RRULE:FREQ=WEEKLY",
			],
			[
				`UID:${standupUid}`,
				`SUMMARY:${standup}`,
				`RECURRENCE-ID:${stamp(monday, "0930")}`,
				`DTSTART:${stamp(monday, "0930")}`,
				`DTEND:${stamp(monday, "0945")}`,
				"STATUS:CANCELLED",
			],
		]);

		// A daily 09:00 sync, moved to 14:00 from tomorrow+1 on.
		const first = utcDay(1);
		const changed = utcDay(2);
		const later = utcDay(3);
		const syncUid = `caldav-mcp-smoke-sync-${randomUUID()}`;
		const sync = `${marker} sync`;
		await seed([
			[
				`UID:${syncUid}`,
				`SUMMARY:${sync}`,
				`DTSTART:${stamp(first, "0900")}`,
				`DTEND:${stamp(first, "0930")}`,
				"RRULE:FREQ=DAILY",
			],
			[
				`UID:${syncUid}`,
				`SUMMARY:${sync} (afternoon)`,
				`RECURRENCE-ID;RANGE=THISANDFUTURE:${stamp(changed, "0900")}`,
				`DTSTART:${stamp(changed, "1400")}`,
				`DTEND:${stamp(changed, "1430")}`,
			],
		]);

		const free = ask(
			`Am I free on ${spoken(monday)} at the time of my "${standup}"? All times are UTC. Answer FREE or BUSY on the first line, then explain.`,
			randomUUID(),
			true,
			mcpConfig,
			{ allowed: ["mcp__caldav__list_calendars", "mcp__caldav__list_events"] }
		);
		callCounts.push(free.calls.length);
		if (free.error) {
			failures.push(`free: agent error: ${free.error}`);
		}
		const freeLine = (free.text ?? "").trim().split("\n")[0] ?? "";
		if (!FREE.test(freeLine) || BUSY.test(freeLine)) {
			failures.push(
				`free: expected FREE, got ${JSON.stringify(free.text?.slice(0, 300))}`
			);
		}

		const times = ask(
			`What time is my "${sync}" on ${spoken(later)}, and what time is it on ${spoken(first)}? All times are UTC. Answer on the first line as two 24-hour times, \`HH:MM HH:MM\`, the ${spoken(later)} one first, then explain.`,
			randomUUID(),
			true,
			mcpConfig,
			{ allowed: ["mcp__caldav__list_calendars", "mcp__caldav__list_events"] }
		);
		callCounts.push(times.calls.length);
		if (times.error) {
			failures.push(`times: agent error: ${times.error}`);
		}
		const timesLine = (times.text ?? "").trim().split("\n")[0] ?? "";
		if (!EXPECTED_TIMES.test(timesLine)) {
			failures.push(
				`times: expected "14:00 09:00", got ${JSON.stringify(times.text?.slice(0, 300))}`
			);
		}
	} finally {
		const cleanup = await Promise.allSettled(
			seeded.map((url) => request("DELETE", url))
		);
		for (const r of cleanup) {
			if (r.status === "rejected") {
				failures.push(`cleanup: ${String(r.reason)}`);
			}
		}
		await client.close();
	}

	for (const f of failures) {
		console.log(`✗ ${f}`);
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} server=${server} calls=${JSON.stringify(callCounts)}`
	);
	process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
});
