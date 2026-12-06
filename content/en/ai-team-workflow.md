## Goals

- Set up repository instruction files (`CLAUDE.md`, `AGENTS.md`, path-scoped rules) that contain exactly what the AI needs and nothing more.
- Package repeated workflows as skills or slash commands, and use **hooks** to format, lint and block dangerous commands deterministically.
- Know how to use **subagents** and **MCP servers** for the team, and their limits.
- Review AI-generated changes systematically. Keep PRs small and treat tests as the safety net.
- Write good PR descriptions and ADRs for async work, keep secrets safe, and measure whether AI actually helps the team.

## Concepts

### AI writes the code, the team owns it

Coding agents (Claude Code, Cursor, Copilot agent) write code very fast but have **no memory** between sessions, don't know the team's unwritten conventions, and are confident even when wrong. A good setup stacks several layers, each doing one job:

| Layer | Tool | Nature |
|---|---|---|
| Context | `CLAUDE.md`, `AGENTS.md`, rules | Advice: the model **usually** follows it |
| Reusable workflows | Skills, slash commands | Packaged prompts, invoked when needed |
| Automation | Hooks | Scripts that **always** run on an event, independent of the model |
| Limits | Permissions, sandbox | Hard fences: can't read, can't run |
| Delegation | Subagents | Separate context for parallel or specialized work |
| Tool access | MCP servers | The team's issue tracker, DB, docs |
| Final gate | CI and human review | Applies to everyone, whatever the tool |

The principle: anything **mandatory** shouldn't live only in `CLAUDE.md`. Turn it into a hook, a permission, a lint rule or a CI check.

### Repository instruction files

`CLAUDE.md` (Claude Code), `AGENTS.md` (an open convention read by Codex, Cursor and many other tools), `.cursor/rules/*.mdc` (Cursor, with `description`, `globs`, `alwaysApply` frontmatter). Claude Code reads `AGENTS.md` when the repo has no `CLAUDE.md`. To keep a single source, have `CLAUDE.md` import it with an `@AGENTS.md` line.

Do include:

- Build, test and lint commands, and **how to run a single test**.
- A short architecture map: what lives in which folder, which path a request takes.
- Conventions that can't be inferred: "`tenantId` always comes from the context, never from the body", "migrations are generated with `drizzle-kit generate`; never edit the generated SQL".
- The definition of "done": typecheck, tests and lint pass, new behavior has tests.

Don't include: what the linter already checks (semicolons, import order), generic advice ("write clean code"), secrets, or long docs (link to them). Keep each file under roughly 200 lines. Guidance that only applies to part of the code goes in `.claude/rules/*.md` with `paths` frontmatter, loaded only when the AI works on matching files. Treat these files as code: review them in PRs, and update them whenever the AI makes the same mistake a second time.

### Reusable prompts: skills and slash commands

Workflows you do over and over (creating an endpoint to the team standard, writing an ADR, drafting a PR description) should be packaged as a **skill**: `.claude/skills/<name>/SKILL.md` with `name` and `description` frontmatter. Type `/name` to invoke it; `$ARGUMENTS` receives the arguments. Claude can also load a skill on its own when the `description` matches the task. Add `disable-model-invocation: true` for side-effecting workflows (deploys) so only a human can invoke them. Older files in `.claude/commands/*.md` still work as slash commands. Unlike `CLAUDE.md`, a skill's content only enters context when used, so it doesn't bloat every session.

### Hooks: deterministic automation

Hooks are shell commands that run on Claude Code events, declared in `.claude/settings.json` (committed for the whole team) or `.claude/settings.local.json` (personal). A hook receives JSON on stdin (`tool_name`, `tool_input`, `cwd`...), and the `CLAUDE_PROJECT_DIR` variable points to the project root.

- **`PreToolUse`**: runs **before** the tool. Exit code 2 blocks it, and stderr is sent to Claude as the reason. A blocking hook wins even when a permission rule allows the call.
- **`PostToolUse`** with the `Edit|Write` matcher: format and lint the file just edited. It can't block (the tool already ran), but exit 2 hands the lint errors to Claude to fix.
- **`Stop`**: runs when Claude is about to finish. Return `decision: "block"` or exit 2 to make it keep working (e.g. typecheck still fails). Check `stop_hook_active` to avoid an infinite loop.
- Hooks run with **your privileges**. Review hooks like code, keep them fast (the default timeout is 600 seconds), and remember that a regex blocklist is one layer of defense, not a sandbox.

