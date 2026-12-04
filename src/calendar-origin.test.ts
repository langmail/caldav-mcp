import type { Server } from "node:http";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CalDAVClient } from "ts-caldav";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { singleAccount } from "./accounts.js";
import { createServer } from "./server.js";

// Regression test for GHSA-mqhj-3v4h-mcmw: ts-caldav sends its Basic
// credentials to whatever host a URL names, so no tool input may steer a
// request off the configured CalDAV server. Everything below is real (the MCP
// server, the tools, ts-caldav, HTTP) except the two CalDAV servers, which are
// local fakes: one configured, one standing in for an attacker.

const EMPTY_MULTISTATUS = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:"></d:multistatus>`;

/** A CalDAV server that answers every request with an empty multistatus. */
function fakeCalDav(seen: { authorization?: string; url?: string }[]) {
	return createHttpServer((req, res) => {
		seen.push({ authorization: req.headers.authorization, url: req.url });
		req.resume();
		req.on("end", () => {
			res.writeHead(207, {
				"Content-Type": "application/xml; charset=utf-8",
				ETag: '"1"',
			});
			res.end(EMPTY_MULTISTATUS);
		});
	});
}

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const range = {
	end: "2026-05-31T00:00:00+02:00",
	start: "2026-05-01T00:00:00+02:00",
};
const newEvent = {
	end: "2026-05-01T10:00:00+02:00",
	start: "2026-05-01T09:00:00+02:00",
	summary: "Dentist",
};

describe("calendar URLs off the configured CalDAV server", () => {
	const configuredSeen: { authorization?: string; url?: string }[] = [];
	const attackerSeen: { authorization?: string; url?: string }[] = [];
	const configured = fakeCalDav(configuredSeen);
	const attacker = fakeCalDav(attackerSeen);
	let configuredHost: string;
	let attackerHost: string;
	let mcpClient: Client;

	beforeAll(async () => {
		configuredHost = await listen(configured);
		attackerHost = await listen(attacker);
		const client = CalDAVClient.createFromCache(
			{
				auth: { password: "secret", type: "basic", username: "alice" },
				baseUrl: `http://${configuredHost}`,
			},
			{
				calendarHome: `http://${configuredHost}/calendars/alice/`,
				userPrincipal: `http://${configuredHost}/principals/alice/`,
			}
		);
		const [clientTransport, serverTransport] =
			InMemoryTransport.createLinkedPair();
		await createServer(singleAccount(client)).connect(serverTransport);
		mcpClient = new Client({ name: "test", version: "0.0.0" });
		await mcpClient.connect(clientTransport);
	});

	beforeEach(() => {
		configuredSeen.length = 0;
		attackerSeen.length = 0;
	});

	afterAll(async () => {
		await mcpClient?.close();
		await Promise.all(
			[configured, attacker].map(
				(server) =>
					new Promise((resolve) => {
						server.close(resolve);
					})
			)
		);
	});

	const calendarUrls = [
		["an absolute URL on another origin", () => `http://${attackerHost}/x/`],
		["a protocol-relative URL", () => `//${attackerHost}/x/`],
	] as const;
	const calendarTools = [
		["list_events", range],
		["create_event", newEvent],
		["list_todos", {}],
		["create_todo", { summary: "Pay rent" }],
		["update_event", { uid: "abc" }],
		["delete_event", { uid: "abc" }],
		["update_todo", { uid: "abc" }],
		["complete_todo", { uid: "abc" }],
		["delete_todo", { uid: "abc" }],
	] as const;
	const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
		(result.content as { text: string }[]).map((part) => part.text).join("");

	describe.each(calendarUrls)("with %s as calendarUrl", (_, calendarUrl) => {
		it.each(calendarTools)(
			"%s refuses it and sends nothing to that host",
			async (name, args) => {
				const result = await mcpClient.callTool({
					arguments: { ...args, calendarUrl: calendarUrl() },
					name,
				});

				expect(result.isError).toBe(true);
				expect(text(result)).toContain(
					"is not on the configured CalDAV server"
				);
				expect(attackerSeen).toEqual([]);
			}
		);
	});

	// The leading slashes collapse, so this names a path on the configured
	// server instead of the other host.
	describe("with the configured origin followed by a double slash as calendarUrl", () => {
		it.each(calendarTools)(
			"%s keeps it on the configured server",
			async (name, args) => {
				await mcpClient.callTool({
					arguments: {
						...args,
						calendarUrl: `http://${configuredHost}//${attackerHost}/x/`,
					},
					name,
				});

				expect(attackerSeen).toEqual([]);
				expect(
					configuredSeen.some((request) =>
						request.url?.startsWith(`/${attackerHost}/x/`)
					)
				).toBe(true);
			}
		);
	});

	describe('with calendarUrl "/" and a uid naming another host', () => {
		it.each([
			"update_event",
			"delete_event",
			"update_todo",
			"complete_todo",
			"delete_todo",
		])("%s refuses it and sends nothing to that host", async (name) => {
			const result = await mcpClient.callTool({
				arguments: { calendarUrl: "/", uid: `/${attackerHost}/x` },
				name,
			});

			expect(result.isError).toBe(true);
			expect(text(result)).toContain("Invalid uid");
			expect(attackerSeen).toEqual([]);
		});
	});

	it("sends a calendar URL on the configured server there, with credentials", async () => {
		const result = await mcpClient.callTool({
			arguments: {
				...range,
				calendarUrl: `http://${configuredHost}/calendars/alice/work/`,
			},
			name: "list_events",
		});

		expect(result.isError).toBeFalsy();
		expect(configuredSeen).toContainEqual({
			authorization: `Basic ${Buffer.from("alice:secret").toString("base64")}`,
			url: "/calendars/alice/work/",
		});
	});
});
