# Changelog

What changed for someone using the plugin. Dates are release dates.

## Unreleased

### Added

- The desktop panel shows the automations of every machine the app is connected to,
  not only this computer's. Install herdr-automations on a server and its automations,
  runs and scheduler appear in the panel, grouped by machine, with Run now, Pause,
  Edit and Delete working there. A new automation picks its machine in the form.
  Each machine still has its own config and scheduler, so a server's automations run
  while the computer with the app is asleep or off.

## v0.15.0 — 2026-12-09

### Added

- `env:` sets environment variables for an automation's agent under
  `backend: hc`, with `$PATH` expanded at launch. It fixes `env: node: No such
  file or directory` (exit 127) for agents installed through nvm, fnm, volta or
  asdf (#37).

### Fixed

- `cleanup` works under `backend: hc`, where it used to fail asking a
  Herdr server that isn't there. It counts a worktree as open when a live `hc` terminal
  sits inside it, keeps worktrees with uncommitted changes, and removes nothing if `hc`
  cannot answer. Thanks to 3leg0ocat (#36).

## v0.14.0 — 2026-11-21

### Added

- The desktop panel's form has a "Close workspace" switch for `close_workspace`,
  and `list --json` / `put` carry it, so saving in the panel keeps the value (#27).

## v0.13.0 — 2026-11-21

### Added

- `gate:` runs a command in the repo before a run starts. Exit 75 skips the run
  (recorded `skipped`, no workspace, no toast); any other failure fails it (#24).
- Windows support, as the desktop app's backend: one PowerShell command
  installs or updates it, `service install` starts the scheduler at login, and
  the panel works as on macOS and Linux. Runs always go through hc there; a
  `backend: herdr` line is reported. Community-supported: built and tested in CI,
  and checked on Windows 10 by @3leg0ocat. Thanks @HatlerRyan for asking and
  for the prototype, and @3leg0ocat for testing it (#21).
- The panel saves automations through the new `put --entry`, without `sh`. On
  Windows, a prompt too long for the command line fails with a message instead
  of being cut.

### Fixed

- `service install` no longer mistakes a `herdr-automations` binary on PATH
  for the CLI shim, so it registers the exe you ran (#21).
- `install-cli` refuses to overwrite a `herdr-automations` binary in its target
  directory instead of replacing it with the shim.

## v0.12.1 — 2026-11-04

- Copilot receives `mcp_config` through `--additional-mcp-config @<path>`,
  so it loads the MCP servers file instead of rejecting `--mcp-config`.
  Other agents keep their existing flag. Thanks @robertobrambila for the fix
  and for checking it against the real Copilot CLI (#23).

## v0.12.0 — 2026-11-04

- `close_workspace: on-success` closes a run's workspace once it is recorded
  `done`, under both backends. Failed runs, and runs whose agent waits on you,
  stay open; the worktree stays on disk for `cleanup`. Default `never`. Thanks
  @rstacruz for the report and the design (#13).
- GitHub Copilot runs under `backend: hc`, and the panel's form offers it. Its
  prompt goes in through `-i` (a bare argument is refused, and `-p` would exit
  after one answer). Trust `~/.herdr/worktrees` in Copilot once, or a run in a
  new worktree waits on Copilot's folder question. Thanks @robertobrambila (#20).
- Editing an automation in the panel no longer drops what the form does not
  show: a paused automation stays paused, and `agent_args`, `catch_up_minutes`
  and `session` are kept. `put` now replaces only the keys it is sent. Thanks
  @lidong-aesona for spotting it (#18).
- A run left unread no longer makes the next one fail with `agent_name_taken`:
  the next run's agent takes a name carrying its pane's ID. Thanks @rstacruz (#13).
- In the panel, an active automation's dot is green rather than grey.

## v0.11.3 — 2026-10-30

- The login service now actually follows `herdr plugin update`. An update
  installs into a new folder and keeps the old one, so v0.11.1's check (the
  binary disappearing) never fired. The service now asks Herdr where the plugin
  is installed every 30 seconds, and relaunches onto it when that changed.

## v0.11.2 — 2026-10-30

- A pi run under `backend: hc` that works longer than two minutes is no longer
  recorded as failed. pi counts its turn when it ends, not when it starts.
- The panel's form offers only the supported agents installed on this machine.

## v0.11.1 — 2026-10-30

- `service install` survives `herdr plugin update`. The service now runs the
  `install-cli` shim when there is one, and leaves for launchd to relaunch it
  when an update moves its binary away; it used to keep running the old build,
  or point at a deleted file.

## v0.11.0 — 2026-10-30

- **The Herdr desktop app.** `backend: hc` runs automations in herdr-core, where
  the app shows them: each run opens as a space, its worktree where the app's
  own "New worktree…" puts one. An Automations panel sits beside Files and
  Changes: an inbox of finished runs, run now, pause, edit, and a form that
  previews the next runs. Without `backend:` nothing changes.
- `herdr-automations service install` runs the scheduler as a login service
  (launchd, systemd), for the app, which has no plugin startup hook.
- `pause --all` / `resume --all` hold every automation. What comes due
  meanwhile is recorded as skipped and not replayed on resume.
- `pause` and `resume` no longer rewrite the whole file: comments stay, and a
  broken entry elsewhere no longer blocks them.
- `template:` (hc only) runs an hc template with the prompt as its task.
- `--json` on `list` and `history`, plus `put`, `rm`, `seen` and `run --bg`:
  what the panel calls.

## v0.10.0 — 2026-10-20

- `herdr-automations` works from a shell after install. Run
  `herdr plugin action invoke install-cli --plugin dnzzl.automations` once, or
  `herdr-automations install-cli <dir>` for another directory. The shim follows
  plugin updates.
- `install-skill` is gone. Install the agent skill with
  `npx skills add DnzzL/herdr-automations`, which reaches Codex, OpenCode and
  other agents, not only Claude Code.

## v0.9.0 — 2026-10-19

- `session: <name>` sends an automation's runs to that Herdr session, whether
  they come from the cron, `r` on the board, or `run`. Keep a dedicated session
  for automations, out of the ones you work in. Without the key, nothing
  changes. A run aimed at a stopped session fails with Herdr's error, and
  `list` names the automations whose session is not running.
- Stopping the Herdr session that started the daemon no longer leaves a
  scheduler behind that fails every run while blocking other sessions from
  starting a new one. The daemon now serves every session and stops once none
  is running.
- Other sessions' startup hooks no longer show up as `failed` in
  `herdr plugin log`: one daemon per machine is expected, and they now exit
  cleanly and say which one is serving.
- Failure toasts appear in every running Herdr session, not only the daemon's.
- `enter` on the board no longer says a run's workspace "was closed" when it is
  open in another session. It says which session to attach.

## v0.8.2 — 2026-10-08

- Updating the plugin with `herdr plugin install` takes effect again without a
  Herdr server restart. The installer moves the old checkout away and deletes
  it, and the daemon was watching that deleted copy, so it never noticed the new
  build. It now watches the path it started from.

## v0.8.1 — 2026-10-07

- A Herdr server restart can no longer stop every automation. A daemon killed
  with the server leaves `daemon.pid` behind, and the next one refused to start
  whenever that PID had since gone to some other process of yours. Herdr doesn't
  show startup output, so nothing said so. The daemon now locks the file instead
  of trusting the number in it, and the lock goes with the daemon however it
  exits.
- A daemon that fails to restart on a plugin update keeps its lock, so a second
  scheduler can no longer start beside it and fire everything twice.
- Runs recover again from Herdr's transient errors: an agent pane whose shell
  is not ready yet, a prompt that stalls, an agent or workspace that went away.
  Herdr 0.8.0 and later report errors on stderr, which the plugin did not read,
  so every wait-and-retry was skipped and the run failed instantly.

## v0.8.0 — 2026-09-14

- `workspace: existing` with `workspace_id` opens each run in a fresh tab inside
  one existing workspace. Several automations can share a space without creating
  a new workspace or Git worktree per run. Completed tabs can stay open without
  their agent names blocking later runs.
- `model:` on a `pi` automation no longer fails to load. Pi takes `--model`, and
  its pattern accepts `provider/id`, so `model: xai/grok-4.6` pins the route too.

## v0.7.0 — 2026-09-01

- A run that fails, a run that's missed, or a broken `automations.yaml` entry
  now raises a Herdr toast — in-session only, a panel inside the Herdr window,
  not an OS notification. A successful or skipped run stays quiet on purpose.
  Missed and broken entries are grouped into one toast per scheduler tick, so a
  laptop waking from a weekend gets one panel, not twenty.
- An agent that crashes mid-run is now recorded (and toasted) as `failed`
  instead of `cancelled`. Previously the board could not tell a crash apart
  from you closing the workspace on purpose.
- `model:` on `grok`, `qwen`, `kimi`, `amp`, `droid`, `copilot`, and `hermes`
  automations no longer fails to load — the allowlist behind it was stale.

## v0.6.0 — 2026-08-31

- `herdr-automations pause <name>` / `resume <name>` stop and restart an
  automation without hand-editing `automations.yaml`. The board's `p` key does
  the same for the row under your cursor. Both just toggle the `disabled` flag
  that already existed in the file, so anything that already reads it (`list`,
  the board) shows the change immediately.

## v0.5.0 — 2026-08-25

- One bad entry in `automations.yaml` no longer stops the others. A typo in the
  seventh automation used to fail the whole file, and the daemon's answer was a
  line in a log nobody reads at 09:00 — every automation silently stopped
  firing. Each entry now stands on its own: the broken one is reported with the
  line to fix and skipped, the rest run. `herdr-automations list` names them
  under the table, the board gives each one a red row you can press `e` on, and
  `run <name>` says why it did not load instead of claiming no such automation
  exists.
- `herdr-automations add` refuses while an entry in the file is broken, rather
  than rewriting the file without it. Fix the entry first — the message says
  which line.
- The plugin no longer loses track of its own config directory when herdr is
  reinstalled under it. v0.4.2 fixed this for the board and `cleanup`; the same
  stale-path bug survived in the code that locates `automations.yaml`, where the
  symptom was worse — an empty config, so every automation appeared to vanish.
- `cleanup` stops at the first worktree git refuses to remove instead of
  skipping past it, and says which one. A refusal means something about the
  worktree was not what the plan thought.
- The board and the CLI now describe run worktrees in the same words. They had
  drifted: "3 run worktrees, 1 still open" against "no run worktree is finished
  with".

## v0.4.2 — 2026-08-21

- Closing a run's workspace now ends the run. It is the natural way to call one
  off, but the runner sat waiting for the agent until the automation's whole
  timeout expired — a 45-minute run cancelled thirteen seconds in was reported
  three quarters of an hour later, and blocked the next occurrence of the same
  automation in the meantime. The run is now recorded as `cancelled`, not
  `failed`: nothing broke, somebody decided.
- The plugin survives herdr being reinstalled under it. Herdr tells plugins
  which binary to call back into, and a herdr running since before its own
  binary moved — a package manager switch, an uninstall — keeps naming a path
  that no longer exists. `cleanup` and the board died on it with a fork/exec
  error. They now fall back to `herdr` on PATH.

## v0.4.1 — 2026-08-21

- A run that comes due while the machine is asleep no longer dies on waking.
  Creating its worktree can return a second before the pane's shell is at a
  prompt, and the agent was started into it immediately: herdr refused, and the
  run was recorded as failed having done nothing at all. The runner now waits
  for the shell, for up to two minutes. Every other start failure still fails
  the run immediately — a misspelled agent kind will not fix itself.
- A failed run says why it failed. When the herdr CLI exited without printing
  anything, the history recorded a bare `worktree create:` — enough to know the
  run had failed and nothing more. It now reports the exit status, the signal
  that killed it, or that the binary was not found.

## v0.4.0 — 2026-08-20

- `herdr-automations cleanup` removes the worktrees left by runs whose work
  already landed — merged branches, and runs that produced no commit. Runs with
  a workspace still open, or with commits that exist nowhere else, are kept and
  told why. It asks before removing anything and never runs on a schedule.
- A `workflow:` automation now reports what actually happened. It used to record
  `done` as soon as the command was typed into the pane — including when
  herdr-workflows was not installed at all. The runner now refuses to start when
  `hwf` is missing, waits for the workflow to finish, and fails the run on a
  non-zero exit.
- The board cleans up too: `c` scans, says how many worktrees are finished with,
  and waits for `y/n` before removing anything.
- `list` says how many run worktrees exist and how many still have a workspace
  open: the ones nobody has read.

## v0.3.0 — 2026-08-19

- `model:` per automation, passed to the agent as `--model`. An agent kind whose
  executable has no such flag is rejected when the file loads, not at 3am.
- `list` shows the model of every automation, and says `agent default` where none
  was set, so an unattended run on an unintended model is visible.
- Schedules that come due at the same minute are reported: the wizard warns while
  the cron is still being chosen, `list` reports the week ahead. Nothing is
  serialised — Herdr runs them all, as the cron says.
- The wizard asks for a model every time.

## v0.2.1 — 2026-08-17

- A run no longer fails when the agent was slow to accept the prompt: the runner
  checks whether the agent actually started working before giving up. Agents
  loading MCP servers on a freshly woken machine were the common case.

## v0.2.0 — 2026-08-17

- Occurrences are computed off the wall clock. A run due while the laptop slept
  now fires on wake within `catch_up_minutes` instead of vanishing; anything
  later is recorded as `missed` rather than silently dropped.
- `install-skill` symlinks the bundled skill into `~/.claude/skills`, which is
  the only place agents look.
- Agent names are slugified like branch names, so an automation whose name has
  spaces or punctuation no longer fails to start.

## v0.1.1 — 2026-08-16

- Prebuilt, checksum-verified binaries for macOS and Linux (arm64/amd64):
  installing no longer needs a Go toolchain.
