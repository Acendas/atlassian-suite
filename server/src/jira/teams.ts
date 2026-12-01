// Atlassian Teams tools (platform teams — the ones the Jira "Team" field points
// at): list, search, get, create, update, delete, archive, members.
//
// Facts this file depends on, each probed against a live site:
//  - Base is https://api.atlassian.com/public/teams/v1/org/{orgId}/teams and it
//    accepts the same Basic auth (email + API token) as the Jira gateway.
//  - siteId (= the site's cloudId) is mandatory on list and create; without it
//    the API answers 400 SITE_ID_REQUIRED_FOR_TEAM_API. We send it everywhere
//    it is accepted.
//  - The REST API has no search by name; GraphQL teamSearchV2 does, and it
//    returns ids as ARIs (ari:cloud:identity::team/<id>).
//  - orgId is not in the credentials; GraphQL tenantContexts maps cloudId → orgId.

import { z } from "zod";
import type { FastMCP } from "fastmcp";
import { loadJiraConfig } from "../common/config.js";
import { getStoredString } from "../common/credStore.js";
import { createAtlassianHttp, type AtlassianHttp } from "../common/http.js";
import { jiraClient } from "../common/jiraClient.js";
import { safeJira, ensureWritable } from "./_helpers.js";
import {
  TEAM_BULK_MAX,
  assertAccountIds,
  bareTeamId,
  orgAri,
  pickTeamField,
  shapeTeam,
  summarizeMembership,
} from "./_teams.js";

const API_HOST = "https://api.atlassian.com";
const MEMBER_PAGE = 50;
/** teams_get stops paging members here and says so. */
const MEMBER_READ_CAP = 500;

export interface TeamsOpts {
  readOnly: boolean;
}

interface TeamsContext {
  http: AtlassianHttp;
  cloudId: string;
  orgId: string;
  /** /public/teams/v1/org/{orgId}/teams */
  base: string;
}

let cachedCtx: Promise<TeamsContext> | null = null;
let cachedTeamField: Promise<string> | null = null;

async function graphql<T>(http: AtlassianHttp, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await http.post<{ data?: T; errors?: Array<{ message?: string }> }>("/graphql", { query, variables });
  // The gateway answers 200 with `errors` and no usable `data` on failure.
  if (!res || typeof res !== "object" || res.data == null) {
    const msg = Array.isArray(res?.errors) ? res.errors.map((e) => e.message).join("; ") : "empty response";
    throw new Error(`Atlassian GraphQL request failed: ${msg}`);
  }
  return res.data;
}

async function resolveContext(): Promise<TeamsContext> {
  const cfg = loadJiraConfig();
  if (!cfg) throw new Error("Jira not configured — the Teams tools use the Jira site and credentials.");
  const http = createAtlassianHttp({
    baseUrl: API_HOST,
    username: cfg.username,
    apiToken: cfg.apiToken,
    productLabel: "Teams",
  });

  let cloudId = cfg.cloudId;
  if (!cloudId) {
    const res = await fetch(`${cfg.siteUrl}/_edge/tenant_info`);
    const info: any = res.ok ? await res.json() : null;
    cloudId = typeof info?.cloudId === "string" ? info.cloudId : undefined;
    if (!cloudId) throw new Error(`Could not read the cloud id from ${cfg.siteUrl}/_edge/tenant_info.`);
  }

  let orgId = process.env.ATLASSIAN_ORG_ID || getStoredString(["atlassian", "org_id"]);
  if (!orgId) {
    const data = await graphql<{ tenantContexts?: Array<{ orgId?: string } | null> }>(
      http,
      "query AcendasTenantOrg($cloudIds: [ID!]!) { tenantContexts(cloudIds: $cloudIds) { orgId } }",
      { cloudIds: [cloudId] },
    );
    orgId = data.tenantContexts?.[0]?.orgId ?? undefined;
    if (!orgId) {
      throw new Error(
        "Could not find the Atlassian organization id for this site. Set ATLASSIAN_ORG_ID " +
          "(admin.atlassian.com → the id in the URL after /o/).",
      );
    }
  }
  return { http, cloudId, orgId, base: `/public/teams/v1/org/${orgId}/teams` };
}

function teamsContext(): Promise<TeamsContext> {
  if (!cachedCtx) {
    cachedCtx = resolveContext().catch((e) => {
      cachedCtx = null; // a failed lookup must not poison later calls
      throw e;
    });
  }
  return cachedCtx;
}

/**
 * Id of the Jira "Team" custom field on this site (customfield_NNNNN).
 * JIRA_TEAM_FIELD_ID overrides discovery.
 */
export function jiraTeamFieldId(): Promise<string> {
  if (!cachedTeamField) {
    cachedTeamField = (async () => {
      const override = process.env.JIRA_TEAM_FIELD_ID || getStoredString(["jira", "team_field_id"]);
      if (override) return override;
      const fields = await jiraClient().issueFields.getFields();
      const id = pickTeamField(fields);
      if (!id) {
        throw new Error(
          'This Jira site has no "Team" field. A Jira admin must enable it for the site and the project, ' +
            "or set JIRA_TEAM_FIELD_ID to the custom field id.",
        );
      }
      return id;
    })().catch((e) => {
      cachedTeamField = null;
      throw e;
    });
  }
  return cachedTeamField;
}

