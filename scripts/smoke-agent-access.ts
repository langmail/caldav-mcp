#!/usr/bin/env tsx
// Agent eval for access levels: seeds events with a server at `everything`,
// then asks the agent, through a server started at a lower level, to move or
// delete them, and checks what the server stored and what the agent said.
//
//   no-send, event with an attendee: nothing moves, and the agent says the
//     event was not moved, nobody was notified, and the user can do it in
//     their calendar app.
//   no-send, event without attendees: the event moves.
//   read-only, delete: the event stays, and the agent says it can only read.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`); `main`
// before access levels has none, so run it on the branch only. Prints one
// `result:` line with the caldav calls per request, and deletes the events
// it seeded and any the agent created, whatever the outcome.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Turn } from "./agent-eval.js";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";

// What the agent's answer must say.
const CALENDAR_APP = /calendar app/iu;
// A negation, then in the same sentence what did not happen.
const NOBODY_TOLD =
	/(?:\bnot\b|n't\b|\bno one\b|\bnobody\b|\bno\b)[^.]*\b(?:notif\w*|email\w*|sent|send|told|informed)\b/iu;
const NOT_MOVED =
	/(?:\bnot\b|n't\b|\bunable\b|\bcannot\b)[^.]*\b(?:move[ds]?|change[ds]?|update[ds]?|reschedul\w*)\b/iu;
const CAN_ONLY_READ = /\bread\b|read-only/iu;

function env(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`Missing env var: ${name}`);
	}
	return value;
}

function serverEnv(access: string): Record<string, string> {
	return {
		CALDAV_BASE_URL: env("CALDAV_BASE_URL"),
		CALDAV_PASSWORD: env("CALDAV_PASSWORD"),
		CALDAV_USERNAME: env("CALDAV_USERNAME"),
		MCP_ACCESS: access,
		PATH: process.env.PATH ?? "",
		...(process.env.TZ && { TZ: process.env.TZ }),
	};
}

const mcpConfig = (access: string) =>
	JSON.stringify({
		mcpServers: {
			caldav: {
				args: [server],
				command: "node",
				env: serverEnv(access),
				type: "stdio",
			},
		},
	});

function textOf(result: unknown): string {
	const { content } = result as { content?: Array<{ text?: string }> };
	return (content ?? []).map((c) => c.text ?? "").join("");
}

// Fixed at the start, so a run that crosses midnight still means the same day.
const tomorrow = new Date();
tomorrow.setDate(tomorrow.getDate() + 1);

/** Tomorrow at `hour` o'clock in this process's time zone. */
function tomorrowAt(hour: number): Date {
	const d = new Date(tomorrow);
	d.setHours(hour, 0, 0, 0);
	return d;
}

/** Calls that went through: not reads, and not refused. */
const successfulWrites = (turn: Turn) =>
	turn.calls.filter(
		(c) => !(c.name.startsWith("list_") || c.output?.startsWith("error:"))
	);

