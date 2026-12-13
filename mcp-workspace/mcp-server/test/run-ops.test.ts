import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { CleanupError, cleanupLeads, companyWithoutId, type LeadRow, type LeadSite } from "../src/cleanup/leads.js";
import { type GetRunResult, readRun, readRunWaiting } from "../src/runs/read.js";
import { startPlaywrightRun } from "../src/runs/start.js";
import { migrationStatus, StatusLookupError } from "../src/runs/status.js";
import { isWorkerOf, stopRun } from "../src/runs/stop.js";
import { isAlive, readWorkerPid, RunLookupError } from "../src/runs/store.js";
import { triageRun } from "../src/runs/triage.js";
import { fixtureProject, makeRig, type Rig } from "./helpers.js";

const PREFIX = "L07-";
const rigs: Rig[] = [];
const rig = (opts?: Parameters<typeof makeRig>[0]) => {
  const r = makeRig(opts);
  rigs.push(r);
  return r;
};
afterEach(() => {
  for (const r of rigs.splice(0)) {
    try {
      for (const name of existsSync(r.runsDir) ? readdirSync(r.runsDir) : []) {
        const pid = readWorkerPid(path.join(r.runsDir, name));
        if (isAlive(pid)) process.kill(pid!, "SIGKILL");
      }
    } catch { /* best effort */ }
    r.cleanup();
  }
});

const start = (r: Rig, runs = 1) => startPlaywrightRun(r.config, { test: "TC001", prefix: PREFIX, runs }, r.env).run_id;
const finish = (r: Rig, id: string) => readRunWaiting(r.config, id, 30_000, r.env);
const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((x) => setTimeout(x, 100));
};
const invocationOf = (r: Rig, id: string) => path.join(r.runsDir, id, "run-1", "invocation.json");

describe("migration_status", () => {
  it("lists every legacy test with migrated flag, stage and next action, before any run", () => {
    const r = rig();
    const s = migrationStatus(r.config, fixtureProject(), undefined, r.env);
    assert.deepEqual(s.tests.map((t) => [t.id, t.migrated, t.stage]), [
      ["TC001", true, "not_run"],
      ["TC900", false, "not_migrated"],
      ["TC901", false, "not_migrated"],
    ]);
    assert.equal(s.tests[0]!.scenarios[0]!.file, "features/web/leads/create-lead.feature");
    assert.equal(s.tests[0]!.last_run, null);
    assert.match(s.tests[0]!.next_action, /run_playwright TC001/);
    assert.match(s.tests[1]!.next_action, /migrate_test TC900/);
    assert.deepEqual({ tests: s.totals.tests, migrated: s.totals.migrated }, { tests: 3, migrated: 1 });
    assert.equal(s.totals.by_stage.not_migrated, 2);
    assert.match(s.notes.join(" "), /not in legacy\/: TC007, TC011/);
    assert.ok(!existsSync(r.runsDir), "reading status creates nothing");
  });

  it("follows the latest run: passed once needs evidence, five passes are ready to compare, a failure needs triage", async () => {
    const r = rig();
    const once = start(r);
    await finish(r, once);
    let row = migrationStatus(r.config, fixtureProject(), "TC001", r.env).tests[0]!;
    assert.equal(row.stage, "needs_evidence");
    assert.equal(row.last_run!.run_id, once);
    assert.match(row.next_action, /runs=5/);

    const five = start(r, 5);
    await finish(r, five);
    row = migrationStatus(r.config, fixtureProject(), "tc1", r.env).tests[0]!;
    assert.equal(row.stage, "ready_to_compare");
    assert.equal(row.run_count, 2);
    assert.match(row.next_action, /compare_results TC001/);

    r.control({ default: "fail" });
    const failed = start(r);
    await finish(r, failed);
    row = migrationStatus(r.config, fixtureProject(), "TC001", r.env).tests[0]!;
    assert.equal(row.stage, "needs_triage");
    assert.equal(row.last_run!.status, "failed");
    assert.match(row.next_action, new RegExp(`triage_run ${failed}`));
  });

  it("shows a run in progress, and rejects an unknown test", async () => {
    const r = rig();
    r.control({ default: "slow" });
    const id = start(r);
    const row = migrationStatus(r.config, fixtureProject(), "TC001", r.env).tests[0]!;
    assert.equal(row.stage, "running");
    assert.match(row.next_action, new RegExp(`stop_run ${id}`));
    await finish(r, id);
    assert.throws(() => migrationStatus(r.config, fixtureProject(), "TC404", r.env), (e) => e instanceof StatusLookupError && /TC001, TC900, TC901/.test(e.message));
  });
});