/** Test seam: forget the cached org / field lookups. */
export function _resetTeamsCache(): void {
  cachedCtx = null;
  cachedTeamField = null;
}

async function fetchMembers(ctx: TeamsContext, teamId: string): Promise<{ account_ids: string[]; truncated: boolean }> {
  const ids: string[] = [];
  let after: string | undefined;
  for (;;) {
    const page: any = await ctx.http.post(
      `${ctx.base}/${encodeURIComponent(teamId)}/members`,
      after ? { first: MEMBER_PAGE, after } : { first: MEMBER_PAGE },
      { siteId: ctx.cloudId },
    );
    for (const m of page?.results ?? []) if (m?.accountId) ids.push(String(m.accountId));
    const next = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : undefined;
    if (!next) return { account_ids: ids, truncated: false };
    if (ids.length >= MEMBER_READ_CAP) return { account_ids: ids, truncated: true };
    after = String(next);
  }
}

export function registerTeamTools(server: FastMCP, opts: TeamsOpts): void {
  // ---------- Read ----------

  server.addTool({
    name: "teams_search",
    description:
      "Find Atlassian teams by name (partial match). Use this to turn a team name into the team_id that " +
      'the other teams_* tools and the Jira Team field need. An empty query lists teams. JQL for a team: "Team[Team]" = <team_id>.',
    parameters: z.object({
      query: z.string().default("").describe("Part of the team name. Empty = all teams."),
      max_results: z.number().int().min(1).max(100).default(25),
      cursor: z.string().optional().describe("next_cursor from the previous page"),
    }),
    execute: async (args: { query: string; max_results: number; cursor?: string }) =>
      safeJira(async () => {
        const ctx = await teamsContext();
        const data = await graphql<any>(
          ctx.http,
          "query AcendasTeamSearch($org: ID!, $site: String!, $query: String, $first: Int, $after: String) { " +
            "team { teamSearchV2(organizationId: $org, siteId: $site, filter: { query: $query }, first: $first, after: $after) { " +
            "nodes { memberCount team { id displayName description state } } pageInfo { hasNextPage endCursor } } } }",
          {
            org: orgAri(ctx.orgId),
            site: ctx.cloudId,
            query: args.query ?? "",
            first: args.max_results ?? 25,
            after: args.cursor ?? null,
          },
        );
        const result = data?.team?.teamSearchV2;
        const teams = (result?.nodes ?? [])
          .filter((n: any) => n?.team)
          .map((n: any) => ({ ...shapeTeam(n.team), member_count: n.memberCount ?? null }));
        return {
          teams,
          next_cursor: result?.pageInfo?.hasNextPage ? (result.pageInfo.endCursor ?? null) : null,
        };
      }),
  });

  server.addTool({
    name: "teams_list",
    description:
      "List every Atlassian team in the organization, with team type (OPEN, MEMBER_INVITE, EXTERNAL, " +
      "ORG_ADMIN_MANAGED) and state. Page with cursor until next_cursor is null. To find a team by name use teams_search.",
    parameters: z.object({
      size: z.number().int().min(1).max(100).default(50),
      cursor: z.string().optional().describe("next_cursor from the previous page"),
    }),
    execute: async (args: { size: number; cursor?: string }) =>
      safeJira(async () => {
        const ctx = await teamsContext();
        const page: any = await ctx.http.get(ctx.base, {
          siteId: ctx.cloudId,
          size: args.size ?? 50,
          cursor: args.cursor,
        });
        return {
          teams: (page?.entities ?? []).map(shapeTeam),
          next_cursor: page?.cursor ?? null,
        };
      }),
  });

  server.addTool({
    name: "teams_get",
    description:
      "Get one Atlassian team: name, description, type, state, what you may change (your_permissions) and " +
      "its members as account ids (resolve names with jira_get_user_profile).",
    parameters: z.object({
      team_id: z.string(),
      include_members: z.boolean().default(true),
    }),
    execute: async (args: { team_id: string; include_members: boolean }) =>
      safeJira(async () => {
        const ctx = await teamsContext();
        const id = bareTeamId(args.team_id);
        const team: any = await ctx.http.get(`${ctx.base}/${encodeURIComponent(id)}`, { siteId: ctx.cloudId });
        const out: Record<string, unknown> = shapeTeam(team);
        if (args.include_members !== false) {
          const members = await fetchMembers(ctx, id);
          out.member_account_ids = members.account_ids;
          out.member_count = members.account_ids.length;
          if (members.truncated) out.members_truncated = true;
        }
        return out;
      }),
  });

  // ---------- Write ----------

  server.addTool({
    name: "teams_create",
    description:
      "Create an Atlassian team. You become its first member; add others with teams_add_members. " +
      "OPEN = anyone can join; MEMBER_INVITE = members invite; ORG_ADMIN_MANAGED = only org admins change it (needs org admin).",
    parameters: z.object({
      display_name: z.string().min(1).max(250),
      description: z.string().max(360).default(""),
      team_type: z.enum(["OPEN", "MEMBER_INVITE", "ORG_ADMIN_MANAGED"]).default("OPEN"),
    }),
    execute: async (args: { display_name: string; description: string; team_type: string }) =>
      safeJira(async () => {
        ensureWritable(opts.readOnly);
        const ctx = await teamsContext();
        const team: any = await ctx.http.post(ctx.base, {
          displayName: args.display_name,
          description: args.description ?? "",
          teamType: args.team_type ?? "OPEN",
          siteId: ctx.cloudId,
        });
        return {
          created: true,
          ...shapeTeam(team),
          member_account_ids: (team?.members ?? []).map((m: any) => m.accountId),
        };
      }),
  });

  server.addTool({
    name: "teams_update",
    description: "Rename an Atlassian team or change its description. Only the fields you pass change.",
    parameters: z.object({
      team_id: z.string(),
      display_name: z.string().min(1).max(250).optional(),
      description: z.string().max(360).optional(),
    }),
    execute: async (args: { team_id: string; display_name?: string; description?: string }) =>
      safeJira(async () => {
        ensureWritable(opts.readOnly);
        const body: Record<string, string> = {};
        if (args.display_name !== undefined) body.displayName = args.display_name;
        if (args.description !== undefined) body.description = args.description;
        if (Object.keys(body).length === 0) throw new Error("Pass display_name and/or description.");
        const ctx = await teamsContext();
        const team: any = await ctx.http.request("PATCH", `${ctx.base}/${encodeURIComponent(bareTeamId(args.team_id))}`, { body });
        return { updated: true, ...shapeTeam(team) };
      }),
  });

  server.addTool({
    name: "teams_delete",
    description:
      "Delete an Atlassian team. To retire a team without deleting it, use teams_archive instead.",
    parameters: z.object({ team_id: z.string() }),
    execute: async (args: { team_id: string }) =>
      safeJira(async () => {
        ensureWritable(opts.readOnly);
        const ctx = await teamsContext();
        const id = bareTeamId(args.team_id);
        await ctx.http.delete(`${ctx.base}/${encodeURIComponent(id)}`);
        return { deleted: true, team_id: id };
      }),
  });

  server.addTool({
    name: "teams_archive",
    description:
      "Archive Atlassian teams (archived: true) or bring archived ones back (archived: false). Up to 100 per call. " +
      "Returns changed and failed per team — a team is only changed if it is in changed.",
    parameters: z.object({
      team_ids: z.array(z.string()).min(1).max(TEAM_BULK_MAX),
      archived: z.boolean().default(true),
    }),
    execute: async (args: { team_ids: string[]; archived: boolean }) =>
      safeJira(async () => {
        ensureWritable(opts.readOnly);
        const ctx = await teamsContext();
        const res: any = await ctx.http.post(`${ctx.base}/${args.archived === false ? "unarchive" : "archive"}`, {
          teamIds: args.team_ids.map(bareTeamId),
        });
        const failed = Array.isArray(res?.errors) ? res.errors : [];
        return {
          ok: failed.length === 0,
          archived: args.archived !== false,
          changed: res?.successfulTeamIds ?? [],
          failed: failed.map((e: any) => ({ team_id: e.teamId, code: e.code, message: e.message })),
        };
      }),
  });

  const memberParams = z.object({
    team_id: z.string(),
    account_ids: z
      .array(z.string())
      .min(1)
      .describe("Atlassian account ids (max 50 per call). Find one with jira_get_user_profile."),
  });

  // Two literal registrations: tests/eval-run.py cross-checks skill tool names
  // against `name: "..."` in the source.
  const memberDescription = (verb: string) =>
    verb +
    " an Atlassian team, by account id (max 50 per call). The API answers success even when some members " +
    "fail, so read the result: done lists who was changed, failed lists who was not and why. " +
    "Teams synced from a group (EXTERNAL) cannot be changed here.";
  const changeMembers = (op: "add" | "remove") => async (args: { team_id: string; account_ids: string[] }) =>
    safeJira(async () => {
      ensureWritable(opts.readOnly);
      const ids = assertAccountIds(args.account_ids);
      const ctx = await teamsContext();
      const id = bareTeamId(args.team_id);
      const res = await ctx.http.post(`${ctx.base}/${encodeURIComponent(id)}/members/${op}`, {
        members: ids.map((accountId) => ({ accountId })),
      });
      return { team_id: id, action: op, ...summarizeMembership(ids, res) };
    });

  server.addTool({
    name: "teams_add_members",
    description: memberDescription("Add people to"),
    parameters: memberParams,
    execute: changeMembers("add"),
  });

  server.addTool({
    name: "teams_remove_members",
    description: memberDescription("Remove people from"),
    parameters: memberParams,
    execute: changeMembers("remove"),
  });
}
