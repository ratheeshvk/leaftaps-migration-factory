import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { registerMigrateTestPrompt } from "./prompts/migrateTest.js";
import { registerPolicy } from "./resources/policy.js";
import { registerRules } from "./resources/rules.js";
import { registerAnalyzeTest } from "./tools/analyzeTest.js";
import { registerCleanupData } from "./tools/cleanupData.js";
import { registerCompareResults } from "./tools/compareResults.js";
import { registerGetRun } from "./tools/getRun.js";
import { registerListSuite } from "./tools/listSuite.js";
import { registerMigrateTest } from "./tools/migrateTest.js";
import { registerMigrationStatus } from "./tools/migrationStatus.js";
import { registerRunPlaywright } from "./tools/runPlaywright.js";
import { registerStopRun } from "./tools/stopRun.js";
import { registerTriageRun } from "./tools/triageRun.js";

/**
 * migration-factory MCP server (stdio).
 *
 * Principles (plan section 5): the client side converts and decides, the server computes; the server
 * is deterministic and keeps no session state (runs live on disk under .runs/).
 * list_suite and analyze_test only read legacy/; run_playwright starts a detached run in the target project;
 * migrate_test with write=true converts a test there in the framework's style (all or none): new files, plus insert-only
 * additions to existing step, page-object and fixture files; it audits every write;
 * compare_results only reads both projects.
 * stdout carries the protocol, so every log line goes to stderr.
 */
async function main(): Promise<void> {
  const config = loadConfig();

  const server = new McpServer(
    { name: "migration-factory", version: "0.1.0" },
    {
      instructions:
        "Deterministic helpers for migrating the LeafTaps Selenium (Java/TestNG) suite to Playwright. " +
        "Start with list_suite to see test ids, then analyze_test for one test. Both are read-only static analysis of legacy/; " +
        "they never run Java. After you convert a test, run_playwright starts it in the target project and get_run reads the result. " +
        "migrate_test converts one test into the target framework, keeping the legacy step text and reusing existing steps, page objects and fixtures (preview unless write=true; use write=true only when the user asks for the write; existing files only get insertions); finishing its todos and checking it is your job. " +
        "compare_results checks a migrated test against its legacy test statically (assertion and data parity, policy in migration://policy/equivalence); " +
        "it cannot yet compare run outcomes, so it never reports a test as equivalent. " +
        "migration_status shows every test's stage and next action; stop_run stops a running run; triage_run explains a failed run (or says unknown); " +
        "cleanup_data previews, and with confirm=true deletes, only the leads that start with your prefix.",
    },
  );

  // Registration order is fixed so tools/list stays stable (prompt-cache friendly).
  registerListSuite(server, config);
  registerAnalyzeTest(server, config);
  registerRunPlaywright(server, config);
  registerGetRun(server, config);
  registerMigrateTest(server, config);
  registerCompareResults(server, config);
  registerMigrationStatus(server, config);
  registerStopRun(server, config);
  registerTriageRun(server, config);
  registerCleanupData(server, config);
  registerRules(server);
  registerPolicy(server);
  registerMigrateTestPrompt(server);

  await server.connect(new StdioServerTransport());
  console.error(`[migration-factory] ready (stdio), legacy root: ${config.legacyDir}`);
}

main().catch((err: unknown) => {
  console.error(`[migration-factory] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
