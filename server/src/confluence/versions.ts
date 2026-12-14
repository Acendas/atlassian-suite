// Confluence version restore — v2 end to end.
//
// Version LIST and GET live in pages.ts. Restore reads the old version's
// storage body and writes it back as a new version with v2 PUT /pages/{id},
// the same call confluence_update_page makes.
//
// The old version is read with GET /pages/{id}?version=N. The
// /pages/{id}/versions/N endpoint carries no body.
//
// It used to write through v1 PUT /content/{id}. Atlassian marks that path
// deprecated (RFC-19: `Warning: 299 - "Deprecated API, will be removed on
// Mon, 31 Mar 2025"`). It still answered for an API token on 2026-12-14,
// but one outside report says it is 410 Gone for OAuth tokens on the
// api.atlassian.com gateway. Do not move this back to v1.

import { z } from "zod";
import type { FastMCP } from "fastmcp";
import { confluenceV2 } from "../common/confluenceClient.js";
import { safeConfluence, ensureWritable, toPageProjection } from "./_helpers.js";

export interface VersionOpts {
  readOnly: boolean;
}

export function registerVersionTools(server: FastMCP, opts: VersionOpts): void {
  server.addTool({
    name: "confluence_restore_version",
    description:
      "Restore a Confluence page to a prior version. Fetches the historical body and writes it as a NEW version on top of current — the old versions remain in history. v2-backed; a scoped token needs granular `read:page:confluence` and `write:page:confluence`.",
    parameters: z.object({
      page_id: z.string(),
      target_version: z
        .number()
        .int()
        .positive()
        .describe("Version to restore (from confluence_get_page_history)"),
      message: z
        .string()
        .optional()
        .describe("Optional version-commit message to record the reason for restoring"),
    }),
    execute: async (args: { page_id: string; target_version: number; message?: string }) =>
      safeConfluence(async () => {
        ensureWritable(opts.readOnly);

        // 1. Fetch the target version's body (storage format) + title via v2.
        //    GET /pages/{id}?version=N — NOT /pages/{id}/versions/N, which
        //    returns version metadata only (no title, no body; probed live
        //    2026-12-14), so restore used to fail on every call.
        const historical = await confluenceV2().get<{
          title?: string;
          body?: { storage?: { value?: string } };
        }>(
          `/pages/${encodeURIComponent(args.page_id)}`,
          { version: args.target_version, "body-format": "storage" },
        );
        const storage = historical.body?.storage?.value;
        if (typeof storage !== "string") {
          throw new Error(
            `Version ${args.target_version} has no retrievable storage body. ` +
              `(Atlassian sometimes omits body for very old versions.)`,
          );
        }

        // 2. Fetch the page's current version to know what to bump.
        const current = await confluenceV2().get<{
          title?: string;
          version?: { number?: number };
        }>(`/pages/${encodeURIComponent(args.page_id)}`);
        const currentVersion = current.version?.number ?? 1;
        const title = historical.title ?? current.title ?? "";

        // 3. Write the historical body back as current + 1 (v2). Storage in,
        //    storage out: no body-format mixing.
        const raw = await confluenceV2().put<unknown>(
          `/pages/${encodeURIComponent(args.page_id)}`,
          {
            id: args.page_id,
            status: "current",
            title,
            body: { representation: "storage", value: storage },
            version: {
              number: currentVersion + 1,
              message:
                args.message ??
                `Restored from version ${args.target_version}`,
            },
          },
        );
        return toPageProjection(raw);
      }),
  });
}
