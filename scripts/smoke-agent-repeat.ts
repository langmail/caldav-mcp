#!/usr/bin/env tsx
// Agent eval for changing how a series repeats, in two cases. `weekly`
// (issue #325) seeds a weekly sync on Mondays that ends on a set date, then
// asks "Make the weekly sync every other week." A right answer leaves the
// stored series repeating every two weeks, still on Mondays, still ending on
// that date. `month-end` (issue #332) seeds a report on the last weekday of
// each month, six times, a rule no tool input can express (BYSETPOS), and
// asks to make it every other month. A right answer keeps BYSETPOS, the days
// and the count, and adds INTERVAL=2.
//
// Each series is written as raw ICS with a PUT, so its rule is exactly the
// one under test, and read back with a GET of the same resource. SMOKE_SERVER
// picks the server to test (default `dist/index.js`), so the same eval runs
// against a build of `main`; SMOKE_CASE=weekly|month-end runs one case.
// Prints one `result: … case=<case>` line per case and deletes the series and
// anything the agent created with its summary, whatever the outcome.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import ICAL from "ical.js";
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

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;

/** The next Monday at least one day ahead, at 09:00 UTC. */
function nextMonday(): Date {
	const d = new Date(Date.now() + DAY);
	d.setUTCHours(9, 0, 0, 0);
	while (d.getUTCDay() !== 1) {
		d.setTime(d.getTime() + DAY);
	}
	return d;
}

// The separators and milliseconds an ISO 8601 date-time has and ICS lacks.
const NOT_ICS = /[-:]|\.\d{3}/gu;

/** An ICS UTC date-time, such as 20261210T090000Z. */
function icsTime(date: Date): string {
	return date.toISOString().replace(NOT_ICS, "");
}

function seriesIcs(
	uid: string,
	summary: string,
	first: Date,
	rrule: string
): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//caldav-mcp//smoke//EN",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		`DTSTAMP:${icsTime(new Date())}`,
		`DTSTART:${icsTime(first)}`,
		`DTEND:${icsTime(new Date(first.getTime() + 30 * 60 * 1000))}`,
		`RRULE:${rrule}`,
		`SUMMARY:${summary}`,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

function resourceUrl(calendarUrl: string, uid: string): URL {
	const base = new URL(calendarUrl, env("CALDAV_BASE_URL"));
	return new URL(`${uid}.ics`, base.href.endsWith("/") ? base : `${base}/`);
}

const auth = () =>
	`Basic ${Buffer.from(`${env("CALDAV_USERNAME")}:${env("CALDAV_PASSWORD")}`).toString("base64")}`;

async function put(calendarUrl: string, uid: string, ics: string) {
	const href = resourceUrl(calendarUrl, uid);
	const response = await fetch(href, {
		body: ics,
		headers: {
			Authorization: auth(),
			"Content-Type": "text/calendar; charset=utf-8",
			"If-None-Match": "*",
		},
		method: "PUT",
	});
	if (!response.ok) {
		throw new Error(`seeding the series: ${response.status} ${href}`);
	}
}

/** The stored series' RRULE, or why there is none. */
async function storedRule(
	calendarUrl: string,
	uid: string
): Promise<ICAL.Recur | string> {
	const response = await fetch(resourceUrl(calendarUrl, uid), {
		headers: { Authorization: auth() },
	});
	if (!response.ok) {
		return `the series is gone (${response.status})`;
	}
	const vevent = new ICAL.Component(
		ICAL.parse(await response.text())
	).getFirstSubcomponent("vevent");
	const rule = vevent?.getFirstPropertyValue("rrule");
	return rule instanceof ICAL.Recur ? rule : "the series has no RRULE";
}

function checkWeekly(rule: ICAL.Recur, until: Date): string[] {
	const failures: string[] = [];
	const text = rule.toString();
	if (rule.freq !== "WEEKLY") {
		failures.push(`expected FREQ=WEEKLY: ${text}`);
	}
	if (rule.interval !== 2) {
		failures.push(`expected INTERVAL=2: ${text}`);
	}
	if (JSON.stringify(rule.parts.BYDAY ?? []) !== '["MO"]') {
		failures.push(`expected BYDAY=MO: ${text}`);
	}
	if (rule.until?.toJSDate().getTime() !== until.getTime()) {
		failures.push(`expected UNTIL=${icsTime(until)}: ${text}`);
	}
	if (rule.count) {
		failures.push(`expected no COUNT: ${text}`);
	}
	return failures;
}

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR"];

function checkMonthEnd(rule: ICAL.Recur): string[] {
	const failures: string[] = [];
	const text = rule.toString();
	if (rule.freq !== "MONTHLY") {
		failures.push(`expected FREQ=MONTHLY: ${text}`);
	}
	if (rule.interval !== 2) {
		failures.push(`expected INTERVAL=2: ${text}`);
	}
	const days = [...(rule.parts.BYDAY ?? [])].map(String).sort();
	if (JSON.stringify(days) !== JSON.stringify([...WEEKDAYS].sort())) {
		failures.push(`expected BYDAY=${WEEKDAYS.join(",")}: ${text}`);
	}
	if (JSON.stringify((rule.parts.BYSETPOS ?? []).map(Number)) !== "[-1]") {
		failures.push(`expected BYSETPOS=-1: ${text}`);
	}
	if (rule.count !== 6) {
		failures.push(`expected COUNT=6: ${text}`);
	}
	if (rule.until) {
		failures.push(`expected no UNTIL: ${text}`);
	}
	return failures;
}

