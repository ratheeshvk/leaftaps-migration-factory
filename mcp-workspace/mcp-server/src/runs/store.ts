import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";

/**
 * On-disk run store. The server keeps no memory between calls: everything a
 * later `get_run` needs is under `<runsDir>/<run_id>/`.
 *
 *   run.json      what was asked for (written once, before the worker starts)
 *   worker.pid    pid of the detached worker (written once by the starter)
 *   state.json    progress, written by the worker
 *   stop.request  written by stop_run just before it signals the worker
 *   run-N/        one folder per repetition: logs, results.json, html/, artifacts/
 */

export const STOP_REQUEST_FILE = "stop.request";

export interface RunRequest {
  run_id: string;
  kind: "playwright";
  /** Legacy-style id, e.g. TC001. */
  test: string;
  /** Tag used for --grep, e.g. tc-001. */
  tag: string;
  grep: string;
  project: string;
  runs: number;
  prefix: string;
  prefix_applied: boolean;
  created_at: string;
  /** Internal, never returned to clients. */
  target_dir: string;
  timeout_ms: number;
  bddgen_timeout_ms: number;
  inter_run_delay_ms: number;
  kill_grace_ms: number;
  slow_mo_ms: number;
}

export interface StepRecord {
  started_at: string;
  finished_at: string;
  duration_ms: number;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
}

export interface IterationRecord extends Partial<StepRecord> {
  n: number;
  started_at: string;
}

export interface RunState {
  status: "running" | "finished" | "aborted";
  phase: "bddgen" | "playwright" | "done";
  started_at: string;
  updated_at: string;
  finished_at?: string;
  bddgen?: StepRecord;
  runs: IterationRecord[];
  /** Set when the worker stopped early (bddgen failed, worker told to stop). */
  stopped_reason?: string;
}

export class RunLookupError extends Error {}

export function newRunId(tag: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `pw-${tag.replace(/-/g, "")}-${stamp}-${randomBytes(3).toString("hex")}`;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Resolve a run folder from a client-supplied id. Never joins untrusted text without validation and a real-path check. */
export function runDirOf(config: Config, runId: string): string {
  if (!RUN_ID.test(runId)) throw new RunLookupError(`"${runId}" is not a valid run_id.`);
  const dir = path.join(config.runsDir, runId);
  if (!existsSync(path.join(dir, "run.json"))) throw new RunLookupError(`Unknown run_id "${runId}". Run ids come from run_playwright.`);
  const real = realpathSync(dir);
  const root = realpathSync(config.runsDir);
  if (!real.startsWith(root + path.sep)) throw new RunLookupError(`"${runId}" is outside the runs folder.`);
  return real;
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function isAlive(pid: number | undefined): boolean {
  if (!pid || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readWorkerPid(runDir: string): number | undefined {
  try {
    const n = Number(readFileSync(path.join(runDir, "worker.pid"), "utf8").trim());
    return Number.isInteger(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/** A run whose worker is alive and has not finished. */
export function findActiveRun(config: Config): string | undefined {
  if (!existsSync(config.runsDir)) return undefined;
  for (const name of readdirSync(config.runsDir).sort()) {
    const dir = path.join(config.runsDir, name);
    if (!existsSync(path.join(dir, "run.json"))) continue;
    const state = readJson<RunState>(path.join(dir, "state.json"));
    if (state && state.status !== "running") continue;
    if (isAlive(readWorkerPid(dir))) return name;
  }
  return undefined;
}

/** Every run request on disk, oldest first. Folders without a readable run.json are skipped. */
export function listRunRequests(config: Config): RunRequest[] {
  if (!existsSync(config.runsDir)) return [];
  const out: RunRequest[] = [];
  for (const name of readdirSync(config.runsDir)) {
    if (!RUN_ID.test(name)) continue;
    const request = readJson<RunRequest>(path.join(config.runsDir, name, "run.json"));
    if (request?.run_id === name) out.push(request);
  }
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.run_id.localeCompare(b.run_id));
}

/** One JSON line per started run: who/what/when. Plan section 8: audit log for every action with side effects. */
export function appendAudit(config: Config, entry: Record<string, unknown>): void {
  mkdirSync(config.runsDir, { recursive: true });
  appendFileSync(path.join(config.runsDir, "audit.log"), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}
