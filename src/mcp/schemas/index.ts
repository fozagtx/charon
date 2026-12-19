const CORPORA = ['user_repo', 'lib_old', 'lib_new', 'lib_diff', 'lib_docs', 'dep_internals', 'test_output'];

export const EvidenceRef = {
  $id: 'EvidenceRef', type: 'object', additionalProperties: false,
  required: ['corpus', 'path', 'start_line', 'end_line', 'quote'],
  properties: {
    corpus: { enum: CORPORA }, version: { type: 'string' }, path: { type: 'string' },
    start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 },
    quote: { type: 'string', minLength: 1 }, symbol: { type: 'string' },
  },
} as const;

const bare = <T extends { $id: string }>(s: T) => { const { $id, ...r } = s; void $id; return r; };
const refs = (min = 0) => ({ type: 'array', minItems: min, items: bare(EvidenceRef) });

export const BehaviorDelta = {
  $id: 'BehaviorDelta', type: 'object', additionalProperties: false,
  required: ['delta_id', 'kind', 'title', 'description', 'documented', 'library_refs', 'symbols'],
  properties: {
    delta_id: { type: 'string' },
    kind: { enum: ['default_change', 'semantic_change', 'ordering', 'coercion', 'serialization', 'lifecycle', 'error_behavior', 'signature', 'removal', 'rename', 'other'] },
    title: { type: 'string' }, description: { type: 'string' }, documented: { type: 'boolean' },
    doc_refs: refs(0), library_refs: refs(1), symbols: { type: 'array', items: { type: 'string' } },
  },
} as const;

export const MigrationRisk = {
  $id: 'MigrationRisk', type: 'object', additionalProperties: false,
  required: ['risk_id', 'delta_ids', 'user_refs', 'library_refs', 'behavior_before', 'behavior_after', 'observability', 'confidence'],
  properties: {
    risk_id: { type: 'string' }, delta_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
    user_refs: refs(1), library_refs: refs(1), consumer_refs: refs(0),
    behavior_before: { type: 'string' }, behavior_after: { type: 'string' },
    observability: { enum: ['build_failure', 'type_error', 'test_failure', 'silent'] },
    caught_by_existing_tests: { type: 'boolean' }, proposed_fix: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
} as const;

export const PatchProposal = {
  $id: 'PatchProposal', type: 'object', additionalProperties: false,
  required: ['patch_id', 'risk_ids', 'diff', 'rationale', 'user_refs', 'library_refs'],
  properties: {
    patch_id: { type: 'string' }, risk_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
    diff: { type: 'string', minLength: 1 }, rationale: { type: 'string' },
    user_refs: refs(1), library_refs: refs(1), consumer_refs: refs(0),
    extra_file_justification: { type: 'string' },
    probes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } } },
    target_probe_keys: { type: 'array', items: { type: 'string' } },
  },
} as const;

export const DeltaCatalogOut = { $id: 'DeltaCatalogOut', type: 'object', additionalProperties: false, required: ['deltas'], properties: { deltas: { type: 'array', items: bare(BehaviorDelta) } } } as const;
export const ImpactMapOut = {
  $id: 'ImpactMapOut', type: 'object', additionalProperties: false, required: ['risks'],
  properties: { risks: { type: 'array', items: bare(MigrationRisk) }, unaffected: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'line', 'reason'], properties: { path: { type: 'string' }, line: { type: 'integer' }, reason: { type: 'string' } } } } },
} as const;
export const NarrativeOut = {
  $id: 'NarrativeOut', type: 'object', additionalProperties: false, required: ['verdicts'],
  properties: { verdicts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['risk_id', 'verdict', 'reasoning', 'counter_refs'], properties: { risk_id: { type: 'string' }, verdict: { enum: ['confirmed', 'downgraded', 'dismissed'] }, reasoning: { type: 'string' }, counter_refs: refs(0) } } } },
} as const;
export const PatchNarrativeOut = {
  $id: 'PatchNarrativeOut', type: 'object', additionalProperties: false, required: ['verdicts'],
  properties: { verdicts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['patch_id', 'verdict', 'reasoning', 'counter_refs'], properties: { patch_id: { type: 'string' }, verdict: { enum: ['ok', 'unintended_change'] }, reasoning: { type: 'string' }, counter_refs: refs(0) } } } },
} as const;
export const PatchPlanOut = { $id: 'PatchPlanOut', type: 'object', additionalProperties: false, required: ['patches'], properties: { patches: { type: 'array', items: bare(PatchProposal) } } } as const;

export const ALL_SCHEMAS = { EvidenceRef, BehaviorDelta, MigrationRisk, PatchProposal, DeltaCatalogOut, ImpactMapOut, NarrativeOut, PatchNarrativeOut, PatchPlanOut };
