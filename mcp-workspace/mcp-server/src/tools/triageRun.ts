import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { Config } from "../config.js";
import { readRun } from "../runs/read.js";
import { RunLookupError } from "../runs/store.js";
import { triageRun } from "../runs/triage.js";
import { fail, ok } from "./result.js";

export function registerTriageRun(server: McpServer, config: Config): void {
  server.registerTool(
    "triage_run",
    {
      title: "Explain why a run failed",
      description:
        "Reads one finished run by run_id and says what went wrong, per repetition: a cause (e.g. assertion_mismatch, element_not_found, migration_todo, no_tests_matched, " +
        "step_not_defined, site_unreachable, login_failed, stopped), its confidence, the error excerpt it is based on, and a next step. " +
        "Causes come from fixed error signatures; when none matches, the cause is `unknown` with the raw evidence, never a guess. " +
        "Use it after get_run reports failed, flaky, timed_out or error. " +
        "Read-only: it does not fix code, re-run, or stop a run, and does not compare with the legacy test (that is compare_results).",
      inputSchema: {
        run_id: z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "a run_id from run_playwright").describe("The run_id returned by run_playwright."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      try {
        return ok(triageRun(readRun(config, run_id)));
      } catch (e) {
        if (e instanceof RunLookupError) return fail(e.message);
        return fail(`triage_run failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  );
}
