import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { runWorkflowScript } from "../../src/workflows/scripted-workflow.ts";

const recipePath = "skills/pi-subagents/references/task-delivery.md";
const read = (path: string) => readFileSync(resolve(path), "utf8").replace(/\r\n/g, "\n");
const recipe = read(recipePath);
const route = read("docs/workflows.md").split("## Recommended orchestration pattern\n")[1].split("\n## ")[0];
const extractScript = (text: string) => text.match(/^```js\n([\s\S]*?)\n```$/m)?.[1];
const script = extractScript(recipe);
assert.ok(script, "recipe must include the executable two-stage example");

for (const [name, newline] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
	test(`recipe file reads normalize ${name} for executable example extraction`, (t) => {
		const dir = mkdtempSync(resolve(tmpdir(), "delivery-guidance-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const path = resolve(dir, "recipe.md");
		writeFileSync(path, recipe.replace(/\r?\n/g, newline));
		const normalized = read(path);
		assert.doesNotMatch(normalized, /\r/);
		assert.equal(extractScript(normalized), script);
	});
}

// Prose guards and fake launches prove documentation composition, not model compliance.
test("compact route is discoverable without unconditional broad reference loading", () => {
	assert.match(route, /compact task-delivery recipe/);
	assert.match(route, /Load advanced references only when their trigger applies/);
	for (const file of ["docs/workflows.md", "prompts/review-loop.md"]) {
		assert.match(read(file), /task-delivery.md/);
	}
	for (const match of recipe.matchAll(/\]\(([^)]+)\)/g)) {
		assert.ok(existsSync(resolve(dirname(recipePath), match[1].split("#")[0])), match[1]);
	}
	assert.match(recipe, /Multiple independent contracts require the multi-lane branch/);
	assert.match(recipe, /Read an advanced branch.*only when its trigger applies/s);
});

test("packaged council and delivery recipes use the typed tools and validate before launch", () => {
	assert.match(read("skills/council-mode/SKILL.md"), /\.\.\/\.\.\/prompts\/council\.md/);
	const council = read("prompts/council.md");
	assert.match(council, /subagent_agents\(\{ search: "council-", capabilities: true \}\)/);
	assert.match(council, /subagent_workflow\(\{[^}]+validate: true[^}]*\}\)[\s\S]*?subagent_workflow\(\{[^}]+async: true/);
	assert.match(recipe, /subagent_agents\(\{ capabilities: true, cwd: CWD, agentScope: SCOPE \}\)/);
	assert.match(recipe, /subagent_workflow\(\{ async: true, cwd: CWD, script, options: \{ agentScope: SCOPE/);
});

test("mandatory contracts survive the compact route", () => {
	for (const pattern of [
		/Confirm delegation authority/, /Parent owns scope, decisions, acceptance/,
		/canonical cwd.*Git root\/common-dir/s, /uncertain or foreign ownership blocks/,
		/one writer per canonical cwd\/worktree/, /old writer terminal/,
		/same explicit cwd\/scope/, /cold-start packet/, /capability ceilings/,
		/quiescent, pinned candidate/, /context: "fresh"/, /review run may still report blockers/,
		/same-protocol retry/, /fallback.*needs owner\n\s*approval/s,
		/Never\n\s*rewrite a failed run as successful/, /Missing records mean unknown/,
		/request only missing evidence/, /rerun affected\n\s*validation/,
		/Quiet\/needs-attention is not terminal proof/, /record the completion wake trigger and yield/,
		/actual push remote/, /Unknown requirements\n\s*are not an empty requirement set/,
		/open required PR is under review/, /cleanup additionally requires its own authority/,
	]) assert.match(recipe, pattern);
});

test("simple-path reference payload stays below 25000 characters", (t) => {
	const chars = [...route].length + [...recipe].length;
	const baseline = 149_000; // Approximate observed historical references, not total session tokens.
	t.diagnostic(JSON.stringify({ characters: chars, observedBaseline: baseline,
		reductionPercent: Number((100 * (1 - chars / baseline)).toFixed(1)) }));
	assert.ok(chars < 25_000, `compact route grew to ${chars} characters`);
});

for (const writerOk of [true, false]) {
	test(`offline two-stage recipe replay: writer ${writerOk ? "completes" : "fails"}`, async () => {
		const launches: Array<{ key: string; params: Record<string, unknown> }> = [];
		const execution = runWorkflowScript({
			script,
			args: { cwd: "/fixture/verified-worktree", writerPacket: "Approved bounded implementation",
				reviewPacket: "Read-only review; verify candidate identity" },
			async launch(key, params) {
				launches.push({ key, params });
				return { key, ok: key === "delivery-write" ? writerOk : true,
					output: "candidate tree abc; focused checks pass; finding needs parent disposition",
					runId: `${key}-run`, artifactPaths: [] };
			},
			async status() { throw new Error("recipe must not poll"); },
		});
		if (!writerOk) {
			await assert.rejects(execution, /Run 'delivery-write' failed/);
			assert.deepEqual(launches.map(({ key }) => key), ["delivery-write"]);
			return;
		}
		const result = await execution;
		assert.deepEqual(launches.map(({ key }) => key), writerOk
			? ["delivery-write", "delivery-review"] : ["delivery-write"]);
		for (const { params } of launches) {
			assert.equal(params.cwd, "/fixture/verified-worktree");
			assert.equal(params.context, "fresh");
			assert.equal(params.async, undefined, "await must consume a completed result");
			assert.match(String(params.output), /^delivery\//);
			assert.ok(params.label);
		}
		assert.match(String(launches[1].params.task), /candidate tree abc/);
		assert.equal((result.value as { stage: string }).stage, "parent-disposition");
	});
}
