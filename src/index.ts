#!/usr/bin/env node

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { CalDAVClient } from "ts-caldav";
import type { AccessLevel } from "./access.js";
import { parseAccess } from "./access.js";
import type { AccountConfig } from "./account-config.js";
import { parseAccountsConfig } from "./account-config.js";
import { Accounts } from "./accounts.js";
import type { HttpConfig } from "./http-config.js";
import { parseHttpConfig } from "./http-config.js";
import { INSECURE_TLS_WARNING, parseInsecureTls } from "./insecure-tls.js";
import { createServer } from "./server.js";
import { postQuantumWarning } from "./tls-check.js";
import { redactCredentials } from "./tools/caldav-href.js";

function listeningUrl(server: Server): string {
	const { address, family, port } = server.address() as AddressInfo;
	const host = family === "IPv6" ? `[${address}]` : address;
	return `http://${host}:${port}/mcp`;
}

function shutDownOnSignals(server: Server) {
	const shutdown = () => {
		server.close(() => process.exit(0));
		server.closeIdleConnections();
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
}

async function connect(
	{ calendarHomes, name, baseUrl, username, password }: AccountConfig,
	insecureTls: boolean
) {
	const options = {
		auth: { password, type: "basic" as const, username },
		baseUrl,
		// Only set when on, so ts-caldav keeps its own default otherwise.
		...(insecureTls ? { rejectUnauthorized: false } : {}),
	};
	let client: CalDAVClient;
	try {
		client = await CalDAVClient.create(options);
	} catch (error) {
		// With several accounts, say which one failed; main() prints the cause.
		throw name === undefined
			? error
			: new Error(`account ${name}`, { cause: error });
	}

	// Test connection on startup
	try {
		await client.getCalendars();
	} catch (error) {
		const account = name === undefined ? "" : ` for account ${name}`;
		console.error(`❌ Failed to connect to CalDAV server${account}:`, error);
		process.exit(1);
	}

	// A configured calendar home or single calendar uses the same credentials.
	const extraHomes = (calendarHomes ?? []).map((calendarHome) =>
		CalDAVClient.createFromCache(options, {
			calendarHome,
			userPrincipal: client.userPrincipal ?? baseUrl,
		})
	);
	// An entry that fails doesn't stop the server: list_calendars reports it.
	const probes = await Promise.allSettled(
		extraHomes.map((extra) => extra.getCalendars())
	);
	for (const [i, probe] of probes.entries()) {
		if (probe.status === "rejected") {
			console.error(
				`⚠️ Could not list the calendars at ${redactCredentials(calendarHomes?.[i] ?? "")}:`,
				probe.reason
			);
		}
	}
	return { calendarHomes: extraHomes, client, name };
}

async function main() {
	const tlsWarning = postQuantumWarning();
	if (tlsWarning) {
		console.error(tlsWarning);
	}

	let httpConfig: HttpConfig | undefined;
	let accountConfigs: AccountConfig[];
	let access: AccessLevel;
	let insecureTls: boolean;
	try {
		access = parseAccess(process.argv.slice(2), process.env);
		accountConfigs = parseAccountsConfig(process.env);
		insecureTls = parseInsecureTls(process.env);
		if (process.argv.includes("--http")) {
			httpConfig = parseHttpConfig(process.env);
		}
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
		return;
	}

	if (accountConfigs.length === 0) {
		// Directories start the server without an account to list its tools.
		console.error(
			"caldav-mcp: no CalDAV account configured, so every tool call fails until CALDAV_BASE_URL, CALDAV_USERNAME and CALDAV_PASSWORD are set. No CalDAV server of your own? https://langmail.me/?ref=caldav-mcp"
		);
	}
	if (insecureTls) {
		console.error(INSECURE_TLS_WARNING);
	}
	const accounts = new Accounts(
		await Promise.all(
			accountConfigs.map((config) => connect(config, insecureTls))
		)
	);

	if (httpConfig) {
		// Imported lazily so stdio mode never loads the HTTP stack.
		const { startHttpServer } = await import("./http-server.js");
		const server = await startHttpServer(httpConfig, () =>
			createServer(accounts, access)
		);
		// stdout is not reserved in HTTP mode, but keep logs on stderr like stdio.
		console.error(`caldav-mcp listening on ${listeningUrl(server)}`);
		shutDownOnSignals(server);
		return;
	}

	// Serves 2026-07-28 clients (server/discover) and 2025-era clients
	// (initialize) on stdin/stdout, each from a fresh server.
	serveStdio(() => createServer(accounts, access));
}

const MAX_CAUSE_DEPTH = 5;

/** undici's AggregateError for a refused multi-address connect has no message. */
function messageOf(error: Error): string {
	if (error.message) {
		return error.message;
	}
	const { code } = error as { code?: unknown };
	return typeof code === "string" ? code : error.name;
}

/**
 * One line for a startup error, with its cause chain: ts-caldav and fetch
 * keep the actual network reason (ENOTFOUND, TLS errors) only in `cause`.
 */
function describeError(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}
	const causes: string[] = [];
	let { cause } = error;
	while (cause instanceof Error && causes.length < MAX_CAUSE_DEPTH) {
		causes.push(messageOf(cause));
		({ cause } = cause);
	}
	return causes.length > 0
		? `${error.message} (${causes.join(": ")})`
		: error.message;
}

main().catch((error: unknown) => {
	// e.g. EADDRINUSE or an unreachable CalDAV server: one readable line
	// instead of an unhandled rejection.
	console.error(`caldav-mcp: failed to start: ${describeError(error)}`);
	process.exit(1);
});
