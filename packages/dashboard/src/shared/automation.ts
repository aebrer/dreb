import type { AutomationDraft, AutomationInputRequest } from "@dreb/coding-agent/rpc";
export type { AutomationDraft, AutomationInputRequest };

/** How an Orchestrator turn ended. The Guard reviews it; nobody answers its questions. */
export interface AutomationWork {
	/** The Orchestrator's final message. Absent when the turn ended without text. */
	text?: string;
	error?: string;
	inputRequests?: AutomationInputRequest[];
}

export interface AutomationRun {
	id: string;
	name?: string;
	draft: AutomationDraft;
	status: "working" | "reviewing" | "stopped" | "failed" | "interrupted";
	startedAt: number;
	endedAt?: number;
	compactions: number;
	/** `work` is the Orchestrator turn the Guard reviewed. Runs from before it was recorded omit it. */
	decisions: { action: "continue" | "stop"; report: string; at: number; work?: AutomationWork }[];
	/** The Orchestrator turn in a review that has no decision yet, or ended without one. */
	underReview?: AutomationWork;
	report?: string;
	/** An unresolved guard review; does not authorize another turn. */
	reviewIssue?: string;
	setupFile: string;
	/** Identity and working directory recorded at launch. Older runs have only setupFile. */
	setupSession?: { id: string; cwd: string };
	workFile?: string;
	/** Last unattended conversation entered, even after Stop or an interruption. */
	lastSession?: string;
	guardFiles: string[];
}
