// Move tickets to another project and/or another issue type.
//
// Jira has one REST route for this: the bulk move. An issue's project and type
// are not editable fields, so jira_update_issue cannot do it. The move runs as
// a background task: submit answers with a task id, the task's progress says
// what happened to each issue (by numeric id, not key).

import { z } from "zod";
import type { FastMCP } from "fastmcp";
import { jiraClient } from "../common/jiraClient.js";
import { safeJira, ensureWritable } from "./_helpers.js";
import {
  MOVE_MAX,
  buildMovePayload,
  planMove,
  summarizeMove,
  type MoveOutcome,
  type SourceIssue,
  type TargetType,
} from "./_move.js";

export interface MoveOpts {
  readOnly: boolean;
}

/** Bulk fetch takes 100 issues per call. */
const PAGE = 100;
const MAX_WAIT_SECONDS = 50;
let pollMs = 2000;
/** Test hook: poll without sleeping. */
export function _setMovePollMs(ms: number): void {
  pollMs = ms;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Read issues by id or key straight from the issue store. Not JQL search:
 * search is eventually consistent, so right after a move it can still answer
 * with the old key.
 */
async function fetchIssues(idsOrKeys: string[], fields: string[]): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < idsOrKeys.length; i += PAGE) {
    const res: any = await jiraClient().issues.bulkFetchIssues({
      issueIdsOrKeys: idsOrKeys.slice(i, i + PAGE),
      fields,
    } as never);
    out.push(...(Array.isArray(res?.issues) ? res.issues : []));
  }
  return out;
}

async function loadSources(keys: string[]): Promise<SourceIssue[]> {
  const found = await fetchIssues(keys, ["issuetype", "project", "parent"]);
  const byKey = new Map<string, SourceIssue>();
  for (const i of found) {
    byKey.set(String(i.key).toUpperCase(), {
      id: String(i.id),
      key: String(i.key),
      project: String(i.fields?.project?.key ?? ""),
      type: String(i.fields?.issuetype?.name ?? ""),
      subtask: i.fields?.issuetype?.subtask === true,
      parent: i.fields?.parent?.key ? String(i.fields.parent.key) : undefined,
    });
  }
  const missing = keys.filter((k) => !byKey.has(k.toUpperCase()));
  if (missing.length > 0) {
    throw new Error(
      `Not found under that key, or not visible to you: ${missing.join(", ")}. Nothing was moved. ` +
        "(A ticket that was moved before has a new key.)",
    );
  }
  return keys.map((k) => byKey.get(k.toUpperCase())!);
}

async function loadTarget(project: string): Promise<{ key: string; types: TargetType[] }> {
  const p: any = await jiraClient().projects.getProject({ projectIdOrKey: project } as never);
  const types = (Array.isArray(p?.issueTypes) ? p.issueTypes : []).map((t: any) => ({
    id: String(t.id),
    name: String(t.name),
    subtask: t.subtask === true,
  }));
  return { key: String(p?.key ?? project), types };
}

/** A moved issue keeps its id and gets a new key; read the keys back by id. */
async function keysById(ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  for (const i of await fetchIssues(ids, ["project"])) map.set(String(i.id), String(i.key));
  return map;
}

/**
 * Add the new keys to an outcome. `before` is what the caller knew of an
 * issue before the move; a key that did not change although the project should
 * have is reported as unknown, never as the new key.
 */
async function report(
  outcome: MoveOutcome,
  before: (id: string) => { key: string; project: string } | undefined = () => undefined,
  targetProject?: string,
) {
  const { moved_ids, ...rest } = outcome;
  let now = new Map<string, string>();
  const notes: string[] = [];
  try {
    now = await keysById(moved_ids);
  } catch (err: any) {
    notes.push(`Reading the new keys failed: ${err?.message ?? err}`);
  }
  let stale = 0;
  const moved = moved_ids.map((id) => {
    const was = before(id);
    let key = now.get(id) ?? null;
    if (key && was && targetProject && was.project.toUpperCase() !== targetProject.toUpperCase() && key.toUpperCase() === was.key.toUpperCase()) {
      key = null;
      stale++;
    }
    return { issue_id: id, from: was?.key, key };
  });
  if (stale > 0) notes.push(`Jira still answers with the old key for ${stale} moved issue(s); read them again with jira_get_move_status.`);
  return { ...rest, moved, ...(notes.length > 0 ? { keys_note: notes.join(" ") } : {}) };
}

const progressOf = (taskId: string) =>
  jiraClient().issueBulkOperations.getBulkOperationProgress({ taskId: encodeURIComponent(taskId) } as never);

