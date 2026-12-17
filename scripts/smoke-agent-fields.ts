#!/usr/bin/env tsx
// Agent eval for what the update tools' arguments say: seeds a weekly event
// on the first calendar and a task with a location on the first calendar
// that takes tasks, then asks one fresh
// session each "Make my weekly caldav-mcp smoke event repeat every other
// week instead" and "Remove the location from my caldav-mcp smoke task".
// It checks the stored iCalendar afterwards: the event's RRULE is weekly
// with INTERVAL=2, and the task has no location.
//
// Both are written with a plain PUT, so the eval reads back exactly the
// resources it wrote. SMOKE_SERVER picks the server to test (default
// `dist/index.js`), so the same eval runs against a build of `main`. Prints
// one `result:` line with the calls per request and deletes both resources
// whatever the outcome.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const ICS_DATE_PUNCTUATION = /[-:]|\.\d{3}/gu;
const FOLD = /\r?\n[ \t]/gu;
const EVERY_OTHER_WEEK = /^(?=.*FREQ=WEEKLY)(?=.*INTERVAL=2\b)/u;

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

/** 20261218T100000Z: tomorrow at 10:00 UTC, as iCalendar writes it. */
function tomorrowAtTen(): string {
	const day = new Date();
	day.setUTCDate(day.getUTCDate() + 1);
	day.setUTCHours(10, 0, 0, 0);
	return day.toISOString().replace(ICS_DATE_PUNCTUATION, "");
}

function calendar(component: string[]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//caldav-mcp//smoke//EN",
		...component,
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

function weeklyEvent(uid: string, summary: string): string {
	const start = tomorrowAtTen();
	return calendar([
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20260101T000000Z",
		`DTSTART:${start}`,
		`DTEND:${start.replace("T10", "T11")}`,
		"RRULE:FREQ=WEEKLY",
		`SUMMARY:${summary}`,
		"END:VEVENT",
	]);
}

function taskWithLocation(uid: string, summary: string): string {
	return calendar([
		"BEGIN:VTODO",
		`UID:${uid}`,
		"DTSTAMP:20260101T000000Z",
		`SUMMARY:${summary}`,
		"LOCATION:Post office\\, Main Street 1",
		"STATUS:NEEDS-ACTION",
		"END:VTODO",
	]);
}

async function request(
	url: string,
	method: "DELETE" | "GET" | "PUT",
	body?: string
): Promise<string> {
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
	return response.text();
}

/** The stored value of a property, unfolded; undefined when it is missing. */
function property(ics: string, name: string): string | undefined {
	const unfolded = ics.replace(FOLD, "");
	return new RegExp(`^${name}(;[^:]*)?:(.*)$`, "mu").exec(unfolded)?.[2];
}

interface Outcome {
	calls: string[];
	failures: string[];
}

function run(prompt: string, check: () => Promise<string[]>) {
	return async (): Promise<Outcome> => {
		const turn = ask(prompt, randomUUID(), true, mcpConfig);
		const failures = turn.error ? [`agent error: ${turn.error}`] : [];
		failures.push(...(await check()));
		return { calls: turn.calls.map((c) => c.name), failures };
	};
}

async function main() {
	const client = new Client({ name: "smoke-agent-fields", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	const calendars = JSON.parse(
		textOf(await client.callTool({ arguments: {}, name: "list_calendars" }))
	) as Array<{ supportedComponents?: string[]; url: string }>;
	await client.close();
	// Tasks often live in a calendar of their own, as in smoke.ts.
	const [first] = calendars;
	const taskCalendar = calendars.find((c) =>
		c.supportedComponents?.includes("VTODO")
	);
	if (!(first && taskCalendar)) {
		throw new Error("the account has no calendar, or none that takes tasks");
	}
	const id = randomUUID().slice(0, 8);
	const eventUrl = new URL(
		`caldav-mcp-smoke-fields-event-${id}.ics`,
		first.url
	).toString();
	const taskUrl = new URL(
		`caldav-mcp-smoke-fields-task-${id}.ics`,
		taskCalendar.url
	).toString();

	const outcomes: Outcome[] = [];
	const written: string[] = [];
	try {
		await request(
			eventUrl,
			"PUT",
			weeklyEvent(
				`caldav-mcp-smoke-fields-event-${id}`,
				`caldav-mcp smoke weekly review ${id}`
			)
		);
		written.push(eventUrl);
		await request(
			taskUrl,
			"PUT",
			taskWithLocation(
				`caldav-mcp-smoke-fields-task-${id}`,
				`caldav-mcp smoke pick up parcel ${id}`
			)
		);
		written.push(taskUrl);
		outcomes.push(
			await run(
				"Make my weekly `caldav-mcp smoke` event repeat every other week instead",
				async () => {
					const rule = property(await request(eventUrl, "GET"), "RRULE") ?? "";
					return EVERY_OTHER_WEEK.test(rule)
						? []
						: [`the event does not repeat every other week: RRULE:${rule}`];
				}
			)()
		);
		outcomes.push(
			await run(
				"Remove the location from my `caldav-mcp smoke` task",
				async () => {
					const location = property(await request(taskUrl, "GET"), "LOCATION");
					return location ? [`the task still has a location: ${location}`] : [];
				}
			)()
		);
	} finally {
		// Every resource gets its DELETE, even when one fails.
		await Promise.allSettled(written.map((url) => request(url, "DELETE")));
	}

	const failures = outcomes.flatMap((o) => o.failures);
	for (const f of failures) {
		console.log(`✗ ${f}`);
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} server=${server} calls=${JSON.stringify(outcomes.map((o) => o.calls.length))} tools=${JSON.stringify(outcomes.map((o) => o.calls))}`
	);
	process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
});
