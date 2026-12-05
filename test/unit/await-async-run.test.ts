import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { type PathOrFileDescriptor } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { awaitExistingAsyncRun, claimWorkflowAwaitedResult } from "../../src/runs/background/await-async-run.ts";
import { resetBootIdForTesting } from "../../src/runs/background/boot-id.ts";
import { currentPidNamespaceScope } from "../../src/runs/background/pid-namespace.ts";
import { resultFilesForToolCall, resultPayloadPathForIndexedRun, resultPayloadPathForSessionRun, retireResultSnapshot, withResultRunLease, writeAsyncResultFile, writePendingAsyncResultFile } from "../../src/runs/background/result-files.ts";

let tempDir: string;

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function childDir(runId = "child-run"): string {
	return path.join(tempDir, runId);
}

function writeStatus(asyncDir: string, fields: Record<string, unknown>): void {
	writeJson(path.join(asyncDir, "status.json"), {
		runId: path.basename(asyncDir),
		mode: "single",
		parentWorkflowRunId: "workflow-parent",
		sessionId: "session-a",
		state: "running",
		startedAt: 1,
		steps: [{ agent: "worker", status: "running" }],
		...fields,
	});
}

function writeResult(asyncDir: string, output: string): void {
	writeJson(path.join(asyncDir, "workflow-result.json"), {
		id: path.basename(asyncDir),
		runId: path.basename(asyncDir),
		sessionId: "session-a",
		toolCallId: "tool-call-a",
		state: "complete",
		success: true,
		results: [{ agent: "worker", output, success: true }],
	});
}

function deadPid(): number {
	const exited = spawnSync(process.execPath, ["-e", ""]);
	assert.ok(exited.pid);
	return exited.pid;
}

