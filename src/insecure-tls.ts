/**
 * `CALDAV_INSECURE_TLS=true` skips certificate checks for the CalDAV
 * connection only, for servers with a self-signed certificate. Any other
 * value, or none, keeps them on. ts-caldav applies it per request through an
 * undici `Agent`, so it never touches `NODE_TLS_REJECT_UNAUTHORIZED` or the
 * global dispatcher, and other HTTPS requests of the process keep verifying.
 */
export function parseInsecureTls(env: NodeJS.ProcessEnv): boolean {
	return env.CALDAV_INSECURE_TLS === "true";
}

export const INSECURE_TLS_WARNING =
	"⚠️ caldav-mcp: CALDAV_INSECURE_TLS=true, so certificate checks are off for the CalDAV connection: anyone on the network path can read and change your calendar traffic, including your password. Prefer NODE_EXTRA_CA_CERTS to trust the server's certificate instead.";
