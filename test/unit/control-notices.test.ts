import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { handleSubagentControlNotice, type SubagentControlMessageDetails } from "../../src/extension/control-notices.ts";
import { createAsyncJobTracker } from "../../src/runs/background/async-job-tracker.ts";
import { listAsyncRuns } from "../../src/runs/background/async-status.ts";
import { runSubagent } from "../../src/runs/background/subagent-runner.ts";
import { DEFAULT_CONTROL_CONFIG, nextCheckInMarker } from "../../src/runs/shared/subagent-control.ts";
import type { ChildSessionEvent } from "../../src/runs/shared/child-session.ts";
import { SUBAGENT_CONTROL_EVENT, type ControlEvent, type SubagentState } from "../../src/shared/types.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";

function makeState(): SubagentState {
	return {
		baseCwd: "/tmp/project",
		currentSessionId: null,
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function needsAttentionEvent(overrides: Partial<ControlEvent> = {}): ControlEvent {
	return {
		type: "needs_attention",
		to: "needs_attention",
		ts: 1,
		runId: "run-1",
		agent: "worker",
		index: 0,
		message: "worker needs attention",
		reason: "idle",
		...overrides,
	};
}

function makeRecorder() {
	const sent: Array<{ message: unknown; options: unknown }> = [];
	return {
		sent,
		pi: {
			sendMessage(message: unknown, options: unknown) {
				sent.push({ message, options });
			},
		},
	};
}

describe("subagent control notice delivery", () => {
	it("delivers async needs-attention notices immediately", () => {
		const state = makeState();
		const recorder = makeRecorder();

		handleSubagentControlNotice({
			pi: recorder.pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "async", event: needsAttentionEvent() },
		});

		assert.equal(recorder.sent.length, 1);
		assert.deepEqual(recorder.sent[0]?.options, { triggerTurn: true });
	});

	it("delivers goal notices without starting a new turn", () => {
		const state = makeState();
		const recorder = makeRecorder();

		handleSubagentControlNotice({
			pi: recorder.pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "goal", event: needsAttentionEvent(), noticeText: "Goal is ready." },
		});

		assert.equal(recorder.sent.length, 1);
		assert.deepEqual(recorder.sent[0]?.options, { triggerTurn: false });
	});

	it("sends nothing for a deferred supervisor-request status event", () => {
		const recorder = makeRecorder();
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: needsAttentionEvent({ reason: "supervisor_request" }), noticeDeferred: true } });
		assert.deepEqual(recorder.sent, []);
	});

	it("does not queue a foreground notice that Pi could flush after completion", () => {
		const state = makeState();
		state.foregroundControls.set("run-1", {
			runId: "run-1",
			mode: "parallel",
			startedAt: 0,
			updatedAt: 0,
			currentAgent: "worker",
			currentIndex: 0,
			currentActivityState: "needs_attention",
		});
		const queued: Array<{ message: unknown; options: unknown }> = [];
		const visible: Array<{ message: unknown; options: unknown }> = [];
		const pi = {
			sendMessage(message: unknown, options: unknown) {
				queued.push({ message, options });
			},
		};

		handleSubagentControlNotice({
			pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "foreground", event: needsAttentionEvent() },
		});
		state.foregroundControls.delete("run-1");
		visible.push(...queued);

		assert.deepEqual(visible, []);
	});

	it("deduplicates the same check-in, not a later one with the same idle duration", () => {
		const recorder = makeRecorder();
		const visibleControlNotices = new Set<string>();
		const checkIn = (ts: number) => needsAttentionEvent({ type: "active_long_running", to: "active_long_running", ts, runId: "1a2b3c4d-run", reason: "check_in", elapsedMs: 1_800_000, message: "worker has shown no activity for 30 min" });
		for (const event of [checkIn(1), checkIn(2), checkIn(2), needsAttentionEvent({ type: "active_long_running", to: "active_long_running", reason: "time_threshold" })]) {
			handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices, details: { source: "async", event } });
		}
		assert.deepEqual(recorder.sent.map((entry) => [(entry.message as { content: string }).content, entry.options]), Array.from({ length: 2 }, () => [
			'worker 1a2b3c4d has shown no activity for 30 min. Check it: subagent_status({id:"1a2b3c4d"}); steer or stop it if it\'s stuck.', { triggerTurn: true },
		]));
	});

	it("keeps external check-ins on run-age boundaries after a delayed tick", () => {
		const first = nextCheckInMarker(2_500, 0, undefined, 2_000, true);
		assert.equal(first, 2_000);
		assert.equal(nextCheckInMarker(3_999, 0, first, 2_000, true), undefined);
		assert.equal(nextCheckInMarker(4_000, 0, first, 2_000, true), 4_000);
		const recorder = makeRecorder();
		const event = needsAttentionEvent({ type: "active_long_running", to: "active_long_running", runId: "external-run", reason: "check_in", elapsedMs: 1_800_000, message: "worker has been running 30 min" });
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event } });
		assert.match((recorder.sent[0]?.message as { content: string }).content, /^worker external has been running 30 min\./);
	});

	it("wakes for native inactivity, not elapsed runtime or status polling", { timeout: 10_000 }, async (t) => {
		const now = Date.now() + 10_000;
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inactivity-notices-"));
		const id = "check-in-coordinator";
		const asyncDir = path.join(root, id);
		fs.mkdirSync(asyncDir);
		const state = makeState();
		const recorder = makeRecorder();
		const visibleControlNotices = new Set<string>();
		const terminals: string[] = [];
		const tracker = createAsyncJobTracker({ events: {
			on: () => () => {},
			emit(name, details) {
				if (name === SUBAGENT_CONTROL_EVENT) handleSubagentControlNotice({ pi: recorder.pi, state, visibleControlNotices, details: details as SubagentControlMessageDetails });
			},
		} }, state, root, { platform: "win32", pollIntervalMs: 1, onJobTerminal: (job) => terminals.push(job.status) });
		t.after(() => { tracker.resetJobs(); fs.rmSync(root, { recursive: true, force: true }); });
		tracker.handleStarted({ id, asyncDir, sessionId: "test-parent" });
		const fake = createFakeChildSessions(() => root).factory;
		let emitChildEvent: (event: ChildSessionEvent) => void = () => assert.fail("child has not subscribed");
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const run = runSubagent({
			id, asyncDir, cwd: root, resultPath: path.join(asyncDir, "result.json"), sessionId: "test-parent",
			steps: [{ agent: "coordinator", task: "Coordinate the work" }],
			artifactConfig: { enabled: false }, share: false, placeholder: "{previous}",
			controlConfig: { ...DEFAULT_CONTROL_CONFIG, checkInAfterMs: 2_000 },
		}, {
			...fake,
			async create(launch) {
				const child = await fake.create(launch);
				return { ...child,
					subscribe(listener) { emitChildEvent = listener; return child.subscribe(listener); },
					async prompt(text) { started.resolve(); await finish.promise; return child.prompt(text); },
				};
			},
		});
		const reasons = () => recorder.sent.map(({ message }) => (message as { details: SubagentControlMessageDetails }).details.event.reason);
		const poll = () => listAsyncRuns(root, { runId: id, sessionId: "test-parent" })[0]?.steps[0]?.lastActivityAt;
		try {
			await Promise.race([started.promise, run.then(() => assert.fail("runner exited before starting a child"))]);
			for (let step = 1; step <= 5; step++) {
				t.mock.timers.tick(1_000);
				emitChildEvent({ type: "turn_start" });
			}
			t.mock.timers.tick(1_000);
			assert.deepEqual(reasons(), [], "ongoing work: zero wakes even after crossing multiple run-age boundaries");
			for (let step = 7; step <= 10; step++) {
				assert.ok(poll(), "status polling still sees the running coordinator");
				t.mock.timers.tick(1_000);
			}
			assert.deepEqual(reasons(), ["check_in", "check_in"], "two wakes across five seconds of inactivity, despite polling");
			emitChildEvent({ type: "turn_start" });
			t.mock.timers.tick(1_000);
			assert.equal(reasons().length, 2, "resumed work starts a new idle interval");
			t.mock.timers.tick(2_000);
			t.mock.timers.tick(1);
			assert.deepEqual(reasons(), ["check_in", "check_in", "check_in"]);
			emitChildEvent({ type: "tool_execution_start", toolName: "contact_supervisor", toolCallId: "choose", args: { reason: "need_decision", message: "Choose" } });
			t.mock.timers.tick(1);
			assert.equal(reasons().at(-1), "supervisor_request");
			emitChildEvent({ type: "tool_execution_end", toolName: "contact_supervisor", toolCallId: "choose" });
		} finally {
			finish.resolve();
			await run;
		}
		t.mock.timers.tick(1_000);
		assert.deepEqual(terminals, ["complete"]);
		assert.ok(recorder.sent.every(({ options }) => (options as { triggerTurn: boolean }).triggerTurn));
	});
});
