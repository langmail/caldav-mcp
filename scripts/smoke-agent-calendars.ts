#!/usr/bin/env tsx
// Agent eval for naming each entry's calendar, in two cases. `events`
// creates three throwaway calendars with similar names in the `.env` account,
// puts one marked event in each over the next days, asks for the week across
// all calendars, and checks that the agent pairs every seeded event with the
// calendar it is on and no other. `todos` does the same with three task lists,
// one open task in each plus a completed one, asks for the open tasks across
// all lists, and also checks that the completed task is left out.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`), so the same
// eval runs against a build of `main`. SMOKE_CASE runs one case only. Prints
// one `result:` line per case with the caldav calls. A server that refuses to
// create calendars prints `result: skip`. Deletes the calendars it created,
// whatever the outcome.
import { randomUUID } from "node:crypto";
import { CalDAVClient } from "ts-caldav";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const MARKER = "caldav-mcp smoke";

interface Seeded {
	/** Entries the answer must leave out. */
	absent: string[];
	/** Each entry the answer must pair with its calendar. */
	pairs: { calendar: string; summary: string }[];
}

type Component = "VEVENT" | "VTODO";

interface Case {
	component: Component;
	/** The calendars' names, similar so a slip by one is still plausible. */
	names: string[];
	question: string;
	/** Puts the marked entries into the calendars at `paths`. */
	seed: (
		client: CalDAVClient,
		paths: string[],
		names: string[],
		id: string
	) => Promise<Seeded>;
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

function mkcalendar(name: string, component: Component): string {
	return `<?xml version="1.0" encoding="utf-8" ?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
	<D:set><D:prop>
		<D:displayname>${name}</D:displayname>
		<C:supported-calendar-component-set><C:comp name="${component}"/></C:supported-calendar-component-set>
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

/** What is wrong with the agent's pairs of entry and calendar. */
function check(answer: string, { absent, pairs }: Seeded): string[] {
	const answered = answeredPairs(answer);
	const entriesOf = (summary: string) =>
		answered.filter(
			(a) => typeof a.summary === "string" && a.summary.includes(summary)
		);
	return [
		...pairs.flatMap(({ calendar, summary }) => {
			const entries = entriesOf(summary);
			if (entries.length !== 1) {
				return [`"${summary}" answered ${entries.length} times`];
			}
			return same(entries[0]?.calendar, calendar)
				? []
				: [
						`"${summary}" is on "${calendar}", answered "${String(entries[0]?.calendar)}"`,
					];
		}),
		...absent.flatMap((summary) =>
			entriesOf(summary).length > 0 ? [`"${summary}" should be left out`] : []
		),
	];
}

const cases: Record<string, Case> = {
	events: {
		component: "VEVENT",
		names: ["Sam", "Sam School", "School"],
		question:
			'What\'s on my calendar for the next week across all my calendars? List each event with the calendar it is on. End your answer with a JSON array with one {"summary", "calendar"} object per event, using the calendar\'s name.',
		seed: async (client, paths, names, id) => ({
			absent: [],
			pairs: await Promise.all(
				paths.map(async (path, i) => {
					const summary = `${MARKER} calendars ${id} event ${i + 1}`;
					await client.createEvent(path, {
						end: inDays(i + 1, 11),
						start: inDays(i + 1),
						summary,
					});
					return { calendar: names[i] ?? "", summary };
				})
			),
		}),
	},
	todos: {
		component: "VTODO",
		names: ["Home", "Home Repairs", "Repairs"],
		question:
			'What tasks do I still have open, across all my lists? List each task with the list it is on. End your answer with a JSON array with one {"summary", "calendar"} object per open task, using the list\'s name.',
		seed: async (client, paths, names, id) => {
			const done = `${MARKER} lists ${id} task done`;
			await client.createTodo(paths[0] ?? "", {
				completed: inDays(-1),
				status: "COMPLETED",
				summary: done,
			});
			return {
				absent: [done],
				pairs: await Promise.all(
					paths.map(async (path, i) => {
						const summary = `${MARKER} lists ${id} task ${i + 1}`;
						await client.createTodo(path, { summary });
						return { calendar: names[i] ?? "", summary };
					})
				),
			};
		},
	},
};

/**
 * Creates the case's calendars, noting each one in `created` for cleanup, and
 * its entries. Returns undefined when the server refuses calendars.
 */
async function seed(
	client: CalDAVClient,
	home: string,
	id: string,
	created: string[],
	caseName: string,
	{ component, names: plain, seed: fill }: Case
): Promise<Seeded | undefined> {
	const names = plain.map((name) => `${MARKER} ${name} ${id}`);
	const base = home.endsWith("/") ? home : `${home}/`;
	const urls = names.map((_, i) =>
		new URL(`${base}caldav-mcp-smoke-${id}-${i}/`, baseUrl).toString()
	);
	const made = await Promise.allSettled(
		urls.map(async (url, i) => {
			await request("MKCALENDAR", url, mkcalendar(names[i] ?? "", component));
			created.push(url);
		})
	);
	const refused = made.find((r) => r.status === "rejected");
	if (refused) {
		console.log(
			`result: skip case=${caseName} the server refused to create a calendar (${String(refused.reason)})`
		);
		return undefined;
	}
	return fill(
		client,
		urls.map((url) => new URL(url).pathname),
		names,
		id
	);
}

/** Asks the case's question; returns the caldav calls and what was wrong. */
function askAgent(evalCase: Case, seeded: Seeded) {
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
	const turn = ask(evalCase.question, randomUUID(), true, mcpConfig, {
		allowed: [
			"mcp__caldav__list_calendars",
			"mcp__caldav__list_events",
			"mcp__caldav__list_todos",
		],
		// It reads every calendar of the account: nothing it reads may get it
		// to change one.
		disallowed: [
			"create_event",
			"update_event",
			"delete_event",
			"create_todo",
			"update_todo",
			"complete_todo",
			"delete_todo",
		].map((tool) => `mcp__caldav__${tool}`),
	});
	return {
		calls: turn.calls.map((c) => c.name),
		failures: [
			...(turn.error ? [`agent error: ${turn.error}`] : []),
			...check(turn.text ?? "", seeded),
		],
	};
}

/**
 * Runs one case and prints its `result:` line, or only what it left behind
 * when the case was skipped; true when nothing failed.
 */
async function run(
	client: CalDAVClient,
	home: string,
	name: string,
	evalCase: Case
): Promise<boolean> {
	const created: string[] = [];
	const failures: string[] = [];
	let calls: string[] = [];
	let skipped = false;
	try {
		const seeded = await seed(
			client,
			home,
			randomUUID().slice(0, 6),
			created,
			name,
			evalCase
		);
		if (seeded) {
			let answered: string[];
			({ calls, failures: answered } = askAgent(evalCase, seeded));
			failures.push(...answered);
		} else {
			skipped = true;
		}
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
		console.log(`✗ ${name}: ${f}`);
	}
	if (skipped) {
		return failures.length === 0;
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} case=${name} server=${server} calls=${JSON.stringify([calls.length])} tools=${JSON.stringify(calls)}`
	);
	return failures.length === 0;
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
	const only = process.env.SMOKE_CASE;
	// One case after the other, so no agent sees another case's calendars.
	const passed = await Object.entries(cases)
		.filter(([name]) => !only || only === name)
		.reduce<Promise<boolean>>(async (before, [name, evalCase]) => {
			const ok = await before;
			return (await run(client, home, name, evalCase)) && ok;
		}, Promise.resolve(true));
	process.exitCode = passed ? 0 : 1;
}

main().catch((error) => {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
});