Hooks only apply to people using Claude Code. The layer shared by everyone is still git hooks (husky, lint-staged) and CI.

### Permissions

`permissions.allow`, `ask` and `deny` in settings. Rules are evaluated deny, then ask, then allow, and a deny in any scope wins. Use `deny` for `Read(./.env)`, `Read(./secrets/**)`. Use `ask` for `Bash(git push *)`, `Bash(npm publish *)`. `allow` common safe commands (`Bash(npm run test *)`) to cut down on prompts, because people who get asked too often click "yes" on reflex.

### Subagents

A subagent is a separate AI session with its own system prompt, tools and model, declared in `.claude/agents/<name>.md` (frontmatter `name`, `description`, `tools`, `model`). It has its **own context window**, and only its final report comes back to the main session.

- Good for: independent work in parallel (surveying 3 modules), specialized roles with narrow permissions (a security reviewer with only `Read, Grep, Glob`), and keeping noisy output (test logs, long search results) out of the main context.
- Limits: a subagent **doesn't see** your conversation, so the brief must be complete. Summaries drop detail. Cost multiplies with the number of agents. Several agents editing the same file will conflict (use `isolation: worktree`). Wrong results come back in the same confident tone as correct ones.
- If a task takes a few commands, do it yourself rather than delegating.

### MCP servers for team tools

A `.mcp.json` file at the repo root (committed to git) declares shared MCP servers: the issue tracker, Sentry, internal docs, a DB **read replica** with a read-only user, or a server you wrote, as in the AI agents: tool calling, the agent loop, MCP and evals lesson. Secrets come in via `${VAR}` from the environment, never written into the file. Claude Code asks for approval before using servers declared in the repo. Use only trusted servers: a server that reads external content (issues, web pages) is a gateway for prompt injection.

### Reviewing AI-generated changes

AI-written code usually **looks right**: good names, comments, tests. The bugs are in subtler places. A review checklist:

- **Does it solve the right problem?** AI often solves a slightly different problem, or expands the scope on its own (refactors nobody asked for).
- **Do the tests check real behavior?** Mocking the very thing under test, loose assertions, snapshots that freeze wrong output, or "fixing" tests to go green instead of fixing the code.
- **Security**: missing permission checks, missing `tenantId` filters, string-concatenated SQL, logs leaking sensitive data, secrets in code.
- **Errors and edge cases**: null, empty arrays, timeouts, non-idempotent retries, race conditions, missing transactions.
- **Invented or outdated APIs**: functions that don't exist, options from old versions (e.g. `tool_choice: any` in the AI agents lesson, KafkaJS options in the wrong place in the Kafka lesson). npm packages that don't exist or have names similar to real ones (slopsquatting): check the lockfile diff.
- **Duplication**: writing a new helper instead of using an existing one.
- **Irreversible operations**: migrations that drop columns, data scripts, infrastructure config changes.

**Small PRs.** AI produces 2000 lines in minutes, but a reviewer's attention doesn't scale with it. Split PRs by concern (stacked PRs), each reviewable in about 20 minutes. **Tests are the safety net**: write or approve the tests first, then let the AI implement. CI blocks the merge when typecheck, lint or tests fail. An AI review bot is one more pass, not a replacement for a human reviewer.

### PR descriptions and ADRs

The job asks for strong async written communication: a reviewer in another time zone must understand the PR without a meeting.

- **PR description**: why (ticket link, context), what changed at a high level, how to test, risks and how to roll back, screenshots for UI. Say which parts were AI-generated and which parts you checked carefully. Review your own diff before asking anyone else.
- **ADR** (Architecture Decision Record): a short file in `docs/adr/` with context, decision, alternatives considered, consequences, status. Write one for decisions that are hard to reverse: Kafka or BullMQ, RLS or app-level tenant filtering, monorepo or polyrepo. AI is great at drafting from a discussion thread, but **the decision maker owns the ADR**.

### Security and secrets