describe("awaitExistingAsyncRun", () => {
	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-await-async-run-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("returns an already published result without consuming or rewriting files", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { state: "complete", steps: [{ agent: "worker", status: "complete" }] });
		writeResult(asyncDir, "finished output");
		const files = ["status.json", "workflow-result.json"].map((name) => path.join(asyncDir, name));
		const before = files.map((file) => fs.readFileSync(file));

		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);

		assert.equal(outcome.status, "settled");
		assert.equal(outcome.status === "settled" && outcome.result.output, "finished output");
		assert.equal(outcome.status === "settled" && outcome.result.success, true);
		assert.equal(outcome.status === "settled" && outcome.result.exitCode, 0);
		assert.deepEqual(outcome.status === "settled" && outcome.result.importedPublication, { sessionId: "session-a", toolCallId: "tool-call-a", snapshot: before[1]!.toString("utf-8") });
		files.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), before[index], file));
	});

	it("waits for an active run to publish its result", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { pid: process.pid });
		setTimeout(() => {
			writeResult(asyncDir, "late output");
			writeStatus(asyncDir, { pid: process.pid, state: "complete", steps: [{ agent: "worker", status: "complete" }] });
		}, 50);

		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);

		assert.equal(outcome.status, "settled");
		assert.equal(outcome.status === "settled" && outcome.result.output, "late output");
	});

	it("refuses a new session that takes over the same run ID during polling", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { pid: process.pid });
		const waiting = awaitExistingAsyncRun(asyncDir, "child-run", AbortSignal.timeout(2_000));
		const resultPath = path.join(asyncDir, "workflow-result.json");
		const replacement = { id: "child-run", sessionId: "session-b", state: "complete", success: true };
		writeStatus(asyncDir, { sessionId: "session-b", state: "complete" });
		writeJson(resultPath, replacement);
		const outcome = await waiting;
		assert.equal(outcome.status, "unavailable");
		assert.match(outcome.reason, /changed identity/);
		assert.deepEqual(JSON.parse(fs.readFileSync(resultPath, "utf-8")), replacement);
	});

	it("is unavailable when the status belongs to a different run", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { runId: "other-run", state: "complete" });
		writeResult(asyncDir, "other output");

		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);

		assert.equal(outcome.status, "unavailable");
		assert.match(outcome.status === "unavailable" ? outcome.reason : "", /belongs to run 'other-run'/);
	});

	it("is unavailable when the run directory is missing", async () => {
		const outcome = await awaitExistingAsyncRun(childDir("missing-run"), "missing-run", new AbortController().signal);

		assert.equal(outcome.status, "unavailable");
		assert.match(outcome.status === "unavailable" ? outcome.reason : "", /No async status/);
	});

	it("is unavailable when a terminal run has no result file", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { state: "complete", steps: [{ agent: "worker", status: "complete" }] });

		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);

		assert.equal(outcome.status, "unavailable");
		assert.match(outcome.status === "unavailable" ? outcome.reason : "", /ended without a result file/);
		assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "complete");
	});

	it("is unavailable when the runner died while status still says running", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { pid: deadPid(), pidNamespaceScope: currentPidNamespaceScope() });

		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);

		assert.equal(outcome.status, "unavailable");
		assert.match(outcome.status === "unavailable" ? outcome.reason : "", /exited without publishing a result/);
		assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "running");
	});

	it("reattaches and claims an exact pending result despite index EIO and a dead runner", async (t) => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { pid: deadPid(), pidNamespaceScope: currentPidNamespaceScope() });
		writePendingAsyncResultFile(path.join(asyncDir, "workflow-result.json"), {
			id: "child-run", sessionId: "session-a", state: "complete", success: true,
			results: [{ agent: "worker", output: "original output", success: true }],
		});
		const read = fs.readFileSync;
		let failures = 0;
		t.mock.method(fs, "readFileSync", (file: PathOrFileDescriptor, ...args: unknown[]) => {
			if (String(file).includes(`${path.sep}result-index${path.sep}`)) {
				failures++;
				throw Object.assign(new Error("completion index unavailable"), { code: "EIO" });
			}
			return Reflect.apply(read, fs, [file, ...args]);
		});
		syncBuiltinESMExports();
		try {
			const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", AbortSignal.timeout(2_000));
			assert.equal(failures, 2); // The dead-runner probe and the attachment both saw EIO.
			assert.equal(outcome.status, "settled");
			assert.equal(outcome.result.output, "original output");
			const snapshot = { ...outcome.result.importedPublication, runId: "child-run" };
			const claimedPath = claimWorkflowAwaitedResult(asyncDir, "workflow-b", snapshot);
			assert.ok(claimedPath);
			assert.equal(read(claimedPath, "utf-8"), snapshot.snapshot);
			assert.throws(() => claimWorkflowAwaitedResult(asyncDir, "workflow-c", snapshot), { code: "EIO" },
				"an inaccessible index cannot rule out promotion to an alternate path");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	it("does not attach to a foreign payload behind a stale public alias", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { pid: deadPid(), pidNamespaceScope: currentPidNamespaceScope() });
		const alias = path.join(asyncDir, "alias.json");
		writeAsyncResultFile(alias, { id: "child-run", sessionId: "session-a", success: true });
		const foreign = JSON.stringify({ id: "other-run", sessionId: "other-session", success: true });
		fs.writeFileSync(alias, foreign);
		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", AbortSignal.timeout(2_000));
		assert.equal(outcome.status, "unavailable");
		assert.match(outcome.reason, /exited without publishing a result/);
		writeStatus(asyncDir, { state: "complete" });
		const terminal = await awaitExistingAsyncRun(asyncDir, "child-run", AbortSignal.timeout(3_000));
		assert.equal(terminal.status, "unavailable");
		assert.match(terminal.reason, /ended without a result file/);
		assert.equal(fs.readFileSync(alias, "utf-8"), foreign);
	});

	it("waits through temporary pending payload EIO and claims the same bytes after promotion", async (t) => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { pid: deadPid(), pidNamespaceScope: currentPidNamespaceScope() });
		const publicPath = path.join(asyncDir, "workflow-result.json");
		writePendingAsyncResultFile(publicPath, {
			id: "child-run", sessionId: "session-a", state: "complete", success: true,
			results: [{ agent: "worker", output: "original output", success: true }],
		});
		const stat = fs.statSync;
		let failures = 0;
		t.mock.method(fs, "statSync", (file: fs.PathLike, ...args: unknown[]) => {
			if (failures < 2 && String(file).includes(`${path.sep}result-pending${path.sep}`) && path.basename(String(file)) === "child-run.json") {
				failures++;
				throw Object.assign(new Error("pending payload unavailable"), { code: "EIO" });
			}
			return Reflect.apply(stat, fs, [file, ...args]);
		});
		syncBuiltinESMExports();
		try {
			const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", AbortSignal.timeout(2_000));
			assert.equal(failures, 2);
			assert.equal(outcome.status, "settled");
			assert.equal(outcome.result.output, "original output");
			const snapshot = { ...outcome.result.importedPublication, runId: "child-run" };
			assert.ok(snapshot.payloadPath && fs.existsSync(snapshot.payloadPath));
			assert.equal(resultPayloadPathForSessionRun(asyncDir, "session-a", "child-run"), publicPath);
			assert.equal(fs.existsSync(snapshot.payloadPath), false);
			const claimedPath = claimWorkflowAwaitedResult(asyncDir, "workflow-b", snapshot);
			assert.ok(claimedPath);
			assert.equal(fs.readFileSync(claimedPath, "utf-8"), snapshot.snapshot);
			assert.equal(claimWorkflowAwaitedResult(asyncDir, "workflow-c", snapshot), undefined);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	it("is unavailable when a live-looking runner pid was saved before a reboot", async () => {
		const asyncDir = childDir();
		// This test process is alive, so only the boot id can say the recorded runner is gone.
		writeStatus(asyncDir, { pid: process.pid, pidNamespaceScope: currentPidNamespaceScope(), bootId: "boot-before" });
		resetBootIdForTesting(() => "boot-now");
		try {
			// Without the boot check the live pid would keep the wait open until this signal fires.
			const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", AbortSignal.timeout(5_000));

			assert.equal(outcome.status, "unavailable");
			assert.match(outcome.status === "unavailable" ? outcome.reason : "", /exited without publishing a result/);
		} finally {
			resetBootIdForTesting();
		}
	});

	it("ends a zombie wait only when the runner's PID namespace is verified", { skip: process.platform !== "linux", timeout: 10_000 }, async () => {
		const script = String.raw`
			const { spawn } = require("node:child_process");
			const fs = require("node:fs");
			const child = spawn(process.execPath, ["-e", 'process.title = "pi) zombie"; process.exit(0);'], { stdio: "ignore" });
			process.stdout.write(String(child.pid) + "\n");
			fs.readSync(0, Buffer.alloc(1), 0, 1, null);
		`;
		const parent = spawn(process.execPath, ["--eval", script], { stdio: ["pipe", "pipe", "pipe"] });
		const closed = once(parent, "close");
		parent.stdin.on("error", () => {});
		try {
			const [output] = await once(parent.stdout, "data", { signal: AbortSignal.timeout(5_000) });
			const pid = Number(String(output).trim());
			assert.ok(Number.isSafeInteger(pid) && pid > 0);
			const deadline = Date.now() + 5_000;
			let stat = "";
			while (Date.now() < deadline) {
				stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
				if (stat[stat.lastIndexOf(") ") + 2] === "Z") break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.match(stat, /\(pi\) zombie\) Z /);
			assert.equal(process.kill(pid, 0), true);
			const scope = fs.readlinkSync("/proc/self/ns/pid", "utf-8").trim();
			for (const scenario of [
				{ name: "matching", recorded: scope, exited: true },
				{ name: "missing-recorded", recorded: undefined, exited: false },
				{ name: "different", recorded: "pid:[other]", exited: false },
			]) {
				const runId = `zombie-${scenario.name}`;
				const asyncDir = childDir(runId);
				writeStatus(asyncDir, { pid, ...(scenario.recorded !== undefined ? { pidNamespaceScope: scenario.recorded } : {}) });
				const statusPath = path.join(asyncDir, "status.json");
				const before = fs.readFileSync(statusPath);
				const publication = scenario.exited ? undefined : setTimeout(() => writeResult(asyncDir, "late output"), 50);
				try {
					const outcome = await awaitExistingAsyncRun(asyncDir, runId, AbortSignal.timeout(1500))
						.catch((error) => ({ status: "aborted" as const, reason: String(error) }));
					assert.equal(outcome.status, scenario.exited ? "unavailable" : "settled", scenario.name);
					if (outcome.status === "unavailable") assert.match(outcome.reason, /exited without publishing a result/);
					if (outcome.status === "settled") assert.equal(outcome.result.output, "late output");
					assert.deepEqual(fs.readFileSync(statusPath), before, "the exit probe must remain read-only");
				} finally {
					clearTimeout(publication);
				}
			}
		} finally {
			parent.stdin.end("reap");
			await closed;
		}
	});

	it("rejects with the abort reason while waiting", async () => {
		const asyncDir = childDir();
		writeStatus(asyncDir, { pid: process.pid });
		const controller = new AbortController();
		const startedAt = Date.now();
		setTimeout(() => controller.abort(new Error("workflow replaced")), 20);

		await assert.rejects(awaitExistingAsyncRun(asyncDir, "child-run", controller.signal), /workflow replaced/);
		assert.ok(Date.now() - startedAt < 2_000);
	});

	it("rejects immediately when already aborted", async () => {
		const controller = new AbortController();
		controller.abort(new Error("already stopped"));

		await assert.rejects(awaitExistingAsyncRun(childDir(), "child-run", controller.signal), /already stopped/);
	});
});

