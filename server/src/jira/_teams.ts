// Pure helpers behind the Atlassian Teams tools and the Jira Team field. Kept
// free of network calls so the request and result shapes can be unit-tested
// (see _teams.test.ts).

/** The Teams API adds or removes at most 50 members per call. */
export const TEAM_MEMBERS_MAX = 50;
/** Archive / unarchive take at most 100 team ids per call. */
export const TEAM_BULK_MAX = 100;

const TEAM_ARI_PREFIX = "ari:cloud:identity::team/";
const ORG_ARI_PREFIX = "ari:cloud:platform::org/";

/** GraphQL returns team ids as ARIs; REST and the Jira Team field want the bare id. */
export function bareTeamId(id: string): string {
  const trimmed = id.trim();
  return trimmed.startsWith(TEAM_ARI_PREFIX) ? trimmed.slice(TEAM_ARI_PREFIX.length) : trimmed;
}

export function orgAri(orgId: string): string {
  return orgId.startsWith(ORG_ARI_PREFIX) ? orgId : ORG_ARI_PREFIX + orgId;
}

// The documented custom-field key and the one a live site reports differ, so
// accept both and the schema type.
const TEAM_FIELD_KEYS = new Set([
  "com.atlassian.jira.plugin.system.customfieldtypes:atlassian-team",
  "com.atlassian.teams:rm-teams-custom-field-team",
]);

/**
 * Find the id of the Jira "Team" field (customfield_NNNNN — it differs per
 * site) in the result of GET /rest/api/3/field. When a site has several, the
 * one named "Team" wins.
 */
export function pickTeamField(fields: unknown): string | undefined {
  if (!Array.isArray(fields)) return undefined;
  const matches = (fields as Array<Record<string, any>>).filter(
    (f) => f?.schema?.type === "team" || TEAM_FIELD_KEYS.has(String(f?.schema?.custom ?? "")),
  );
  const named = matches.find((f) => String(f.name).toLowerCase() === "team");
  const id = (named ?? matches[0])?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/** Validate a member add/remove request: 1–50 distinct account ids. */
export function assertAccountIds(ids: string[]): string[] {
  const unique = [...new Set(ids.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) throw new Error("account_ids must contain at least one account id.");
  if (unique.length > TEAM_MEMBERS_MAX) {
    throw new Error(
      `The Teams API changes at most ${TEAM_MEMBERS_MAX} members per call; got ${unique.length}. Split into batches.`,
    );
  }
  return unique;
}

export interface MembershipOutcome {
  ok: boolean;
  /** Account ids the change was applied to. */
  done: string[];
  failed: Array<{ account_id: string; code?: string; message?: string }>;
}

/**
 * Normalise a member add/remove response. Both answer 200 even when some (or
 * all) members failed, listing them under `errors`; without this a partly
 * failed change would be reported as success.
 */
export function summarizeMembership(requested: string[], response: unknown): MembershipOutcome {
  const errors = (response as { errors?: unknown } | null | undefined)?.errors;
  const failed: MembershipOutcome["failed"] = Array.isArray(errors)
    ? (errors as Array<Record<string, any>>).map((e) => ({
        account_id: String(e.accountId ?? "unknown"),
        code: e.code !== undefined ? String(e.code) : undefined,
        message: e.message !== undefined ? String(e.message) : undefined,
      }))
    : [];
  const failedIds = new Set(failed.map((f) => f.account_id));
  return {
    ok: failed.length === 0,
    done: requested.filter((id) => !failedIds.has(id)),
    failed,
  };
}

/** Shape one team for tool output, whichever API it came from. */
export function shapeTeam(t: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    team_id: bareTeamId(String(t.teamId ?? t.id ?? "")),
    display_name: t.displayName,
    description: t.description ?? "",
    state: t.state,
  };
  if (t.teamType !== undefined) out.team_type = t.teamType;
  if (t.externalReference) out.external_reference = t.externalReference;
  if (t.userPermissions) out.your_permissions = t.userPermissions;
  return out;
}
