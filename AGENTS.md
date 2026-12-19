# Charon for OpenCode agents

Charon is a migration-risk engine exposed as the MCP server `charon` (tools are named `charon_*`). Savant reasoning happens INSIDE the server (it calls the free `opencode/subq-savant-1.4-free` model itself; no API key). You drive the state machine; you never write findings yourself.

## Workflow (call in this order, one tool per step, pass the same `run_id`)
1. `charon_start` {app, lib, from, to, mode: "analyze"}. Example app: `examples/docsite`, lib `marked`, from `4.3.0`, to `9.1.6`. Refuses with R7 if the lockfile does not pin `from` exactly.
2. `charon_baseline`. Needs a running Docker daemon. If it returns `blocked`, that run is FAILED: do not invent results; start a new run and call `charon_baseline` with `skip: true` (recorded in the ledger as `baseline_skipped`; analysis proceeds, sandbox/patch verification stays unavailable).
3. `charon_build_corpus`, then `charon_pack`.
4. `charon_submit_deltas` (omit `payload`: the server asks Savant), then `charon_submit_risks`, then `charon_submit_narrative`.
5. migrate mode only: `charon_submit_patch`, `charon_verify_patch` (sandbox).
6. `charon_report`, then `charon_ledger_verify` with the run directory.

## Rules
- Report exactly what the tools return: accepted and rejected items, gate results, `refused`/`blocked` payloads. Never fabricate a result, never paraphrase a failure into a success.
- A `refused` result (R7, R10, ...) or `blocked` result is final for that step; fix the cause or stop.
- `charon_get_evidence` {run_dir, ref} shows exact anchored lines for any citation.
