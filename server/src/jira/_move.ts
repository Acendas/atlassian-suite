// Pure helpers behind jira_move_issues / jira_get_move_status. Kept free of
// client calls so the request and the outcome shapes can be unit-tested (see
// _move.test.ts).
//
// Source: Jira Cloud REST v3, "Issue bulk operations" (the published OpenAPI
// file). Not yet run against a live site.

/** Jira moves at most 1,000 issues per call, subtasks included. */
export const MOVE_MAX = 1000;

export interface TargetType {
  id: string;
  name: string;
  subtask: boolean;
}

export interface SourceIssue {
  id: string;
  key: string;
  project: string;
  type: string;
  subtask: boolean;
  parent?: string;
}

export interface MovePlanArgs {
  targetProject: string;
  /** Issue type name or id in the destination project; omit to keep each issue's own type. */
  targetType?: string;
  targetParent?: string;
}

export interface MoveGroup {
  /** "<project>,<issue type id>[,<parent>]" — the key Jira wants in targetToSourcesMapping. */
  key: string;
  type: TargetType;
  issues: string[];
}

export interface MovePlan {
  groups: MoveGroup[];
  /** Subtasks whose parent is also being moved: Jira takes them along, a mapping of their own is refused. */
  ridesAlong: string[];
  /** Already in the destination project with the destination type. */
  alreadyThere: string[];
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Find the destination issue type by id or by name (case-insensitive). */
export function pickTargetType(types: TargetType[], wanted: string, project: string): TargetType {
  const hit = types.find((t) => t.id === wanted.trim()) ?? types.find((t) => same(t.name, wanted));
  if (!hit) {
    throw new Error(
      `Project ${project} has no issue type "${wanted}". It has: ${types.map((t) => t.name).join(", ") || "none"}.`,
    );
  }
  return hit;
}

/**
 * Decide which issues go under which destination. One call moves to one
 * project; with no target type each issue keeps its type by name, so there is
 * one mapping per type. Throws before anything is sent when a destination
 * cannot be worked out.
 */
export function planMove(issues: SourceIssue[], types: TargetType[], args: MovePlanArgs): MovePlan {
  const project = args.targetProject.trim();
  const parent = args.targetParent?.trim() || undefined;
  if (!project) throw new Error("target_project is required.");
  if (project.includes(",") || parent?.includes(",")) throw new Error("A project or parent key cannot contain a comma.");
  if (issues.length > MOVE_MAX) {
    throw new Error(`Jira moves at most ${MOVE_MAX} issues per call (subtasks included); got ${issues.length}.`);
  }
  if (parent && issues.some((i) => same(i.key, parent))) {
    throw new Error(`${parent} is both the new parent and one of the issues to move.`);
  }

  const moving = new Set(issues.map((i) => i.key.toUpperCase()));
  const fixed = args.targetType ? pickTargetType(types, args.targetType, project) : undefined;
  const groups = new Map<string, MoveGroup>();
  const ridesAlong: string[] = [];
  const alreadyThere: string[] = [];

  for (const issue of issues) {
    // A subtask follows its parent when both are moved and no other
    // destination was asked for it.
    if (issue.subtask && issue.parent && moving.has(issue.parent.toUpperCase())) {
      if (fixed || parent) {
        // Jira refuses a mapping of its own for a subtask that travels with its parent.
        throw new Error(
          `${issue.key} is a subtask of ${issue.parent}, which is also being moved, so it goes with its parent. ` +
            "Leave it out, or give it another type or parent in a separate call.",
        );
      }
      ridesAlong.push(issue.key);
      continue;
    }
    const type = fixed ?? pickTargetType(types, issue.type, project);
    if (type.subtask && !parent) {
      throw new Error(
        `${issue.key} would become a "${type.name}", which needs a parent: pass target_parent, ` +
          "move its parent in the same call, or pass a standard target_issue_type.",
      );
    }
    if (!parent && same(issue.project, project) && same(issue.type, type.name)) {
      alreadyThere.push(issue.key);
      continue;
    }
    const key = [project, type.id, ...(parent ? [parent] : [])].join(",");
    const group = groups.get(key) ?? { key, type, issues: [] };
    group.issues.push(issue.key);
    groups.set(key, group);
  }
  return { groups: [...groups.values()], ridesAlong, alreadyThere };
}

/**
 * The request body. All four infer flags are mandatory; true means Jira keeps
 * what it can and falls back to the destination's defaults (a status the
 * destination workflow lacks becomes its first status).
 */
export function buildMovePayload(groups: MoveGroup[], sendNotification: boolean) {
  const targetToSourcesMapping: Record<string, unknown> = {};
  for (const g of groups) {
    targetToSourcesMapping[g.key] = {
      inferClassificationDefaults: true,
      inferFieldDefaults: true,
      inferStatusDefaults: true,
      inferSubtaskTypeDefault: true,
      issueIdsOrKeys: g.issues,
    };
  }
  return { sendBulkNotification: sendNotification, targetToSourcesMapping };
}

export type MoveState = "moved" | "partly_moved" | "failed" | "pending";

export interface MoveOutcome {
  /** True only when the task completed and every issue moved. */
  ok: boolean;
  /** False while Jira is still working: the result is not known yet. */
  finished: boolean;
  state: MoveState;
  task_id: string | null;
  task_status: string;
  progress_percent: number | null;
  total: number | null;
  moved_ids: string[];
  failed: Array<{ issue: string; issue_id: string; reasons: string[] }>;
  /** Issues Jira counted as invalid or not visible to the caller, whatever happened to them. */
  invalid_or_inaccessible: number;
  /** Asked for, but in neither list of a finished task: not known to have moved. */
  unaccounted: string[];
}

const RUNNING = new Set(["ENQUEUED", "RUNNING", "CANCEL_REQUESTED"]);

/**
 * Normalise a bulk task's progress. Submitting answers 201 with only a task
 * id, and a task that ends COMPLETE can still list issues that failed, so
 * "the call succeeded" and "the task completed" both say nothing about a
 * given ticket. Ids are numeric; keyOf turns one back into the key the caller
 * used. expectedIds are the issues the caller sent: each must show up as moved
 * or failed, or the task is not a clean success.
 */
export function summarizeMove(
  progress: unknown,
  keyOf: (id: string) => string | undefined = () => undefined,
  expectedIds: string[] = [],
): MoveOutcome {
  const p = (progress && typeof progress === "object" ? progress : {}) as Record<string, any>;
  const task_status = typeof p.status === "string" ? p.status : "UNKNOWN";
  const moved_ids = Array.isArray(p.processedAccessibleIssues) ? p.processedAccessibleIssues.map(String) : [];
  const failedMap = p.failedAccessibleIssues && typeof p.failedAccessibleIssues === "object" ? p.failedAccessibleIssues : {};
  const failed = Object.entries(failedMap).map(([id, reasons]) => ({
    issue: keyOf(id) ?? id,
    issue_id: id,
    reasons: Array.isArray(reasons) ? reasons.map(String) : [String(reasons)],
  }));
  const invalid_or_inaccessible = typeof p.invalidOrInaccessibleIssueCount === "number" ? p.invalidOrInaccessibleIssueCount : 0;
  // An unknown status is treated as still running: never as success.
  const finished = !RUNNING.has(task_status) && task_status !== "UNKNOWN";
  const seen = new Set([...moved_ids, ...failed.map((f) => f.issue_id)]);
  const unaccounted = finished ? expectedIds.filter((id) => !seen.has(id)).map((id) => keyOf(id) ?? id) : [];
  const clean = failed.length === 0 && invalid_or_inaccessible === 0 && unaccounted.length === 0;
  const ok = task_status === "COMPLETE" && clean;
  const state: MoveState = !finished ? "pending" : ok ? "moved" : moved_ids.length > 0 ? "partly_moved" : "failed";
  return {
    ok,
    finished,
    state,
    task_id: p.taskId != null ? String(p.taskId) : null,
    task_status,
    progress_percent: typeof p.progressPercent === "number" ? p.progressPercent : null,
    total: typeof p.totalIssueCount === "number" ? p.totalIssueCount : null,
    moved_ids,
    failed,
    invalid_or_inaccessible,
    unaccounted,
  };
}