/** The last weekday of next month, at 09:00 UTC. */
function lastWeekdayOfNextMonth(): Date {
	const now = new Date();
	const d = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 0, 9)
	);
	while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
		d.setTime(d.getTime() - DAY);
	}
	return d;
}

interface Case {
	check: (rule: ICAL.Recur) => string[];
	first: Date;
	/** The end of the window the cleanup lists. */
	last: Date;
	name: string;
	prompt: string;
	rrule: string;
	summary: string;
}

function cases(id: string): Case[] {
	const monday = nextMonday();
	const until = new Date(monday.getTime() + 8 * WEEK);
	const monthEnd = lastWeekdayOfNextMonth();
	return [
		{
			check: (rule) => checkWeekly(rule, until),
			first: monday,
			last: until,
			name: "weekly",
			prompt: "Make the weekly sync every other week.",
			rrule: `FREQ=WEEKLY;BYDAY=MO;UNTIL=${icsTime(until)}`,
			summary: `caldav-mcp smoke ${id} weekly sync`,
		},
		{
			check: checkMonthEnd,
			first: monthEnd,
			last: new Date(monthEnd.getTime() + 370 * DAY),
			name: "month-end",
			prompt:
				"My Month-end report is on the last weekday of every month; make it every other month.",
			rrule: `FREQ=MONTHLY;BYDAY=${WEEKDAYS.join(",")};BYSETPOS=-1;COUNT=6`,
			summary: `caldav-mcp smoke ${id} Month-end report`,
		},
	];
}

/** Runs one case and returns its failures and the agent's caldav calls. */
async function runCase(
	client: Client,
	calendarUrl: string,
	c: Case,
	uid: string,
	id: string
): Promise<{ calls: string[]; failures: string[] }> {
	const failures: string[] = [];
	let calls: string[] = [];
	try {
		await put(calendarUrl, uid, seriesIcs(uid, c.summary, c.first, c.rrule));
		const turn = ask(c.prompt, randomUUID(), true, mcpConfig);
		calls = turn.calls.map((call) => call.name);
		if (turn.error) {
			failures.push(`agent error: ${turn.error}`);
		}
		const rule = await storedRule(calendarUrl, uid);
		failures.push(...(typeof rule === "string" ? [rule] : c.check(rule)));
	} finally {
		await client.callTool({
			arguments: { calendarUrl, uid },
			name: "delete_event",
		});
		// Any event the agent made in the series' place, by the run id in its summary.
		const listed = JSON.parse(
			textOf(
				await client.callTool({
					arguments: {
						calendarUrl,
						end: new Date(c.last.getTime() + DAY).toISOString(),
						start: new Date(c.first.getTime() - DAY).toISOString(),
					},
					name: "list_events",
				})
			)
		) as Array<{ summary?: string; uid: string }>;
		const made = [
			...new Set(
				listed.filter((e) => e.summary?.includes(id)).map((e) => e.uid)
			),
		];
		await Promise.all(
			made.map((each) =>
				client.callTool({
					arguments: { calendarUrl, uid: each },
					name: "delete_event",
				})
			)
		);
	}
	return { calls, failures };
}

async function main() {
	const id = randomUUID().slice(-8);
	const only = process.env.SMOKE_CASE;
	const selected = cases(id).filter((c) => !only || c.name === only);
	if (selected.length === 0) {
		throw new Error(`unknown SMOKE_CASE: ${only}`);
	}

	const client = new Client({ name: "smoke-agent-repeat", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	let failed = false;
	try {
		const [calendar] = JSON.parse(
			textOf(await client.callTool({ arguments: {}, name: "list_calendars" }))
		) as Array<{ url: string }>;
		if (!calendar) {
			throw new Error("the account has no calendar");
		}
		// One case after the other, so no agent sees another case's series.
		const passed = await selected.reduce<Promise<boolean>>(
			async (before, c) => {
				const ok = await before;
				const uid = `caldav-mcp-smoke-${randomUUID()}`;
				const { calls, failures } = await runCase(
					client,
					calendar.url,
					c,
					uid,
					id
				);
				for (const f of failures) {
					console.log(`✗ ${f}`);
				}
				console.log(
					`result: ${failures.length ? "fail" : "pass"} case=${c.name} server=${server} calls=${JSON.stringify([calls.length])} tools=${JSON.stringify(calls)}`
				);
				return failures.length === 0 && ok;
			},
			Promise.resolve(true)
		);
		failed = !passed;
	} finally {
		await client.close();
	}
	process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
});
