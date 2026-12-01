// Unit tests for the Atlassian Teams tools and the Jira Team field. Pins the
// exact request each tool puts on the wire.
//
// Why this exists: the suite had no team support at all, and every trap on the
// way fails quietly or with an unhelpful 400 — list/create without siteId is
// rejected, the Team field wants a bare id string (an object or an ARI is
// refused), its custom field id differs per site, and member add/remove answer
// 200 while listing the members that failed.
//
// Teams calls go through fetch (stubbed here); Jira calls go through jira.js
// (`client.sendRequest` patched, as in _backlog.test.ts).
//
// Runner: `npx tsx src/jira/_teams.test.ts`, or via tests/eval-run.py →
// check_jira_teams_tests. Prints "N passed, M failed".

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

process.env.JIRA_URL = "https://po.atlassian.test";
process.env.JIRA_USERNAME = "po@test";
process.env.JIRA_API_TOKEN = "token";
process.env.JIRA_CLOUD_ID = "cloud-1";
delete process.env.ATLASSIAN_ORG_ID;
delete process.env.JIRA_TEAM_FIELD_ID;

import { jiraClient } from "../common/jiraClient.js";
import { registerIssueTools } from "./issues.js";
import { registerTeamTools, _resetTeamsCache } from "./teams.js";
import { assertAccountIds, bareTeamId, pickTeamField, summarizeMembership } from "./_teams.js";

type Call = { method: string; url: string; path: string; query: Record<string, string>; body: any };
const calls: Call[] = [];
let respond: (c: Call) => { status?: number; body?: unknown } | unknown = () => ({});

const ORG_REPLY = { data: { tenantContexts: [{ orgId: "org-9" }] } };
const isOrgLookup = (c: Call) => c.path === "/graphql" && String(c.body?.query).includes("tenantContexts");

globalThis.fetch = (async (url: any, init: any = {}) => {
  const u = new URL(String(url));
  const c: Call = {
    method: String(init.method ?? "GET").toUpperCase(),
    url: String(url),
    path: u.pathname,
    query: Object.fromEntries(u.searchParams),
    body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
  };
  calls.push(c);
  const r: any = isOrgLookup(c) ? ORG_REPLY : respond(c);
  const status = r && typeof r === "object" && "status" in r ? r.status : 200;
  const body = r && typeof r === "object" && "status" in r ? r.body : r;
  return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status });
}) as any;

const FIELDS = [
  { id: "summary", name: "Summary", schema: { type: "string", system: "summary" } },
  { id: "customfield_10050", name: "Team", schema: { type: "team", custom: "com.atlassian.jira.plugin.system.customfieldtypes:atlassian-team" } },
];
const jiraCalls: Array<{ method: string; url: string; data: any }> = [];
(jiraClient() as any).sendRequest = async (config: any) => {
  const c = { method: String(config.method ?? "GET").toUpperCase(), url: config.url, data: config.data };
  jiraCalls.push(c);
  return c.url === "/rest/api/3/field" ? FIELDS : {};
};

