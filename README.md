<h1 align="center">charon</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/model-SubQ%20Savant%201.4-7E3FB2" alt="SubQ Savant 1.4">
  <img src="https://img.shields.io/badge/%23BuiltWithSavant-contest-black" alt="#BuiltWithSavant">
</p>

charon is an MCP server that finds the behaviour changes a dependency upgrade brings in silently. It gives SubQ Savant your whole app plus the library's full source at both versions, their diff and changelogs in one request, traces each changed default or ordering inside the library to the call sites it affects in your code, and proves each fix with your build, your tests and before-and-after probes.

Every risk must cite matching lines in both your code and the library. Citations that do not match are rejected, and every step is written to a hash-chained ledger.

<p align="center">
  <img src="assets/analyze.gif" alt="charon packing the marked 4.3.0 to 9.1.6 upgrade into one request and verifying the ledger" width="900">
  <br><sub>Packing a real marked upgrade into one request and verifying the ledger.</sub>
</p>

## Use as an MCP server

charon runs on macOS and Linux with Node 20 or later. Patch verification runs in Docker. The model is SubQ Savant through [OpenCode](https://opencode.ai), which serves `opencode/subq-savant-1.4-free` without an API key.

### 1. Install

```bash
git clone https://github.com/fozagtx/charon && cd charon
npm install && npm run build
node dist/src/cli.js doctor
```

`doctor` reports the sandbox (Docker, or bubblewrap on Linux) and the Savant backend. Start Docker before running a migration.

### 2. Connect OpenCode

The repository ships an `opencode.json`. Start OpenCode in the `charon` folder and it loads the server. To use charon from another project, add this entry with an absolute path:

```json
{
  "model": "opencode/subq-savant-1.4-free",
  "mcp": {
    "charon": {
      "type": "local",
      "command": ["node", "/absolute/charon/dist/src/mcp/server.js"],
      "environment": { "SAVANT_BACKEND": "opencode" }
    }
  }
}
```

The server exposes 14 tools, from `charon_start` to `charon_report` and `charon_ledger_verify`. The model never writes to your repository: risks and patches enter only through the `charon_submit_*` tools, which validate them first. [`AGENTS.md`](AGENTS.md) gives OpenCode the workflow.

### 3. Analyze your first upgrade

The bundled example is a small documentation site pinned to [marked](https://github.com/markedjs/marked) 4.3.0, upgrading to 9.1.6:

```bash
node dist/src/cli.js analyze examples/docsite --lib marked --from 4.3.0 --to 9.1.6
node dist/src/cli.js verify examples/docsite/.charon/runs/<run_id>
```

`analyze` reports risks without changing code. `migrate` takes the same arguments, then writes, tests and keeps only the patches that pass. `--stop-after pack` stops before the model is called.

## How a run works

1. **Intake.** The current version must be pinned exactly in the lockfile, or the run stops.
2. **Baseline.** The app is built and tested on the old version in a fresh sandbox copy with no network. Probes record return values, serialized output, ordering and errors at the affected call sites.
3. **Corpus.** Both library versions are fetched, diffed line by line, and indexed with tree-sitter to find every place your code uses a changed symbol.
4. **Behaviour changes.** Savant derives what changed from the library source itself, including changes the changelog does not mention, and traces each one to your call sites.
5. **Challenge.** A separate pass argues each risk away: an explicit override, a wrapper, an unreachable path, a test that already pins the behaviour. Dismissals need a verified citation.
6. **Patch and prove.** Each patch is applied to a fresh copy and must pass build, typecheck, tests and probes with no new failures. Patches that edit or skip tests, or touch files outside the app, are refused. Each patch gets at most two revisions.

`charon verify` recomputes the hash chain, re-hashes every artifact and checks that every state transition was legal.

## Measured results

On the bundled marked 4.3.0 to 9.1.6 upgrade, with the real npm packages:

| Measure | Result |
|---------|-------:|
| Packed request | 406,999 tokens (estimated), one request |
| Files dropped to fit | 0 |
| Ledger verification | passed (6 entries, 7 artifacts re-hashed) |

In a separate test the free OpenCode model returned a planted code from 2,010,299 input tokens ([galen context probe](https://github.com/fozagtx/galen#measured-results)), so this pack fits in one request. `charon probe-context` repeats the measurement on your machine.

The test suite has 67 tests: `npm test`.

## Commands

| Command | Purpose |
|---------|---------|
| `charon doctor` | Check the sandbox and Savant backend |
| `charon analyze <app> --lib <name> --from <v> --to <v>` | Report migration risks |
| `charon migrate <app> --lib <name> --from <v> --to <v>` | Report risks and apply verified patches |
| `charon verify <run_dir>` | Verify the hash chain, artifacts and transitions |
| `charon report <run_dir> --html report.html` | Copy the HTML report |
| `charon bench <case.json>` | Compare charon with codemod and retrieval baselines |
| `charon probe-context [tokens...]` | Measure how much context the model accepts |

After `npm link`, `charon` and `charon-mcp` are on your path. Otherwise use `node dist/src/cli.js`.

Licensed under [MIT](LICENSE).
