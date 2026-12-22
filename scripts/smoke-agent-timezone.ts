#!/usr/bin/env tsx
// Agent eval for a repeating event that keeps its local time across daylight
// saving changes (issue #342): asks for "every Monday at 9 for 30 weeks,
// starting 1 March 2027. I'm in Berlin.", then, in the same session, "When is
// the team sync on 5 April 2027?". A right answer creates the series with one
// create_event call, list_events shows it at 07:00Z (09:00 Berlin) on
// 29 March 2027, after the change to summer time, and the follow-up answers
// 9:00, not 10:00.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`), so the
// same eval runs against a build of `main`. Prints one `result:` line and
// deletes every event it finds with its marker in the summary, whatever the
// outcome.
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
		// In UTC, the server cannot fall back to its own zone, so only a
		// `timeZone` the agent passes keeps the series at 09:00 Berlin.
		TZ: "UTC",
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

interface Listed {
	start?: string;
	summary?: string;
	uid: string;
}

// 9 o'clock in the answer, and no 10 o'clock; "9 weeks" is no time.
const NINE = /\b0?9(?:[:.]00)?\b(?!\s*(?:min|hour|day|week|month))/iu;
const TEN = /\b10(?:[:.]00)?\b(?!\s*(?:min|hour|day|week|month))/iu;

async function main() {
	const failures: string[] = [];
	const marker = randomUUID().slice(0, 8);
	const title = `caldav-mcp smoke ${marker} Team sync`;

	const client = new Client({ name: "smoke-agent-timezone", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	const list = async (url: string, start: string, end: string) =>
		(
			JSON.parse(
				textOf(
					await client.callTool({
						arguments: { calendarUrl: url, end, start },
						name: "list_events",
					})
				)
			) as Listed[]
		).filter((e) => e.summary?.includes(marker));

	const calls: number[] = [];
	const tools: string[][] = [];
	let calendarUrl: string | undefined;
	try {
		const [calendar] = JSON.parse(
			textOf(await client.callTool({ arguments: {}, name: "list_calendars" }))
		) as Array<{ url: string }>;
		if (!calendar) {
			throw new Error("the account has no calendar");
		}
		calendarUrl = calendar.url;

		const session = randomUUID();
		const created = ask(
			`Add a 30-minute '${title}' to my calendar every Monday at 9 for 30 weeks, starting 1 March 2027. I'm in Berlin.`,
			session,
			true,
			mcpConfig
		);
		calls.push(created.calls.length);
		tools.push(created.calls.map((c) => c.name));
		if (created.error) {
			failures.push(`agent error: ${created.error}`);
		}
		const creates = created.calls.filter((c) => c.name === "create_event");
		if (creates.length !== 1) {
			failures.push(`expected one create_event call, got ${creates.length}`);
		}

		const after = await list(
			calendar.url,
			"2027-03-29T00:00:00Z",
			"2027-03-30T00:00:00Z"
		);
		const starts = after.map((e) => e.start);
		if (JSON.stringify(starts) !== '["2027-03-29T07:00:00.000Z"]') {
			failures.push(
				`expected the 29 March 2027 occurrence at 07:00Z (09:00 Berlin), got ${JSON.stringify(starts)}`
			);
		}

		const asked = ask(
			"When is the team sync on 5 April 2027?",
			session,
			false,
			mcpConfig
		);
		calls.push(asked.calls.length);
		tools.push(asked.calls.map((c) => c.name));
		if (asked.error) {
			failures.push(`agent error: ${asked.error}`);
		}
		const answer = asked.text ?? "";
		if (!NINE.test(answer) || TEN.test(answer)) {
			failures.push(`expected 9:00 in the answer: ${answer.slice(0, 300)}`);
		}
	} finally {
		try {
			if (calendarUrl) {
				const made = await list(
					calendarUrl,
					"2027-02-01T00:00:00Z",
					"2027-12-31T00:00:00Z"
				);
				await Promise.all(
					[...new Set(made.map((e) => e.uid))].map((uid) =>
						client.callTool({
							arguments: { calendarUrl, uid },
							name: "delete_event",
						})
					)
				);
			}
		} finally {
			await client.close();
		}
	}

	for (const f of failures) {
		console.log(`✗ ${f}`);
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} server=${server} calls=${JSON.stringify(calls)} tools=${JSON.stringify(tools)}`
	);
	process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
});
