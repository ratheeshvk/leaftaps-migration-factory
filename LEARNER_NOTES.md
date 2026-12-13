# Migration Factory: learner notes

You will build on, and use, an **MCP server** that helps migrate a Selenium (Java/TestNG) test suite to Playwright (TypeScript, playwright-bdd). The worked example is **TC006: create a lead with only the mandatory fields**. By the end you will have migrated it, run it 5 times on the live LeafTaps site, and checked it against the legacy test.

The goal is not only the migration. Each step shows one MCP idea, named in a **"What this teaches"** line.

---

## 1. What is in the repo

| Folder | What it is |
|---|---|
| `legacy/` | The Selenium suite (Java, TestNG, Cucumber page objects). The server only **reads** it and never runs Java. |
| `target/leaftaps-pw-framework/` | The Playwright project tests are migrated into: features, step definitions, page objects, fixtures. |
| `target/testleaf-pw-asset/` | The framework library the target uses (installed from `target/leaftaps-pw-framework/vendor/*.tgz`). |
| `mcp-workspace/mcp-server/` | **The MCP server** (TypeScript, stdio): tools, resources and a prompt. |
| `.mcp.json` | Tells your MCP client how to start the server. |

The split of work: **you decide and review through your MCP client; the server does the deterministic work** (parse, convert by rule, run, compare). The server never guesses.

---

## 2. Setup (once)

You need Node 20 or later, git, and an MCP client that can start stdio servers from a project `.mcp.json`.

```bash
git clone <this repo> migration-factory && cd migration-factory

# The MCP server
cd mcp-workspace/mcp-server && npm install && npm test && cd -

# The Playwright target
cd target/leaftaps-pw-framework && npm install && npx playwright install chromium
cp .env.example .env        # then fill in DEMO_APP_BASE_URL, DEMO_APP_USERNAME, DEMO_APP_PASSWORD
cd -
```

Never commit `.env`; `.gitignore` already keeps it out.

**Choose your data prefix**, for example `L07-`, with your own number. LeafTaps is a **shared public site**, so every lead your runs create must start with your prefix. The tools refuse to run without one.

**Open your MCP client at the repo root** so it finds `.mcp.json`. If it asks whether to enable the project server `migration-factory`, answer **Yes**, then check that the server shows as connected.

> **Pitfall: you answered "No" to that question.** Clients usually remember the answer, and the server then stays disabled ("Server not found"). Clear that saved choice in your client's settings, then restart the client.

---

## 3. The tools at a glance

| Tool | Reads or writes | Use it to |
|---|---|---|
| `list_suite` | reads legacy/ | see every test id, its suite, data sheet and complexity |
| `analyze_test` | reads legacy/ | get one test's steps, locators, assertions, data and risks |
| `migrate_test` | **writes** target/ with `write=true` | convert one test into the target framework |
| `run_playwright` | runs tests and creates data | start a run in the background; it returns a `run_id` |
| `get_run` | reads `.runs/` | read a run's status, results, traces and screenshots |
| `compare_results` | reads both projects | check a migrated test against its legacy test, statically |
| `migration_status` | reads legacy/, target/ and `.runs/` | see every test's stage (not migrated, not run, needs triage, ...) and its next action |
| `stop_run` | signals one run's worker | stop a stuck or mistaken run; finished repetitions keep their evidence |
| `triage_run` | reads `.runs/` | get the cause of a failed run from known error signatures, or `unknown` |
| `cleanup_data` | **deletes** leads on LeafTaps with `confirm=true` | remove leads whose company name starts with your prefix (preview first) |

Resources: `migration://rules/selenium-to-playwright` (mapping rules) and `migration://policy/equivalence` (when two tests count as the same).
Prompt: `migrate-test`, a guided workflow that walks through all the steps below.

---

## 4. Walkthrough: migrate TC006

Type each request in your MCP client's chat. The **Expect** lines say what you should see.

### Step 1: See the suite

```
list_suite
```
**Expect:** 15 tests (TC001, TC006–TC019) with suites, data sheets and a complexity score. TC001 is already migrated by hand; TC006 is not.

**What this teaches: a read-only tool.** The description says what the tool does, when to use it, and what it does *not* do. The server's test suite checks every tool description for those three things.

### Step 2: Analyse TC006

```
analyze_test TC006
```
**Expect:**
- 14 steps across 5 page objects.
- 6 assertions: 2 page titles, a partial match on company name, exact matches on first name, last name and status "Assigned".
- A data sheet with 2 rows.
- 3 low or medium risk flags.
- Each step lists its **legacy Cucumber step text**, e.g. `Type company name in Create Lead Page as (.*)$`.

**What this teaches: structured output.** The client works from facts the tool extracted (file:line for every assertion), not over raw Java.

### Step 3: Preview the conversion

```
migrate_test TC006
```
**Expect:** a preview that writes nothing:
- `created`: `tc-006.feature`, 3 step files, a new `MyLeadsPage`, and `steps/support/legacy-values.ts`.
- `updated`: what will be **added** to `create-lead.steps.ts`, `view-lead.page.ts`, `leads.fixture.ts` and `scenario-state.ts`.
- `reused_steps`: the existing login step.
- `todos: []`.

Read the feature. It keeps the legacy step text, with the data sheet as Examples:

```gherkin
  @tc-006
  Scenario Outline: TC006 - Create a lead with only the mandatory fields
    Given I am logged in to LeafTaps
    And CRM is clicked
    And Click Leads Tab in My Home Page
    And Click Create Lead Link in My Leads Page
    When Type company name in Create Lead Page as <companyName>
    ...
    Then Verify the Page Title
    And Verify the company name is <companyName>
    ...
    Examples:
      | companyName | firstName | lastName |
      | lg-mand-co  | Mandy     | Required |
      | lg-mand-co2 | Rick      | Fields   |
```