const tools = new Map<string, (args: any) => Promise<string>>();
const fakeServer: any = {
  addTool: ({ name, execute }: { name: string; execute: (args: any) => Promise<string> }) => tools.set(name, execute),
};
registerIssueTools(fakeServer, { readOnly: false });
registerTeamTools(fakeServer, { readOnly: false });
const roTools = new Map<string, (args: any) => Promise<string>>();
registerTeamTools({ addTool: ({ name, execute }: any) => roTools.set(name, execute) } as any, { readOnly: true });

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  assert(JSON.stringify(a) === JSON.stringify(b), `${msg} — got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
}

/** Run a tool; return its output and the requests it made (org lookup excluded). */
async function run(name: string, args: any, reply: (c: Call) => unknown = () => ({})) {
  const execute = tools.get(name);
  assert(execute, `tool not registered: ${name}`);
  calls.length = 0;
  jiraCalls.length = 0;
  respond = reply;
  const out = JSON.parse(await execute!(args));
  return { out, calls: calls.filter((c) => !isOrgLookup(c)), all: [...calls], jira: [...jiraCalls] };
}

const BASE = "/public/teams/v1/org/org-9/teams";
const UUID = "36885b3c-1bf0-4f85-a357-c5b858c31de4";

type Test = { name: string; fn: () => Promise<void> | void };
const tests: Test[] = [
  // ─── Pure helpers ───
  { name: "bareTeamId: strips the ARI prefix GraphQL returns", fn: () => {
    eq(bareTeamId(`ari:cloud:identity::team/${UUID}`), UUID, "ARI");
    eq(bareTeamId(` ${UUID} `), UUID, "bare id, trimmed");
  } },
  { name: "pickTeamField: finds the field by type or either custom key", fn: () => {
    eq(pickTeamField(FIELDS), "customfield_10050", "live key + type");
    eq(pickTeamField([{ id: "customfield_10001", name: "Team", schema: { type: "any", custom: "com.atlassian.teams:rm-teams-custom-field-team" } }]), "customfield_10001", "documented key");
    eq(pickTeamField([{ id: "customfield_1", name: "Squad", schema: { type: "team" } }, { id: "customfield_2", name: "Team", schema: { type: "team" } }]), "customfield_2", "the one named Team wins");
    eq(pickTeamField([{ id: "customfield_3", name: "Team", schema: { type: "string" } }]), undefined, "a text field called Team is not it");
  } },
  { name: "summarizeMembership: a 200 with errors is a partial failure", fn: () => {
    const r = summarizeMembership(["a", "b"], { members: [{ accountId: "a" }], errors: [{ accountId: "b", code: "NOT_FOUND", message: "no such user" }] });
    eq(r.ok, false, "not ok"); eq(r.done, ["a"], "done"); eq(r.failed, [{ account_id: "b", code: "NOT_FOUND", message: "no such user" }], "failed");
    eq(summarizeMembership(["a"], { errors: [] }).ok, true, "no errors → ok");
  } },
  { name: "assertAccountIds: 1–50 distinct ids", fn: () => {
    eq(assertAccountIds(["a", "a", " b "]), ["a", "b"], "deduped and trimmed");
    let threw = 0;
    for (const bad of [[], Array.from({ length: 51 }, (_, i) => `u${i}`)]) {
      try { assertAccountIds(bad); } catch { threw++; }
    }
    eq(threw, 2, "empty and >50 refused");
  } },

  // ─── Org lookup ───
  { name: "org id: looked up once from the cloud id, then cached", fn: async () => {
    _resetTeamsCache();
    const first = await run("teams_list", {}, () => ({ entities: [] }));
    const lookups = first.all.filter(isOrgLookup);
    eq(lookups.length, 1, "one lookup");
    eq(lookups[0].url, "https://api.atlassian.com/graphql", "graphql on the gateway");
    eq(lookups[0].body.variables, { cloudIds: ["cloud-1"] }, "by cloud id");
    const second = await run("teams_list", {}, () => ({ entities: [] }));
    eq(second.all.filter(isOrgLookup).length, 0, "cached");
  } },

  // ─── Read ───
  { name: "teams_list: siteId is always sent (the API rejects a list without it)", fn: async () => {
    const { out, calls } = await run("teams_list", { size: 20, cursor: "c1" }, () => ({
      entities: [{ teamId: UUID, displayName: "Payments", description: "", state: "ACTIVE", teamType: "MEMBER_INVITE" }],
      cursor: "c2",
    }));
    eq(calls.length, 1, "one request");
    eq([calls[0].method, calls[0].path], ["GET", BASE], "endpoint");
    eq(calls[0].query, { siteId: "cloud-1", size: "20", cursor: "c1" }, "query");
    eq(out.teams[0], { team_id: UUID, display_name: "Payments", description: "", state: "ACTIVE", team_type: "MEMBER_INVITE" }, "shape");
    eq(out.next_cursor, "c2", "cursor");
  } },
  { name: "teams_search: name search via GraphQL, ids come back bare", fn: async () => {
    const { out, calls } = await run("teams_search", { query: "pay", max_results: 5 }, () => ({
      data: { team: { teamSearchV2: {
        nodes: [{ memberCount: 4, team: { id: `ari:cloud:identity::team/${UUID}`, displayName: "Payments", description: "d", state: "ACTIVE" } }],
        pageInfo: { hasNextPage: false, endCursor: "x" },
      } } },
    }));
    eq(calls[0].path, "/graphql", "graphql");
    eq(calls[0].body.variables, { org: "ari:cloud:platform::org/org-9", site: "cloud-1", query: "pay", first: 5, after: null }, "variables");
    assert(/^query \w+\(/.test(calls[0].body.query), "operation is named (unnamed ones are being banned)");
    eq(out.teams, [{ team_id: UUID, display_name: "Payments", description: "d", state: "ACTIVE", member_count: 4 }], "teams");
    eq(out.next_cursor, null, "no next page");
  } },
  { name: "teams_search: a GraphQL error is an error, not an empty list", fn: async () => {
    const { out } = await run("teams_search", { query: "x" }, () => ({ errors: [{ message: "boom" }] }));
    eq(out.error, true, "error surfaced");
    assert(String(out.message).includes("boom"), "message carried");
  } },
  { name: "teams_get: pages members until hasNextPage is false", fn: async () => {
    const { out, calls } = await run("teams_get", { team_id: `ari:cloud:identity::team/${UUID}` }, (c) => {
      if (c.method === "GET") return { teamId: UUID, displayName: "Payments", description: "", state: "ACTIVE", teamType: "OPEN", userPermissions: { ADD_MEMBERS: true } };
      return c.body.after
        ? { results: [{ accountId: "u3" }], pageInfo: { hasNextPage: false, endCursor: null } }
        : { results: [{ accountId: "u1" }, { accountId: "u2" }], pageInfo: { hasNextPage: true, endCursor: "m2" } };
    });
    eq([calls[0].method, calls[0].path, calls[0].query.siteId], ["GET", `${BASE}/${UUID}`, "cloud-1"], "team read, bare id");
    eq([calls[1].method, calls[1].path], ["POST", `${BASE}/${UUID}/members`], "members are read with POST");
    eq(calls[1].body, { first: 50 }, "first page");
    eq(calls[2].body, { first: 50, after: "m2" }, "second page");
    eq(out.member_account_ids, ["u1", "u2", "u3"], "all members");
    eq(out.your_permissions, { ADD_MEMBERS: true }, "permissions");
  } },

  // ─── Write ───
  { name: "teams_create: POST with siteId in the body", fn: async () => {
    const { out, calls } = await run("teams_create", { display_name: "Payments", description: "Card flows", team_type: "MEMBER_INVITE" }, () => ({
      teamId: UUID, displayName: "Payments", description: "Card flows", state: "ACTIVE", teamType: "MEMBER_INVITE", members: [{ accountId: "me" }],
    }));
    eq([calls[0].method, calls[0].path], ["POST", BASE], "endpoint");
    eq(calls[0].body, { displayName: "Payments", description: "Card flows", teamType: "MEMBER_INVITE", siteId: "cloud-1" }, "body");
    eq([out.created, out.team_id, out.member_account_ids], [true, UUID, ["me"]], "result");
  } },
  { name: "teams_update: PATCH carries only what was passed", fn: async () => {
    const { calls } = await run("teams_update", { team_id: UUID, display_name: "Payments 2" }, () => ({ teamId: UUID, displayName: "Payments 2" }));
    eq([calls[0].method, calls[0].path], ["PATCH", `${BASE}/${UUID}`], "endpoint");
    eq(calls[0].body, { displayName: "Payments 2" }, "body");
    const none = await run("teams_update", { team_id: UUID });
    eq(none.out.error, true, "nothing to change is refused"); eq(none.calls.length, 0, "no request");
  } },
  { name: "teams_delete: DELETE, 204 reported as deleted", fn: async () => {
    const { out, calls } = await run("teams_delete", { team_id: UUID }, () => ({ status: 204 }));
    eq([calls[0].method, calls[0].path], ["DELETE", `${BASE}/${UUID}`], "endpoint");
    eq(out, { deleted: true, team_id: UUID }, "result");
  } },
  { name: "teams_archive: archive / unarchive, per-team failures reported", fn: async () => {
    const a = await run("teams_archive", { team_ids: [UUID, "t2"] }, () => ({ successfulTeamIds: [UUID], errors: [{ teamId: "t2", code: "FORBIDDEN", message: "no" }] }));
    eq([a.calls[0].path, a.calls[0].body], [`${BASE}/archive`, { teamIds: [UUID, "t2"] }], "archive request");
    eq([a.out.ok, a.out.changed, a.out.failed], [false, [UUID], [{ team_id: "t2", code: "FORBIDDEN", message: "no" }]], "partial failure");
    const u = await run("teams_archive", { team_ids: [UUID], archived: false }, () => ({ successfulTeamIds: [UUID], errors: [] }));
    eq(u.calls[0].path, `${BASE}/unarchive`, "unarchive endpoint");
  } },
  { name: "teams_add_members: members wrapped as {accountId}; partial failure is not success", fn: async () => {
    const { out, calls } = await run("teams_add_members", { team_id: UUID, account_ids: ["u1", "u2"] }, () => ({
      members: [{ accountId: "u1" }], errors: [{ accountId: "u2", code: "X", message: "nope" }],
    }));
    eq([calls[0].method, calls[0].path], ["POST", `${BASE}/${UUID}/members/add`], "endpoint");
    eq(calls[0].body, { members: [{ accountId: "u1" }, { accountId: "u2" }] }, "body");
    eq([out.ok, out.done], [false, ["u1"]], "u2 is reported as failed");
    eq(out.failed[0].account_id, "u2", "who failed");
  } },
  { name: "teams_remove_members: /members/remove; more than 50 refused before any call", fn: async () => {
    const { out, calls } = await run("teams_remove_members", { team_id: UUID, account_ids: ["u1"] }, () => ({ errors: [] }));
    eq(calls[0].path, `${BASE}/${UUID}/members/remove`, "endpoint");
    eq([out.ok, out.done], [true, ["u1"]], "result");
    const big = await run("teams_remove_members", { team_id: UUID, account_ids: Array.from({ length: 51 }, (_, i) => `u${i}`) });
    eq(big.out.error, true, "refused"); eq(big.calls.length, 0, "no request");
  } },
  { name: "read-only mode: writes refused before any request", fn: async () => {
    for (const [name, args] of [
      ["teams_create", { display_name: "x" }], ["teams_update", { team_id: UUID, description: "x" }], ["teams_delete", { team_id: UUID }],
      ["teams_archive", { team_ids: [UUID] }], ["teams_add_members", { team_id: UUID, account_ids: ["u"] }], ["teams_remove_members", { team_id: UUID, account_ids: ["u"] }],
    ] as const) {
      calls.length = 0;
      const out = JSON.parse(await roTools.get(name)!(args));
      assert(out.error === true && /READ_ONLY/.test(out.message), `${name} blocked`);
      eq(calls.length, 0, `${name} made no request`);
    }
  } },

  // ─── Team on an issue ───
  { name: "jira_update_issue: team_id goes to the site's Team field as a bare string", fn: async () => {
    _resetTeamsCache();
    const { jira } = await run("jira_update_issue", { issue_key: "ABC-1", team_id: `ari:cloud:identity::team/${UUID}` });
    eq(jira.map((c) => c.url), ["/rest/api/3/field", "/rest/api/3/issue/ABC-1"], "field lookup, then the edit");
    eq(jira[1].data.fields, { customfield_10050: UUID }, "plain id string, not an object or an ARI");
    const again = await run("jira_update_issue", { issue_key: "ABC-2", team_id: UUID });
    eq(again.jira.length, 1, "field id cached");
  } },
  { name: "jira_update_issue: clear_team sends null; both together refused", fn: async () => {
    const { jira } = await run("jira_update_issue", { issue_key: "ABC-1", clear_team: true });
    eq(jira[0].data.fields, { customfield_10050: null }, "cleared");
    const both = await run("jira_update_issue", { issue_key: "ABC-1", team_id: UUID, clear_team: true });
    eq(both.out.error, true, "refused"); eq(both.jira.length, 0, "no edit");
  } },
  { name: "jira_update_issue: no team args → no field lookup", fn: async () => {
    _resetTeamsCache();
    const { jira } = await run("jira_update_issue", { issue_key: "ABC-1", summary: "s" });
    eq(jira.map((c) => c.url), ["/rest/api/3/issue/ABC-1"], "edit only");
  } },
  { name: "jira_create_issue / batch: team_id set on create", fn: async () => {
    _resetTeamsCache();
    const one = await run("jira_create_issue", { project_key: "ABC", summary: "s", issue_type: "Story", team_id: UUID });
    eq(one.jira.at(-1)!.data.fields.customfield_10050, UUID, "create");
    const many = await run("jira_batch_create_issues", { issues: [
      { project_key: "ABC", summary: "a", issue_type: "Story", team_id: UUID },
      { project_key: "ABC", summary: "b", issue_type: "Story" },
    ] });
    const updates = many.jira.at(-1)!.data.issueUpdates;
    eq(updates[0].fields.customfield_10050, UUID, "first has the team");
    assert(!("customfield_10050" in updates[1].fields), "second is left alone");
  } },
  { name: "no Team field on the site → a clear error, no edit", fn: async () => {
    _resetTeamsCache();
    const saved = FIELDS.pop()!;
    try {
      const { out, jira } = await run("jira_update_issue", { issue_key: "ABC-1", team_id: UUID });
      eq(out.error, true, "error");
      assert(/Team" field/.test(out.message), "says what is missing");
      eq(jira.map((c) => c.url), ["/rest/api/3/field"], "no edit sent");
    } finally {
      FIELDS.push(saved);
      _resetTeamsCache();
    }
  } },
];

async function main() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
    } catch (e: any) {
      failed++;
      console.error(`FAIL ${t.name}: ${e?.message ?? e}`);
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) void main();
