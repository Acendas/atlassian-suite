// Unit tests for moving tickets between projects and issue types. Pins the
// exact request jira_move_issues puts on the wire and how a task's result is
// read.
//
// Why this exists: the suite could not move a ticket to another project or
// change its type at all, and the one route Jira has for it fails quietly in
// several ways — the destination is a comma-joined key that wants an issue
// type id (ids differ per project), all four infer flags are mandatory, the
// call answers 201 with only a task id, a task that ends COMPLETE can still
// list issues that did not move, and results name numeric ids, not keys.
//
// The shapes come from Jira's published OpenAPI file; they have not been run
// against a live site yet.
//
// Runner: `npx tsx src/jira/_move.test.ts`, or via tests/eval-run.py →
// check_jira_move_tests. Prints "N passed, M failed".

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

process.env.JIRA_URL = "https://po.atlassian.test";
process.env.JIRA_USERNAME = "po@test";
process.env.JIRA_API_TOKEN = "token";

import { jiraClient } from "../common/jiraClient.js";
import { registerMoveTools, _setMovePollMs } from "./move.js";
import { buildMovePayload, planMove, pickTargetType, summarizeMove, type SourceIssue, type TargetType } from "./_move.js";

_setMovePollMs(0);

type Call = { method: string; url: string; data: any; params: any };
const calls: Call[] = [];
let respond: (c: Call) => unknown = () => ({});
(jiraClient() as any).sendRequest = async (config: any) => {
  const c: Call = { method: String(config.method ?? "GET").toUpperCase(), url: config.url, data: config.data, params: config.params };
  calls.push(c);
  const r = respond(c);
  if (r instanceof Error) throw r;
  return r;
};

