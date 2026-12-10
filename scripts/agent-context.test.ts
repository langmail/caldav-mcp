import { readdirSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const DOCKER_NODE = /^FROM node:/mu;
const WORKFLOW_NODE = /node-version:/u;
const BACKTICKED = /`(?<text>[^`]+)`/gu;

// The files that pin the Node runtime, found the way an upgrade has to find them.
const nodePins = [
	...readdirSync(root)
		.filter((name) => name.startsWith("Dockerfile"))
		.filter((name) => DOCKER_NODE.test(read(name))),
	...readdirSync(join(root, ".github/workflows"))
		.map((name) => `.github/workflows/${name}`)
		.filter((path) => WORKFLOW_NODE.test(read(path))),
];

describe("AGENTS.md", () => {
	it("names every file that pins the Node runtime under Dependencies", () => {
		const dependencies =
			read("AGENTS.md")
				.split("\n")
				.find((line) => line.startsWith("- **Dependencies:**")) ?? "";
		const named = [...dependencies.matchAll(BACKTICKED)].map(
			(match) => match.groups?.text ?? ""
		);
		const missing = nodePins.filter(
			(path) => !named.some((pattern) => matchesGlob(path, pattern))
		);
		expect(nodePins.length).toBeGreaterThan(0);
		expect(missing).toEqual([]);
	});
});
