import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { CLEANUP_PREFIX, CleanupError, cleanupLeads, type LeadSite, openLeafTapsSite, siteSettings } from "../cleanup/leads.js";
import type { Config } from "../config.js";
import { appendAudit, findActiveRun } from "../runs/store.js";
import { fail, ok } from "./result.js";

export function registerCleanupData(server: McpServer, config: Config): void {
  server.registerTool(
    "cleanup_data",
    {
      title: "Delete your prefixed leads from LeafTaps",
      description:
        "Finds leads on the shared LeafTaps site whose company name STARTS WITH your data prefix (e.g. L07-) and, only with confirm=true, deletes them, up to `max` per call. " +
        "Before each delete it re-opens the lead and checks the prefix again, so a lead that is not yours is skipped, never deleted. Every delete is written to the audit log. " +
        "Use it after your runs to remove the data they left behind: call it first without confirm to preview, then with confirm=true. " +
        "It does not delete leads without your prefix, does not accept a prefix without a digit (so shared words like pw- are refused), does not run while a run is active, and does not touch run results.",
      inputSchema: {
        prefix: z.string().regex(CLEANUP_PREFIX, "3-16 characters with a digit, ending in - or _ (e.g. L07-)").describe("Your personal data prefix, e.g. L07-."),
        confirm: z.boolean().default(false).describe("false (default): preview only, deletes nothing. true: delete the matching leads."),
        max: z.number().int().min(1).max(50).default(10).describe("Most leads to delete in this call. Default 10."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ prefix, confirm, max }) => {
      let site: LeadSite | undefined;
      try {
        if (!config.targetDir) throw new CleanupError("TARGET_DIR is not set, so there is no Playwright install to drive LeafTaps with.");
        const active = findActiveRun(config);
        if (active) throw new CleanupError(`Run ${active} is still running and may be creating leads; wait for it (get_run) or stop it (stop_run) first.`);
        site = await openLeafTapsSite(config.targetDir, siteSettings(config.targetDir, process.env));
        const result = await cleanupLeads(site, {
          prefix,
          confirm,
          max,
          onDeleted: (lead) => appendAudit(config, { tool: "cleanup_data", prefix, lead_id: lead.id, company: lead.company }),
        });
        return ok(result);
      } catch (e) {
        if (e instanceof CleanupError) return fail(e.message);
        return fail(`cleanup_data failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      } finally {
        await site?.close().catch(() => undefined);
      }
    },
  );
}
