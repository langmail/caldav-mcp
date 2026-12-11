import { createSecureContext } from "node:tls";
import { describe, expect, it, vi } from "vitest";
import {
	offersPostQuantumKeyExchange,
	POST_QUANTUM_GROUP,
	postQuantumWarning,
} from "./tls-check.js";

const supported = vi.fn(() => ({}) as ReturnType<typeof createSecureContext>);
const unsupported = vi.fn((): ReturnType<typeof createSecureContext> => {
	throw new Error("Failed to set ECDH curve");
});

describe("offersPostQuantumKeyExchange", () => {
	it("asks the TLS library for the post-quantum group", () => {
		expect(offersPostQuantumKeyExchange(supported)).toBe(true);
		expect(supported).toHaveBeenCalledWith({ ecdhCurve: POST_QUANTUM_GROUP });
	});

	it("is false when the library refuses the group", () => {
		expect(offersPostQuantumKeyExchange(unsupported)).toBe(false);
	});

	it.each([
		["1.4.0", false],
		["1.3.9", false],
		["1.4.1", true],
		["1.10.0", true],
		["2.0.0", true],
	])("on Bun %s it is %s, whatever the context says", (bun, expected) => {
		expect(
			offersPostQuantumKeyExchange(supported, { ...process.versions, bun })
		).toBe(expected);
	});

	it("is true on the runtime CI and the images use", () => {
		expect(offersPostQuantumKeyExchange(createSecureContext)).toBe(true);
	});
});

describe("postQuantumWarning", () => {
	it("says nothing when the group is offered", () => {
		expect(postQuantumWarning(supported)).toBeUndefined();
	});

	it("names the missing group and what to upgrade", () => {
		const warning = postQuantumWarning(unsupported);
		expect(warning).toContain(POST_QUANTUM_GROUP);
		expect(warning).toContain("Node.js 22.20+ or 24.5+");
		expect(warning).toContain("OpenSSL 3.5");
	});

	it("names the Bun version on Bun", () => {
		expect(
			postQuantumWarning(supported, { ...process.versions, bun: "1.4.0" })
		).toContain("Bun 1.4.0");
	});
});
