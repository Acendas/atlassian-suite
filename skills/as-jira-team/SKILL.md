---
name: as-jira-team
description: Manage Atlassian teams and set a ticket's team.
model: haiku
effort: low
argument-hint: "<action: find|show|create|rename|add|remove|archive|delete|set|clear> [args...]"
allowed-tools: mcp__plugin_atlassian-suite_acendas-atlassian__teams_search, mcp__plugin_atlassian-suite_acendas-atlassian__teams_list, mcp__plugin_atlassian-suite_acendas-atlassian__teams_get, mcp__plugin_atlassian-suite_acendas-atlassian__teams_create, mcp__plugin_atlassian-suite_acendas-atlassian__teams_update, mcp__plugin_atlassian-suite_acendas-atlassian__teams_delete, mcp__plugin_atlassian-suite_acendas-atlassian__teams_archive, mcp__plugin_atlassian-suite_acendas-atlassian__teams_add_members, mcp__plugin_atlassian-suite_acendas-atlassian__teams_remove_members, mcp__plugin_atlassian-suite_acendas-atlassian__jira_get_issue, mcp__plugin_atlassian-suite_acendas-atlassian__jira_update_issue, mcp__plugin_atlassian-suite_acendas-atlassian__jira_get_user_profile
---

# Atlassian Teams

Work with Atlassian teams (the ones the Jira **Team** field points at): find them, change them and their members, and put a team on a ticket.

## Inputs

`$1` = Action (default `find`):

| Action | Example | Does |
|---|---|---|
| `find [name]` | `find payments` | List teams whose name matches (all teams when no name) |
| `show <team>` | `show Payments` | One team with its members |
| `create <name>` | `create "Payments" open` | New team (`open`, `invite` or `admin`; default `open`) |
| `rename <team> <new name>` | | Change name or description |
| `add <team> <people>` / `remove <team> <people>` | `add Payments jane@x.com` | Change members |
| `archive <team>` / `unarchive <team>` | | Retire a team, or bring it back |
| `delete <team>` | | Delete a team |
| `set <ISSUE-KEYS> <team>` | `set ABC-12,ABC-13 Payments` | Put the team on tickets |
| `clear <ISSUE-KEYS>` | | Remove the team from tickets |

## Steps

1. **Resolve the team.** A team id is used as it is. A name goes to `teams_search(query)`. One match: use it. Several: show them (name, members, state) and ask which. None: say so and stop; never guess.

2. **Resolve people** for `add` / `remove`: `jira_get_user_profile` turns a name or email into an account id. Ask when a person is not found or several match.

3. **Run the action.**

   - `find` → `teams_search`. One row per team: `{name}  {members}  {state}  {team_id}`. Page with `cursor` while `next_cursor` is not null.
   - `show` → `teams_get`. Show type, state, description, and members by name (`jira_get_user_profile` per account id; show the id when a lookup fails). Say so when `members_truncated` is true.
   - `create` → `teams_create` (`open` = OPEN, `invite` = MEMBER_INVITE, `admin` = ORG_ADMIN_MANAGED). The caller becomes the first member.
   - `rename` → `teams_update`.
   - `add` / `remove` → `teams_add_members` / `teams_remove_members`, at most 50 people per call.
   - `archive` / `unarchive` → `teams_archive(team_ids, archived)`.
   - `delete` → `teams_delete`.
   - `set` → `jira_update_issue(issue_key, team_id)` for each key.
   - `clear` → `jira_update_issue(issue_key, clear_team: true)` for each key.

4. **Confirm before any write.** Show what will change (team, people or tickets) and wait for a yes. A team is shared by everyone who uses it.

5. **Check the result.** Member and archive calls answer with `done` / `changed` and `failed`. Report every `failed` entry with its reason; never say a person or team was changed unless the result lists it. After `set` or `clear`, report each ticket as changed or failed with Jira's message.

## Notes

- A sub-task takes its parent's team; Jira refuses to set one on it. Set the team on the parent.
- `set` fails with a field error when the Team field is not on the project's screens. Tell the user a Jira admin has to add it.
- A team synced from a group (type EXTERNAL) cannot have its members changed here.
- `your_permissions` in `teams_get` says what the caller may change. Check it before promising a change.
- To find a team's tickets: JQL `"Team[Team]" = <team_id>`.