describe("stop_run", () => {
  it("stops a hung run, kills the browser stand-in, records why, and frees the slot for a new run", async () => {
    const r = rig({ limits: { runTimeoutMs: 60_000, killGraceMs: 300 } });
    r.control({ default: "hang" });
    const id = start(r, 3);
    await waitFor(() => existsSync(invocationOf(r, id)) && JSON.parse(readFileSync(invocationOf(r, id), "utf8")).grandchild_pid !== undefined);
    const grandchild = JSON.parse(readFileSync(invocationOf(r, id), "utf8")).grandchild_pid as number;

    const res = await stopRun(r.config, id, 10_000, r.env);
    assert.equal(res.outcome, "stopped");
    assert.equal(res.run.status, "error");
    assert.equal(res.run.reason, "stopped by stop_run");
    assert.deepEqual(res.run.runs.map((x) => x.status), ["error", "not_run", "not_run"]);
    assert.equal(isAlive(readWorkerPid(path.join(r.runsDir, id))), false, "the worker has exited");
    await waitFor(() => !isAlive(grandchild));
    assert.equal(isAlive(grandchild), false, "the browser stand-in that ignores SIGTERM is killed too");

    const audit = readFileSync(path.join(r.runsDir, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool: string; run_id: string });
    assert.deepEqual(audit.map((a) => a.tool), ["run_playwright", "stop_run"]);

    r.control({ default: "pass" });
    const next = start(r);
    assert.equal((await finish(r, next)).status, "passed", "a new run can start after the stop");
  });

  it("is a no-op for a finished run and rejects unknown or path-like ids", async () => {
    const r = rig();
    const id = start(r);
    await finish(r, id);
    const res = await stopRun(r.config, id, 0, r.env);
    assert.equal(res.outcome, "already_finished");
    assert.equal(res.run.status, "passed");
    assert.ok(!readFileSync(path.join(r.runsDir, "audit.log"), "utf8").includes("stop_run"), "nothing to stop, nothing audited");
    for (const bad of ["pw-nope", "../target", "a/b"]) await assert.rejects(stopRun(r.config, bad, 0, r.env), RunLookupError, bad);
  });

  it("only signals a pid whose command line is this run's worker", () => {
    const id = "pw-tc001-20261212T000000Z-abc123";
    assert.ok(isWorkerOf(1, id, `/usr/bin/node --import tsx /srv/mf/src/runs/worker.ts /data/.runs/${id}`));
    assert.ok(isWorkerOf(1, id, `node /My Folder/dist/runs/worker.js /My Folder/.runs/${id}`), "paths with spaces");
    assert.ok(!isWorkerOf(1, id, `/usr/bin/node /srv/mf/src/runs/worker.ts /data/.runs/pw-tc001-other`), "another run's worker");
    assert.ok(!isWorkerOf(1, id, `/usr/sbin/sshd -D`), "a reused pid");
    assert.ok(!isWorkerOf(1, id, ""), "no command line");
  });
});

