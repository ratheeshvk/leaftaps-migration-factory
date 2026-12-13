import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import { type GetRunResult, readRun } from "./read.js";
import { appendAudit, isAlive, readJson, readWorkerPid, runDirOf, type RunState, STOP_REQUEST_FILE } from "./store.js";

export class StopError extends Error {}

export interface StopResult {
  run_id: string;
  /** stopped: this call stopped it. already_finished: nothing to stop. stopping: signalled, but the worker had not exited when the wait ended. */
  outcome: "stopped" | "already_finished" | "stopping";
  run: GetRunResult;
  next: string;
}

/** Command line of a live process, or undefined when it cannot be read (no `ps`, process gone). */
function commandOf(pid: number): string | undefined {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The pid in worker.pid can be reused by an unrelated process once the worker exits; only signal it if it is still this run's worker. */
export function isWorkerOf(pid: number, runId: string, command = commandOf(pid)): boolean {
  if (!command) return false;
  return /[/\\]worker\.(ts|js)\s/.test(command) && command.split(/\s+/).some((arg) => path.basename(arg) === runId);
}

const isRunning = (runDir: string) => {
  const state = readJson<RunState>(path.join(runDir, "state.json"));
  return (!state || state.status === "running") && isAlive(readWorkerPid(runDir));
};

export async function stopRun(config: Config, runId: string, waitMs: number, env: NodeJS.ProcessEnv = process.env): Promise<StopResult> {
  const runDir = runDirOf(config, runId);
  const pid = readWorkerPid(runDir);

  if (!isRunning(runDir)) {
    return { run_id: runId, outcome: "already_finished", run: readRun(config, runId, env), next: "Nothing was stopped. Read the result with get_run, or triage_run if it failed." };
  }
  const command = pid ? commandOf(pid) : undefined;
  if (!pid || !isWorkerOf(pid, runId, command)) {
    const why = command === undefined ? "its command line could not be read (stop_run needs `ps`, as on macOS and Linux)" : "it is not this run's worker";
    throw new StopError(`Refusing to stop ${runId}: process ${pid ?? "(none)"} was not confirmed, ${why}, so no signal was sent.`);
  }

  writeFileSync(path.join(runDir, STOP_REQUEST_FILE), `${JSON.stringify({ requested_at: new Date().toISOString() })}\n`);
  appendAudit(config, { tool: "stop_run", run_id: runId, pid });
  process.kill(pid, "SIGTERM");

  const deadline = Date.now() + waitMs;
  while (isRunning(runDir) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));

  const run = readRun(config, runId, env);
  if (run.status === "running") {
    return { run_id: runId, outcome: "stopping", run, next: `The worker was told to stop and is shutting down. Call get_run ${runId} in a few seconds.` };
  }
  return { run_id: runId, outcome: "stopped", run, next: "Stopped. Repetitions that finished keep their results and evidence; a new run_playwright can start now." };
}
