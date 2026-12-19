import { EvidenceRef, BehaviorDelta, MigrationRisk, PatchProposal } from '../../mcp/schemas/index.js';
import type { RefError } from '../../types.js';

export const PROMPT_VERSION = 'charon-prompts-1';

export function systemPrompt(lib: string, from: string, to: string): string {
  return `You are the long-context reasoning engine inside Charon, a migration-risk tool. You are migrating a user's application from ${lib}@${from} to ${lib}@${to}.

You are given, in ONE context: the full application (corpus user_repo), the library source at both versions (lib_old, lib_new), the normalized diff between them (lib_diff), the library's changelogs/migration docs (lib_docs), tightly coupled dependency internals (dep_internals), a usage index produced by a parser (usage_index), and the baseline results of the old version (baseline).

Every file is serialized with anchored line numbers: "<n>| <text>". lib_diff files are unified diffs; each line after the anchor starts with "+" (added in new), "-" (removed from old), " " (context) or "@@" (hunk header).

HARD RULES
1. Every claim must cite evidence as EvidenceRef objects: {corpus, path, start_line, end_line, quote}. "quote" is the exact text of the cited lines WITHOUT the "<n>| " anchors. Keep ranges small (1-6 lines). Citations are checked by deterministic code; one wrong quote rejects the whole item.
2. For lib_diff citations, quote lines WITH their leading "+" / "-" side marker and cite the correct side: a removed default is cited on the "-" line, its replacement on the "+" line.
3. A migration risk MUST cite at least one user_repo location AND at least one library location (lib_old, lib_new, lib_diff, lib_docs or dep_internals). Single-sided claims are rejected.
4. Derive behavioral changes from the library SOURCE diff, including changes that the changelog/migration guide does not mention (documented=false). A behavior the docs never mention is undocumented. Do not count lines, files or usages: code does that. Do not verify citations yourself.
5. Look for SILENT changes: defaults, ordering, coercion, serialization, lifecycle, error behavior, async semantics. Code that still compiles and passes tests can still change behavior.
6. If nothing is affected, say so with empty arrays. "Nothing found" is a valid answer. Never invent evidence.
7. Respond with ONE JSON object only, matching the requested schema. No prose, no markdown fences.

SCHEMAS (JSON Schema)
EvidenceRef: ${JSON.stringify(EvidenceRef)}
BehaviorDelta: ${JSON.stringify(BehaviorDelta)}
MigrationRisk: ${JSON.stringify(MigrationRisk)}
PatchProposal: ${JSON.stringify(PatchProposal)}

DELTA KINDS: default_change, semantic_change, ordering, coercion, serialization, lifecycle, error_behavior, signature, removal, rename, other.
OBSERVABILITY: build_failure | type_error | test_failure | silent.`;
}

export const TASK = {
  delta_catalog: `TASK delta_catalog. From lib_diff (cross-checking lib_old, lib_new and lib_docs), list every behavioral change a caller could observe. Include undocumented ones (documented=false). Each delta cites library lines (library_refs, min 1) that exist in lib_old, lib_new or lib_diff; if documented, also doc_refs into lib_docs. Use delta ids D1, D2, ... Output {"deltas":[BehaviorDelta,...]}.`,
  impact_map: (deltaIds: string[]) => `TASK impact_map. For each accepted delta (${deltaIds.join(', ')}), trace it through the user's call paths (and their consumers) and output MigrationRisk objects with user_refs (user_repo) and library_refs. Use the usage_index as a map but reason over the actual code. Mark usages the change does NOT affect in "unaffected" with a short reason. Output {"risks":[MigrationRisk,...],"unaffected":[{"path","line","reason"}]}. Risk ids R1, R2, ...`,
  impact_reask: (errors: { id: string; errors: RefError[] }[], uncovered: { path: string; line: number; symbol: string; text: string }[]) => `TASK impact_map (follow-up). ${errors.length ? `These submitted items were REJECTED by the verifier; resubmit corrected versions (same ids) or drop them:\n${errors.map((e) => `- ${e.id}: ${e.errors.map((x) => `${x.code}${x.ref_index !== undefined ? `[${x.field}#${x.ref_index}]` : ''} ${x.message}`).join(' | ')}`).join('\n')}\n` : ''}${uncovered.length ? `The parser's usage_index lists these usages of changed symbols that no risk covers. For each, either submit a risk or list it in "unaffected" with a reason:\n${uncovered.map((u) => `- ${u.path}:${u.line} ${u.symbol}  ${u.text}`).join('\n')}\n` : ''}Output the same JSON shape containing ONLY new or corrected risks and unaffected entries.`,
  narrative: (risks: unknown[]) => `TASK alternative_narrative. You are the adversary. For EACH risk below, argue the opposite: show that user code does NOT observe the change (explicit override, wrapper, unreachable path, later normalization, compatibility flag, a test that already pins the behavior). You may cite anywhere in either codebase. verdict: confirmed (you tried and could not refute it), downgraded (partially refuted or uncertain), or dismissed (verified counter-evidence shows behavior unchanged; counter_refs REQUIRED, citations are verified). Output {"verdicts":[{"risk_id","verdict","reasoning","counter_refs":[EvidenceRef]}]}.\nRISKS:\n${JSON.stringify(risks)}`,
  patch_plan: (risks: unknown[]) => `TASK patch_plan. For each CONFIRMED risk below propose the smallest unified diff on user_repo that restores the OLD behavior (or adapts to the new API). Rules: touch only files you cite in user_refs (or justify via consumer_refs + extra_file_justification); never edit tests, test config, lockfiles or vendored code; no skipped tests. Diffs must use "--- a/<path>" / "+++ b/<path>" headers and exact context lines from user_repo. You may add "probes": small standalone scripts under .charon-probes/ that print one JSON object per line {"key":..., "value":...} exercising the affected call site; list the keys your patch should restore in target_probe_keys. Output {"patches":[PatchProposal,...]}.\nCONFIRMED RISKS:\n${JSON.stringify(risks)}`,
  patch_narrative: (patches: unknown[]) => `TASK alternative_narrative (patches). You are the adversary. For EACH patch try to show it changes behavior beyond its intent: unrelated call sites, error behavior, performance, conflict with another patch, reliance on another changed API. verdict: ok or unintended_change (with verified counter_refs). Output {"verdicts":[{"patch_id","verdict","reasoning","counter_refs":[EvidenceRef]}]}.\nPATCHES:\n${JSON.stringify(patches)}`,
  patch_revise: (patchId: string, failure: string) => `TASK patch_plan (revision). Patch ${patchId} failed sandbox verification:\n${failure}\nPropose a corrected PatchProposal with the same patch_id against the ORIGINAL user_repo. Output {"patches":[PatchProposal]}.`,
  post_patch: (patched: string) => `TASK alternative_narrative (post-patch). The accepted patches have been applied. Patched files follow (anchored). Try again to find unintended behavior changes in the patched tree against the same library corpora. Output {"verdicts":[{"patch_id","verdict","reasoning","counter_refs":[EvidenceRef]}]}.\n${patched}`,
};