describe("triage_run on real run shapes", () => {
  const triageOf = async (mode: Record<string, unknown>, limits?: Parameters<typeof makeRig>[0]) => {
    const r = rig(limits);
    r.control(mode);
    const id = start(r);
    await finish(r, id);
    return triageRun(readRun(r.config, id, r.env));
  };

  it("an assertion failure: cause, evidence with Expected/Received, repetition and test", async () => {
    const t = await triageOf({ default: "fail" });
    assert.equal(t.verdict, "assertion_mismatch");
    assert.equal(t.confidence, "high");
    assert.equal(t.findings.length, 1);
    assert.equal(t.findings[0]!.repetition, 1);
    assert.equal(t.findings[0]!.test_title, "TC002 fails");
    assert.equal(t.findings[0]!.evidence.source, "test_error");
    assert.match(t.findings[0]!.evidence.excerpt, /Expected/);
  });

  it("no tests matched, a bddgen parse error, a browser crash and a run time limit", async () => {
    assert.equal((await triageOf({ default: "nomatch" })).verdict, "no_tests_matched");
    const bdd = await triageOf({ bddgen: "fail" });
    assert.equal(bdd.verdict, "feature_syntax");
    assert.equal(bdd.findings[0]!.repetition, null);
    assert.equal(bdd.findings[0]!.evidence.source, "bddgen_log");
    const crash = await triageOf({ default: "crash" });
    assert.equal(crash.verdict, "browser_crashed");
    assert.ok(!JSON.stringify(crash).includes("s3cr3t-pass"), "evidence keeps the password masked");
    assert.equal((await triageOf({ default: "hang" }, { limits: { runTimeoutMs: 1500, killGraceMs: 300 } })).verdict, "run_time_limit");
  });

  it("says nothing to triage for a pass, and calls an intermittent failure intermittent", async () => {
    assert.equal((await triageOf({ default: "pass" })).verdict, "nothing_to_triage");
    const r = rig();
    r.control({ runs: ["pass", "fail"] });
    const id = start(r, 2);
    await finish(r, id);
    const t = triageRun(readRun(r.config, id, r.env));
    assert.equal(t.verdict, "assertion_mismatch");
    assert.deepEqual(t.repetitions, { requested: 2, passed: 1, not_passed: 1 });
    assert.match(t.summary, /1 of 2 repetition\(s\) passed, so the failure is intermittent/);
  });
});

describe("triage_run rules (synthetic results)", () => {
  const run = (tests: Array<{ error?: string; status?: "failed" | "timed_out" }>, extra: Partial<GetRunResult> = {}): GetRunResult => ({
    run_id: "pw-x", status: "failed", test: "TC006", scenario_tag: "@tc-006", project: "chrome", prefix: PREFIX, prefix_applied: true,
    requested_runs: 1, finished_runs: 1, summary: { passed: 0, failed: 1, flaky: 0, timed_out: 0, error: 0, pass_rate: 0 },
    runs: [{ n: 1, status: "failed", tests: tests.map((t, i) => ({ title: `t${i}`, project: "chrome", file: "f", line: 1, tags: [], status: t.status ?? "failed", duration_ms: 1, retries: 0, ...(t.error && { error: t.error }), attachments: { screenshots: [], videos: [] } })) }],
    artifacts_root: ".runs/pw-x", warnings: [], ...extra,
  });

  it("recognises each known signature", () => {
    const cases: Array<[string, string]> = [
      ["Error: TODO(migrate_test): MyLeadsPage.clickFindLeads cannot be resolved", "migration_todo"],
      ["Error: expect(locator).toHaveText(expected) failed\n\nLocator: locator('#viewLead_firstName_sp')\nExpected: \"Mandy\"\nReceived: <element(s) not found>", "element_not_found"],
      ["TimeoutError: locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByRole('link', { name: 'CRM/SFA' })", "element_not_found"],
      ["Error: strict mode violation: getByRole('link', { name: 'Leads' }) resolved to 2 elements", "ambiguous_locator"],
      ["Error: page.goto: net::ERR_NAME_NOT_RESOLVED at https://leaftaps.com/opentaps", "site_unreachable"],
      ["Error: browserType.launch: Executable doesn't exist at /ms-playwright/chromium\nPlease run: npx playwright install", "browser_not_installed"],
      ["Error: Missing environment variable DEMO_APP_PASSWORD", "login_failed"],
      ["Test timeout of 30000ms exceeded.", "test_timeout"],
    ];
    for (const [error, cause] of cases) assert.equal(triageRun(run([{ error }])).verdict, cause, error);
  });

  it("says unknown, with the raw evidence, when nothing matches", () => {
    const t = triageRun(run([{ error: "Error: something nobody has seen before" }]));
    assert.equal(t.verdict, "unknown");
    assert.equal(t.confidence, "none");
    assert.match(t.summary, /unknown/);
    assert.equal(t.findings[0]!.evidence.excerpt, "Error: something nobody has seen before");
    const empty = triageRun(run([{}]));
    assert.equal(empty.verdict, "unknown");
    assert.match(empty.findings[0]!.explanation, /no error text/);
  });

  it("reports mixed causes instead of picking one", () => {
    const t = triageRun(run([{ error: "Error: TODO(migrate_test): x" }, { error: "Error: strict mode violation: y" }]));
    assert.equal(t.verdict, "mixed");
    assert.deepEqual(t.findings.map((f) => f.cause), ["migration_todo", "ambiguous_locator"]);
  });

  it("a stopped run is a run-level finding, not a test failure", () => {
    const t = triageRun(run([], { status: "error", reason: "stopped by stop_run", runs: [{ n: 1, status: "error", tests: [] }] }));
    assert.equal(t.verdict, "stopped");
    assert.equal(t.findings.length, 1);
    assert.equal(t.findings[0]!.repetition, null);
  });

  it("does not triage a run that is still running", () => {
    assert.equal(triageRun(run([], { status: "running" })).verdict, "still_running");
  });
});

