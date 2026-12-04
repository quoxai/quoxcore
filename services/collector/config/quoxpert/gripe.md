## Command map

| Command | Purpose |
|---|---|
| `quox gripe "<complaint>"` | File it; GRIPE infers repo and label |
| `quox gripe "..." --label bug` | Force a label |
| `quox gripe "..." --yes` | Skip the confirmation step |

## When NOT to use Gripe

- **You already know the root cause and the fix.** File a real issue with the
  detail, or just fix it. Gripe optimises for the case where stopping to write
  properly is what stops it being written at all.
- **It needs triage or assignment.** Gripe files and stops. It does not
  deduplicate against existing issues, assign, or prioritise.
- **It is not GitHub.** No GitLab, Jira or Linear.

## Gotchas

- **It will not report "filed" without an issue URL to show you.** If you get a
  success line with no URL, treat that as a defect and check the issue actually
  exists, rather than assuming it filed quietly.
- **500 gripes per month** on the paid tier; free tier is zero.
- **There is no collector proxy** (`/api/v1/gripe` does not exist). Filing goes
  through the GRIPE agent and the `github_create_issue` tool, so a licence gate
  on a data plane does not apply here. If the dashboard surface ever ships, it
  needs a gate at that point.
- **Do not confuse it with Triage.** Gripe files; Triage is the separate agent
  that works the inbox afterwards.