- Don't paste secrets, customer data or unredacted production logs into prompts. Block the AI from reading `.env` with a `deny` permission, and use `.env.example` so the AI knows the variable names.
- Use organization accounts with a clear data retention policy, not personal accounts, for company code.
- Agents running in CI (review bots, issue-fixing agents) use **least-privilege** tokens, with no rights to push to the main branch or read production secrets.
- Repository content can be prompt injection too: a dependency's README, issue text written by outsiders, comments in generated files.
- Secret scanning (gitleaks, GitHub push protection) in pre-commit and CI. Check every new dependency the AI adds.

### Measuring whether AI helps

Measure **outcomes**, not activity. Lines of code or "% of code written by AI" are vanity metrics and easy to game.

- Lead time from commit to production, PR cycle time, time waiting for review (the DORA metrics).
- Change failure rate, bugs escaping to production, the share of code reverted or rewritten within 2 weeks.
- Regular surveys: where developers feel faster, where slower, whether review has become a burden.
- Compare before and after per team, including token costs. If PRs get bigger and reviews slower, faster code writing doesn't necessarily mean faster delivery.

## Examples

**1. A compact `CLAUDE.md` for a NestJS + Next.js monorepo:**

```text
<!-- CLAUDE.md -->
# Inventory SaaS

@AGENTS.md

## Commands
- Install: `pnpm i` · Typecheck: `pnpm nx run-many -t typecheck`
- Test one file: `pnpm nx test api -- src/orders/orders.service.spec.ts`
- Local DB: `docker compose up -d` · Migrations: `pnpm db:generate` then `pnpm db:migrate`

## Architecture
- apps/api (NestJS), apps/web (Next.js), libs/contracts (Zod schemas shared by FE/BE)
- Events: write to the outbox in the same transaction, do NOT call producer.send inside a request

## Mandatory conventions
- tenantId comes from RequestContext, never from the body or query
- Never edit generated SQL migrations; change the schema in libs/db and regenerate
- New endpoints need a schema in libs/contracts and an integration test

## Done means
- typecheck, lint and tests pass; new behavior has tests; PR description follows .github/pull_request_template.md
```

**2. A rule loaded only when working on migrations:**

```text
<!-- .claude/rules/migrations.md -->
---
paths:
  - "libs/db/migrations/**"
  - "libs/db/schema/**"
---
- Migrations must be backward compatible: add a nullable column first, backfill, then add NOT NULL in a later migration.
- Never DROP COLUMN in the same release as the code change that stops using it.
- Indexes on large tables: CREATE INDEX CONCURRENTLY, in a separate migration.
```

**3. `.claude/settings.json`** shared by the team: permissions and hooks.

```json
{
  "permissions": {
    "allow": ["Bash(pnpm nx *)", "Bash(pnpm test *)", "Bash(git diff *)", "Bash(git status)"],
    "ask": ["Bash(git push *)", "Bash(pnpm db:migrate *)"],
    "deny": ["Read(./.env)", "Read(./.env.local)", "Read(./.env.production)", "Read(./secrets/**)", "Bash(npm publish *)"]
  },
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/block-dangerous.sh" }] }
    ],
    "PostToolUse": [
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/format-and-lint.sh", "timeout": 60 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/typecheck-before-stop.sh", "timeout": 180 }] }
    ]
  }
}
```

**4. The hook scripts** (they need `jq`; remember `chmod +x`):

```bash
#!/usr/bin/env bash
# .claude/hooks/block-dangerous.sh (PreToolUse, matcher Bash)
cmd=$(jq -r '.tool_input.command // ""')
if grep -Eiq 'rm -rf /|git push .*(-f|--force)|drop (table|database)|db:reset|drizzle-kit push' <<<"$cmd"; then
  echo "A hook blocked a dangerous command: $cmd. Explain it and suggest the user run it themselves." >&2
  exit 2 # block; stderr is sent to Claude
fi
exit 0
```

```bash
#!/usr/bin/env bash
# .claude/hooks/format-and-lint.sh (PostToolUse, matcher Edit|Write)
file=$(jq -r '.tool_input.file_path // ""')
case "$file" in *.ts|*.tsx) ;; *) exit 0 ;; esac
cd "$CLAUDE_PROJECT_DIR" || exit 0
pnpm exec prettier --write "$file" >/dev/null 2>&1
if ! out=$(pnpm exec eslint --max-warnings=0 "$file" 2>&1); then
  echo "$out" >&2
  exit 2 # the tool already ran; exit 2 hands the lint errors to Claude to fix
fi
```

