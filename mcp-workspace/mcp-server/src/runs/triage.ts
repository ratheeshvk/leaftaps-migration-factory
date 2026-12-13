import type { GetRunResult } from "./read.js";

/**
 * Deterministic triage of a finished run. Each rule matches a specific error
 * signature; text no rule matches is reported as `unknown` with the raw
 * evidence, never guessed at.
 */

export type Cause =
  | "stopped"
  | "worker_died"
  | "step_not_defined"
  | "feature_syntax"
  | "no_tests_matched"
  | "migration_todo"
  | "browser_not_installed"
  | "browser_crashed"
  | "site_unreachable"
  | "login_failed"
  | "ambiguous_locator"
  | "element_not_found"
  | "assertion_mismatch"
  | "test_timeout"
  | "run_time_limit"
  | "unknown";

export type Confidence = "high" | "medium" | "none";

interface Rule {
  cause: Exclude<Cause, "unknown">;
  pattern: RegExp;
  confidence: Exclude<Confidence, "none">;
  explanation: string;
  next: string;
}

/** Order matters: the first rule that matches a piece of evidence wins, so specific signatures come before broad ones. */
const RULES: Rule[] = [
  { cause: "stopped", pattern: /stopped by stop_run|worker received SIG\w+/, confidence: "high",
    explanation: "The run was stopped on request before it finished; this is not a test result.", next: "Start it again with run_playwright when you are ready." },
  { cause: "worker_died", pattern: /worker process (died|never started)/, confidence: "high",
    explanation: "The background worker process ended without writing a final state (killed, crashed, or the machine slept).", next: "Run it again with run_playwright; if it repeats, check memory and that the server process stays up." },
  { cause: "step_not_defined", pattern: /missing step definitions?|undefined step|step definitions? (is|are) missing/i, confidence: "high",
    explanation: "bddgen found a feature step with no matching step definition, so no spec could be generated.", next: "Add or fix the step definition (or re-run migrate_test write=true), then run npx bddgen in the target." },
  { cause: "feature_syntax", pattern: /cannot parse feature|parse error|unexpected token|gherkin/i, confidence: "high",
    explanation: "A .feature file could not be parsed, so bddgen stopped.", next: "Fix the Gherkin syntax in the named feature file, then run npx bddgen in the target." },
  { cause: "no_tests_matched", pattern: /no tests found/i, confidence: "high",
    explanation: "Playwright ran but no test carried the scenario's @tc tag, so nothing was executed.", next: "Check the scenario's @tc-NNN tag in the feature file and that bddgen regenerated the specs." },
  { cause: "migration_todo", pattern: /TODO\(migrate_test\)/, confidence: "high",
    explanation: "The test reached a todo() the converter left for a step it had no rule for; the migration is unfinished, not the site.", next: "Replace the todo() named in the error with real code, then run again." },
  { cause: "browser_not_installed", pattern: /executable doesn't exist|npx playwright install/i, confidence: "high",
    explanation: "The Playwright browser binary is not installed on this machine.", next: "In the target folder run: npx playwright install chromium" },
  { cause: "browser_crashed", pattern: /browser (launch|crash)\w*( failed)?|target (page, context or browser )?(has been )?closed|browser has been closed/i, confidence: "medium",
    explanation: "The browser failed to start or closed during the test.", next: "Run again; if it repeats, reinstall browsers (npx playwright install chromium) and check free memory." },
  { cause: "site_unreachable", pattern: /net::ERR_\w+|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|getaddrinfo/, confidence: "high",
    explanation: "The LeafTaps site could not be reached (DNS, network, or the site is down).", next: "Check DEMO_APP_BASE_URL and your network, open the site in a browser, then run again." },
  { cause: "login_failed", pattern: /login failed|invalid (username|password|credentials)|DEMO_APP_(USERNAME|PASSWORD|BASE_URL)/i, confidence: "medium",
    explanation: "Logging in to LeafTaps failed or the login settings are missing.", next: "Check DEMO_APP_USERNAME and DEMO_APP_PASSWORD in the target's .env, then run again." },
  { cause: "ambiguous_locator", pattern: /strict mode violation/i, confidence: "high",
    explanation: "A locator matched more than one element, so Playwright refused to act on it.", next: "Make the locator in the named page object unique (exact name, a scoped parent, or a stable id)." },
  { cause: "element_not_found", pattern: /element\(s\) not found|waiting for (locator|getBy\w+)\(/i, confidence: "medium",
    explanation: "An element the test waited for never appeared: the locator no longer matches the page, or an earlier step did not reach that page.", next: "Open the trace for this repetition, check the page at the failing step, and fix the locator or the step before it." },
  { cause: "assertion_mismatch", pattern: /expect\(.*\)\.\w+|Expected[\w ]*:[\s\S]*Received/, confidence: "high",
    explanation: "The test reached its check and the page showed a different value from the one expected.", next: "Compare Expected and Received in the evidence; decide whether the test data or the expectation is wrong (compare_results shows the legacy check)." },
  { cause: "test_timeout", pattern: /test timeout of \d+ms exceeded/i, confidence: "medium",
    explanation: "A single test ran past its own timeout, usually waiting on a slow page or an element that never became ready.", next: "Open the trace to see which step was waiting, then fix that wait or the locator." },
  { cause: "run_time_limit", pattern: /run exceeded its time limit/, confidence: "high",
    explanation: "The whole repetition passed the server's time limit (MF_RUN_TIMEOUT_S) and was killed.", next: "Open the log tail to see where it hung; raise MF_RUN_TIMEOUT_S only if the test is legitimately slow." },
];

export interface Evidence {
  source: "run_reason" | "repetition_reason" | "test_error" | "log_tail" | "bddgen_log";
  excerpt: string;
}

export interface Finding {
  /** null for a run-level finding (bddgen, stop, worker). */
  repetition: number | null;
  test_title?: string;
  cause: Cause;
  confidence: Confidence;
  explanation: string;
  evidence: Evidence;
  next_step: string;
}

export interface TriageResult {
  run_id: string;
  test: string;
  run_status: GetRunResult["status"];
  repetitions: { requested: number; passed: number; not_passed: number };
  /** One cause when every finding agrees; `mixed` when they differ; `unknown` when no rule matched. */
  verdict: Cause | "mixed" | "nothing_to_triage" | "still_running";
  confidence: Confidence;
  summary: string;
  findings: Finding[];
  artifacts_root: string;
  next: string;
}

const MAX_EXCERPT = 400;

function excerpt(text: string, pattern?: RegExp): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  const at = pattern ? lines.findIndex((l) => pattern.test(l)) : -1;
  const picked = at >= 0 ? lines.slice(Math.max(0, at - 1), at + 3) : lines.slice(0, 4);
  const out = picked.join("\n").trim();
  return out.length > MAX_EXCERPT ? `${out.slice(0, MAX_EXCERPT - 1)}…` : out;
}

