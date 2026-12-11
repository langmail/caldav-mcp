import { describe, expect, it } from "vitest";
import { parseInsecureTls } from "./insecure-tls.js";

describe("parseInsecureTls", () => {
	it("is on only for the exact value true", () => {
		expect(parseInsecureTls({ CALDAV_INSECURE_TLS: "true" })).toBe(true);
		for (const value of [undefined, "", "1", "TRUE", "yes", "false"]) {
			expect(parseInsecureTls({ CALDAV_INSECURE_TLS: value })).toBe(false);
		}
	});
});
