import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { Config } from "../config.js";
import { StopError, stopRun } from "../runs/stop.js";
import { RunLookupError } from "../runs/store.js";
import { fail, ok } from "./result.js";

export function registerStopRun(server: McpServer, config: Config): void {
  server.registerTool(
    "stop_run",
    {
      title: "Stop a running Playwright run",
      description:
        "Stops one running run_playwright run by run_id: it confirms the recorded process is still this run's worker, then asks it to stop (SIGTERM), " +
        "and the worker ends the test and its browser (SIGKILL after a short grace) and records the run as stopped. Repetitions that already finished keep their results and evidence. " +
        "Use it when a run is stuck, was started by mistake, or blocks a new run (only one run may be active). Stopping a run that already finished is a no-op. " +
        "It does not delete results or data created on LeafTaps, does not stop processes it cannot confirm as the run's worker, and does not start or retry a run.",
      inputSchema: {
        run_id: z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "a run_id from run_playwright").describe("The run_id returned by run_playwright."),
        wait_s: z.number().int().min(0).max(30).default(15).describe("Wait up to this many seconds for the worker to exit before answering. Default 15."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id, wait_s }) => {
      try {
        return ok(await stopRun(config, run_id, wait_s * 1000));
      } catch (e) {
        if (e instanceof RunLookupError || e instanceof StopError) return fail(e.message);
        return fail(`stop_run failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  );
}