describe("cleanup_data deletes only leads that start with the prefix", () => {
  class FakeSite implements LeadSite {
    deleted: string[] = [];
    opened: string[] = [];
    constructor(private leads: LeadRow[], private renamed: Record<string, string> = {}) {}
    search(text: string) { return Promise.resolve(this.leads.filter((l) => l.company.includes(text) && !this.deleted.includes(l.id))); }
    companyOf(id: string) { this.opened.push(id); return Promise.resolve(`${this.renamed[id] ?? this.leads.find((l) => l.id === id)!.company} (${id})`); }
    delete(id: string) {
      if (this.opened.at(-1) !== id) throw new Error("delete without companyOf");
      if (id === "13") return Promise.reject(new Error("Delete link not found\n  at stack"));
      this.deleted.push(id);
      return Promise.resolve();
    }
    close() { return Promise.resolve(); }
  }
  const leads: LeadRow[] = [
    { id: "10", company: "L07-pw-co-a1" },
    { id: "11", company: "xL07-someone-else" },
    { id: "12", company: "L07-lg-mand-co-b2" },
    { id: "13", company: "L07-broken" },
    { id: "14", company: "L070-other-person" },
    { id: "15", company: "L07-renamed" },
  ];

  it("preview lists true prefix matches and deletes nothing", async () => {
    const site = new FakeSite(leads);
    const res = await cleanupLeads(site, { prefix: PREFIX, confirm: false, max: 10 });
    assert.equal(res.mode, "preview");
    assert.deepEqual(res.matched.map((l) => l.id), ["10", "12", "13", "15"], "substring and look-alike prefixes are not matched");
    assert.deepEqual(site.deleted, []);
    assert.match(res.next, /confirm=true/);
  });

  it("with confirm deletes matches, re-checks each lead first, and reports failures without stopping", async () => {
    const site = new FakeSite(leads, { "15": "Acme Corp" });
    const audited: string[] = [];
    const res = await cleanupLeads(site, { prefix: PREFIX, confirm: true, max: 10, onDeleted: (l) => audited.push(l.id) });
    assert.deepEqual(site.deleted, ["10", "12"]);
    assert.deepEqual(audited, ["10", "12"]);
    assert.deepEqual(res.skipped.map((l) => l.id), ["15"], "a lead renamed since the search is skipped");
    assert.deepEqual(res.failed, [{ id: "13", company: "L07-broken", error: "Delete link not found" }]);
    assert.ok(!site.deleted.includes("11") && !site.deleted.includes("14"));
  });

  it("stops at max and says more remain", async () => {
    const site = new FakeSite(leads);
    const res = await cleanupLeads(site, { prefix: PREFIX, confirm: true, max: 1 });
    assert.deepEqual(site.deleted, ["10"]);
    assert.equal(res.more_remaining, true);
  });

  it("refuses prefixes that could match other people's data", async () => {
    for (const bad of ["pw-", "lead-", "L07", "", "L-", "a".repeat(20) + "1-"]) {
      await assert.rejects(cleanupLeads(new FakeSite(leads), { prefix: bad, confirm: true, max: 10 }), CleanupError, bad);
    }
  });

  it("reads the company name off the View Lead page format", () => {
    assert.equal(companyWithoutId("L07-pw-co-a1 (10123)"), "L07-pw-co-a1");
    assert.equal(companyWithoutId("  Plain Co  "), "Plain Co");
  });
});
