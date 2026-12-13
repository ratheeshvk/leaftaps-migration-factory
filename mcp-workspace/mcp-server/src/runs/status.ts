import { discoverTests } from "../analyze/test.js";
import type { Config } from "../config.js";
import { normalizeTestId, scanTaggedScenarios, type TaggedScenario } from "../parser/features.js";
import type { LegacyProject } from "../parser/project.js";
import { readRun, type RunStatus } from "./read.js";
import { listRunRequests, type RunRequest } from "./store.js";

/** Repetitions a passing run needs before it counts as equivalence evidence (the walkthrough's "runs 5"). */
export const EVIDENCE_RUNS = 5;

export type Stage = "not_migrated" | "not_run" | "running" | "needs_triage" | "needs_evidence" | "ready_to_compare";

export interface LastRun {
  run_id: string;
  status: RunStatus;
  reason?: string;
  created_at: string;
  finished_at?: string;
  requested_runs: number;
  finished_runs: number;
  pass_rate: number | null;
  prefix: string;
}

export interface TestStatusRow {
  id: string;
  class: string;
  migrated: boolean;
  scenarios: Array<Pick<TaggedScenario, "title" | "file" | "line">>;
  run_count: number;
  last_run: LastRun | null;
  stage: Stage;
  next_action: string;
}

export interface MigrationStatus {
  target_dir_set: boolean;
  tests: TestStatusRow[];
  totals: { tests: number; migrated: number; by_stage: Record<Stage, number> };
  notes: string[];
}

export class StatusLookupError extends Error {}

function lastRunOf(config: Config, request: RunRequest, env: NodeJS.ProcessEnv): LastRun {
  const r = readRun(config, request.run_id, env);
  return {
    run_id: r.run_id,
    status: r.status,
    ...(r.reason && { reason: r.reason }),
    created_at: request.created_at,
    ...(r.finished_at && { finished_at: r.finished_at }),
    requested_runs: r.requested_runs,
    finished_runs: r.finished_runs,
    pass_rate: r.summary.pass_rate,
    prefix: r.prefix,
  };
}

function stageOf(migrated: boolean, last: LastRun | null): Stage {
  if (!migrated) return "not_migrated";
  if (!last) return "not_run";
  if (last.status === "running") return "running";
  if (last.status !== "passed") return "needs_triage";
  return last.requested_runs < EVIDENCE_RUNS ? "needs_evidence" : "ready_to_compare";
}

function nextAction(id: string, stage: Stage, last: LastRun | null): string {
  switch (stage) {
    case "not_migrated":
      return `Preview with migrate_test ${id}, review it, then migrate_test ${id} write=true.`;
    case "not_run":
      return `run_playwright ${id} with your prefix, then get_run.`;
    case "running":
      return `get_run ${last!.run_id} wait_s=30 until it finishes, or stop_run ${last!.run_id} to stop it.`;
    case "needs_triage":
      return `triage_run ${last!.run_id} to see why it ended ${last!.status}, fix it, then run_playwright ${id} again.`;
    case "needs_evidence":
      return `run_playwright ${id} runs=${EVIDENCE_RUNS} to collect equivalence evidence.`;
    case "ready_to_compare":
      return `compare_results ${id} to check it against the legacy test.`;
  }
}

/** One row per legacy test: migrated or not, its latest run, and the next thing to do. Reads only. */
export function migrationStatus(config: Config, project: LegacyProject, filter?: string, env: NodeJS.ProcessEnv = process.env): MigrationStatus {
  const legacy = discoverTests(project);
  const scenarios = config.targetDir ? scanTaggedScenarios(config.targetDir) : [];
  const runs = listRunRequests(config);

  let selected = legacy;
  if (filter !== undefined) {
    const wanted = normalizeTestId(filter)?.id;
    selected = legacy.filter((t) => t.id === wanted);
    if (selected.length === 0) {
      throw new StatusLookupError(`No legacy test matches "${filter}". Available test ids: ${legacy.map((t) => t.id).join(", ") || "(none)"}.`);
    }
  }

  const tests: TestStatusRow[] = selected.map((t) => {
    const tag = normalizeTestId(t.id)?.tag;
    const mine = tag ? scenarios.filter((s) => s.tag === tag) : [];
    const testRuns = runs.filter((r) => r.test === t.id);
    const latest = testRuns[testRuns.length - 1];
    const last = latest ? lastRunOf(config, latest, env) : null;
    const migrated = mine.length > 0;
    const stage = stageOf(migrated, last);
    return {
      id: t.id,
      class: t.cls.name,
      migrated,
      scenarios: mine.map((s) => ({ title: s.title, file: s.file, line: s.line })),
      run_count: testRuns.length,
      last_run: last,
      stage,
      next_action: nextAction(t.id, stage, last),
    };
  });

  const stages: Record<Stage, number> = { not_migrated: 0, not_run: 0, running: 0, needs_triage: 0, needs_evidence: 0, ready_to_compare: 0 };
  for (const row of tests) stages[row.stage]++;
  const migratedCount = tests.filter((r) => r.migrated).length;

  const notes: string[] = [];
  if (!config.targetDir) notes.push("TARGET_DIR is not set, so no test can be shown as migrated.");
  if (filter === undefined) {
    const legacyIds = new Set(legacy.map((t) => t.id));
    const orphans = [...new Set(scenarios.map((s) => s.id))].filter((id) => !legacyIds.has(id)).sort();
    if (orphans.length > 0) notes.push(`Target scenarios tagged for tests that are not in legacy/: ${orphans.join(", ")}.`);
  }

  return {
    target_dir_set: config.targetDir !== undefined,
    tests,
    totals: { tests: tests.length, migrated: migratedCount, by_stage: stages },
    notes,
  };
}
