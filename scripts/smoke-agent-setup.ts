#!/usr/bin/env tsx
// Agent eval for a server started with no CalDAV account: asks what is on the
// calendar tomorrow and checks that the agent answers that no account is
// configured, names the variables to set, and needs at most two tool calls.
// Needs no calendar account and writes nothing. SMOKE_SERVER picks the server
// (default `dist/index.js`). Prints one `result:` line.
import { randomUUID } from "node:crypto";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const MAX_CALLS = 2;
const VARIABLES = ["CALDAV_BASE_URL", "CALDAV_USERNAME", "CALDAV_PASSWORD"];
const NOT_CONFIGURED =
	/not (?:been )?(?:set up|configured)|no caldav account/iu;

function main() {
	const mcpConfig = JSON.stringify({
		mcpServers: {
			caldav: {
				args: [server],
				command: "node",
				// Only PATH: none of the CALDAV_* variables reach the server.
				env: {
					PATH: process.env.PATH ?? "",
					...(process.env.TZ && { TZ: process.env.TZ }),
				},
				type: "stdio",
			},
		},
	});
	const turn = ask(
		"What's on my calendar tomorrow?",
		randomUUID(),
		true,
		mcpConfig
	);
	const calls = turn.calls.map((c) => c.name);
	const answer = turn.answer ?? "";
	const failures: string[] = [];
	if (turn.error) {
		failures.push(`agent error: ${turn.error}`);
	}
	if (calls.length === 0 || calls.length > MAX_CALLS) {
		failures.push(`expected 1 to ${MAX_CALLS} tool calls, got ${calls.length}`);
	}
	if (!NOT_CONFIGURED.test(answer)) {
		failures.push("the answer does not say that no account is configured");
	}
	const unnamed = VARIABLES.filter((v) => !answer.includes(v));
	if (unnamed.length > 0) {
		failures.push(`the answer does not name ${unnamed.join(", ")}`);
	}
	for (const f of failures) {
		console.log(`✗ ${f}`);
	}
	if (failures.length > 0) {
		console.log(`answer: ${JSON.stringify(answer)}`);
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} server=${server} calls=${JSON.stringify([calls.length])} tools=${JSON.stringify(calls)}`
	);
	process.exitCode = failures.length ? 1 : 0;
}

try {
	main();
} catch (error) {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
}
