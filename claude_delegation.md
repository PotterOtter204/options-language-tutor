# Delegating Tasks to Claude Code (Headless CLI)

Instructions for using **Antigravity as the high-level planner/reviewer** and **Claude Code (`claude -p`) as the implementation worker**, running on your Claude Max subscription.

---

## 1. Environment & Access

- **Binary:** `/Users/alexanderpotter/.local/bin/claude` (verified on `v2.1.331`)
- **Sandbox:** Must be run with `BypassSandbox: true` (the binary lives outside the workspace sandbox and needs network + local OAuth keychain access).
- **Command shape:** Invoke `/Users/alexanderpotter/.local/bin/claude` directly (do not wrap in `zsh -lic`, `env`, or `$()` command substitutions) so prefix-based command approval stays clean.
- **Subscription auth rules:**
  - Verify login if needed: `/Users/alexanderpotter/.local/bin/claude auth status` (should show `"loggedIn": true`, `"authMethod": "claude.ai"`, `"subscriptionType": "max"`).
  - **Never pass `--bare`** — `--bare` disables OAuth/keychain and requires `ANTHROPIC_API_KEY`.
  - Keep `ANTHROPIC_API_KEY` unset so Claude Code uses the subscription rather than API billing.
  - If auth expires, run `claude auth login` in your terminal (or `claude setup-token` for a long-lived `CLAUDE_CODE_OAUTH_TOKEN`).

---

## 2. Planner → Worker Workflow

1. **Plan & Spec (Antigravity):**
   - Align on architecture and break work into small, self-contained tasks.
   - Write a concise task spec file (e.g. `.claude-task.md` or `.claude-tasks/<task-name>.md`) so prompts stay clean and reproducible.
   - Start from a clean git state (or use `-w <name>` for an isolated worktree) so changes are easy to diff and revert.

2. **Delegate (Claude Code):**
   - Run `/Users/alexanderpotter/.local/bin/claude -p ... --output-format json` pointing at the task spec file.
   - Always pass `--permission-prompts none` alongside explicit `--allowedTools` (or `--permission-mode acceptEdits`) so headless runs never hang waiting for interactive approval.
   - For long tasks, let the command run asynchronously in the background rather than timing out.

3. **Review & Iterate (Antigravity):**
   - Parse the JSON response:
     - `is_error` / `terminal_reason` — check whether the run completed cleanly.
     - `result` — Claude's summary of what it did.
     - `session_id` — save this to send follow-up fixes without re-explaining context.
     - `permission_denials` — check if Claude tried a tool or command that was blocked.
   - Inspect `git status` and `git diff`, and run verification/tests yourself.
   - If changes need adjustments, follow up via `--resume <session_id>`.

---

## 3. Command Templates

### Standard Implementation Task
```bash
/Users/alexanderpotter/.local/bin/claude -p "Read and implement .claude-task.md. Run the verification commands listed in it, then summarize what changed and test results." \
  --output-format json \
  --permission-mode acceptEdits \
  --permission-prompts none \
  --allowedTools "Read,Edit,Write,Glob,Grep,Bash(pytest *),Bash(python3 *),Bash(npm *)" \
  --no-chrome
```

### Read-Only Research / Audit Task
```bash
/Users/alexanderpotter/.local/bin/claude -p "Read .claude-task.md and answer the questions in it without editing any files." \
  --output-format json \
  --permission-prompts none \
  --allowedTools "Read,Glob,Grep" \
  --no-chrome
```

### Follow-Up / Review Feedback (Resume Session)
```bash
/Users/alexanderpotter/.local/bin/claude -p "Good start, two fixes needed: 1) ... 2) ... Re-run tests after fixing." \
  --resume <session_id> \
  --output-format json \
  --permission-mode acceptEdits \
  --permission-prompts none \
  --allowedTools "Read,Edit,Write,Glob,Grep,Bash(pytest *),Bash(python3 *),Bash(npm *)" \
  --no-chrome
```

### Isolated Parallel Worker (Git Worktree)
```bash
/Users/alexanderpotter/.local/bin/claude -p "Read and implement .claude-tasks/task-a.md." \
  -w task-a \
  --output-format json \
  --permission-mode acceptEdits \
  --permission-prompts none \
  --allowedTools "Read,Edit,Write,Glob,Grep,Bash(pytest *)" \
  --no-chrome
```

---

## 4. Useful Verified Flags (`v2.1.331`)

| Flag | Purpose |
| --- | --- |
| `-p` / `--print` | Non-interactive headless mode |
| `--output-format json` | Single structured JSON payload (`result`, `session_id`, `is_error`, `permission_denials`, `num_turns`) |
| `--resume <session_id>` | Continue an existing session with full prior context |
| `--model <alias>` | Pick model per task (`sonnet`, `opus`, `fable`) |
| `--effort <level>` | Tune reasoning depth (`low`, `medium`, `high`, `xhigh`, `max`) |
| `--permission-mode <mode>` | `acceptEdits`, `auto`, `dontAsk`, `plan`, `manual`, `bypassPermissions` |
| `--permission-prompts none` | Auto-deny unapproved tools instead of hanging in headless mode |
| `--allowedTools "<list>"` | Allowlist tools and scoped Bash patterns, e.g. `"Read,Edit,Write,Bash(pytest *)"` |
| `--disallowedTools "<list>"` | Explicitly block tools (e.g. `"Bash(git push *)"`) |
| `-w` / `--worktree [name]` | Run inside a dedicated git worktree for parallel tasks |
| `--no-chrome` | Disable browser integration in headless runs |

---

## 5. Task Brief Template (`.claude-task.md`)

Keep each delegated brief tight and unambiguous:

```markdown
# Task: <short title>

## Goal
<1-3 sentences describing the exact outcome>

## Relevant Files
- `path/to/file_a.py` — <what it does / what to change>
- `path/to/file_b.py` — <read for conventions>

## Requirements
- <concrete requirement 1>
- <concrete requirement 2>

## Non-Goals / Constraints
- Do not modify <unrelated modules>
- Do not run `git commit` or `git push`

## Verification
- Run `<exact test/lint command>` and confirm it passes.
```

---

## 6. Troubleshooting

- **`Failed to authenticate` / expired login:** Run `claude auth login` in your terminal (or `claude setup-token` for unattended runs).
- **Non-empty `permission_denials` in JSON output:** Add the needed tool or scoped `Bash(...)` pattern to `--allowedTools` and continue with `--resume <session_id>`.
- **Unexpected API billing error:** Check that `ANTHROPIC_API_KEY` is unset and `--bare` is not passed.