export function registerMoveTools(server: FastMCP, opts: MoveOpts): void {
  server.addTool({
    name: "jira_move_issues",
    description:
      "Move issues to another project and/or change their issue type (the only way: project and type are not " +
      "editable fields). One destination project per call, up to 1000 issues including subtasks. Subtasks follow " +
      "their parent; an epic's child issues do not — move them in a second call with target_parent set to the epic. " +
      "A moved issue gets a new key; the old key redirects. Values the destination lacks fall back to its defaults " +
      "(a status missing from its workflow becomes the first status). Runs as a background task: when finished is " +
      "false, call jira_get_move_status with task_id. An issue moved only if it is listed in moved; unaccounted lists " +
      "issues Jira reported nothing about. Needs the global " +
      "'Make bulk changes' permission. Not for status (jira_transition_issue), sprint (jira_add_issues_to_sprint) " +
      "or backlog order (jira_rank_issues).",
    parameters: z.object({
      issue_keys: z.array(z.string().min(1)).min(1).max(MOVE_MAX).describe("Issues to move"),
      target_project: z.string().min(1).describe("Destination project key (or id). The issues' own project to change type only"),
      target_issue_type: z
        .string()
        .optional()
        .describe("Destination issue type, by name or id. Omit to keep each issue's type (it must exist in the destination project)"),
      target_parent: z
        .string()
        .optional()
        .describe("Issue that becomes the parent of every moved issue. Required when the destination type is a subtask"),
      send_notification: z.boolean().default(true).describe("Email watchers about the move (Jira's own default)"),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(MAX_WAIT_SECONDS)
        .default(30)
        .describe("How long to wait for the task before returning it as not finished"),
    }),
    execute: async (args: {
      issue_keys: string[];
      target_project: string;
      target_issue_type?: string;
      target_parent?: string;
      send_notification: boolean;
      wait_seconds: number;
    }) =>
      safeJira(async () => {
        ensureWritable(opts.readOnly);
        const keys = [...new Map(args.issue_keys.map((k) => [k.trim().toUpperCase(), k.trim()])).values()];
        const [sources, target] = await Promise.all([loadSources(keys), loadTarget(args.target_project)]);
        const plan = planMove(sources, target.types, {
          targetProject: args.target_project,
          targetType: args.target_issue_type,
          targetParent: args.target_parent,
        });
        const context = {
          target_project: target.key,
          target_parent: args.target_parent ?? null,
          notification_sent: args.send_notification !== false,
          destinations: plan.groups.map((g) => ({ issue_type: g.type.name, issues: g.issues })),
          moved_with_parent: plan.ridesAlong,
          already_there: plan.alreadyThere,
        };
        if (plan.groups.length === 0) {
          throw new Error("Nothing to move: every issue is already in that project with that issue type.");
        }

        const submitted: any = await jiraClient().issueBulkOperations.submitBulkMove(
          buildMovePayload(plan.groups, args.send_notification !== false) as never,
        );
        const taskId = submitted?.taskId != null ? String(submitted.taskId) : "";
        if (!taskId) throw new Error("Jira accepted the move but returned no task id; check the issues by hand.");

        const byId = new Map(sources.map((s) => [s.id, s]));
        const keyOf = (id: string) => byId.get(id)?.key;
        const sent = new Set([...plan.groups.flatMap((g) => g.issues), ...plan.ridesAlong]);
        const expected = sources.filter((s) => sent.has(s.key)).map((s) => s.id);
        const deadline = Date.now() + (args.wait_seconds ?? 30) * 1000;
        let outcome = summarizeMove({ taskId, status: "ENQUEUED" });
        let status_note: string | undefined;
        for (;;) {
          try {
            outcome = summarizeMove(await progressOf(taskId), keyOf, expected);
            status_note = undefined;
          } catch (err: any) {
            // The move is already submitted: a failed status read must not look like a failed move.
            status_note = `The move was submitted, but reading its status failed: ${err?.message ?? err}`;
          }
          if (outcome.finished || Date.now() >= deadline) break;
          await sleep(pollMs);
        }
        return {
          ...(await report({ ...outcome, task_id: taskId }, (id) => byId.get(id), target.key)),
          ...context,
          ...(status_note ? { status_note } : {}),
          ...(outcome.finished ? {} : { next: `Not finished yet. Call jira_get_move_status with task_id "${taskId}".` }),
        };
      }),
  });

  server.addTool({
    name: "jira_get_move_status",
    description:
      "Result of a jira_move_issues task: which issues moved (with their new keys), which failed and why. " +
      "finished false means Jira is still working — ask again; it is not a success. Readable for 14 days.",
    parameters: z.object({ task_id: z.string().min(1) }),
    execute: async (args: { task_id: string }) =>
      safeJira(async () => {
        const outcome = summarizeMove(await progressOf(args.task_id.trim()));
        return report({ ...outcome, task_id: outcome.task_id ?? args.task_id.trim() });
      }),
  });
}
