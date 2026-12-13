# LeafTaps Migration Factory

An **MCP server** that helps migrate the LeafTaps Selenium suite (Java, TestNG, Cucumber page objects) to **Playwright** (TypeScript, playwright-bdd), built as workshop material for learning MCP: tools, resources, prompts and guarded writes.

The server is deterministic: it parses the legacy code, converts tests by rule, runs them, and compares them with the legacy tests. Where no rule applies it writes a `todo()` that fails the scenario, so nothing is guessed and no gap passes quietly.

**New here? Follow [LEARNER_NOTES.md](LEARNER_NOTES.md).** It covers setup, a step-by-step migration of TC006, the pitfalls, and exercises.

## Repository layout

| Path | Contents |
|---|---|
| `legacy/` | The Selenium/TestNG suite: TC001 and TC006 to TC019, page objects, Excel data sheets. Read only. |
| `target/leaftaps-pw-framework/` | The Playwright target project: features, step definitions, page objects, fixtures. |
| `target/testleaf-pw-asset/` | The framework library the target is built on. |
| `mcp-workspace/mcp-server/` | The MCP server (TypeScript, stdio). |
| `.mcp.json` | How an MCP client starts the server from the repo root. |

## What the server offers

| Kind | Name | Purpose |
|---|---|---|
| Tool | `list_suite` | Every legacy test with its suites, data sheet and complexity |
| Tool | `analyze_test` | One test's steps, locators, assertions, data and risks |
| Tool | `migrate_test` | Convert one test into the target framework (preview by default, `write=true` to apply) |
| Tool | `run_playwright` / `get_run` | Start a run on the live site, then read its result and evidence |
| Tool | `compare_results` | Check a migrated test against its legacy test |
| Tool | `migration_status` | Every test: migrated or not, latest run, stage and next action (read-only) |
| Tool | `stop_run` | Safely stop a running `run_playwright` run |
| Tool | `triage_run` | Explain why a run failed, or say `unknown` |
| Tool | `cleanup_data` | Preview, then delete, only the leads that start with your prefix |
| Resource | `migration://rules/selenium-to-playwright` | The mapping rules |
| Resource | `migration://policy/equivalence` | When two tests count as equivalent |
| Prompt | `migrate-test` | A guided migration workflow for one test |

## Quick start

```bash
cd mcp-workspace/mcp-server && npm install && npm test && cd -
cd target/leaftaps-pw-framework && npm install && npx playwright install chromium
cp .env.example .env   # fill in DEMO_APP_BASE_URL, DEMO_APP_USERNAME, DEMO_APP_PASSWORD
```

Then open your MCP client at the repo root, enable the `migration-factory` server, and start with `list_suite`.

LeafTaps is a shared public site: every run needs your own data prefix (for example `L07-`), and every record a test creates starts with it.

## Status

- TC001 is migrated by hand and is the style reference.
- TC006 is the worked example. It is left unmigrated on purpose, so you can migrate it yourself.
- Converter rules for the remaining tests are in progress; see section 7 of the learner notes.
