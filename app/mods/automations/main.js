// Automations: scheduled agent prompts (herdr-automations), as a side panel.
//
// Everything goes through the herdr-automations CLI (`… --json`): this mod
// never reads or writes automations.yaml or history.jsonl itself. The files
// are watched only to know when to ask again.
//
// Every machine Herdr is connected to can run its own scheduler. Each one the
// CLI answers on is a host: its automations, history and scheduler, asked
// through `exec(…, { on: machine })`. This computer is the host whose machine
// is null and is always shown; another machine shows once its CLI answers.
// With one host the panel looks as it always has; with more, automations are
// grouped by machine and a new one picks where it runs.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { exec, hc, home, theme, terminals, spaces, machines, run, notify, pickFolder, watchFolder, knownAgents } from "herdr";

const PRESETS = [
  ["Hourly", "0 * * * *"],
  ["Every morning", "0 9 * * *"],
  ["Weekdays 9:00", "0 9 * * 1-5"],
  ["Mondays 9:00", "0 9 * * 1"],
  ["Fridays 17:00", "0 17 * * 5"],
];
// The agents hc can hand a prompt to and watch to the end (config.KindTakesPromptArg).
// The form offers the ones installed on the automation's machine.
const AGENTS = ["claude", "codex", "pi", "copilot"];
const WORKSPACES = [["worktree", "New worktree"], ["root", "Repo root"], ["existing", "Existing space"]];
const FINISHED = new Set(["done", "failed", "cancelled"]);
// The herdr API names no platform; a Windows home starts with a drive letter.
const isWindows = (dir) => /^[A-Za-z]:[\\/]/.test(dir ?? "");
const WINDOWS_MAX_COMMAND_LINE = 32767; // characters, the terminating NUL included
// Upper bound of the Windows command line exec builds from argv: each argument
// quoted, each " or \ possibly escaped by a backslash, a space between.
const commandLineLength = (argv) => argv.reduce((n, a) => n + a.length + (a.match(/["\\]/g)?.length ?? 0) + 3, 0);
// A machine without the CLI is asked again after this, so installing it there
// brings the machine in without reopening the panel.
const REPROBE_MS = 5 * 60 * 1000;
// One that couldn't be asked at all (not connected yet) is asked again sooner.
const RETRY_MS = 30 * 1000;
const PROBE_TIMEOUT_MS = 10000;
// How long after the panel opens a machine Herdr is still connecting to is
// waited for (fast refreshes, "Loading…") before it counts as not there.
const CONNECT_GRACE_MS = 60 * 1000;

const human = (cron) => PRESETS.find(([, c]) => c === cron)?.[0] ?? cron;
// `~` only for base itself or a path inside it: /home/al must not shorten /home/alice.
const tilde = (p, base) => (p && base && (p === base || p.startsWith(base + "/") || p.startsWith(base + "\\"))
  ? "~" + p.slice(base.length) : p ?? "");
// An element id from parts that may contain any character (machine and
// automation names both allow `-`), so two rows never share one.
const idOf = (kind, ...parts) => `${kind}:${JSON.stringify(parts)}`;
// The app writes another machine's terminal and space ids as `<machine>/<id>`;
// that machine's own files and labels use the bare id.
const machineOf = (address) => (address?.includes("/") ? address.slice(0, address.indexOf("/")) : null);
function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function until(iso) {
  const s = (Date.parse(iso) - Date.now()) / 1000;
  if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))}m`;
  const d = new Date(iso), hm = d.toTimeString().slice(0, 5);
  if (s < 86400 && d.getDate() === new Date().getDate()) return `today ${hm}`;
  // Spelled out: the mod runtime ignores toLocaleDateString's options.
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${hm}`;
}
function duration(sec) {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h${String(Math.round((sec % 3600) / 60)).padStart(2, "0")}`;
}

export default class Automations extends View {
  init(_props, cx) {
    // machine ("" for this computer) → { machine, key, label, home, bin, list, runs, error, known, probed }
    // list: `ls --json`, runs: `history --json`, known: run ids already seen, to toast only new failures.
    this.hosts = new Map();
    this.view = { kind: "list" }; // list | detail {host, name} | form
    this.note = null;
    this.handle = cx.focus_handle();
    this.opened = Date.now();
    // This computer's folders are known once its CLI has answered, which may
    // be after a later probe: watch them from then on.
    this.localListed = new Promise((resolve) => { this.onLocalListed = resolve; });
    cx.spawn((cx) => this.refresh(cx));
    cx.spawn(async (cx) => { await this.localListed; this.watch(cx); });
    cx.timer.every(30000, (cx) => this.refresh(cx)); // next-run times, schedulers, other machines
    // While Herdr is still connecting to machines (after the app starts),
    // look again soon rather than in 30s, but only for machines not yet
    // loaded. Once all are asked, or the grace period is over, this does nothing.
    cx.timer.every(3000, (cx) => { if (this.undecided()) this.refresh(cx, { fresh: true }); });
  }

  host(key) { return this.hosts.get(key); }

  // Hosts to draw, this computer first. A machine shows once its CLI has
  // answered, and while Herdr still knows the machine. This computer without
  // the CLI shows only while no other machine has it, saying what is wrong:
  // beside machines that do, it is just one that schedules nothing.
  shown() {
    const known = new Set([null, ...machines().map((m) => m.name)]);
    const hosts = [...this.hosts.values()].filter((h) => known.has(h.machine) && h.bin);
    const elsewhere = hosts.some((h) => h.machine !== null);
    return hosts.filter((h) => h.found || (!elsewhere && !this.undecided()));
  }

  // Another machine Herdr is still connecting to, or hasn't been asked yet.
  // Until each has answered, this computer lacking the CLI is no news: the
  // panel says "Loading…" rather than what failed here. A machine still
  // connecting after the grace period is not waited for any more.
  undecided() {
    const connecting = Date.now() - this.opened < CONNECT_GRACE_MS;
    return machines().some((m) => {
      if (m.name === null) return false;
      const h = this.hosts.get(m.name);
      return (m.layout === "loading" && connecting) || (m.layout === "ready" && (!h || !h.probed || h.probing));
    });
  }

  multi() { return this.shown().length > 1; }

  // A machine's host, its CLI asked for once, and again every few minutes
  // while it has none. found: the CLI answered (bin may be a guess without).
  async discover(machine) {
    const key = machine ?? "";
    let h = this.hosts.get(key);
    if (!h) {
      h = { machine, key, label: machine ?? "This computer", home: null, path: null, bin: null, found: false, unreached: false,
        list: null, runs: [], error: null, known: null, probed: 0, probing: null };
      this.hosts.set(key, h);
    }
    // One probe at a time per machine; overlapping refreshes wait for it.
    if (!h.found && !h.probing && Date.now() - h.probed >= (h.unreached ? RETRY_MS : REPROBE_MS)) {
      h.probed = Date.now();
      h.probing = this.locate(h)
        .then(() => { h.unreached = false; }, () => { h.bin = null; h.unreached = true; })
        .finally(() => { h.probing = null; });
    }
    if (h.probing) await h.probing;
    return h;
  }

  // The CLI on PATH, else where this platform's installer puts it: install.ps1
  // on Windows, install.sh and the dev symlink elsewhere. %LOCALAPPDATA% is
  // assumed at its default: the herdr API exposes no environment. On another
  // machine PATH is herdr-core's there, which rarely has ~/.local/bin.
  async locate(h) {
    h.home = h.machine === null ? home() : await this.remoteHome(h.machine);
    if (h.machine !== null && !isWindows(h.home)) h.path = await this.remotePath(h.machine);
    const fallback = isWindows(h.home) ? `${h.home}\\AppData\\Local\\Programs\\herdr-automations\\herdr-automations.exe`
      : `${h.home}/.local/bin/herdr-automations`;
    for (const bin of ["herdr-automations", fallback]) {
      try {
        if ((await this.execCli(h, bin, ["version"], PROBE_TIMEOUT_MS)).code === 0) { h.bin = bin; h.found = true; return; }
      } catch {}
    }
    // This computer keeps the fallback, so the panel says what failed.
    if (h.machine === null) h.bin = fallback;
  }

  // Another machine's PATH as a terminal there has it. herdr-core's own PATH
  // there rarely has ~/.local/bin or the agents, and `run` hands the CLI's
  // PATH to the agent it starts: without this, Run now fails to find claude
  // where the scheduler (which kept the PATH it was installed with) finds it.
  // The marker skips whatever the shell's startup prints. Null: use exec's.
  async remotePath(machine) {
    for (const flags of ["-lic", "-lc"]) {
      try {
        const r = await exec("sh", ["-c", `exec "\${SHELL:-/bin/sh}" ${flags} 'printf "\\n__PATH__%s\\n" "$PATH"' </dev/null`],
          { on: machine, timeout: PROBE_TIMEOUT_MS });
        const path = r.stdout.match(/__PATH__(.*)/)?.[1]?.trim();
        if (path) return path;
      } catch {}
    }
    return null;
  }

  // A program on h's machine, with that machine's PATH when known.
  execCli(h, bin, args, timeout) {
    const opts = { on: h.machine, ...(timeout ? { timeout } : {}) };
    return h.path ? exec("env", [`PATH=${h.path}`, bin, ...args], opts) : exec(bin, args, opts);
  }

  // exec starts in that machine's home; ask its shell where that is. A
  // machine where sh runs is not Windows, even with HOME unset.
  async remoteHome(machine) {
    try {
      const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine, timeout: PROBE_TIMEOUT_MS });
      if (r.code === 0) return r.stdout;
    } catch {}
    const r = await exec("cmd", ["/c", "echo %USERPROFILE%"], { on: machine, timeout: PROBE_TIMEOUT_MS });
    const dir = r.stdout.trim();
    if (r.code !== 0 || !isWindows(dir)) throw new Error(`no home directory on ${machine}`);
    return dir;
  }

  // A program on h's machine: on its PATH, else in ~/.local/bin, where hc and
  // the agents install themselves.
  async execOn(h, name, args) {
    try {
      const r = await this.execCli(h, name, args);
      if (r.code !== 127) return r; // env's "not found"
    } catch (e) { if (h.machine === null || isWindows(h.home)) throw e; }
    return await this.execCli(h, `${h.home}/.local/bin/${name}`, args);
  }

  async cli(h, args) {
    const r = await this.execCli(h, h.bin, args);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^error: /, ""));
    return r.stdout;
  }

  // Every machine on this connection, each found and asked on its own and
  // redrawn as it answers, so a slow one doesn't hold the rest. One whose
  // layout is still loading waits for the next round; one Herdr can't reach
  // is skipped, as asking would only wait out a timeout. fresh: only machines
  // found but not loaded yet, for the fast refresh while machines connect.
  async refresh(cx, { fresh = false } = {}) {
    const ready = [null, ...machines().filter((m) => m.name !== null && m.layout === "ready").map((m) => m.name)];
    const unreachable = new Set(machines().filter((m) => m.layout === "unavailable").map((m) => m.name));
    for (const name of unreachable) {
      const h = this.hosts.get(name ?? "");
      if (h?.bin) h.error = "unreachable";
    }
    const discovering = ready.map((machine) => this.discover(machine)), discovered = Promise.all(discovering);
    await Promise.all(discovering.map(async (pending) => {
      const h = await pending;
      // Whether a host without the CLI shows depends on the others: wait for
      // them, and don't ask it while it is hidden.
      if (!h.found) await discovered;
      if (fresh && (h.list || !h.found)) return;
      await this.load(cx, h);
    }));
    cx.notify();
  }

  // One host's automations and runs, if it is shown. Actions and the folder
  // watcher reload only their own host, so a slow machine holds up no other.
  async load(cx, h) {
    if (!h?.bin || !this.shown().includes(h)) return;
    // Loads overlap (the timer, the watcher, each action's): one that
    // started earlier but answers later must not put back an older state,
    // such as "paused" after a quick pause and resume.
    const seq = (h.asked = (h.asked ?? 0) + 1);
    try {
      const list = JSON.parse(await this.cli(h, ["ls", "--json"]));
      const runs = JSON.parse(await this.cli(h, ["history", "--json"]));
      if (seq < (h.applied ?? 0)) return;
      h.applied = seq; h.list = list; h.runs = runs; h.error = null;
      this.announce(h);
      if (h.machine === null) this.onLocalListed();
    } catch (e) {
      if (seq < (h.applied ?? 0)) return;
      h.applied = seq; h.error = String(e.message ?? e);
    }
    cx.notify();
  }

  // This computer's config and state folders: a change there is a change to
  // show. Another machine's can't be watched from here; the 30s refresh asks.
  watch(cx) {
    const list = this.host("")?.list;
    const dirs = [list?.config?.replace(/\/[^/]+$/, ""), list?.state].filter(Boolean);
    for (const dir of dirs) cx.spawn(async (cx) => {
      for (;;) { try { await watchFolder(dir); } catch { return; } await this.load(cx, this.host("")); }
    });
  }

  // A failure finds you (ADR 0007): toast runs that failed or were missed
  // since this copy started. The first read only learns what is there.
  announce(h) {
    const ids = new Set(h.runs.map((r) => r.run_id));
    if (h.known) for (const r of h.runs) {
      if (h.known.has(r.run_id) || !(r.status === "failed" || r.status === "missed")) continue;
      const terminal = this.address(h, r.terminal);
      notify({
        title: `${r.automation}${h.machine ? ` on ${h.machine}` : ""} ${r.status === "failed" ? "failed" : "missed a run"}`,
        body: r.error ?? "", level: r.status === "failed" ? "error" : "warning",
        ...(terminal && this.live(terminal) ? { action: { name: "pane.focus", args: { terminal } } } : {}),
      });
    }
    h.known = ids;
  }

  // A run's terminal as the app names it: `t7` on a machine named `build` is `build/t7` here.
  address(h, terminal) { return terminal && h.machine && !terminal.includes("/") ? `${h.machine}/${terminal}` : terminal; }
  // A space id as h's machine names it, for `workspace_id`.
  localId(h, id) { return h.machine && id.startsWith(`${h.machine}/`) ? id.slice(h.machine.length + 1) : id; }

  live(address) { return terminals().find((t) => t.address === address && t.state === "live"); }
  liveFor(h, name) {
    return terminals().find((t) => t.labels?.automation === name && t.state === "live" && machineOf(t.address) === h.machine);
  }

  act(cx, h, args, then) {
    this.note = null;
    cx.spawn(async (cx) => {
      try { await this.cli(h, args); then?.(); } catch (e) { this.note = `${h.machine ? h.machine + ": " : ""}${String(e.message ?? e)}`; }
      await this.load(cx, h);
    });
  }

  // Run now. Here `run --bg` detaches the run from the panel. On another
  // machine herdr-core ends whatever an exec started once it returns,
  // detached or not, so the run gets a terminal of its own there instead:
  // herdr-core keeps it, removes it when the run ends, and Herdr doesn't
  // show it (no space labels). The run's own space shows as usual.
  start(cx, h, name) {
    if (h.machine === null) return this.act(cx, h, ["run", name, "--bg"]);
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        const argv = h.path ? ["env", `PATH=${h.path}`, h.bin, "run", name] : [h.bin, "run", name];
        const r = await this.execOn(h, "hc", ["run", "--bg", "--rm", "--no-parent", "--json", "--", ...argv]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) { this.note = `${h.machine}: ${String(e.message ?? e)}`; }
      await this.load(cx, h);
    });
  }

  open(h, run_, cx) {
    if (!run_.seen && FINISHED.has(run_.status)) this.act(cx, h, ["seen", run_.run_id]);
    const terminal = this.address(h, run_.terminal);
    if (terminal && this.live(terminal)) run("pane.focus", { terminal });
    else { this.view = { kind: "detail", host: h.key, name: run_.automation }; cx.notify(); }
  }

  // ---- form ----

  // h: the machine of the automation to edit, or for a new one the first
  // shown machine, loaded ones first; the form can move a new one to another.
  // Alone, this computer opens the form even without the CLI, which then says so.
  edit(h, original, cx) {
    h ??= this.shown().find((x) => x.list) ?? this.shown()[0];
    if (!h) return;
    const a = h.list?.automations.find((x) => x.name === original) ?? {
      name: "", cron: "0 9 * * 1-5", repo: "", workspace: "worktree", agent: "claude", prompt: "", timeout_minutes: 60,
    };
    const field = (value, placeholder) => {
      const s = InputState.new({ placeholder, value: value ?? "" });
      s.on("change", (_e, cx) => this.preview(cx));
      return s;
    };
    this.form = {
      host: h.key, original, workspace: a.workspace ?? "worktree", workspace_id: a.workspace_id ?? "",
      close: a.close_workspace === "on-success" && a.workspace !== "existing",
      agent: a.template ? "" : a.agent ?? "claude", template: a.template ?? "",
      name: field(a.name, "issue-triage"), cron: field(a.cron, "0 9 * * 1-5"), repo: field(tilde(a.repo, h.home), "~/Projects/myapp"),
      model: field(a.model, "agent default"), timeout: field(String(a.timeout_minutes ?? 60), "60"),
      mcp: field(tilde(a.mcp_config, h.home), "optional: path to an MCP servers JSON"),
      prompt: TextareaState.new({ placeholder: "What should the agent do each time?", value: a.prompt ?? "" }),
      templates: null, installed: null, result: null, seq: 0,
    };
    this.form.prompt.set_auto_grow(4, 12);
    this.form.prompt.on("change", (_e, cx) => this.preview(cx));
    this.view = { kind: "form" };
    this.offer(cx);
    this.preview(cx);
  }

  // What the form's machine can run: its installed agents and hc templates.
  offer(cx) {
    const f = this.form, h = this.host(f.host), key = f.host;
    f.templates = null; f.installed = null;
    cx.spawn(async (cx) => {
      let templates = [], installed = null;
      try {
        const r = h.machine === null ? await hc(["templates", "--json"]) : await this.execOn(h, "hc", ["templates", "--json"]);
        templates = JSON.parse(r.stdout).templates ?? [];
      } catch {}
      try { installed = (await knownAgents({ on: h.machine })).filter((a) => a.installed).map((a) => a.key); } catch {}
      if (this.form === f && f.host === key) { f.templates = templates; f.installed = installed; cx.notify(); }
    });
  }

  // A new automation moved to another machine: its spaces, agents and
  // templates are that machine's. Paths stay as typed; `~` is that home.
  retarget(key, cx) {
    const f = this.form;
    if (!this.host(key) || key === f.host) return;
    f.host = key; f.workspace_id = "";
    this.offer(cx);
    this.preview(cx);
    cx.notify();
  }

  entry() {
    const f = this.form, h = this.host(f.host), num = parseInt(f.timeout.value(), 10);
    const expand = (p) => (p.startsWith("~/") && h.home ? h.home + p.slice(1) : p);
    return {
      name: f.name.value().trim(), cron: f.cron.value().trim(), repo: expand(f.repo.value().trim()),
      workspace: f.workspace, workspace_id: f.workspace === "existing" ? f.workspace_id : "",
      close_workspace: f.close && f.workspace !== "existing" ? "on-success" : "never",
      agent: f.template ? "" : f.agent, template: f.template, model: f.template ? "" : f.model.value().trim(),
      prompt: f.prompt.value(), mcp_config: expand(f.mcp.value().trim()), timeout_minutes: Number.isFinite(num) ? num : 0,
    };
  }

  async put(dryRun) {
    const f = this.form, h = this.host(f.host);
    if (!h?.bin) throw new Error("herdr-automations is not installed there.");
    const args = ["put", ...(f.original ? ["--original", f.original] : []), ...(dryRun ? ["--dry-run"] : []),
      "--entry", JSON.stringify(this.entry())]; // exec has no stdin
    // Windows refuses a longer command line before the CLI starts, with a bare
    // "filename too long": say why here. Never cut the prompt to fit.
    const size = commandLineLength([h.bin, ...args]);
    if (isWindows(h.home) && size >= WINDOWS_MAX_COMMAND_LINE)
      throw new Error(`Too long for Windows: ${size} characters on the command line, the limit is ${WINDOWS_MAX_COMMAND_LINE - 1}. Shorten the prompt.`);
    const r = await this.execCli(h, h.bin, args);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    return JSON.parse(r.stdout);
  }

  preview(cx) {
    const f = this.form, seq = ++f.seq;
    cx.spawn(async (cx) => {
      let result;
      try { result = await this.put(true); } catch (e) { result = { problem: String(e.message ?? e) }; }
      if (this.form === f && seq === f.seq) { f.result = result; cx.notify(); }
    });
  }

  save(cx) {
    const f = this.form;
    cx.spawn(async (cx) => {
      try {
        const res = await this.put(false);
        if (res.problem) f.result = res;
        else { this.view = { kind: "detail", host: f.host, name: this.entry().name }; this.form = null; }
      } catch (e) { f.result = { problem: String(e.message ?? e) }; }
      await this.load(cx, this.host(f.host));
    });
  }

  // ---- render ----

  render(cx) {
    const t = theme(), hosts = this.shown(), multi = hosts.length > 1;
    const body = this.view.kind === "form" && this.form ? this.renderForm(t, cx)
      : this.view.kind === "detail" ? this.renderDetail(t, cx) : this.renderList(t, cx);
    const problems = [...hosts.filter((h) => h.error).map((h) => (multi ? `${h.label}: ${h.error}` : h.error)), this.note].filter(Boolean);
    return v_flex().id("automations").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .child(this.header(t, cx))
      .children(hosts.filter((h) => h.list && !h.list.scheduler).map((h) => this.banner(h, t, multi)))
      .children(problems.map((p) => div().px(14).py(6).text_size(12).text_color(t.ansi1).child(p)))
      .child(div().id("automations-body").flex_1().min_h(0).overflow_y_scrollbar().child(body));
  }

  button(id, label, t, onClick, opts = {}) {
    return h_flex().id(id).h(opts.h ?? 26).px(opts.px ?? 9).flex_none().items_center().justify_center().rounded(7).text_size(12)
      .bg(opts.solid ? t.solid : t.raised).text_color(opts.solid ? t.solid_foreground : opts.danger ? t.ansi1 : t.foreground)
      .border_1().border_color(opts.solid ? t.solid : t.border).cursor_pointer().hover((s) => s.opacity(0.85))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => onClick(cx)).child(label);
  }

  pills(id, options, value, t, pick) {
    return h_flex().flex_wrap().gap(5).children(options.map(([v, label]) =>
      h_flex().id(`${id}-${v}`).h(24).px(8).items_center().rounded(6).text_size(12).cursor_pointer()
        .bg(v === value ? t.selected : t.raised).text_color(v === value ? t.foreground : t.muted)
        .border_1().border_color(v === value ? t.accent : t.border).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => pick(v, cx)).child(label)));
  }

  switch_(id, on, t, toggle) {
    return h_flex().id(id).w(30).h(17).flex_none().rounded(9).p(2).cursor_pointer().bg(on ? t.accent : t.input)
      .when(on, (el) => el.justify_end()).on_click((_e, cx) => toggle(cx))
      .child(div().size(13).rounded(7).bg(t.background));
  }

  // The switch holds or releases every machine's automations at once.
  header(t, cx) {
    const hosts = this.shown().filter((h) => h.list);
    const paused = hosts.length > 0 && hosts.every((h) => h.list.paused);
    const some = !paused && hosts.some((h) => h.list.paused);
    const back = this.view.kind !== "list";
    return h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .when(back, (el) => el.child(this.button("back", "‹", t, (cx) => { this.view = { kind: "list" }; this.form = null; cx.notify(); }, { px: 7 })))
      .child(div().font_semibold().child("Automations"))
      .child(div().flex_1())
      .when(hosts.length > 0, (el) => el
        .child(div().text_size(11).text_color(paused || some ? t.blocked : t.dim).child(paused ? "All paused" : some ? "Partly paused" : "Active"))
        .child(this.switch_("pause-all", !paused, t, (cx) => { for (const h of hosts) this.act(cx, h, [paused ? "resume" : "pause", "--all"]); })))
      .when(!back, (el) => el.child(this.button("new", "+", t, (cx) => this.edit(null, null, cx), { px: 8 })));
  }

  banner(h, t, multi) {
    return h_flex().px(14).py(8).gap(8).items_center().bg(t.blocked + "22").border_b(1).border_color(t.border)
      .child(div().flex_1().text_size(12).child(`Scheduler stopped${multi ? ` on ${h.label}` : ""}: nothing will run on time.`))
      .child(this.button(idOf("start", h.key), "Start", t, (cx) => this.act(cx, h, ["service", "install"]), { solid: true }));
  }

  dot(h, a, t) {
    const live = this.liveFor(h, a.name);
    const color = live ? (live.status === "blocked" ? t.blocked : t.working)
      : a.disabled || h.list.paused ? t.dim : a.last?.status === "failed" || a.last?.status === "missed" ? t.ansi1 : t.ansi2;
    return div().size(8).rounded(4).flex_none().bg(color);
  }

  renderList(t, cx) {
    const hosts = this.shown().filter((h) => h.list), multi = this.multi();
    if (!hosts.length) return div().p(14).text_color(t.dim).child(this.shown().some((h) => h.error) ? "" : "Loading…");
    const inbox = hosts.flatMap((h) => h.runs.filter((r) => FINISHED.has(r.status) && !r.seen).map((r) => ({ h, r })))
      .sort((x, y) => Date.parse(y.r.at) - Date.parse(x.r.at)).slice(0, 20);
    const section = (label, n) => h_flex().px(14).pt(12).pb(4).gap(6).items_center().text_size(11).font_semibold().text_color(t.dim)
      .child(label).when(n > 0, (el) => el.child(div().px(5).rounded(4).bg(t.raised).child(String(n))));
    const col = v_flex().pb(10);
    col.child(section("INBOX", inbox.length).when(inbox.length > 0, (el) => el.child(div().flex_1())
      .child(div().id("seen-all").font_normal().cursor_pointer().hover((s) => s.text_color(t.foreground))
        // Every machine with an unseen run, not only those in the 20 shown.
        .on_click((_e, cx) => {
          for (const h of hosts.filter((x) => x.runs.some((r) => FINISHED.has(r.status) && !r.seen))) this.act(cx, h, ["seen", "--all"]);
        }).child("Mark all read"))));
    if (!inbox.length) col.child(div().px(14).py(4).text_size(12).text_color(t.dim).child("Nothing new."));
    for (const { h, r } of inbox) col.child(this.inboxRow(h, r, t, multi));
    col.child(section("AUTOMATIONS", 0));
    for (const h of hosts) {
      if (multi) col.child(div().px(14).pt(8).pb(2).text_size(11).font_semibold().text_color(t.muted).child(h.label));
      if (!h.list.automations.length && !h.list.invalid.length)
        col.child(div().px(14).py(4).text_size(12).text_color(t.dim).child(multi ? "None yet." : "None yet. + creates one."));
      for (const a of h.list.automations) col.child(this.row(h, a, t));
      for (const d of h.list.invalid) col.child(v_flex().mx(8).my(2).px(8).py(6).rounded(7).bg(t.ansi1 + "18")
        .child(div().text_size(12).font_semibold().child(d.name || `line ${d.line}`))
        .child(div().text_size(11).text_color(t.muted).child(d.message)));
    }
    return col;
  }

  inboxRow(h, r, t, multi) {
    const ok = r.status === "done", color = ok ? t.ansi2 : r.status === "failed" ? t.ansi1 : t.dim;
    const terminal = this.address(h, r.terminal);
    return v_flex().id(idOf("inbox", h.key, r.run_id)).mx(8).px(8).py(6).gap(2).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.open(h, r, cx))
      .child(h_flex().gap(6).items_center()
        .child(div().size(7).rounded(4).flex_none().bg(color))
        .child(div().flex_1().min_w(0).truncate().child(r.automation))
        .when(multi, (el) => el.child(div().text_size(11).text_color(t.dim).child(h.label)))
        .child(div().text_size(11).text_color(color).child(r.status))
        .child(div().text_size(11).text_color(t.dim).child(ago(r.at))))
      .child(div().pl(13).text_size(11).text_color(t.muted).truncate()
        .child(r.error || `${duration(r.seconds)}${terminal && this.live(terminal) ? " · open" : ""}`));
  }

  row(h, a, t) {
    const live = this.liveFor(h, a.name);
    const sub = live ? `running · ${live.status ?? "starting"}` : a.disabled ? "paused"
      : `${human(a.cron)} · ${h.list.paused ? "held" : until(a.next)}`;
    return v_flex().id(idOf("auto", h.key, a.name)).mx(8).px(8).py(7).gap(2).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.view = { kind: "detail", host: h.key, name: a.name }; cx.notify(); })
      .child(h_flex().gap(7).items_center().child(this.dot(h, a, t)).child(div().flex_1().min_w(0).truncate().font_semibold().child(a.name))
        .child(this.button(idOf("run", h.key, a.name), "▶", t, (cx) => this.start(cx, h, a.name), { px: 6, h: 22 })))
      .child(div().pl(15).text_size(11).text_color(t.muted).truncate().child(sub))
      .child(div().pl(15).text_size(11).text_color(t.dim).truncate().child(`${a.template ? "template " + a.template : a.agent + (a.model ? " · " + a.model : "")} · ${a.workspace}`));
  }

  renderDetail(t, cx) {
    const h = this.host(this.view.host);
    const a = h?.list?.automations.find((x) => x.name === this.view.name);
    if (!a) return div().p(14).text_color(t.dim).child("This automation is gone.");
    const runs = h.runs.filter((r) => r.automation === a.name && r.status !== "scheduled").slice(0, 30);
    const kv = (k, v) => h_flex().gap(8).text_size(12).child(div().w(78).flex_none().text_color(t.dim).child(k)).child(div().flex_1().min_w(0).truncate().child(v || "—"));
    const deleting = this.deleting === idOf("rm", h.key, a.name);
    return v_flex().p(14).gap(10)
      .child(h_flex().gap(8).items_center().child(this.dot(h, a, t)).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(a.name)))
      .child(h_flex().gap(6).flex_wrap()
        .child(this.button("d-run", "Run now", t, (cx) => this.start(cx, h, a.name), { solid: true }))
        .child(this.button("d-pause", a.disabled ? "Resume" : "Pause", t, (cx) => this.act(cx, h, [a.disabled ? "resume" : "pause", a.name])))
        .child(this.button("d-edit", "Edit", t, (cx) => this.edit(h, a.name, cx)))
        .child(this.button("d-rm", deleting ? "Confirm delete" : "Delete", t, (cx) => {
          if (!deleting) { this.deleting = idOf("rm", h.key, a.name); cx.notify(); return; }
          this.deleting = null;
          this.act(cx, h, ["rm", a.name], () => { this.view = { kind: "list" }; });
        }, { danger: true })))
      .child(v_flex().gap(4)
        .when(this.multi(), (el) => el.child(kv("Machine", h.label)))
        .child(kv("Schedule", `${human(a.cron)}${human(a.cron) !== a.cron ? ` (${a.cron})` : ""}`))
        .child(kv("Next", a.disabled ? "paused" : h.list.paused ? "held: all paused" : until(a.next)))
        .child(kv("Repo", tilde(a.repo, h.home)))
        .child(kv("Runs in", WORKSPACES.find(([w]) => w === a.workspace)?.[1] ?? a.workspace))
        .child(kv("Closes", a.close_workspace === "on-success" ? "after a successful run" : "stays open"))
        .child(kv(a.template ? "Template" : "Agent", a.template || `${a.agent}${a.model ? " · " + a.model : ""}`)))
      .child(div().p(8).rounded(7).bg(t.raised).text_size(12).text_color(t.muted).child(a.prompt || a.workflow || ""))
      .child(div().pt(4).text_size(11).font_semibold().text_color(t.dim).child("HISTORY"))
      .children(runs.length ? runs.map((r) => h_flex().id(idOf("h", h.key, r.run_id)).gap(8).px(6).py(4).rounded(6).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.open(h, r, cx))
        .child(div().w(66).flex_none().text_size(11).text_color(r.status === "done" ? t.ansi2 : r.status === "failed" || r.status === "missed" ? t.ansi1 : t.muted).child(r.status))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(r.error || (r.seconds ? duration(r.seconds) : "")))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(r.at))))
        : [div().text_size(12).text_color(t.dim).child("No runs yet.")]);
  }

  renderForm(t, cx) {
    const f = this.form, h = this.host(f.host);
    // Machines a new automation can go to, the form's own always among them.
    const machinesShown = this.shown().filter((x) => x.list || x === h);
    const label = (s) => div().pt(6).text_size(11).font_semibold().text_color(t.dim).child(s);
    const input = (id, state) => div().id(id).h(30).px(9).flex().items_center().rounded(7).border_1().border_color(t.input).bg(t.surface ?? t.background)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(state).h_full().w_full().text_size(12));
    const cron = f.cron.value().trim();
    const presets = [...PRESETS.map(([l, c]) => [c, l]), ["custom", "Custom"]];
    const preset = PRESETS.some(([, c]) => c === cron) ? cron : "custom";
    // Installed ones, and the entry's own agent even if it is not (any more).
    const offered = AGENTS.filter((a) => !f.installed || f.installed.includes(a) || a === f.agent);
    const agents = [...offered.map((a) => [a, a]), ...(f.templates ?? []).map((tp) => [`template:${tp.name}`, `${tp.name} (template)`])];
    const agentValue = f.template ? `template:${f.template}` : f.agent;
    const res = f.result;
    return v_flex().p(14).gap(4)
      .child(div().text_size(15).font_semibold().child(f.original ? `Edit ${f.original}` : "New automation"))
      // Where it runs: that machine's scheduler, folders and agents. An
      // automation stays on its machine; move one by making it anew.
      .when(machinesShown.length > 1 || h.machine !== null, (el) => el.child(label("MACHINE")).child(f.original
        ? div().text_size(12).child(h.label)
        : this.pills("f-host", machinesShown.map((x) => [x.key, x.label]), f.host, t, (v, cx) => this.retarget(v, cx))))
      .child(label("NAME")).child(input("f-name", f.name))
      .child(label("SCHEDULE")).child(this.pills("f-preset", presets, preset, t, (v, cx) => { if (v !== "custom") f.cron.set_value(v); this.preview(cx); cx.notify(); }))
      .child(input("f-cron", f.cron))
      .child(label("REPO")).child(h_flex().gap(6).child(div().flex_1().child(input("f-repo", f.repo)))
        // The system's folder picker only browses this computer.
        .when(h.machine === null, (el) => el.child(this.button("f-pick", "Choose…", t, (cx) => cx.spawn(async (cx) => {
          const dir = await pickFolder({ prompt: "Repository for this automation" });
          if (dir) { f.repo.set_value(tilde(dir, h.home)); this.preview(cx); }
          cx.notify();
        }), { h: 30 }))))
      .child(label("RUNS IN")).child(this.pills("f-ws", WORKSPACES, f.workspace, t, (v, cx) => { f.workspace = v; if (v === "existing") f.close = false; this.preview(cx); cx.notify(); }))
      .when(f.workspace === "existing", (el) => el.child(this.pills("f-space",
        // A local space may carry no machine at all rather than null.
        spaces().filter((s) => (h.machine === null ? !s.machine : s.machine === h.machine))
          .map((s) => [this.localId(h, s.id), s.name]), f.workspace_id, t,
        (v, cx) => { f.workspace_id = v; this.preview(cx); cx.notify(); })))
      .child(label("CLOSE WORKSPACE")).child(h_flex().gap(8).items_center().when(f.workspace === "existing", (el) => el.opacity(0.5))
        .child(this.switch_("f-close", f.close, t, (cx) => { if (f.workspace === "existing") return; f.close = !f.close; this.preview(cx); cx.notify(); }))
        .child(div().text_size(12).text_color(t.muted).child(f.workspace === "existing" ? "Not with a shared space" : "Close after a successful run")))
      .child(label("AGENT")).child(this.pills("f-agent", agents, agentValue, t, (v, cx) => {
        if (v.startsWith("template:")) { f.template = v.slice(9); f.agent = ""; } else { f.template = ""; f.agent = v; }
        this.preview(cx); cx.notify();
      }))
      .when(!f.template, (el) => el.child(label("MODEL")).child(input("f-model", f.model)))
      .child(label("PROMPT")).child(div().id("f-prompt").p(8).rounded(7).border_1().border_color(t.input)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(f.prompt).w_full().text_size(12)))
      .child(label("TIMEOUT (MINUTES)")).child(input("f-timeout", f.timeout))
      .child(label("MCP CONFIG")).child(input("f-mcp", f.mcp))
      .child(div().pt(8).text_size(12)
        .when(Boolean(res?.problem), (el) => el.text_color(t.ansi1).child(res.problem))
        .when(Boolean(res && !res.problem && res.next), (el) => el.text_color(t.muted)
          .child(`Next: ${res.next.map((n) => until(n)).join(", ")}`)))
      .child(h_flex().pt(8).gap(8).justify_end()
        .child(this.button("f-cancel", "Cancel", t, (cx) => {
          this.view = f.original ? { kind: "detail", host: f.host, name: f.original } : { kind: "list" }; this.form = null; cx.notify();
        }))
        .child(this.button("f-save", "Save", t, (cx) => this.save(cx), { solid: true })));
  }
}
