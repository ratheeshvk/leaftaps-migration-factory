import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FIXTURE, makeRig, PASSWORD, type Rig, SERVER_ROOT } from "./helpers.js";

/** End to end over real stdio: the same path any MCP client (or MCP Inspector) takes. */
describe("migration-factory server over stdio", () => {
  let client: Client;
  let rig: Rig;

  before(async () => {
    rig = makeRig();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/index.ts"],
      cwd: SERVER_ROOT,
      env: {
        ...getDefaultEnvironment(),
        LEGACY_DIR: FIXTURE,
        TARGET_DIR: rig.targetDir,
        RUNS_DIR: rig.runsDir,
        MF_INTER_RUN_DELAY_S: "0",
        DEMO_APP_BASE_URL: "https://example.invalid",
        DEMO_APP_USERNAME: "demo-user",
        DEMO_APP_PASSWORD: PASSWORD,
      },
      stderr: "pipe",
    });
    client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(transport);
  });

  after(async () => {
    await client.close();
    rig.cleanup();
  });

  it("offers the mapping rules and the equivalence policy as resources", async () => {
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((r) => r.uri), ["migration://rules/selenium-to-playwright", "migration://policy/equivalence"]);
    const { contents } = await client.readResource({ uri: resources[0]!.uri });
    assert.match(String((contents[0] as { text?: string }).text), /verifyExactTitle/);
    const policy = await client.readResource({ uri: resources[1]!.uri });
    assert.match(String((policy.contents[0] as { text?: string }).text), /never claimed from "it passed"/);
  });

  it("offers the migrate-test prompt, which embeds the rules and asks for a missing prefix", async () => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name), ["migrate-test"]);
    const bare = await client.getPrompt({ name: "migrate-test", arguments: { test: "TC006" } });
    assert.equal(bare.messages[0]!.content.type, "resource");
    assert.match(JSON.stringify(bare.messages[1]), /Ask me for my data prefix/);
    const full = await client.getPrompt({ name: "migrate-test", arguments: { test: "TC006", prefix: "L07-" } });
    assert.match(JSON.stringify(full.messages[1]), /prefix L07-/);
    await assert.rejects(client.getPrompt({ name: "migrate-test", arguments: { test: "TC006; rm -rf" } }));
  });

  it("lists the tools in a fixed order, with honest read-only hints", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), [
      "list_suite", "analyze_test", "run_playwright", "get_run", "migrate_test", "compare_results", "migration_status", "stop_run", "triage_run", "cleanup_data",
    ]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["list_suite", "analyze_test", "get_run", "compare_results", "migration_status", "triage_run"]) assert.equal(byName[name]!.annotations?.readOnlyHint, true, name);
    for (const name of ["run_playwright", "stop_run", "cleanup_data"]) assert.equal(byName[name]!.annotations?.readOnlyHint, false, name);
    assert.equal(byName.run_playwright!.annotations?.openWorldHint, true, "it drives a live public site");
    assert.equal(byName.cleanup_data!.annotations?.openWorldHint, true, "it drives a live public site");
    for (const t of tools) {
      assert.equal(t.annotations?.destructiveHint, t.name === "cleanup_data", `${t.name}: only cleanup_data deletes anything`);
      assert.match(t.description ?? "", /does not/i, `${t.name} says what it does not do`);
      assert.match(t.description ?? "", /use it/i, `${t.name} says when to use it`);
    }
  });

  it("list_suite returns structured JSON", async () => {
    const r = await client.callTool({ name: "list_suite", arguments: { suite: "SmokeTests.xml" } });
    assert.ok(!r.isError);
    const s = r.structuredContent as { tests: Array<{ id: string }>; totals: { tests: number } };
    assert.deepEqual(s.tests.map((t) => t.id), ["TC001"]);
    assert.equal(s.totals.tests, 1);
  });

  it("analyze_test returns the TC001 analysis, and the text content matches the structured content", async () => {
    const r = await client.callTool({ name: "analyze_test", arguments: { test: "TC001" } });
    assert.ok(!r.isError);
    const s = r.structuredContent as { test: { id: string }; steps: unknown[]; assertions: unknown[] };
    assert.equal(s.test.id, "TC001");
    assert.equal(s.steps.length, 8);
    assert.equal(s.assertions.length, 1);
    const text = (r.content as Array<{ type: string; text: string }>)[0]!.text;
    assert.deepEqual(JSON.parse(text), s);
  });

  it("returns a tool error (not a protocol error) for an unknown test or suite", async () => {
    const t = await client.callTool({ name: "analyze_test", arguments: { test: "TC404" } });
    assert.equal(t.isError, true);
    assert.match((t.content as Array<{ text: string }>)[0]!.text, /Available test ids: TC001, TC900, TC901/);
    const s = await client.callTool({ name: "list_suite", arguments: { suite: "Nope.xml" } });
    assert.equal(s.isError, true);
  });

  it("compare_results reports what it could not follow, and never claims equivalence", async () => {
    // The rig's target has TC001's feature but none of its step definitions.
    const r = await client.callTool({ name: "compare_results", arguments: { test: "TC001" } });
    assert.ok(!r.isError);
    const s = r.structuredContent as { equivalent: boolean; verdict: string; assertions: Array<{ status: string }>; notes: string[] };
    assert.equal(s.equivalent, false);
    assert.equal(s.verdict, "not_equivalent");
    assert.deepEqual(s.assertions.map((a) => a.status), ["unmatched"]);
    assert.match(s.notes[0]!, /5 step\(s\) match no step definition/);
    const missing = await client.callTool({ name: "compare_results", arguments: { test: "TC900" } });
    assert.equal(missing.isError, true);
    assert.match((missing.content as Array<{ text: string }>)[0]!.text, /not migrated/);
  });

  it("rejects path-like input at the schema", async () => {
    const r = await client.callTool({ name: "analyze_test", arguments: { test: "../../etc/passwd" } }).catch((e: unknown) => e);
    const failed = r instanceof Error || (r as { isError?: boolean }).isError === true;
    assert.ok(failed, "path-like input must not succeed");
  });

  it("keeps no state: two identical calls give identical output", async () => {
    const a = await client.callTool({ name: "analyze_test", arguments: { test: "TC900" } });
    const b = await client.callTool({ name: "analyze_test", arguments: { test: "TC900" } });
    assert.deepEqual(a.structuredContent, b.structuredContent);
  });

  it("run_playwright then get_run: start a 2-repetition run and wait for it", async () => {
    const started = await client.callTool({ name: "run_playwright", arguments: { test: "TC001", prefix: "L07-", runs: 2 } });
    assert.ok(!started.isError, JSON.stringify(started.content));
    const s = started.structuredContent as { run_id: string; status: string; runs: number; prefix_applied: boolean };
    assert.equal(s.status, "started");
    assert.equal(s.runs, 2);
    assert.equal(s.prefix_applied, false);

    const done = await client.callTool({ name: "get_run", arguments: { run_id: s.run_id, wait_s: 25 } });
    assert.ok(!done.isError);
    const r = done.structuredContent as { status: string; finished_runs: number; runs: Array<{ status: string }>; summary: { pass_rate: number } };
    assert.equal(r.status, "passed");
    assert.equal(r.finished_runs, 2);
    assert.deepEqual(r.runs.map((x) => x.status), ["passed", "passed"]);
    assert.equal(r.summary.pass_rate, 1);
    assert.ok(!JSON.stringify(done).includes(PASSWORD));
    assert.ok(!JSON.stringify(done).includes(rig.targetDir), "no absolute target path in tool output");

    const status = await client.callTool({ name: "migration_status", arguments: { test: "TC001" } });
    assert.ok(!status.isError, JSON.stringify(status.content));
    const row = (status.structuredContent as { tests: Array<{ stage: string; last_run: { run_id: string } }> }).tests[0]!;
    assert.equal(row.stage, "needs_evidence");
    assert.equal(row.last_run.run_id, s.run_id);

    const triage = await client.callTool({ name: "triage_run", arguments: { run_id: s.run_id } });
    assert.equal((triage.structuredContent as { verdict: string }).verdict, "nothing_to_triage");

    const stop = await client.callTool({ name: "stop_run", arguments: { run_id: s.run_id, wait_s: 0 } });
    assert.equal((stop.structuredContent as { outcome: string }).outcome, "already_finished");
  });

  it("cleanup_data refuses a prefix that could match other people's data", async () => {
    const r = await client.callTool({ name: "cleanup_data", arguments: { prefix: "pw-", confirm: true } }).catch((e: unknown) => e);
    assert.ok(r instanceof Error || (r as { isError?: boolean }).isError === true);
  });

  it("returns tool errors for an unmigrated test, an unknown run, and rejects a bad prefix", async () => {
    const t = await client.callTool({ name: "run_playwright", arguments: { test: "TC002", prefix: "L07-" } });
    assert.equal(t.isError, true);
    assert.match((t.content as Array<{ text: string }>)[0]!.text, /not been migrated/);
    const g = await client.callTool({ name: "get_run", arguments: { run_id: "pw-nope" } });
    assert.equal(g.isError, true);
    const bad = await client.callTool({ name: "run_playwright", arguments: { test: "TC001", prefix: "bad prefix!" } }).catch((e: unknown) => e);
    assert.ok(bad instanceof Error || (bad as { isError?: boolean }).isError === true, "an invalid prefix must not start a run");
    const path = await client.callTool({ name: "get_run", arguments: { run_id: "../target" } }).catch((e: unknown) => e);
    assert.ok(path instanceof Error || (path as { isError?: boolean }).isError === true);
    for (const name of ["stop_run", "triage_run"]) {
      const unknown = await client.callTool({ name, arguments: { run_id: "pw-nope" } });
      assert.equal(unknown.isError, true, name);
      assert.match((unknown.content as Array<{ text: string }>)[0]!.text, /Unknown run_id/);
    }
    const noTest = await client.callTool({ name: "migration_status", arguments: { test: "TC404" } });
    assert.equal(noTest.isError, true);
  });
});
