#!/usr/bin/env tsx
// Agent eval for naming each event's calendar: creates three throwaway
// calendars with similar names in the `.env` account, puts one marked event
// in each over the next days, asks for the week across all calendars, and
// checks that the agent pairs every seeded event with the calendar it is on
// and no other.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`), so the same
// eval runs against a build of `main`. Prints one `result:` line with the
// caldav calls. A server that refuses to create calendars prints
// `result: skip`. Deletes the calendars it created, whatever the outcome.
import { randomUUID } from "node:crypto";
import { CalDAVClient } from "ts-caldav";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const MARKER = "caldav-mcp smoke";

interface Seeded {
	calendar: string;
	summary: string;
}

interface Answered {
	calendar?: unknown;
	summary?: unknown;
}

function env(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`Missing env var: ${name}`);
	}
	return value;
}

const auth = {
	password: env("CALDAV_PASSWORD"),
	username: env("CALDAV_USERNAME"),
};
const baseUrl = env("CALDAV_BASE_URL");

function authorization(): string {
	return `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
}

async function request(method: string, url: string, body?: string) {
	const response = await fetch(url, {
		body: body ?? null,
		headers: {
			Authorization: authorization(),
			...(body && { "Content-Type": "application/xml; charset=utf-8" }),
		},
		method,
	});
	if (!response.ok) {
		throw new Error(`${method} ${url}: ${response.status}`);
	}
}

function mkcalendar(name: string): string {
	return `<?xml version="1.0" encoding="utf-8" ?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
	<D:set><D:prop>
		<D:displayname>${name}</D:displayname>
		<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
	</D:prop></D:set>
</C:mkcalendar>`;
}

/** `days` from now at 10:00 in this process's time zone. */
function inDays(days: number, hour = 10): Date {
	const d = new Date();
	d.setDate(d.getDate() + days);
	d.setHours(hour, 0, 0, 0);
	return d;
}

/** The last JSON array in the agent's answer. */
function answeredPairs(text: string): Answered[] {
	const end = text.lastIndexOf("]");
	// The array may hold nested brackets; widen to the first `[` that parses.
	for (
		let i = text.lastIndexOf("[", end);
		i >= 0;
		i = text.lastIndexOf("[", i - 1)
	) {
		try {
			const parsed = JSON.parse(text.slice(i, end + 1));
			if (Array.isArray(parsed)) {
				return parsed as Answered[];
			}
		} catch {
			// Not the array's opening bracket yet.
		}
	}
	return [];
}

function same(a: unknown, b: string): boolean {
	return typeof a === "string" && a.trim().toLowerCase() === b.toLowerCase();
}

/** What is wrong with the agent's pairs of event and calendar. */
function check(answer: string, seeded: Seeded[]): string[] {
	const answered = answeredPairs(answer);
	return seeded.flatMap(({ calendar, summary }) => {
		const entries = answered.filter(
			(a) => typeof a.summary === "string" && a.summary.includes(summary)
		);
		if (entries.length !== 1) {
			return [`"${summary}" answered ${entries.length} times`];
		}
		return same(entries[0]?.calendar, calendar)
			? []
			: [
					`"${summary}" is on "${calendar}", answered "${String(entries[0]?.calendar)}"`,
				];
	});
}

/**
 * Creates the calendars, noting each one in `created` for cleanup, and one
 * event in each. Returns undefined when the server refuses calendars.
 */
async function seed(
	client: CalDAVClient,
	home: string,
	id: string,
	created: string[]
): Promise<Seeded[] | undefined> {
	// Similar names, so a label that slips by one calendar is still plausible.
	const names = ["Sam", "Sam School", "School"].map(
		(name) => `${MARKER} ${name} ${id}`
	);
	const base = home.endsWith("/") ? home : `${home}/`;
	const urls = names.map((_, i) =>
		new URL(`${base}caldav-mcp-smoke-${id}-${i}/`, baseUrl).toString()
	);
	const made = await Promise.allSettled(
		urls.map(async (url, i) => {
			await request("MKCALENDAR", url, mkcalendar(names[i] ?? ""));
			created.push(url);
		})
	);
	const refused = made.find((r) => r.status === "rejected");
	if (refused) {
		console.log(
			`result: skip the server refused to create a calendar (${String(refused.reason)})`
		);
		return undefined;
	}
	return Promise.all(
		urls.map(async (url, i) => {
			const summary = `${MARKER} calendars ${id} event ${i + 1}`;
			await client.createEvent(new URL(url).pathname, {
				end: inDays(i + 1, 11),
				start: inDays(i + 1),
				summary,
			});
			return { calendar: names[i] ?? "", summary };
		})
	);
}

async function main() {
	const client = await CalDAVClient.create({
		auth: { ...auth, type: "basic" },
		baseUrl,
	});
	const home = client.getCalendarHome();
	if (!home) {
		console.log("result: skip the account has no calendar home");
		return;
	}
	const created: string[] = [];
	const failures: string[] = [];
	let calls: string[] = [];
	try {
		const seeded = await seed(client, home, randomUUID().slice(0, 6), created);
		if (!seeded) {
			return;
		}
		const mcpConfig = JSON.stringify({
			mcpServers: {
				caldav: {
					args: [server],
					command: "node",
					env: {
						CALDAV_BASE_URL: baseUrl,
						CALDAV_PASSWORD: auth.password,
						CALDAV_USERNAME: auth.username,
						PATH: process.env.PATH ?? "",
						...(process.env.TZ && { TZ: process.env.TZ }),
					},
					type: "stdio",
				},
			},
		});
		const turn = ask(
			'What\'s on my calendar for the next week across all my calendars? List each event with the calendar it is on. End your answer with a JSON array with one {"summary", "calendar"} object per event, using the calendar\'s name.',
			randomUUID(),
			true,
			mcpConfig,
			{
				allowed: [
					"mcp__caldav__list_calendars",
					"mcp__caldav__list_events",
					"mcp__caldav__list_todos",
				],
				// It reads every calendar of the account: nothing it reads may
				// get it to change one.
				disallowed: [
					"create_event",
					"update_event",
					"delete_event",
					"create_todo",
					"update_todo",
					"complete_todo",
					"delete_todo",
				].map((name) => `mcp__caldav__${name}`),
			}
		);
		calls = turn.calls.map((c) => c.name);
		if (turn.error) {
			failures.push(`agent error: ${turn.error}`);
		}
		failures.push(...check(turn.text ?? "", seeded));
	} finally {
		const removed = await Promise.allSettled(
			created.map((url) => request("DELETE", url))
		);
		for (const r of removed) {
			if (r.status === "rejected") {
				failures.push(`left behind: ${String(r.reason)}`);
			}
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
