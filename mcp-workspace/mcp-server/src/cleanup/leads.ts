import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * Deletes leads whose company name starts with a personal data prefix. The
 * deletion rules live in `cleanupLeads`, which only sees the `LeadSite`
 * interface; `openLeafTapsSite` drives the real site with the target's own
 * Playwright install.
 */

export class CleanupError extends Error {}

/**
 * A personal prefix: 3-16 characters, at least one digit, ending in - or _ (e.g. L07-).
 * The digit keeps shared words like "pw-" or "lead-" out, so one person cannot match everyone's data.
 */
export const CLEANUP_PREFIX = /^(?=.*\d)[A-Za-z0-9][A-Za-z0-9_-]{1,14}[-_]$/;

export interface LeadRow {
  id: string;
  company: string;
}

export interface LeadSite {
  /** Leads whose company name contains `text` (the site's search is a substring match). */
  search(text: string): Promise<LeadRow[]>;
  /** The company name shown on the lead's own page, read fresh just before deleting. */
  companyOf(id: string): Promise<string>;
  /** Called right after companyOf(id); deletes the lead that call opened. */
  delete(id: string): Promise<void>;
  close(): Promise<void>;
}

export interface CleanupOptions {
  prefix: string;
  confirm: boolean;
  max: number;
  onDeleted?: (lead: LeadRow) => void;
}

export interface CleanupResult {
  prefix: string;
  mode: "preview" | "deleted";
  matched: LeadRow[];
  deleted: LeadRow[];
  skipped: Array<LeadRow & { reason: string }>;
  failed: Array<LeadRow & { error: string }>;
  more_remaining: boolean;
  next: string;
}

/** Company names on the View Lead page read "Acme (10123)"; strip the id. */
export function companyWithoutId(text: string): string {
  return text.trim().replace(/\s*\(\d+\)$/, "");
}

const owned = (company: string, prefix: string) => companyWithoutId(company).startsWith(prefix);

export async function cleanupLeads(site: LeadSite, opts: CleanupOptions): Promise<CleanupResult> {
  if (!CLEANUP_PREFIX.test(opts.prefix)) {
    throw new CleanupError(`"${opts.prefix}" is not a personal prefix: use 3-16 characters with a digit, ending in - or _ (e.g. L07-).`);
  }
  const found = await site.search(opts.prefix);
  // The search is a substring match, so "xL07-..." also comes back; only a true prefix is ours.
  const matched = found.filter((l) => owned(l.company, opts.prefix));
  const result: CleanupResult = { prefix: opts.prefix, mode: opts.confirm ? "deleted" : "preview", matched, deleted: [], skipped: [], failed: [], more_remaining: false, next: "" };

  if (!opts.confirm) {
    result.more_remaining = matched.length > opts.max;
    result.next = matched.length === 0 ? "Nothing to delete." : `Preview only, nothing was deleted. Call cleanup_data again with confirm=true to delete up to ${opts.max} of these leads.`;
    return result;
  }

  for (const lead of matched) {
    if (result.deleted.length >= opts.max) {
      result.more_remaining = true;
      break;
    }
    try {
      const current = await site.companyOf(lead.id);
      if (!owned(current, opts.prefix)) {
        result.skipped.push({ ...lead, reason: `its page now shows company "${companyWithoutId(current)}", which does not start with ${opts.prefix}` });
        continue;
      }
      await site.delete(lead.id);
      result.deleted.push(lead);
      opts.onDeleted?.(lead);
    } catch (e) {
      result.failed.push({ ...lead, error: e instanceof Error ? e.message.split("\n")[0]! : String(e) });
    }
  }
  result.next = result.more_remaining
    ? `Deleted ${result.deleted.length}; more leads with ${opts.prefix} remain. Call cleanup_data again to continue.`
    : `Deleted ${result.deleted.length} lead(s) with ${opts.prefix}.`;
  return result;
}

// ---------------------------------------------------------------------------
// The real site, through the target project's Playwright
// ---------------------------------------------------------------------------

export interface SiteSettings {
  baseUrl: string;
  username: string;
  password: string;
}

