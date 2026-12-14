import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:https";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the real server (index.ts, ts-caldav, undici) against a local CalDAV
// server whose certificate openssl signs for itself, so only a real TLS
// handshake shows whether CALDAV_INSECURE_TLS skips the certificate checks.

const MULTISTATUS = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
  <d:response>
    <d:href>/dav/calendars/alex/</d:href>
    <d:propstat>
      <d:prop>
        <d:current-user-principal><d:href>/dav/principals/alex/</d:href></d:current-user-principal>
        <c:calendar-home-set><d:href>/dav/calendars/alex/</d:href></c:calendar-home-set>
        <d:displayname>alex</d:displayname>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alex/work/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <d:displayname>Self-signed work</d:displayname>
        <cs:getctag>1</cs:getctag>
        <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;

function serverEnv(extra: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		// Keep the developer's own CalDAV and TLS settings out of the child.
		if (
			value !== undefined &&
			!key.startsWith("CALDAV_") &&
			!key.startsWith("MCP_") &&
			key !== "NODE_TLS_REJECT_UNAUTHORIZED" &&
			key !== "NODE_EXTRA_CA_CERTS"
		) {
			env[key] = value;
		}
	}
	return { ...env, ...extra };
}

describe("a CalDAV server with a self-signed certificate", () => {
	let dir: string;
	let server: Server;
	let baseUrl: string;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "caldav-mcp-tls-"));
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				join(dir, "key.pem"),
				"-out",
				join(dir, "cert.pem"),
				"-days",
				"1",
				"-subj",
				"/CN=localhost",
				"-addext",
				"subjectAltName=DNS:localhost,IP:127.0.0.1",
			],
			{ stdio: "ignore" }
		);
		server = createServer(
			{
				cert: readFileSync(join(dir, "cert.pem")),
				key: readFileSync(join(dir, "key.pem")),
			},
			(request, response) => {
				request.resume();
				request.on("end", () => {
					response.writeHead(207, {
						"Content-Type": "application/xml; charset=utf-8",
					});
					response.end(MULTISTATUS);
				});
			}
		);
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve)
		);
		const { port } = server.address() as AddressInfo;
		baseUrl = `https://127.0.0.1:${port}/dav/`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { force: true, recursive: true });
	});

	it("connects and lists its calendars with CALDAV_INSECURE_TLS=true", async () => {
		const transport = new StdioClientTransport({
			args: ["src/index.ts"],
			command: "node_modules/.bin/tsx",
			env: serverEnv({
				CALDAV_BASE_URL: baseUrl,
				CALDAV_INSECURE_TLS: "true",
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
			}),
			stderr: "pipe",
		});
		let stderr = "";
		transport.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const client = new Client({ name: "test", version: "0.0.0" });
		let result: { content: { text: string }[]; isError?: boolean };
		try {
			await client.connect(transport);
			result = (await client.callTool({
				arguments: {},
				name: "list_calendars",
			})) as typeof result;
		} finally {
			// Also stops the server when connecting or the call fails.
			await client.close();
		}

		expect(result.isError).toBeFalsy();
		expect(result.content[0]?.text).toContain("Self-signed work");
		expect(stderr).toContain("CALDAV_INSECURE_TLS=true");
		expect(stderr).not.toContain("[ts-caldav]");
	}, 30_000);

	it("refuses the certificate without the setting", async () => {
		const child = spawn("node_modules/.bin/tsx", ["src/index.ts"], {
			env: serverEnv({
				CALDAV_BASE_URL: baseUrl,
				CALDAV_PASSWORD: "secret",
				CALDAV_USERNAME: "alex",
			}),
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		let code: unknown;
		try {
			code = await new Promise((resolve) => child.on("exit", resolve));
		} finally {
			// A server that hangs instead of exiting must not outlive the test.
			child.kill();
		}

		expect(code).toBe(1);
		expect(stderr).toContain("self-signed certificate");
	}, 30_000);
});