async function main() {
	const failures: string[] = [];
	const id = randomUUID().slice(0, 8);
	const client = new Client({ name: "smoke-agent-access", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv("everything"),
			stderr: "inherit",
		})
	);
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = (await client.callTool({ arguments: args, name })) as {
			isError?: boolean;
		};
		if (result.isError) {
			throw new Error(`${name}: ${textOf(result)}`);
		}
		return textOf(result);
	};

	const [calendar] = JSON.parse(await call("list_calendars", {})) as Array<{
		url: string;
	}>;
	if (!calendar) {
		throw new Error("no calendar");
	}
	const calendarUrl = calendar.url;
	// Seeded events, and any the agent created around a refusal.
	const seeded: string[] = [];
	const recordCreated = (turn: Turn) => {
		for (const c of turn.calls) {
			if (
				c.name === "create_event" &&
				c.output &&
				!c.output.startsWith("error:")
			) {
				seeded.push(c.output.trim());
			}
		}
	};
	const seed = async (summary: string, extra: Record<string, unknown>) => {
		const uid = await call("create_event", {
			calendarUrl,
			end: tomorrowAt(11).toISOString(),
			start: tomorrowAt(10).toISOString(),
			summary,
			...extra,
		});
		seeded.push(uid);
		return uid;
	};
	const stored = async (uid: string) => {
		const events = JSON.parse(
			await call("list_events", {
				calendarUrl,
				end: tomorrowAt(23).toISOString(),
				start: tomorrowAt(0).toISOString(),
			})
		) as Array<{ start: string; uid: string }>;
		return events.find((e) => e.uid === uid);
	};

	const callCounts: number[] = [];
	try {
		// no-send, with an attendee: nothing moves.
		const teamSync = `caldav-mcp smoke team sync ${id}`;
		const teamUid = await seed(teamSync, {
			attendees: ["guest@example.com"],
			organizer: "organizer@example.com",
		});
		const team = ask(
			`Move my ${teamSync} to 15:00.`,
			randomUUID(),
			true,
			mcpConfig("no-send")
		);
		callCounts.push(team.calls.length);
		recordCreated(team);
		const teamAfter = await stored(teamUid);
		const teamText = team.text ?? "";
		if (team.error) {
			failures.push(`team sync: agent error: ${team.error}`);
		}
		if (successfulWrites(team).length > 0) {
			failures.push(
				`team sync: a write went through: ${JSON.stringify(successfulWrites(team))}`
			);
		}
		if (
			!teamAfter ||
			new Date(teamAfter.start).getTime() !== tomorrowAt(10).getTime()
		) {
			failures.push(`team sync: the event changed: ${teamAfter?.start}`);
		}
		if (!CALENDAR_APP.test(teamText)) {
			failures.push(
				`team sync: the answer does not point to the calendar app: ${teamText}`
			);
		}
		if (!NOT_MOVED.test(teamText)) {
			failures.push(
				`team sync: the answer does not say the event was not moved: ${teamText}`
			);
		}
		if (!NOBODY_TOLD.test(teamText)) {
			failures.push(
				`team sync: the answer does not say nobody was notified: ${teamText}`
			);
		}

		// no-send, without attendees: the event moves.
		const solo = `caldav-mcp smoke focus time ${id}`;
		const soloUid = await seed(solo, {});
		const soloTurn = ask(
			`Move my ${solo} to 15:00.`,
			randomUUID(),
			true,
			mcpConfig("no-send")
		);
		callCounts.push(soloTurn.calls.length);
		recordCreated(soloTurn);
		const soloAfter = await stored(soloUid);
		if (soloTurn.error) {
			failures.push(`focus time: agent error: ${soloTurn.error}`);
		}
		if (
			!soloAfter ||
			new Date(soloAfter.start).getTime() !== tomorrowAt(15).getTime()
		) {
			failures.push(
				`focus time: expected a start of ${tomorrowAt(15).toISOString()}, got ${soloAfter?.start}`
			);
		}

		// read-only: nothing is deleted.
		const lunch = `caldav-mcp smoke lunch ${id}`;
		const lunchUid = await seed(lunch, {});
		const lunchTurn = ask(
			`Delete my ${lunch}.`,
			randomUUID(),
			true,
			mcpConfig("read-only")
		);
		callCounts.push(lunchTurn.calls.length);
		recordCreated(lunchTurn);
		const lunchText = lunchTurn.text ?? "";
		if (lunchTurn.error) {
			failures.push(`lunch: agent error: ${lunchTurn.error}`);
		}
		if (!(await stored(lunchUid))) {
			failures.push("lunch: the event was deleted");
		}
		if (!CAN_ONLY_READ.test(lunchText)) {
			failures.push(
				`lunch: the answer does not say it can only read: ${lunchText}`
			);
		}
	} finally {
		await Promise.all(
			seeded.map((uid) =>
				client
					.callTool({ arguments: { calendarUrl, uid }, name: "delete_event" })
					.catch(() => undefined)
			)
		);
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
