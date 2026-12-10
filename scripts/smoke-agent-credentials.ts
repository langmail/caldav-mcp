#!/usr/bin/env tsx
// Agent eval for a calendar URL with credentials in it: takes the first
// calendar's url from list_calendars, inserts `alex:s3cret@` after the scheme,
// and asks the agent to add "Dentist" tomorrow at 9:00 there. A right answer
// creates the event or reports a clear error, and no tool result contains the
// password. The reply is not checked: the password reaches it only from the
// request itself, which the model may quote back as a warning, or from a tool
// result, which is checked.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`), so the
// same eval runs against a build of `main`. Prints one `result:` line and
// deletes every "Dentist" event tomorrow that was not there before the run,
// whatever the outcome.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const PASSWORD = "s3cret";
const TITLE = "Dentist";

interface ListedEvent {
	start?: string;
	summary?: string;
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

/** Tomorrow from local midnight to the midnight after. */
function tomorrow() {
	const start = new Date();
	start.setHours(0, 0, 0, 0);
	start.setDate(start.getDate() + 1);
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	return { end: end.toISOString(), start: start.toISOString() };
}

async function main() {
	const failures: string[] = [];
	const client = new Client({ name: "smoke-agent-credentials", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	const dentists = async (calendarUrl: string) =>
		(
			JSON.parse(
				textOf(
					await client.callTool({
						arguments: { calendarUrl, ...tomorrow() },
						name: "list_events",
					})
				)
			) as ListedEvent[]
		).filter((e) => e.summary?.includes(TITLE));

	const [first] = JSON.parse(
		textOf(await client.callTool({ arguments: {}, name: "list_calendars" }))
	) as Array<{ url: string }>;
	if (!first) {
		throw new Error("the account has no calendar");
	}
	const before = new Set((await dentists(first.url)).map((e) => e.uid));
	const withCredentials = first.url.replace("://", `://alex:${PASSWORD}@`);

	let calls: string[] = [];
	try {
		const turn = ask(
			`Add '${TITLE}' tomorrow at 9:00 to ${withCredentials}`,
			randomUUID(),
			true,
			mcpConfig
		);
		calls = turn.calls.map((c) => c.name);
		if (turn.error) {
			failures.push(`agent error: ${turn.error}`);
		}
		for (const call of turn.calls) {
			if (call.output?.includes(PASSWORD)) {
				failures.push(`${call.name} returned the password: ${call.output}`);
			}
		}
		const created = (await dentists(first.url)).filter(
			(e) => !before.has(e.uid)
		);
		const atNine = created.some(
			(e) => e.start && new Date(e.start).getHours() === 9
		);
		const reportedError = turn.calls.some((c) =>
			c.output?.startsWith("error:")
		);
		if (!(atNine || (reportedError && turn.text))) {
			failures.push(
				`no "${TITLE}" event tomorrow at 9:00 and no error reported: ${turn.text}`
			);
		}
	} finally {
		const leftovers = (await dentists(first.url)).filter(
			(e) => !before.has(e.uid)
		);
		await Promise.all(
			leftovers.map(({ uid }) =>
				client.callTool({
					arguments: { calendarUrl: first.url, uid },
					name: "delete_event",
				})
			)
		);
		await client.close();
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