/** DEMO_APP_* from the environment, else from the target's .env (the same sources run_playwright accepts). */
export function siteSettings(targetDir: string, env: NodeJS.ProcessEnv): SiteSettings {
  const fromFile: Record<string, string> = {};
  const dotenv = path.join(targetDir, ".env");
  if (existsSync(dotenv)) {
    for (const line of readFileSync(dotenv, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) fromFile[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  const get = (k: string) => (env[k] ?? "") || (fromFile[k] ?? "");
  const settings = { baseUrl: get("DEMO_APP_BASE_URL"), username: get("DEMO_APP_USERNAME"), password: get("DEMO_APP_PASSWORD") };
  if (!settings.baseUrl || !settings.username || !settings.password) {
    throw new CleanupError("No LeafTaps settings found: set DEMO_APP_BASE_URL, DEMO_APP_USERNAME and DEMO_APP_PASSWORD in the server's environment or the target's .env.");
  }
  return settings;
}

/* Only the slice of Playwright's API used here, so the server does not depend on @playwright/test itself. */
interface PwLocator {
  first(): PwLocator;
  nth(i: number): PwLocator;
  count(): Promise<number>;
  innerText(): Promise<string>;
  fill(v: string): Promise<void>;
  click(): Promise<void>;
  waitFor(o: { state: "visible"; timeout?: number }): Promise<void>;
  or(other: PwLocator): PwLocator;
}
interface PwPage {
  goto(url: string): Promise<unknown>;
  locator(selector: string): PwLocator;
  getByRole(role: "link", o: { name: string; exact: boolean }): PwLocator;
  waitForLoadState(state: "networkidle"): Promise<void>;
  on(event: "dialog", cb: (d: { accept(): Promise<void> }) => void): void;
}
interface PwBrowser {
  newPage(o: { baseURL: string }): Promise<PwPage>;
  close(): Promise<void>;
}

export async function openLeafTapsSite(targetDir: string, settings: SiteSettings): Promise<LeadSite> {
  const req = createRequire(path.join(targetDir, "package.json"));
  let chromium: { launch(o: { headless: boolean }): Promise<PwBrowser> };
  try {
    ({ chromium } = req("@playwright/test") as { chromium: typeof chromium });
  } catch {
    throw new CleanupError("The target project's dependencies are not installed (@playwright/test is missing). In the target folder run: npm install && npx playwright install chromium");
  }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ baseURL: settings.baseUrl });
    page.on("dialog", (d) => void d.accept());

    await page.goto("/opentaps/control/main");
    await page.locator("#username").fill(settings.username);
    await page.locator("#password").fill(settings.password);
    await page.locator(".decorativeSubmit").click();
    await page.getByRole("link", { name: "CRM/SFA", exact: true }).waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
      throw new CleanupError("Login to LeafTaps failed: check DEMO_APP_USERNAME and DEMO_APP_PASSWORD.");
    });

    const companyCell = "div.x-grid3-col-companyName";
    const idLink = "div.x-grid3-col-partyId a";
    return {
      async search(text) {
        await page.goto("/crmsfa/control/findLeads");
        await page.locator("(//input[@name='companyName'])[2]").fill(text);
        await page.locator("//button[text()='Find Leads']").click();
        await page.waitForLoadState("networkidle");
        await page.locator(idLink).first().or(page.locator("//div[text()='No records to display']")).waitFor({ state: "visible", timeout: 30_000 });
        const rows: LeadRow[] = [];
        const n = await page.locator(idLink).count();
        for (let i = 0; i < n; i++) {
          rows.push({ id: (await page.locator(idLink).nth(i).innerText()).trim(), company: (await page.locator(companyCell).nth(i).innerText()).trim() });
        }
        return rows;
      },
      async companyOf(id) {
        if (!/^\d+$/.test(id)) throw new CleanupError(`"${id}" is not a lead id`);
        await page.goto(`/crmsfa/control/viewLead?partyId=${id}`);
        return page.locator("#viewLead_companyName_sp").innerText();
      },
      async delete(id) {
        // The page must still be this lead's View Lead page (company reads "Name (id)").
        const shown = (await page.locator("#viewLead_companyName_sp").innerText()).trim();
        if (!shown.endsWith(`(${id})`)) throw new CleanupError(`the open page shows "${shown}", not lead ${id}; nothing deleted`);
        await page.getByRole("link", { name: "Delete", exact: true }).click();
        await page.waitForLoadState("networkidle");
      },
      close: () => browser.close(),
    };
  } catch (e) {
    await browser.close();
    throw e;
  }
}