const tools = new Map<string, (args: any) => Promise<string>>();
const schemas = new Map<string, any>();
registerMoveTools({ addTool: ({ name, execute, parameters }: any) => { tools.set(name, execute); schemas.set(name, parameters); } } as any, { readOnly: false });
const roTools = new Map<string, (args: any) => Promise<string>>();
registerMoveTools({ addTool: ({ name, execute }: any) => roTools.set(name, execute) } as any, { readOnly: true });

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  assert(JSON.stringify(a) === JSON.stringify(b), `${msg} — got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
}
function throws(fn: () => void, pattern: RegExp, msg: string) {
  try {
    fn();
  } catch (e: any) {
    assert(pattern.test(String(e?.message)), `${msg} — wrong error: ${e?.message}`);
    return;
  }
  throw new Error(`${msg} — expected a throw`);
}

const TYPES: TargetType[] = [
  { id: "10001", name: "Story", subtask: false },
  { id: "10002", name: "Bug", subtask: false },
  { id: "10003", name: "Sub-task", subtask: true },
];
const src = (key: string, type = "Story", extra: Partial<SourceIssue> = {}): SourceIssue => ({
  id: key.replace(/\D/g, "") + "00", key, project: key.split("-")[0], type, subtask: false, ...extra,
});

/** What Jira search answers for a source issue. */
const hit = (s: SourceIssue) => ({
  id: s.id, key: s.key,
  fields: { project: { key: s.project }, issuetype: { name: s.type, subtask: s.subtask }, ...(s.parent ? { parent: { key: s.parent } } : {}) },
});
const MOVE = "/rest/api/3/bulk/issues/move";
const FETCH = "/rest/api/3/issue/bulkfetch";

/** A fake site: the given issues, project XYZ with TYPES, a move that returns task 77 and the given progress replies. */
function site(sources: SourceIssue[], progress: unknown[], newKeys: Record<string, string> = {}) {
  let n = 0;
  return (c: Call) => {
    if (c.url === FETCH) {
      const asked: string[] = c.data.issueIdsOrKeys.map((k: string) => k.toUpperCase());
      const before = sources.filter((s) => asked.includes(s.key.toUpperCase())).map(hit);
      const after = Object.entries(newKeys).filter(([id]) => asked.includes(id)).map(([id, key]) => ({ id, key }));
      return { issues: [...before, ...after] };
    }
    if (c.url.includes("/search")) throw new Error("JQL search is eventually consistent; keys must be read by bulk fetch");
    if (c.url === "/rest/api/3/project/XYZ") return { key: "XYZ", issueTypes: TYPES };
    if (c.url === MOVE) return { taskId: "77" };
    if (c.url === "/rest/api/3/bulk/queue/77") return progress[Math.min(n++, progress.length - 1)];
    return {};
  };
}

async function run(name: string, args: any, reply: (c: Call) => unknown = () => ({})) {
  const execute = tools.get(name);
  assert(execute, `tool not registered: ${name}`);
  calls.length = 0;
  respond = reply;
  const parsed = schemas.get(name).parse(args);
  const out = JSON.parse(await execute!(parsed));
  return { out, calls: [...calls] };
}

type Test = { name: string; fn: () => Promise<void> | void };
const tests: Test[] = [
  // ─── Pure helpers ───
  { name: "pickTargetType: by name (any case) or id; unknown lists what the project has", fn: () => {
    eq(pickTargetType(TYPES, "bug", "XYZ").id, "10002", "name");
    eq(pickTargetType(TYPES, "10001", "XYZ").name, "Story", "id");
    throws(() => pickTargetType(TYPES, "Epic", "XYZ"), /no issue type "Epic".*Story, Bug, Sub-task/, "unknown type");
  } },
  { name: "planMove: one target type → one mapping keyed project,typeId", fn: () => {
    const p = planMove([src("ABC-1"), src("ABC-2", "Task")], TYPES, { targetProject: "XYZ", targetType: "Bug" });
    eq(p.groups.map((g) => [g.key, g.issues]), [["XYZ,10002", ["ABC-1", "ABC-2"]]], "single mapping");
  } },
  { name: "planMove: no target type → each issue keeps its type, one mapping per type", fn: () => {
    const p = planMove([src("ABC-1"), src("ABC-2", "Bug"), src("ABC-3")], TYPES, { targetProject: "XYZ" });
    eq(p.groups.map((g) => [g.key, g.issues]), [["XYZ,10001", ["ABC-1", "ABC-3"]], ["XYZ,10002", ["ABC-2"]]], "grouped by type");
    throws(() => planMove([src("ABC-1", "Epic")], TYPES, { targetProject: "XYZ" }), /no issue type "Epic"/, "type missing in destination");
  } },
  { name: "planMove: parent is the third part of the key", fn: () => {
    const p = planMove([src("ABC-1")], TYPES, { targetProject: "XYZ", targetType: "Sub-task", targetParent: "XYZ-9" });
    eq(p.groups[0].key, "XYZ,10003,XYZ-9", "project,type,parent");
    const epicChild = planMove([src("ABC-1")], TYPES, { targetProject: "XYZ", targetParent: "XYZ-5" });
    eq(epicChild.groups[0].key, "XYZ,10001,XYZ-5", "a standard issue may take a parent (an epic)");
  } },
  { name: "planMove: a subtask type without a parent is refused", fn: () => {
    throws(() => planMove([src("ABC-1")], TYPES, { targetProject: "XYZ", targetType: "Sub-task" }), /needs a parent/, "explicit subtask type");
    throws(() => planMove([src("ABC-2", "Sub-task", { subtask: true, parent: "ABC-1" })], TYPES, { targetProject: "XYZ" }), /needs a parent/, "orphaned subtask");
  } },
  { name: "planMove: a subtask moved with its parent gets no mapping of its own", fn: () => {
    const p = planMove([src("ABC-1"), src("ABC-2", "Sub-task", { subtask: true, parent: "ABC-1" })], TYPES, { targetProject: "XYZ" });
    eq(p.groups.map((g) => g.issues), [["ABC-1"]], "only the parent is mapped");
    eq(p.ridesAlong, ["ABC-2"], "the subtask rides along");
    const both = [src("ABC-1"), src("ABC-2", "Sub-task", { subtask: true, parent: "ABC-1" })];
    throws(() => planMove(both, TYPES, { targetProject: "XYZ", targetType: "Bug" }), /goes with its parent/, "no second mapping when a type is given");
    throws(() => planMove(both, TYPES, { targetProject: "XYZ", targetParent: "XYZ-9" }), /goes with its parent/, "nor when a parent is given");
  } },
  { name: "planMove: already in place is left out; bad requests refused", fn: () => {
    const p = planMove([src("XYZ-1"), src("ABC-1")], TYPES, { targetProject: "xyz", targetType: "story" });
    eq([p.alreadyThere, p.groups[0].issues], [["XYZ-1"], ["ABC-1"]], "no-op dropped");
    throws(() => planMove([src("ABC-1")], TYPES, { targetProject: "XYZ", targetParent: "abc-1" }), /both the new parent/, "parent is in the list");
    throws(() => planMove([src("ABC-1")], TYPES, { targetProject: "XYZ,10001" }), /comma/, "comma would forge the key");
    throws(() => planMove(Array.from({ length: 1001 }, (_, i) => src(`ABC-${i + 1}`)), TYPES, { targetProject: "XYZ" }), /at most 1000/, "over the cap");
  } },
  { name: "buildMovePayload: all four infer flags, issueIdsOrKeys, notification", fn: () => {
    const body = buildMovePayload([{ key: "XYZ,10001", type: TYPES[0], issues: ["ABC-1"] }], false);
    eq(body, { sendBulkNotification: false, targetToSourcesMapping: { "XYZ,10001": {
      inferClassificationDefaults: true, inferFieldDefaults: true, inferStatusDefaults: true, inferSubtaskTypeDefault: true, issueIdsOrKeys: ["ABC-1"],
    } } }, "body");
  } },
  { name: "summarizeMove: COMPLETE with a failed issue is not success", fn: () => {
    const r = summarizeMove({ taskId: "77", status: "COMPLETE", totalIssueCount: 2, processedAccessibleIssues: [100], failedAccessibleIssues: { "200": ["No permission"] }, invalidOrInaccessibleIssueCount: 0, progressPercent: 100 },
      (id) => ({ "200": "ABC-2" } as Record<string, string>)[id]);
    eq([r.ok, r.finished, r.state], [false, true, "partly_moved"], "partial");
    eq(r.failed, [{ issue: "ABC-2", issue_id: "200", reasons: ["No permission"] }], "failure names the old key");
    eq(r.moved_ids, ["100"], "ids as strings");
  } },
  { name: "summarizeMove: inaccessible issues, dead tasks and running tasks are never ok", fn: () => {
    eq(summarizeMove({ status: "COMPLETE", processedAccessibleIssues: [1], invalidOrInaccessibleIssueCount: 1 }).ok, false, "inaccessible count");
    for (const s of ["FAILED", "CANCELLED", "DEAD"]) eq([summarizeMove({ status: s }).state, summarizeMove({ status: s }).finished], ["failed", true], s);
    for (const s of ["ENQUEUED", "RUNNING", "CANCEL_REQUESTED"]) eq([summarizeMove({ status: s }).state, summarizeMove({ status: s }).ok], ["pending", false], s);
    eq([summarizeMove({}).state, summarizeMove(null).finished], ["pending", false], "an unreadable answer is not a result");
    eq(summarizeMove({ status: "COMPLETE", processedAccessibleIssues: [1, 2], totalIssueCount: 2 }).state, "moved", "clean");
  } },
  { name: "summarizeMove: COMPLETE that names none of the issues sent is not success", fn: () => {
    const key = (id: string) => ({ "1": "ABC-1", "2": "ABC-2" } as Record<string, string>)[id];
    const none = summarizeMove({ status: "COMPLETE", processedAccessibleIssues: [], invalidOrInaccessibleIssueCount: 0 }, key, ["1", "2"]);
    eq([none.ok, none.state, none.unaccounted], [false, "failed", ["ABC-1", "ABC-2"]], "nothing reported");
    const one = summarizeMove({ status: "COMPLETE", processedAccessibleIssues: [1] }, key, ["1", "2"]);
    eq([one.ok, one.state, one.unaccounted], [false, "partly_moved", ["ABC-2"]], "one missing");
    eq(summarizeMove({ status: "RUNNING", processedAccessibleIssues: [1] }, key, ["1", "2"]).unaccounted, [], "not judged while running");
    eq(summarizeMove({ status: "COMPLETE", processedAccessibleIssues: [1], failedAccessibleIssues: { "2": ["x"] } }, key, ["1", "2"]).unaccounted, [], "failed is accounted for");
  } },

  // ─── On the wire ───
  { name: "jira_move_issues: resolves the type id, posts the mapping, reports new keys", fn: async () => {
    const a = src("ABC-1"), b = src("ABC-2", "Bug");
    const { out, calls } = await run("jira_move_issues", { issue_keys: ["abc-1", "ABC-2", "ABC-1"], target_project: "XYZ", target_issue_type: "Bug" },
      site([a, b], [{ taskId: "77", status: "RUNNING", progressPercent: 50 }, { taskId: "77", status: "COMPLETE", totalIssueCount: 2, processedAccessibleIssues: [100, 200], invalidOrInaccessibleIssueCount: 0, progressPercent: 100 }], { "100": "XYZ-41", "200": "XYZ-42" }));
    const post = calls.find((c) => c.url === MOVE)!;
    eq(post.method, "POST", "method");
    eq(Object.keys(post.data.targetToSourcesMapping), ["XYZ,10002"], "issue type id, not its name");
    eq(post.data.targetToSourcesMapping["XYZ,10002"].issueIdsOrKeys, ["ABC-1", "ABC-2"], "duplicates sent once, under Jira's own spelling");
    eq(post.data.sendBulkNotification, true, "notification on by default");
    eq(calls.filter((c) => c.url === "/rest/api/3/bulk/queue/77").length, 2, "polled until finished");
    eq([out.ok, out.finished, out.state, out.task_id], [true, true, "moved", "77"], "outcome");
    eq(out.moved, [{ issue_id: "100", from: "ABC-1", key: "XYZ-41" }, { issue_id: "200", from: "ABC-2", key: "XYZ-42" }], "old key → new key");
    eq(out.notification_sent, true, "echoed");
    const fetches = calls.filter((c) => c.url === FETCH);
    eq(fetches.map((c) => c.data.issueIdsOrKeys), [["ABC-1", "ABC-2"], ["100", "200"]], "sources by key, new keys by id");
    assert(fetches.every((c) => Array.isArray(c.data.fields) && c.data.fields.length > 0), "fields are named");
  } },
  { name: "jira_move_issues: an unchanged key after a cross-project move is not reported as the new key", fn: async () => {
    const done = { taskId: "77", status: "COMPLETE", totalIssueCount: 1, processedAccessibleIssues: [100], invalidOrInaccessibleIssueCount: 0 };
    const { out } = await run("jira_move_issues", { issue_keys: ["ABC-1"], target_project: "XYZ" }, site([src("ABC-1")], [done], { "100": "ABC-1" }));
    eq(out.moved, [{ issue_id: "100", from: "ABC-1", key: null }], "key unknown, not the old one");
    assert(/old key/.test(out.keys_note), "says so");
    const sameProject = await run("jira_move_issues", { issue_keys: ["XYZ-1"], target_project: "XYZ", target_issue_type: "Bug" }, site([src("XYZ-1")], [done], { "100": "XYZ-1" }));
    eq(sameProject.out.moved[0].key, "XYZ-1", "a type change keeps its key");
  } },
  { name: "jira_move_issues: a finished task that names no issue is not ok", fn: async () => {
    const { out } = await run("jira_move_issues", { issue_keys: ["ABC-1"], target_project: "XYZ" },
      site([src("ABC-1")], [{ taskId: "77", status: "COMPLETE", totalIssueCount: 0, processedAccessibleIssues: [], invalidOrInaccessibleIssueCount: 0 }]));
    eq([out.ok, out.state, out.unaccounted], [false, "failed", ["ABC-1"]], "unaccounted");
  } },
  { name: "jira_move_issues: still running at the deadline is pending with a task id, not success", fn: async () => {
    const { out } = await run("jira_move_issues", { issue_keys: ["ABC-1"], target_project: "XYZ", wait_seconds: 0, send_notification: false },
      site([src("ABC-1")], [{ taskId: "77", status: "RUNNING", progressPercent: 10 }]));
    eq([out.ok, out.finished, out.state, out.task_id, out.notification_sent], [false, false, "pending", "77", false], "pending");
    assert(/jira_get_move_status/.test(out.next), "says how to get the result");
  } },
  { name: "jira_move_issues: a failed status read after submit is not reported as a failed move", fn: async () => {
    const base = site([src("ABC-1")], []);
    const { out } = await run("jira_move_issues", { issue_keys: ["ABC-1"], target_project: "XYZ", wait_seconds: 0 },
      (c) => (c.url === "/rest/api/3/bulk/queue/77" ? new Error("boom") : base(c)));
    eq([out.error, out.state, out.task_id], [undefined, "pending", "77"], "pending with the task id");
    assert(/submitted/.test(out.status_note), "says the move was submitted");
  } },
  { name: "jira_move_issues: unknown issue or nothing to do → no move request", fn: async () => {
    const missing = await run("jira_move_issues", { issue_keys: ["ABC-1", "ABC-404"], target_project: "XYZ" }, site([src("ABC-1")], []));
    eq(missing.out.error, true, "error"); assert(/ABC-404/.test(missing.out.message), "names the missing key");
    assert(!missing.calls.some((c) => c.url === MOVE), "nothing posted");
    const noop = await run("jira_move_issues", { issue_keys: ["XYZ-1"], target_project: "XYZ" }, site([src("XYZ-1")], []));
    eq(noop.out.error, true, "error"); assert(/Nothing to move/.test(noop.out.message), "says why");
    assert(!noop.calls.some((c) => c.url === MOVE), "nothing posted");
  } },
  { name: "jira_move_issues: Jira's 400 comes back with its body", fn: async () => {
    const base = site([src("ABC-1")], []);
    const err: any = new Error("Request failed with status code 400");
    err.response = { status: 400, data: { errors: [{ message: "Some of the issues in the issueIdsOrKeys are not valid" }] } };
    const { out } = await run("jira_move_issues", { issue_keys: ["ABC-1"], target_project: "XYZ" }, (c) => (c.url === MOVE ? err : base(c)));
    eq([out.error, out.status], [true, 400], "error");
    eq(out.body.errors[0].message, "Some of the issues in the issueIdsOrKeys are not valid", "Jira's reason");
  } },
  { name: "jira_get_move_status: reads the task, reports failures and new keys", fn: async () => {
    const { out, calls } = await run("jira_get_move_status", { task_id: "77" },
      site([], [{ taskId: "77", status: "COMPLETE", totalIssueCount: 2, processedAccessibleIssues: [100], failedAccessibleIssues: { "200": ["Workflow has no such status"] }, invalidOrInaccessibleIssueCount: 0 }], { "100": "XYZ-41" }));
    eq([calls[0].method, calls[0].url], ["GET", "/rest/api/3/bulk/queue/77"], "endpoint");
    eq([out.ok, out.state], [false, "partly_moved"], "partial");
    eq(out.moved, [{ issue_id: "100", key: "XYZ-41" }], "new key");
    eq(out.failed[0].reasons, ["Workflow has no such status"], "reason");
  } },
  { name: "schema: caps and defaults", fn: () => {
    const s = schemas.get("jira_move_issues");
    eq(s.safeParse({ issue_keys: [], target_project: "X" }).success, false, "empty list refused");
    eq(s.safeParse({ issue_keys: Array.from({ length: 1001 }, (_, i) => `A-${i}`), target_project: "X" }).success, false, "over 1000 refused");
    eq(s.safeParse({ issue_keys: ["A-1"], target_project: "X", wait_seconds: 600 }).success, false, "long waits refused");
    const d = s.parse({ issue_keys: ["A-1"], target_project: "X" });
    eq([d.send_notification, d.wait_seconds], [true, 30], "defaults");
  } },
  { name: "read-only mode: the move is refused before any request; status still readable", fn: async () => {
    calls.length = 0;
    const out = JSON.parse(await roTools.get("jira_move_issues")!({ issue_keys: ["ABC-1"], target_project: "XYZ", send_notification: true, wait_seconds: 0 }));
    assert(out.error === true && /READ_ONLY/.test(out.message), "blocked");
    eq(calls.length, 0, "no request");
    respond = site([], [{ taskId: "77", status: "RUNNING" }]);
    const st = JSON.parse(await roTools.get("jira_get_move_status")!({ task_id: "77" }));
    eq(st.state, "pending", "status is a read");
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
