<p align="center">
  <img src="assets/icon.png" alt="Foreman" width="64" />
</p>

<h1 align="center">Foreman</h1>

<p align="center">
  <a href="README.md">简体中文</a> | English
</p>

Foreman is a desktop app that hands labeled GitHub issues to your local AI coding tool to write code, run checks, and fix issues until a pull request is ready to merge.

![Foreman main window](docs/screenshot.png)

## What it solves

Using an AI coding tool for everyday issues still takes constant babysitting. You create a branch, prompt the tool, open a PR, wait for CI, start another session to review the diff, fix comments, and resolve conflicts.

With Foreman, the loop works like this:

1. You write a GitHub issue, such as "Coupon stacking rules", and add the `auto:queued` label.
2. Foreman creates an isolated local workspace and starts a session in Alma or Paseo to implement the change, push a branch, and open a PR.
3. After CI passes, Foreman opens separate review sessions to inspect the PR.
4. If a reviewer asks for changes, CI fails, or a merge conflict appears, Foreman keeps fixing and re-checking. If a requirement is unclear, it stops and asks you.
5. You type a short answer in the app and click continue. Foreman finishes the remaining checks and notifies you when the PR is ready to merge.

## Workflow

Dashed steps require human action. Foreman runs the rest automatically.

### Development workflow

```mermaid
flowchart LR
    classDef human stroke-dasharray: 5 5,stroke-width: 2px

    A["Add auto:queued to issue (You)"]:::human --> B["Create workspace, code, open PR"]
    B --> C["Wait for CI and run review"]
    C -->|Pass| F["PR marked ready, you merge (You)"]:::human
    C -->|Changes requested / CI fail / conflict| D["Fix and push updates"]
    D --> C
    B -->|Unclear spec or error| E["Pause and ask you (You)"]:::human
    D -->|Limit reached or blocked| E
    E -->|Reply and continue| B
```

### Automatic bug triage workflow (optional)

Each batch shares one read-only session for up to 20 issues (configurable from 1 to 20, default 20). Foreman records each decision separately, retries only missing results and selects the next page from the remaining issues. When the worktree is archived, Foreman returns triage and scheduled job conversations, including daily QA, to their original Alma project.

```mermaid
flowchart LR
    classDef human stroke-dasharray: 5 5,stroke-width: 2px

    IN["Daily QA adds auto:qa or human adds auto:bug"]:::human --> T["Claim & run read-only triage (auto:bug-triaging)"]
    T -->|"Verified P0/P1 & low risk (auto mode, under daily cap)"| Q["Auto-add auto:queued → Development workflow"]
    T -->|"P2 UX / high risk / suggest mode / daily cap reached"| P["Add auto:bug-pending (You decide)"]:::human
    T -->|"Low-ROI / edge fuzzing / duplicate"| S["Add auto:bug-skipped (kept open as precedent)"]
    P -->|"Approve to queue"| Q
    P -->|"Skip"| S
    S -.->|"Override & approve"| Q
```

| Label | Applied by | Purpose |
|---|---|---|
| `auto:bug` | Human / QA / script | Explicit entry label for automatic bug triage (default entry labels: `auto:qa`, `auto:bug`, configurable per project) |
| `auto:qa` | Daily QA scheduled job | Source label for QA-discovered issues and default triage entry; kept through development for traceability |
| `auto:bug-triaging` | Foreman | Read-only triage in progress (single-machine claimed, does not consume dev slots) |
| `auto:bug-triaged` | Foreman or human | Marks an issue as triaged until you request another review. Add it manually to exclude an older issue. |
| `auto:bug-pending` | Foreman | Awaiting your decision (P2 UX / high risk / suggest mode / daily cap reached / triage failed) |
| `auto:bug-skipped` | Foreman or human | Skipped as low-ROI (issue stays open and serves as rejection precedent for future triage and QA) |

## Who it is for

**Good fit if you:**

- Track work in GitHub issues and want to automate the loop from writing code to passing CI and review.
- Already use Alma or Paseo and want a local queue that works through issues one by one.
- Want multiple machines to share a queue without hosting a server.

**Not a fit if you:**

- Want unattended auto-merging. **Foreman never merges PRs automatically.** A human always reviews and merges.
- Want Foreman to touch every issue or PR in a repo. **Foreman only acts on issues with `auto:queued` and PRs with `auto:pr`.** Everything else is ignored.
- Need GitLab today, or do not want to run a local AI coding tool.

## Quick start

### 1. Prerequisites

Install and configure these tools on your machine first:

- `git`
- [GitHub CLI (`gh`)](https://cli.github.com/), signed in via `gh auth login`
- [Node.js](https://nodejs.org/) 24 or later
- A local AI coding tool: Alma or Paseo
- A local clone of the repository you want Foreman to work on

### 2. Launch the app

```sh
git clone https://github.com/bamboomoon/foreman.git
cd foreman
npm ci
npm start
```

### 3. Add a project

1. Open **Settings** in the bottom-left corner and choose your coding tool (Alma or Paseo).
2. Click **Add project** and select your local repository folder.
3. Open the project in the left sidebar, configure models, reviewers, and retry limits, then click **Save**.
4. Open the **This machine** tab inside the project, create a team settings issue, and set the mode to **Enabled**. Choose **Dry run** first if you want to preview what Foreman would do without making changes.

### 4. Run your first issue

Add the `auto:queued` label to a GitHub issue in that repository. Switch back to Foreman and watch it pick up the issue and start working.

## Common actions

### An issue stopped and asked a question

Open **Needs attention** in the sidebar, read the question on the right, enter your decision, and click **Reply and continue**. Foreman posts the comment under your GitHub account and resumes the task.

### Pause or stop a running task

- **Pause this machine or a project workflow (Drain / Pause all)**: From the bottom-left pause menu, tray menu, or **Settings -> Machine status** (machine-wide), or the **暂停流程** control in a project's header (team-wide for that project), choose **Drain (no new tasks)** to let in-progress tasks finish to `auto:ready` and free their slots without claiming new ones, or **Pause all** to also stop starting or resuming any new sessions.
- **Pause a single task**: Open a running task owned by this machine and click **Pause** in the top-right header to stop all active sessions for that task and freeze its progress. Click **Resume** when you want Foreman to continue.
- **Automatic bug triage & high-signal QA**: Under a project's **Bug 分诊** tab, enable `suggest` or `auto` mode to include older open issues whenever triage starts or resumes. Foreman skips issues with a recorded decision or `auto:bug-triaged`. It checks the remaining open issues in read-only mode (default entry labels: `auto:qa`, `auto:bug`, configurable per project). Only independently verified P0/P1 bugs with contained scope are auto-queued via `auto:queued` (guarded by a daily cap; P0 jumps ahead of regular queued work while P1 yields to human-queued issues). Verifiable UX polish issues (P2) and risky edge cases wait on `auto:bug-pending` for one-click approval, while low-ROI noise is labeled `auto:bug-skipped` (left open) and reused as rejection precedent.
- **Pause a reviewer**. In the project's **审核** tab, click **暂停** or **恢复** next to a reviewer, then click **保存**. Only unpaused reviewers participate. Pausing everyone skips review and leaves CI unchanged. Switching **自动审核** off and back on preserves each reviewer’s pause state, models, prompts, and the parallel review setting.
- **Reviewer fallback and per-session quota resume**. Each reviewer supports an optional fallback model that automatically takes over when the primary model hits quota or fails after retries. For other quota-limited sessions, Foreman automatically sends "继续" after the parsed reset time plus a 2-minute buffer (skipped only when the machine or project is set to Pause all), and shows the estimated resume time and a **续跑** button directly on each affected session in the timeline.
- **Automatic follow-up on missing results**: When any dev, rework, base-merge, tidy, or review session ends without a valid structured result (even if a PR or new commit was already pushed), Foreman does not bypass the completion contract—it follows up in the same session up to 3 times by default (configurable in project settings) before counting it as a failed attempt and retrying.
- **Post-create worktree hook & worktree management**: Under each project's **This machine** tab, you can change the local repository folder via **更换目录** if the folder is moved or renamed (validated against the same `origin` repository), and configure a local shell script to run inside every newly created worktree (with failures or timeouts logged without blocking the main workflow). The **Workspaces** view in the sidebar lists local Foreman worktrees across tickets, scheduled jobs, and bug triage, letting you safely remove worktree directories while preserving git branches (blocked while running or with uncommitted changes, and guarded by a warning confirmation before the mergeable stage).
- **Stop permanently**: Use **Stop** (when a PR exists) or **Close** (before a PR exists) from the top-right menu. You can also close the issue or PR directly on GitHub, or remove the `auto:pr` label from the PR.

### Share work across multiple machines

Create the team settings issue once from the **This machine** tab on your first computer. On other computers, add the same repository and enter that issue number in the **This machine** tab to share the exact workflow configuration. Each task is handled by one machine at a time.

For the complete label reference, scheduled jobs, issue dependencies, and recovery steps, see the [Usage Guide](docs/usage.md) (Chinese).

## Current limitations

- **GitHub only**: GitLab support is not implemented yet.
- **Unsigned installers**: Packaged apps are not code-signed. On macOS, allow the app under System Settings -> Privacy & Security. On Windows, click More info -> Run anyway.
- **Windows untested on real hardware**: Windows packaging is configured, but end-to-end execution has not been tested on a physical Windows machine yet.
- **Same coding tool per project**: All machines working on the same project must use the same coding tool (all Alma or all Paseo) with the configured models installed.

## Development and packaging

```sh
npm start          # Build and launch the desktop app
npm run build      # Build renderer and main process bundles
npm run check      # Typecheck and run all unit and multi-machine simulation tests
npm run test:ui    # Run end-to-end UI tests in a real Electron window
npm run dist       # Build macOS (arm64) and Windows (x64) installers into release/ on Apple Silicon
```

## More documentation

- [Usage Guide](docs/usage.md): Full label reference, recovery playbooks, scheduled jobs, and local data directory.
- [Architecture](docs/architecture.md): State machine, multi-machine coordination, workspace isolation, and module boundaries.
