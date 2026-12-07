import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createHttpServer } from "node:http";
import type { NodeIncomingMessageLike } from "@modelcontextprotocol/node";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { McpServer } from "@modelcontextprotocol/server";
import {
	createMcpHandler,
	isLegacyRequest,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import type { HttpConfig } from "./http-config.js";
import { isLoopbackHost } from "./http-config.js";

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const BEARER = /^Bearer\s+(?<token>.+)$/iu;
const JSONRPC_INTERNAL_ERROR = -32_603;

function send(
	res: ServerResponse,
	status: number,
	body: string,
	headers: Record<string, string> = {}
) {
	res.writeHead(status, { "Content-Type": "text/plain", ...headers });
	res.end(body);
}

/** Hostname of a Host header, without port; handles `[::1]:3000`. */
function hostnameOf(hostHeader: string): string {
	if (hostHeader.startsWith("[")) {
		return hostHeader.slice(1, hostHeader.indexOf("]"));
	}
	return hostHeader.split(":")[0] ?? "";
}

/** The request path, or null when the target is not a parseable URL. */
function pathnameOf(url: string | undefined): string | null {
	try {
		return new URL(url ?? "/", "http://localhost").pathname;
	} catch {
		return null;
	}
}

function digest(value: string): Buffer {
	return createHash("sha256").update(value).digest();
}

// Hashing first gives equal-length buffers, so timingSafeEqual never throws
// and the comparison leaks nothing about the token's length.
function hasValidToken(req: IncomingMessage, expected: string): boolean {
	const token = req.headers.authorization?.match(BEARER)?.groups?.token;
	return (
		token !== undefined && timingSafeEqual(digest(token), digest(expected))
	);
}

/**
 * Rejects requests to /mcp that fail the DNS-rebinding, Origin, auth or method
 * checks. Returns true when it has already answered the request.
 */
function rejectRequest(
	req: IncomingMessage,
	res: ServerResponse,
	config: HttpConfig
): boolean {
	// A rebound browser page reaches a loopback server with a foreign Host.
	if (
		isLoopbackHost(config.host) &&
		!isLoopbackHost(hostnameOf(req.headers.host ?? ""))
	) {
		send(res, 403, "Forbidden: Host not allowed");
		return true;
	}
	// No CORS support, so no browser origin is valid.
	if (req.headers.origin !== undefined) {
		send(res, 403, "Forbidden: Origin not allowed");
		return true;
	}
	if (config.authToken && !hasValidToken(req, config.authToken)) {
		send(res, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
		return true;
	}
	// Stateless mode has no server-to-client stream (GET) or session (DELETE).
	if (req.method !== "POST") {
		send(res, 405, "Method Not Allowed", { Allow: "POST" });
		return true;
	}
	return false;
}

function internalError(): Response {
	return Response.json(
		{
			error: { code: JSONRPC_INTERNAL_ERROR, message: "Internal server error" },
			id: null,
			jsonrpc: "2.0",
		},
		{ status: 500 }
	);
}

/**
 * Serves one 2025-era request (no per-request `_meta` envelope, such as
 * `initialize`) statelessly with a JSON answer, as before SDK v2. The SDK's
 * own legacy fallback would answer over SSE instead.
 */
async function serveLegacy(
	request: Request,
	createServer: () => McpServer
): Promise<Response> {
	try {
		// A stateless transport and an McpServer each serve one request only.
		const mcpServer = createServer();
		const transport = new WebStandardStreamableHTTPServerTransport({
			enableJsonResponse: true,
		});
		await mcpServer.connect(transport);
		const teardown = () => {
			transport.close();
			mcpServer.close();
		};
		// A client that gives up on a slow CalDAV call frees its server at once.
		request.signal.addEventListener("abort", teardown, { once: true });
		try {
			return await transport.handleRequest(request);
		} finally {
			request.signal.removeEventListener("abort", teardown);
			teardown();
		}
	} catch (error) {
		console.error("caldav-mcp: request failed:", error);
		return internalError();
	}
}

/**
 * Answers MCP requests on Node's http server: 2026-07-28 requests go to the
 * SDK's per-request handler, 2025-era ones to serveLegacy.
 */
function mcpHandler(createServer: () => McpServer) {
	const modern = createMcpHandler(() => createServer(), {
		legacy: "reject",
		onerror: (error) => console.error("caldav-mcp: request failed:", error),
	});
	const handle = toNodeHandler(
		{
			fetch: async (request) =>
				(await isLegacyRequest(request))
					? serveLegacy(request, createServer)
					: modern.fetch(request),
		},
		{
			onerror: (error) => console.error("caldav-mcp: request failed:", error),
		}
	);
	return { close: () => modern.close(), handle };
}

/**
 * Serves MCP over stateless Streamable HTTP at /mcp, plus GET /health.
 * Resolves once listening; the caller owns logging and shutdown.
 */
export function startHttpServer(
	config: HttpConfig,
	createServer: () => McpServer
): Promise<Server> {
	const mcp = mcpHandler(createServer);
	const server = createHttpServer((req, res) => {
		const pathname = pathnameOf(req.url);
		if (pathname === null) {
			// Node's parser accepts targets like `http://[` that URL rejects;
			// throwing here would crash the process before any auth check.
			send(res, 400, "Bad Request");
			return;
		}
		// Node omits the body for HEAD, which some health probes send.
		if (
			pathname === HEALTH_PATH &&
			(req.method === "GET" || req.method === "HEAD")
		) {
			send(res, 200, "ok");
			return;
		}
		if (pathname !== MCP_PATH) {
			send(res, 404, "Not Found");
			return;
		}
		if (!rejectRequest(req, res, config)) {
			// The SDK types `method` as `string` without `| undefined`, which
			// exactOptionalPropertyTypes rejects; Node sets it on every request.
			mcp.handle(req as NodeIncomingMessageLike, res);
		}
	});

	// server.close() waits for open connections, and a 2026-07-28 client's
	// subscriptions/listen stream stays open until the client leaves: end
	// those streams (and in-flight 2026-07-28 calls) first.
	const closeServer = server.close.bind(server);
	server.close = (callback) => {
		mcp.close();
		return closeServer(callback);
	};

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => {
			server.off("error", reject);
			resolve(server);
		});
	});
}
