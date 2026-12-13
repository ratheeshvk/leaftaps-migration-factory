/**
 * Detached run worker. Started by `run_playwright`, outlives the MCP server
 * call, and reports only through files under its run folder:
 *
 *   node worker.ts <runDir>
 *
 * It runs `bddgen` once, then `playwright test` `runs` times, one process each
 * (so a flaky test shows up as a failed repetition, never hidden by a retry).
 * Commands come from the target's own node_modules/.bin, with an argument
 * array and no shell. The child gets its own process group so a timeout kills
 * the browser too.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { type IterationRecord, readJson, type RunRequest, type RunState, STOP_REQUEST_FILE, type StepRecord, writeJsonAtomic } from "./store.js";

const runDirArg = process.argv[2];
if (!runDirArg) {
  console.error("usage: worker <runDir>");
  process.exit(2);
}
const runDir: string = runDirArg;
const request = readJson<RunRequest>(path.join(runDir, "run.json"));
if (!request) {
  console.error(`worker: ${runDir}/run.json is missing or unreadable`);
  process.exit(2);
}
const req: RunRequest = request;

const now = () => new Date().toISOString();
const stateFile = path.join(runDir, "state.json");
const state: RunState = {
  status: "running",
  phase: "bddgen",
  started_at: now(),
  updated_at: now(),
  runs: [],
};
const save = () => {
  state.updated_at = now();
  writeJsonAtomic(stateFile, state);
};

let current: { pid: number } | undefined;
let stopRequested: string | undefined;

function killGroup(signal: NodeJS.Signals): void {
  if (!current) return;
  try {
    process.kill(-current.pid, signal);
  } catch {
    /* already gone */
  }
}

function runStep(args: string[], logFile: string, extraEnv: Record<string, string>, timeoutMs: number): Promise<StepRecord> {
  return new Promise((resolve) => {
    const started = Date.now();
    const startedAt = now();
    const fd = openSync(logFile, "a");
    const child = spawn(process.execPath, args, {
      cwd: req.target_dir,
      env: { ...process.env, ...extraEnv },
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    closeSync(fd);
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), req.kill_grace_ms);
    }, timeoutMs);

    const finish = (exitCode: number | null, signal: string | null) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      killGroup("SIGKILL"); // browsers left behind by the test process
      current = undefined;
      resolve({
        started_at: startedAt,
        finished_at: now(),
        duration_ms: Date.now() - started,
        exit_code: exitCode,
        signal,
        timed_out: timedOut,
      });
    };
    child.once("error", () => finish(null, null));
    child.once("close", (code, signal) => finish(code, signal));
    if (child.pid !== undefined) current = { pid: child.pid };
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function shutdown(signal: string): void {
  if (stopRequested) return;
  stopRequested = existsSync(path.join(runDir, STOP_REQUEST_FILE)) ? "stopped by stop_run" : `worker received ${signal}`;
  killGroup("SIGTERM");
  // Same escalation as a timeout: a browser that ignores SIGTERM must not keep the run alive.
  setTimeout(() => killGroup("SIGKILL"), req.kill_grace_ms).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

async function main(): Promise<void> {
  const bin = (name: string) => path.join(req.target_dir, "node_modules", ".bin", name);
  save();

  // 1. Generate specs from the .feature files.
  const gen = await runStep([bin("bddgen")], path.join(runDir, "bddgen.log"), {}, req.bddgen_timeout_ms);
  state.bddgen = gen;
  if (gen.exit_code !== 0 || gen.timed_out || stopRequested) {
    state.stopped_reason = stopRequested ?? (gen.timed_out ? "bddgen timed out" : `bddgen exited with code ${gen.exit_code}`);
    state.status = "finished";
    state.phase = "done";
    state.finished_at = now();
    save();
    return;
  }

  // 2. Run the scenario `runs` times, sequentially.
  state.phase = "playwright";
  for (let n = 1; n <= req.runs; n++) {
    if (stopRequested) break;
    const dir = path.join(runDir, `run-${n}`);
    mkdirSync(dir, { recursive: true });
    const record: IterationRecord = { n, started_at: now() };
    state.runs.push(record);
    save();

    const result = await runStep(
      [
        bin("playwright"),
        "test",
        `--project=${req.project}`,
        `--grep=${req.grep}`,
        "--retries=0",
        "--workers=1",
        "--reporter=list,json,html",
        `--output=${path.join(dir, "artifacts")}`,
      ],
      path.join(dir, "playwright.log"),
      {
        PLAYWRIGHT_JSON_OUTPUT_FILE: path.join(dir, "results.json"),
        PLAYWRIGHT_HTML_REPORT: path.join(dir, "html"),
        PLAYWRIGHT_HTML_OPEN: "never",
      },
      req.timeout_ms,
    );
    Object.assign(record, result);
    save();
    if (n < req.runs && !stopRequested) await sleep(req.inter_run_delay_ms);
  }

  if (stopRequested) {
    state.status = "aborted";
    state.stopped_reason = stopRequested;
  } else {
    state.status = "finished";
  }
  state.phase = "done";
  state.finished_at = now();
  save();
}

main().catch((err: unknown) => {
  state.status = "aborted";
  state.phase = "done";
  state.stopped_reason = `worker error: ${err instanceof Error ? err.message : String(err)}`;
  state.finished_at = now();
  try {
    save();
  } catch {
    /* nothing more we can do */
  }
  process.exit(1);
});
