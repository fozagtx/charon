export type CorpusName = 'user_repo' | 'lib_old' | 'lib_new' | 'lib_diff' | 'lib_docs' | 'dep_internals' | 'test_output';
export const LIBRARY_CORPORA: CorpusName[] = ['lib_old', 'lib_new', 'lib_diff', 'lib_docs', 'dep_internals'];

export interface EvidenceRef {
  corpus: CorpusName; version?: string; path: string; start_line: number; end_line: number; quote: string; symbol?: string;
}

export type DeltaKind = 'default_change' | 'semantic_change' | 'ordering' | 'coercion' | 'serialization' | 'lifecycle' | 'error_behavior' | 'signature' | 'removal' | 'rename' | 'other';
export interface BehaviorDelta {
  delta_id: string; kind: DeltaKind; title: string; description: string;
  documented: boolean; doc_refs?: EvidenceRef[]; library_refs: EvidenceRef[]; symbols: string[];
  status?: 'accepted' | 'needs_review' | 'rejected';
}

export interface MigrationRisk {
  risk_id: string; delta_ids: string[]; user_refs: EvidenceRef[]; library_refs: EvidenceRef[]; consumer_refs?: EvidenceRef[];
  behavior_before: string; behavior_after: string;
  observability: 'build_failure' | 'type_error' | 'test_failure' | 'silent';
  caught_by_existing_tests?: boolean; proposed_fix?: string; confidence: number;
}

export interface PatchProbe { path: string; content: string }
export interface PatchProposal {
  patch_id: string; risk_ids: string[]; diff: string; rationale: string;
  user_refs: EvidenceRef[]; library_refs: EvidenceRef[]; consumer_refs?: EvidenceRef[];
  extra_file_justification?: string; probes?: PatchProbe[]; target_probe_keys?: string[];
}

export type Verdict = 'confirmed' | 'downgraded' | 'dismissed';
export interface RiskVerdict { risk_id: string; verdict: Verdict; reasoning: string; counter_refs: EvidenceRef[] }
export interface PatchVerdict { patch_id: string; verdict: 'ok' | 'unintended_change'; reasoning: string; counter_refs: EvidenceRef[] }

export type RiskStatus = 'confirmed' | 'needs_review' | 'dismissed' | 'unreviewed';

export type RefErrorCode = 'MISSING_FILE' | 'RANGE' | 'QUOTE_MISMATCH' | 'UNKNOWN_CORPUS' | 'UNKNOWN_DELTA' | 'NO_USER_REF' | 'NO_LIBRARY_REF';
export interface RefError { code: RefErrorCode; ref_index?: number; field?: string; rule: 'R1' | 'R2'; message: string }

export type State =
  | 'INIT' | 'INTAKE' | 'BASELINE' | 'CORPUS_BUILD' | 'PACK' | 'DELTA_CATALOG' | 'IMPACT_MAP' | 'EVIDENCE_GATE'
  | 'ALT_NARRATIVE' | 'PATCH_PLAN' | 'SANDBOX_VERIFY' | 'REPORT' | 'SEALED' | 'FAILED' | 'ABORTED';

export interface Usage { prompt_tokens: number; cached_tokens?: number; completion_tokens: number }

export interface LedgerEntry {
  seq: number; ts: string; run_id: string; state_from: State; state_to: State; event: string; actor: string;
  payload_sha256: string; artifacts: { path: string; sha256: string }[]; usage?: Usage;
  prev_hash: string; entry_hash: string;
}

export interface UsageRef { path: string; line: number; symbol: string; local: string; enclosing: string | null; text: string; kind: 'call' | 'reference' | 'import' }
export interface UsageIndex { backend: string; backend_note?: string; symbols: Record<string, UsageRef[]>; changed_symbols: string[] }
