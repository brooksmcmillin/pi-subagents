/** The nine tools a session uses to launch and manage child agents. */
export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
	"subagent",
	"subagent_agents",
	"subagent_status",
	"subagent_steer",
	"subagent_resume",
	"subagent_stop",
	"subagent_wait",
	"subagent_reply",
	"subagent_workflow",
]);

export function isSubagentToolName(name: unknown): boolean {
	return typeof name === "string" && SUBAGENT_TOOL_NAMES.has(name);
}

export const RARE_TOOL_NAMES = {
	schedule: "subagent_schedule",
	mission: "subagent_mission",
	lane: "subagent_lane",
	worktree: "subagent_worktree",
	agentEdit: "subagent_agent_edit",
	refine: "subagent_refine",
	watchdog: "subagent_watchdog",
	inspector: "subagent_inspector",
	project: "subagent_project",
	spawnBudget: "subagent_spawn_budget",
	childCommand: "subagent_child_command",
	dismiss: "subagent_dismiss",
	reportCorrect: "subagent_report_correct",
} as const;

const FRONT_NAMES: ReadonlySet<string> = new Set([...SUBAGENT_TOOL_NAMES, ...Object.values(RARE_TOOL_NAMES)]);

/** All model-facing fronts, including parent-only operations that must not grant child fanout. */
export function isSubagentFrontName(name: unknown): boolean {
	return typeof name === "string" && FRONT_NAMES.has(name);
}