describe("claimWorkflowAwaitedResult", () => {
	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claim-awaited-result-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	// The runner's paused result has no tool-call id and its final result adds one; state and timestamp can match.
	const paused = { id: "child-run", runId: "child-run", sessionId: "session-a", state: "paused", timestamp: 1_000, results: [{ agent: "worker", output: "", success: false }] };
	const final = { id: "child-run", toolCallId: "tool-call-a", sessionId: "session-a", state: "paused", timestamp: 1_000, results: [{ agent: "worker", output: "paused after interrupt", success: false }] };

	async function importPaused(asyncDir: string) {
		writeStatus(asyncDir, { state: "paused", steps: [{ agent: "worker", status: "paused" }] });
		writePendingAsyncResultFile(path.join(asyncDir, "workflow-result.json"), paused);
		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);
		assert.equal(outcome.status, "settled");
		return { runId: "child-run", ...(outcome.status === "settled" ? outcome.result.importedPublication : {}) };
	}

	function assertFinalPublished(asyncDir: string): void {
		const resultPath = path.join(asyncDir, "workflow-result.json");
		assert.equal(JSON.parse(fs.readFileSync(resultPath, "utf-8")).toolCallId, "tool-call-a");
		assert.equal(resultPayloadPathForSessionRun(asyncDir, "session-a", "child-run"), resultPath);
		assert.equal(resultPayloadPathForIndexedRun(asyncDir, "child-run"), resultPath);
		assert.deepEqual(resultFilesForToolCall(asyncDir, "tool-call-a"), ["workflow-result.json"]);
	}

	for (const replaced of [false, true]) it(`claims exact pending output beside a foreign public result only if unchanged (${replaced})`, async () => {
		const asyncDir = childDir();
		const publicPath = path.join(asyncDir, "workflow-result.json");
		const foreign = JSON.stringify({ ...paused, sessionId: "session-b" });
		fs.mkdirSync(asyncDir, { recursive: true });
		fs.writeFileSync(publicPath, foreign);
		const read = await importPaused(asyncDir);
		if (replaced) fs.writeFileSync(publicPath, JSON.stringify(final));
		const claimed = claimWorkflowAwaitedResult(asyncDir, "workflow-b", read);
		if (replaced) {
			assert.equal(claimed, undefined);
			assert.equal(fs.readFileSync(publicPath, "utf-8"), JSON.stringify(final));
		} else {
			assert.ok(claimed);
			assert.equal(fs.readFileSync(claimed, "utf-8"), read.snapshot);
			assert.equal(retireResultSnapshot(publicPath, read, claimed), "retired");
			assert.equal(fs.readFileSync(publicPath, "utf-8"), foreign);
		}
	});

	it("claims the newer pending publication when both are owned", async () => {
		const asyncDir = childDir();
		const resultPath = path.join(asyncDir, "workflow-result.json");
		writeStatus(asyncDir, { state: "paused" });
		writeAsyncResultFile(resultPath, paused);
		writePendingAsyncResultFile(resultPath, final);
		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);
		assert.equal(outcome.status, "settled");
		const claimed = claimWorkflowAwaitedResult(asyncDir, "workflow-b", { runId: "child-run", ...outcome.result.importedPublication });
		assert.ok(claimed);
		assert.equal(JSON.parse(fs.readFileSync(claimed, "utf-8")).toolCallId, final.toolCallId);
	});

	it("does not treat an unreadable public payload as an unsuccessful claim that permits fresh launch", async (t) => {
		const asyncDir = childDir();
		const resultPath = path.join(asyncDir, "workflow-result.json");
		const readFile = fs.readFileSync;
		t.mock.method(fs, "readFileSync", (file: PathOrFileDescriptor, ...args: unknown[]) => {
			if (file === resultPath) throw Object.assign(new Error("public read unavailable"), { code: "EIO" });
			return Reflect.apply(readFile, fs, [file, ...args]);
		});
		syncBuiltinESMExports();
		try {
			const read = await importPaused(asyncDir);
			assert.throws(() => claimWorkflowAwaitedResult(asyncDir, "workflow-b", read), { code: "EIO" });
			assert.ok(read.payloadPath);
			assert.equal(fs.readFileSync(read.payloadPath, "utf-8"), read.snapshot);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	it("does not claim a final result that replaced the paused result the claimant imported", async () => {
		const asyncDir = childDir();
		const read = await importPaused(asyncDir);
		writeAsyncResultFile(path.join(asyncDir, "workflow-result.json"), final);

		assert.equal(claimWorkflowAwaitedResult(asyncDir, "workflow-b", read), undefined);
		assertFinalPublished(asyncDir);
	});

	for (const replaced of [false, true]) it(`checks snapshot identity after pending promotion to an indexed alias (replaced: ${replaced})`, async () => {
		const asyncDir = childDir();
		const alias = path.join(asyncDir, "indexed-alias.json");
		writeStatus(asyncDir, { state: "paused" });
		writePendingAsyncResultFile(alias, paused);
		const outcome = await awaitExistingAsyncRun(asyncDir, "child-run", new AbortController().signal);
		assert.equal(outcome.status, "settled");
		const read = { runId: "child-run", ...outcome.result.importedPublication };
		assert.ok(read.payloadPath && fs.existsSync(read.payloadPath));
		assert.equal(resultPayloadPathForSessionRun(asyncDir, "session-a", read.runId), alias);
		assert.equal(fs.existsSync(read.payloadPath), false);
		if (replaced) writeAsyncResultFile(alias, final);
		const claimed = claimWorkflowAwaitedResult(asyncDir, "workflow-b", read);
		if (replaced) {
			assert.equal(claimed, undefined);
			assert.equal(JSON.parse(fs.readFileSync(alias, "utf-8")).toolCallId, final.toolCallId);
			return;
		}
		assert.ok(claimed);
		assert.equal(fs.readFileSync(claimed, "utf-8"), read.snapshot);
		assert.equal(fs.existsSync(alias), false);
		assert.equal(claimWorkflowAwaitedResult(asyncDir, "workflow-c", read), undefined);
	});

	it("keeps a final result published after the claim when the claimed paused result is removed", async () => {
		const asyncDir = childDir();
		const resultPath = path.join(asyncDir, "workflow-result.json");
		const read = await importPaused(asyncDir);
		const claimedPath = claimWorkflowAwaitedResult(asyncDir, "workflow-b", read);
		assert.equal(claimedPath, `${resultPath}.workflow-b.claimed`);
		writeAsyncResultFile(resultPath, final);

		assert.equal(retireResultSnapshot(resultPath, read, claimedPath), "replaced");
		assert.equal(fs.existsSync(claimedPath!), false);
		assertFinalPublished(asyncDir);
	});

	it("does not claim while another process holds the run's lease", async () => {
		const asyncDir = childDir();
		const read = await importPaused(asyncDir);
		withResultRunLease(asyncDir, "child-run", () => assert.equal(claimWorkflowAwaitedResult(asyncDir, "workflow-b", read), undefined));
		assert.ok(read.payloadPath);
		assert.equal(fs.readFileSync(read.payloadPath, "utf-8"), read.snapshot);
	});
});