Step definitions are written like the framework's own (`create-lead.steps.ts`): fixtures, page-object locators, and `expect` in the step:

```ts
// Legacy CreateLeadPage.typeCompanyName (src/main/java/pages/CreateLeadPage.java:19)
When(/^Type company name in Create Lead Page as (.*)$/, async ({ createLeadPage, ctx }, companyName: string) => {
  await createLeadPage.companyName.fill(uniqueValue(ctx, companyName));
});
```

**What this teaches: preview before write.** A tool with side effects defaults to a dry run, so you see exactly what will change.

How the converter decides, all by rule:
- **One step definition per legacy step text**, shared by every test. An existing one is reused, never redefined.
- **Existing framework code is reused**: `crmHomePage.openCrm()`, the `submit` and `deleteLink` locators, the login step.
- **A legacy page maps to a target class** by a `@legacy` JSDoc tag (see `CrmHomePage`: `@legacy HomePage MyHomePage`), else by the same class name, else a new page object is created.
- **Unique data:** the legacy test made names unique with `UniqueData.of`. The step does the same with `uniqueValue` (your prefix + the value + a suffix), and the "Verify…" steps check that same value.
- **Anything with no rule becomes `todo(...)`**, a function that throws, so a gap can never pass quietly.

### Step 4: Write it

```
migrate_test TC006 write=true
```
**Expect:** `"written": true`, the same file lists, and a new line in `.runs/audit.log` with `"decision":"written"`.

**What this teaches: guarded writes.**
- New files are created.
- Existing files only receive **insertions**: the server checks that no existing character was changed or removed.
- It writes **all changes or none**, rolling back if any write fails.
- It refuses a test that is already migrated.
- Every write is audited.

### Step 5: Generate and type-check

```bash
cd target/leaftaps-pw-framework
npx bddgen && npm run typecheck && npx eslint steps src
```
**Expect:** no errors. `bddgen` proves every step line matches exactly one step definition.

### Step 6: Check against the legacy test, statically

```
compare_results TC006
```
**Expect:**
- `assertion_parity`: 6/6 matched. Each legacy check is paired with its `expect`: same element, same strictness (partial stays `toContainText`), same value.
- `data_parity`: 2 legacy rows, 2 Playwright executions.
- **Verdict: `incomplete`**, because no run has happened yet.

**What this teaches: a tool that refuses to overclaim.** It never says "equivalent" without run evidence.

### Step 7: Run it once, then 5 times

```
run_playwright TC006 prefix L07-
get_run <run_id>
run_playwright TC006 prefix L07- runs 5
```
`run_playwright` returns at once with a `run_id`; the run continues in the background. Call `get_run` (it can wait up to 30 seconds per call) until the status is no longer `running`.

**Expect:**
- `passed`, with both examples green in about 25 seconds per run.
- With `runs 5`: 10/10 executions passed, no flaky runs.
- Traces, videos, screenshots and an HTML report under `.runs/<run_id>/`.

**What this teaches: long-running work.** A tool that starts work and a tool that reads its status: the start-then-poll pattern.

> The test deletes each lead it creates. The lead ids are in the traces: open `trace.zip` in the Playwright trace viewer. The View Lead page shows "Company (id)".

---

## 5. Pitfalls we hit, and what each teaches

1. **The approval dialog that never appeared.** `migrate_test` first asked for approval with an **MCP elicitation** dialog. In our editor session the client answered "decline" by itself, without showing anything. The server cannot tell that apart from a real "no".
   *Lesson:* a client can advertise a capability without showing its UI. Design for it: fail closed, and say clearly what happened. We removed the dialog; the approval is now your request plus the client's own tool-permission prompt.
2. **Changed server code, old behaviour.** The server process loads its code when it starts. After editing the server, run "Developer: Reload Window" in VS Code (or `/mcp` → Reconnect).
   *Tip:* run a preview first. Its output shows which version is running.
3. **`get_run` needs a run id, not a test id.** No run means nothing to read; start one with `run_playwright`.
4. **The first converter produced placeholder steps** ("TC006 performs legacy steps 1 to 7") and a page class for each test. Correct behaviour, wrong shape for the framework.
   *Lesson:* a deterministic tool must produce what the team expects to maintain, not merely something that passes.

---

## 6. Exercises

1. Run `migrate_test TC008` as a preview. It should also convert with no todos. Which steps does it reuse from TC006?
2. Run `migrate_test TC007` as a preview, read its `todos`, and explain each one: a value the test builds itself, or a locator built at run time.
3. Run the `migrate-test` prompt for TC008 and compare its steps with this walkthrough.
4. Open `src/migrate/convert.ts` and find where a legacy `By.linkText` becomes `getByRole('link', …)`. Add a test for it in `test/migrate.test.ts`.

---

## 7. Work in progress (read before using other tests)

- **Verified end to end:** TC006 (converted, 5/5 runs, 6/6 checks). TC001 was migrated by hand in business language and is the style reference for step definitions.
- **In progress:** new converter rules for the remaining tests.
  - **Rules:**
    - Lead ids read off the page (`Save lead id in View Lead Page as {leadId}`).
    - `UniqueData.email` and `UniqueData.phone`.
    - Currency values.
    - Locators built from a value.
    - Attribute checks.
    - `assertEquals`/`assertNotEquals` written directly in a test.
  - **State:**
    - The rules are in the source and the server's 104 tests pass, but the new rules have **no unit tests yet** and have not been verified end to end.
    - In a dry run they converted 12 of the 14 tests with no todos.
    - TC018's browser-window switches are left as todos on purpose.

Treat any test other than TC006 as a preview-and-review exercise until this note is updated.
