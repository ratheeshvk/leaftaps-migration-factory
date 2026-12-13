import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { Config } from "../config.js";
import { loadProject } from "../parser/project.js";
import { migrationStatus, StatusLookupError } from "../runs/status.js";
import { RunLookupError } from "../runs/store.js";
import { fail, ok } from "./result.js";

export function registerMigrationStatus(server: McpServer, config: Config): void {
  server.registerTool(
    "migration_status",
    {
      title: "Show migration status of every test",
      description:
        "Lists every legacy test with whether it is migrated (a scenario tagged @tc-NNN exists in the target), how many runs it has, its latest run " +
        "(run_id, status, pass rate, when), a stage (not_migrated, not_run, running, needs_triage, needs_evidence, ready_to_compare) and the next action to take. " +
        "Use it to see where the migration stands, to pick the next test to work on, or to find the run_id of a test's latest run. Pass `test` to show one test. " +
        "Read-only: it does not migrate, run, stop or triage anything, and it does not judge equivalence (that is compare_results).",
      inputSchema: {
        test: z.string().min(1).max(40).regex(/^[\w@ -]+$/, "a test id such as TC001").optional().describe("Legacy test id, e.g. TC006. Omit to list every test."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ test }) => {
      try {
        return ok(migrationStatus(config, loadProject(config.legacyDir), test));
      } catch (e) {
        if (e instanceof StatusLookupError || e instanceof RunLookupError) return fail(e.message);
        return fail(`migration_status failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  );
}