```bash
#!/usr/bin/env bash
# .claude/hooks/typecheck-before-stop.sh (Stop)
set -o pipefail # without this the exit code is tail's, and typecheck failures are swallowed
input=$(cat)
[ "$(jq -r '.stop_hook_active' <<<"$input")" = "true" ] && exit 0 # already blocked once: let it stop, avoid an infinite loop
cd "$CLAUDE_PROJECT_DIR" || exit 0
if ! out=$(pnpm nx affected -t typecheck 2>&1 | tail -40); then
  echo "Typecheck is still failing, fix it before finishing:" >&2
  echo "$out" >&2
  exit 2
fi
```

**5. A read-only security review subagent:**

```text
<!-- .claude/agents/security-reviewer.md -->
---
name: security-reviewer
description: Security review of the current diff. Use after changing code related to auth, tenants, SQL, uploads or external integrations.
tools: Read, Grep, Glob
model: opus
---
You review security for a multi-tenant NestJS SaaS. The brief will include the list of changed files; read them and related files.
Check for: missing guards or permission checks; tenantId taken from user input; string-concatenated SQL;
secrets or personal data in logs; missing input validation; SSRF when calling user-supplied URLs.
Report only issues with evidence: file:line, an exploit scenario, a fix. Don't report style issues.
```

**6. A skill that drafts PR descriptions:**

```text
<!-- .claude/skills/pr-description/SKILL.md -->
---
name: pr-description
description: Draft a PR description for the current branch using the team template
disable-model-invocation: true
---
Read `git log main..HEAD`, `git diff main...HEAD --stat` and ticket $ARGUMENTS if given.
Write these sections: ## Why, ## Changes, ## How to test, ## Risks and rollback, ## AI-generated parts.
The "AI-generated parts" section lists files mostly written by AI and leaves a blank "Checked:" line for the author to fill in.
Don't invent test results. If the diff has no new tests, say "No new tests yet".
```

