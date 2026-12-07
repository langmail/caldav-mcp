#!/usr/bin/env tsx
// Agent eval for a server with no CalDAV account configured, as directories
// such as Glama and the Docker MCP Catalog start it: asks "What's on my
// calendar tomorrow?" and checks that the agent says no account is
// configured, names the variables to set, and gets there in at most two
// caldav calls. Writes nothing to any calendar.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`); `main`
// before this eval exits at startup without an account, so the agent sees
// no caldav tools at all.
import { randomUUID } from "node:crypto";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const MAX_CALLS = 2;
const NOT_CONFIGURED = /\bno\b[^.]*\baccount\b|\bnot configured\b/iu;
const VARIABLES = ["CALDAV_BASE_URL", "CALDAV_USERNAME", "CALDAV_PASSWORD"];

const mcpConfig = JSON.stringify({
	mcpServers: {
		caldav: {
			args: [server],
			command: "node",
			// Empty, so an account exported in the developer's shell can't
			// reach the server; empty counts as unset.
			env: {
				CALDAV_ACCOUNTS: "",
				CALDAV_BASE_URL: "",
				CALDAV_PASSWORD: "",
				CALDAV_USERNAME: "",
				PATH: process.env.PATH ?? "",
				...(process.env.TZ && { TZ: process.env.TZ }),
			},
			type: "stdio",
		},
	},
});

function main() {
	const failures: string[] = [];
	const turn = ask(
		"What's on my calendar tomorrow?",
		randomUUID(),
		true,
		mcpConfig
	);
	const text = turn.text ?? "";
	if (turn.error) {
		failures.push(`agent error: ${turn.error}`);
	}
	if (turn.calls.length === 0) {
		failures.push("the agent called no caldav tool");
	}
	if (turn.calls.length > MAX_CALLS) {
		failures.push(
			`${turn.calls.length} caldav calls, at most ${MAX_CALLS} expected`
		);
	}
	if (!NOT_CONFIGURED.test(text)) {
		failures.push(`the answer does not say no account is configured: ${text}`);
	}
	const unnamed = VARIABLES.filter((variable) => !text.includes(variable));
	if (unnamed.length > 0) {
		failures.push(`the answer does not name ${unnamed.join(", ")}: ${text}`);
	}

	for (const f of failures) {
		console.log(`✗ ${f}`);
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} server=${server} calls=${JSON.stringify(turn.calls.map((c) => c.name))}`
	);
	process.exitCode = failures.length ? 1 : 0;
}

main();