/** First rule that matches any of the evidence, in rule order; otherwise unknown with the first evidence shown. */
function classify(evidence: Evidence[]): Omit<Finding, "repetition" | "test_title"> {
  for (const rule of RULES) {
    for (const ev of evidence) {
      if (rule.pattern.test(ev.excerpt)) {
        return { cause: rule.cause, confidence: rule.confidence, explanation: rule.explanation, evidence: { source: ev.source, excerpt: excerpt(ev.excerpt, rule.pattern) }, next_step: rule.next };
      }
    }
  }
  const first = evidence[0];
  return {
    cause: "unknown",
    confidence: "none",
    explanation: first ? "No known failure signature matches this error; read the evidence and the trace to decide." : "The run recorded no error text to triage.",
    evidence: first ? { source: first.source, excerpt: excerpt(first.excerpt) } : { source: "run_reason", excerpt: "(no error text recorded)" },
    next_step: "Open the HTML report or trace for this repetition and read the failing step yourself.",
  };
}

export function triageRun(run: GetRunResult & { bddgen_log_tail?: string[] }): TriageResult {
  const passed = run.runs.filter((r) => r.status === "passed").length;
  const base = {
    run_id: run.run_id,
    test: run.test,
    run_status: run.status,
    repetitions: { requested: run.requested_runs, passed, not_passed: run.runs.length - passed },
    artifacts_root: run.artifacts_root,
  };

  if (run.status === "running") {
    return { ...base, verdict: "still_running", confidence: "none", summary: "The run has not finished, so there is nothing to triage yet.", findings: [],
      next: `Wait with get_run ${run.run_id} wait_s=30, or stop it with stop_run ${run.run_id}.` };
  }
  if (run.status === "passed") {
    return { ...base, verdict: "nothing_to_triage", confidence: "high", summary: `All ${run.requested_runs} repetition(s) passed.`, findings: [],
      next: "Nothing failed. Use migration_status to see the next step for this test." };
  }

  const findings: Finding[] = [];
  // get_run sets a run-level reason only when the run as a whole broke (bddgen, stop, worker loss); that explains every repetition.
  if (run.reason) {
    const evidence: Evidence[] = [{ source: "run_reason", excerpt: run.reason }];
    if (run.bddgen_log_tail?.length) evidence.push({ source: "bddgen_log", excerpt: run.bddgen_log_tail.join("\n") });
    findings.push({ repetition: null, ...classify(evidence) });
  } else {
    for (const rep of run.runs) {
      if (rep.status === "passed" || rep.status === "not_run" || rep.status === "pending") continue;
      const failing = rep.tests.filter((t) => t.status !== "passed" && t.status !== "skipped");
      if (failing.length > 0) {
        for (const t of failing) {
          const evidence: Evidence[] = [];
          if (t.error) evidence.push({ source: "test_error", excerpt: t.error });
          if (rep.reason) evidence.push({ source: "repetition_reason", excerpt: rep.reason });
          if (rep.log_tail?.length) evidence.push({ source: "log_tail", excerpt: rep.log_tail.join("\n") });
          findings.push({ repetition: rep.n, test_title: t.title, ...classify(evidence) });
        }
      } else {
        const evidence: Evidence[] = [];
        if (rep.reason) evidence.push({ source: "repetition_reason", excerpt: rep.reason });
        if (rep.log_tail?.length) evidence.push({ source: "log_tail", excerpt: rep.log_tail.join("\n") });
        findings.push({ repetition: rep.n, ...classify(evidence) });
      }
    }
  }

  const causes = [...new Set(findings.map((f) => f.cause))];
  const known = causes.filter((c) => c !== "unknown");
  let verdict: TriageResult["verdict"];
  let confidence: Confidence;
  if (findings.length === 0 || known.length === 0) {
    verdict = "unknown";
    confidence = "none";
  } else if (causes.length === 1) {
    verdict = causes[0]!;
    confidence = findings.every((f) => f.confidence === "high") ? "high" : "medium";
  } else {
    verdict = "mixed";
    confidence = "medium";
  }

  const flakyNote = passed > 0 ? ` ${passed} of ${run.requested_runs} repetition(s) passed, so the failure is intermittent.` : "";
  const summary =
    verdict === "unknown"
      ? `Run ended ${run.status}; the cause is unknown: no known failure signature matched.${flakyNote}`
      : verdict === "mixed"
        ? `Run ended ${run.status} with different causes across repetitions: ${causes.join(", ")}.${flakyNote}`
        : `Run ended ${run.status}: ${findings[0]!.explanation}${flakyNote}`;

  return {
    ...base,
    verdict,
    confidence,
    summary,
    findings,
    next: verdict === "unknown" ? `Open the evidence under ${run.artifacts_root} (HTML report, trace) and read the failing step.` : findings[0]!.next_step,
  };
}
