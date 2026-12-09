# ADR 0015 — a per-automation `env:` through env(1)

**Status**: accepted · **Date**: 2026-12-09 · #37

## Context

hc starts an agent without the user's shell setup. An agent whose shebang is
`#!/usr/bin/env node` (pi, claude, codex…), installed through nvm, fnm, volta or
asdf, exits 127 with `env: node: No such file or directory`. `hc run` has no
`--env` flag.

## Decision

An optional `env:` map (string to string) on an automation, `backend: hc` only.
The host runs `env -- K=V … agent …`, keys sorted so the argv is deterministic.
Values go through as written; a whole `$PATH` or `${PATH}` is replaced once, at
launch, by the scheduler's PATH (`$PATH_OLD` stays literal).

`config.Load()` reports a Diagnostic, the other entries still loading (ADR 0005),
for a name that is empty or has `=` or whitespace, and for `env:` under
`herdr` or `auto`, with `template:`, or on Windows, which has no `env` command
(ADR 0013).

## Why

The user states the one fact only they know, where node lives, and nothing runs
in a shell. `--` lets a name starting with `-` through. A template is an hc
name, not an executable, so it cannot be prefixed.

## Rejected

- **Launching through `zsh -ic`**: loads the whole interactive profile at 3am,
  slow and fragile, and quoting the prompt through a shell is a hazard.
- **Auto-detecting nvm/fnm/volta/asdf**: one detector per manager, each
  guessing which version wins; it breaks the next time one moves.