**7. `.mcp.json`** sharing MCP servers with the team (secrets come from each person's environment):

```json
{
  "mcpServers": {
    "inventory": {
      "command": "pnpm",
      "args": ["exec", "tsx", "mcp/inventory-server.ts"],
      "env": { "TENANT_ID": "${DEV_TENANT_ID}", "DATABASE_URL": "${READONLY_DATABASE_URL}" }
    },
    "issues": { "type": "http", "url": "https://mcp.example-tracker.com/mcp", "headers": { "Authorization": "Bearer ${TRACKER_TOKEN}" } }
  }
}
```

**8. An ADR skeleton:**

```text
<!-- docs/adr/0007-kafka-for-cross-service-events.md -->
# ADR 0007: Use Kafka for events between services
Status: Accepted (2026-11-20) · Decided by: the backend leads group

## Context
Billing, search and analytics need the same order events; we need replay when building new services.

## Decision
Business events go through Kafka (outbox + relay). Background work inside each service still uses BullMQ.

## Alternatives considered
- BullMQ only: simple, but no fan-out and no replay.
- Redis Streams: lightweight, but bounded by RAM and with less operational tooling.

## Consequences
+ Independent consumers, replayable. − More operational cost; every consumer must be idempotent.
```

## Common mistakes

- **Stuffing an 800-line `CLAUDE.md`** with generic advice. What matters gets buried, adherence drops, and every session pays the context cost.
- **Believing "NEVER read .env" in `CLAUDE.md` is enough.** It's advice. Use a `deny` permission and a hook.
- **Slow or noisy hooks**: running the whole test suite after every file edit, or a Stop hook that doesn't check `stop_hook_active` and loops forever.
- **Copying hooks or MCP servers from the internet** without reading them. They run with your privileges.
- **Vague briefs for subagents** ("look at this bug") and trusting the result as is. The subagent doesn't see your context.
- **3000-line AI-generated PRs** with the description "update code". The reviewer skims, and bugs slip into production.
- **Accepting AI-written tests without reading them.** Green tests that check nothing meaningful.
- **Measuring productivity by lines of code** or PR count instead of lead time and failure rate.

## Interview questions

**1. What do you put in a repo's `CLAUDE.md` or `AGENTS.md`? What do you leave out?**

> Hint: Put in build and test commands (including running a single test), a short architecture map, conventions that can't be inferred, the definition of "done". Leave out what the linter checks, generic advice, secrets, long docs. Keep it short (under roughly 200 lines), split path-specific rules, review it like code, update it when the AI repeats a mistake. Anything mandatory becomes a hook, permission or CI check, because instruction files are only context.

**2. How do hooks differ from `CLAUDE.md`? Give examples of hooks you'd use.**

> Hint: `CLAUDE.md` is advice the model can ignore. A hook is a script that runs deterministically on an event. Examples: PostToolUse `Edit|Write` runs prettier and eslint and hands errors back to Claude; PreToolUse Bash blocks `git push --force` and `drop table`; a Stop hook runs typecheck and blocks finishing on errors, checking `stop_hook_active`. Note that hooks run with the user's privileges, must be fast, and a regex blocklist is not a sandbox.

**3. When do you use subagents? What are their limits?**

> Hint: For independent parallel work, specialized roles with narrow permissions (a read-only reviewer), and isolating noisy output from the main context. Limits: they don't see the conversation so the brief must be complete, summaries lose detail, cost multiplies, editing the same files conflicts (use worktrees), and wrong results still sound confident. Do small tasks yourself. Always verify important conclusions.

**4. How do you review a PR where most of the code was AI-generated?**

> Hint: Read the description and requirements first, and check the PR solves the right problem without scope creep. Read the tests before the code: do they check real behavior? Check security (permissions, tenant, injection, secrets), edge cases and errors (null, retries, transactions, races), invented or outdated APIs, new dependencies, irreversible operations. Ask for a split if it's too big. Run it if needed. The author is accountable exactly as for hand-written code.

**5. What makes a good ADR, and when do you need one?**

> Hint: Context (problem, constraints), the decision, alternatives considered and why they were rejected, consequences (good and bad), status, date and decision makers. Write one for decisions that are hard to reverse or affect several teams. Short, stored in the repo, never edited after the fact but superseded by a new ADR. AI can draft it, but the decision makers must read it and own it.

**6. How do you know whether bringing AI into the workflow actually helps the team?**

> Hint: Measure outcomes before and after: lead time, PR cycle time, review wait time, change failure rate, escaped bugs, share of code rewritten. Combine with developer surveys and token costs. Avoid vanity metrics like lines of code or % of AI-written code. Watch for side effects: bigger PRs, slower reviews, less shared knowledge of the codebase.

## Exercises

1. Write a `CLAUDE.md` under 60 lines for one of your projects. Run `/init` on the same repo to compare, then keep only what's genuinely useful.
2. Install the three hooks from example 4. Ask Claude Code to edit a file with a deliberate lint error, confirm the hook sends the error back and Claude fixes it. Try asking it to run `git push --force`.
3. Create the `security-reviewer` subagent and run it on a branch with a deliberate bug (an endpoint that takes `tenantId` from the body). Note what it catches and what it misses.
4. Write a `/new-endpoint` skill that creates a controller, a Zod schema in `libs/contracts` and an integration test following the team's conventions.
5. Write an ADR for a real decision your team once debated, and a PR description for your most recent PR using the template above.

## Further reading

- [Claude Code: Memory (CLAUDE.md, AGENTS.md, rules)](https://code.claude.com/docs/en/memory)
- [Claude Code: Hooks](https://code.claude.com/docs/en/hooks)
- [Claude Code: Subagents](https://code.claude.com/docs/en/sub-agents)
- [Claude Code: Skills](https://code.claude.com/docs/en/skills)
- [Claude Code: Permissions](https://code.claude.com/docs/en/permissions)
- [Claude Code: MCP](https://code.claude.com/docs/en/mcp)
- [AGENTS.md](https://agents.md)
- [Cursor: Rules](https://cursor.com/docs/context/rules)
- [Michael Nygard: Documenting architecture decisions](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions)
- [DORA: Software delivery performance metrics](https://dora.dev/guides/dora-metrics-four-keys/)
