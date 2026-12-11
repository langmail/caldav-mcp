import { createSecureContext } from "node:tls";

/** The hybrid post-quantum key exchange group that OpenSSL 3.5 offers by default. */
export const POST_QUANTUM_GROUP = "X25519MLKEM768";

/** Bun's first release whose TLS offers the group. */
const BUN_MINIMUM = [1, 4, 1] as const;

/** Whether a dotted version such as "1.4.0" is below `minimum`. */
function isBelow(version: string, minimum: readonly number[]): boolean {
	const parts = version.split(".").map((part) => Number.parseInt(part, 10));
	for (const [i, floor] of minimum.entries()) {
		const part = parts[i] ?? 0;
		if (part !== floor) {
			return part < floor;
		}
	}
	return false;
}

/**
 * Whether the TLS library this runtime is linked against knows the
 * post-quantum group, which every OpenSSL that knows it (3.5 and later) also
 * offers by default, unless an OpenSSL config removes it from the defaults.
 * On Node it asks the library rather than reading the Node version, because a
 * Node built against a system OpenSSL follows that library. A library that
 * lacks the group refuses to set it ("Failed to set ECDH curve"). Bun ships
 * its own BoringSSL, which can know the group without offering it by
 * default, so there the Bun version decides.
 */
export function offersPostQuantumKeyExchange(
	createContext: typeof createSecureContext = createSecureContext,
	versions: NodeJS.ProcessVersions = process.versions
): boolean {
	const { bun } = versions as { bun?: string };
	if (bun !== undefined) {
		return !isBelow(bun, BUN_MINIMUM);
	}
	try {
		createContext({ ecdhCurve: POST_QUANTUM_GROUP });
		return true;
	} catch {
		return false;
	}
}

/** The startup warning when the runtime can't offer the group, else undefined. */
export function postQuantumWarning(
	createContext: typeof createSecureContext = createSecureContext,
	versions: NodeJS.ProcessVersions = process.versions
): string | undefined {
	if (offersPostQuantumKeyExchange(createContext, versions)) {
		return;
	}
	const { bun } = versions as { bun?: string };
	const library =
		bun === undefined ? `OpenSSL ${versions.openssl}` : `Bun ${bun}`;
	return `⚠️ caldav-mcp: this runtime's TLS library (${library}) does not offer the post-quantum key exchange ${POST_QUANTUM_GROUP}, so your CalDAV password and calendar data are encrypted with classical key exchange only. Upgrade to Node.js 22.20+ or 24.5+ built with OpenSSL 3.5 or later (or Bun 1.4.1+).`;
}
