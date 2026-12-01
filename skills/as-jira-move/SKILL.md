---
name: as-jira-move
description: Move Jira issues to another project or type.
model: haiku
effort: low
argument-hint: "<ISSUE-KEYS> <target-project> [issue-type] [parent=<KEY>]"
allowed-tools: mcp__plugin_atlassian-suite_acendas-atlassian__jira_move_issues, mcp__plugin_atlassian-suite_acendas-atlassian__jira_get_move_status, mcp__plugin_atlassian-suite_acendas-atlassian__jira_get_issue
---

# Move Jira Issues

Move tickets to another project, change their issue type, or both. A moved ticket gets a new key; the old key keeps working as a redirect.

Not for a status change (`as-jira-issue … transition`), a sprint (`as-jira-sprint`) or backlog order (`as-jira-backlog`).

## Inputs

| Input | Example | Meaning |
|---|---|---|
| `$1` issue keys | `ABC-12,ABC-13` | Tickets to move (up to 1000, subtasks included) |
| `$2` target project | `XYZ` | Destination project key. The tickets' own project to change type only |
| `$3` issue type (optional) | `Bug` | Type in the destination. Left out: each ticket keeps its type |
| `parent=<KEY>` (optional) | `parent=XYZ-5` | Ticket that becomes the parent of every moved ticket |

## Steps

1. **Confirm before any write.** Show the tickets, the destination project, the type and the parent, and say that the keys will change and that watchers get an email unless the user says not to. Wait for a yes.

2. **Move.** `jira_move_issues(issue_keys, target_project, target_issue_type, target_parent, send_notification)`. One destination project per call.

3. **Read the result; never report from the call alone.**
   - `finished: false` → Jira is still working. Call `jira_get_move_status(task_id)` until `finished` is true. Not finished is not moved.
   - `moved` → one line per ticket: `{from} → {key}`.
   - `failed` → every entry with its reasons. `unaccounted` → tickets Jira reported nothing about: say their outcome is unknown and check them.
   - A `key` of null in `moved` → the new key is not readable yet; call `jira_get_move_status(task_id)` again.
   - `invalid_or_inaccessible` above 0 → say how many tickets Jira could not see.
   - `moved_with_parent` → subtasks that went with their parent. `already_there` → tickets that needed no move.
   - Say a ticket moved only when it is in `moved`.

4. **On an error, nothing was moved.** Show Jira's message. Common ones:
   - The type does not exist in the destination: the message lists the types it has. Ask which to use.
   - A subtask type needs `parent=<KEY>`.
   - Jira refuses the request: the user needs the global "Make bulk changes" permission, Move Issues in the source project and Create Issues in the destination.

## Notes

- An epic's child tickets do not follow it. Move the epic first, then the children with `parent=<new epic key>`.
- Subtasks follow their parent into the new project. List the parent; the subtasks need no mention.
- A status the destination workflow lacks becomes that workflow's first status. Fields the destination does not have are dropped by Jira. Say so before a move between projects with different workflows.
