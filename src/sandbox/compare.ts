export interface TestResults { format: string; tests: Record<string, 'pass' | 'fail' | 'skip'>; passed: number; failed: number }

/** Parse TAP (node --test --test-reporter=tap). Subtests are keyed by indentation depth + name. */
export function parseTap(out: string): TestResults {
  const tests: TestResults['tests'] = {};
  for (const raw of out.split('\n')) {
    const m = /^(\s*)(not ok|ok) \d+ - (.*?)(?:\s+#\s*(SKIP|TODO).*)?$/.exec(raw);
    if (!m) continue;
    const depth = Math.floor(m[1].length / 4);
    tests[`${'  '.repeat(depth)}${m[3].trim()}`] = m[4] ? 'skip' : m[2] === 'ok' ? 'pass' : 'fail';
  }
  const v = Object.values(tests);
  return { format: 'tap', tests, passed: v.filter((x) => x === 'pass').length, failed: v.filter((x) => x === 'fail').length };
}
export function parsePytest(out: string): TestResults {
  const tests: TestResults['tests'] = {};
  for (const l of out.split('\n')) {
    const m = /^(PASSED|FAILED|ERROR|SKIPPED)\s+(\S+)/.exec(l) ?? /^(\S+::\S+)\s+(PASSED|FAILED|ERROR|SKIPPED)/.exec(l);
    if (!m) continue;
    const [status, name] = /^[A-Z]+$/.test(m[1]) ? [m[1], m[2]] : [m[2], m[1]];
    tests[name] = status === 'PASSED' ? 'pass' : status === 'SKIPPED' ? 'skip' : 'fail';
  }
  const v = Object.values(tests);
  return { format: 'pytest', tests, passed: v.filter((x) => x === 'pass').length, failed: v.filter((x) => x === 'fail').length };
}
export function parseExit(code: number): TestResults {
  return { format: 'exitcode', tests: { '<suite>': code === 0 ? 'pass' : 'fail' }, passed: code === 0 ? 1 : 0, failed: code === 0 ? 0 : 1 };
}
export function parseTests(format: string, out: string, code: number): TestResults {
  if (format === 'tap') { const r = parseTap(out); return Object.keys(r.tests).length ? r : parseExit(code); }
  if (format === 'pytest') { const r = parsePytest(out); return Object.keys(r.tests).length ? r : parseExit(code); }
  return parseExit(code);
}

export interface TestComparison { regressions: string[]; still_failing: string[]; fixed: string[] }
/** R6: tests that passed in the baseline and do not pass now. */
export function compareTests(base: TestResults, after: TestResults): TestComparison {
  const regressions: string[] = []; const still: string[] = []; const fixed: string[] = [];
  for (const [k, s] of Object.entries(base.tests)) {
    const a = after.tests[k];
    if (s === 'pass' && a !== 'pass') regressions.push(k);
    if (s !== 'pass' && a !== 'pass') still.push(k);
    if (s !== 'pass' && a === 'pass') fixed.push(k);
  }
  return { regressions, still_failing: still, fixed };
}

export type ProbeSnapshot = Record<string, string>;
export interface ProbeComparison { differs_from_old: string[]; regressions: string[]; targeted_restored: string[]; targeted_not_restored: string[]; raw_differs: string[] }
/**
 * old = baseline snapshot, raw = after raw upgrade (no patch; may be null), after = patched.
 * regression: matched old in raw but differs after the patch (or no raw snapshot and differs at all).
 * targeted restored: listed key equals the old snapshot after the patch.
 */
export function compareProbes(old: ProbeSnapshot, raw: ProbeSnapshot | null, after: ProbeSnapshot, targets: string[]): ProbeComparison {
  const keys = new Set([...Object.keys(old), ...Object.keys(after)]);
  const differs = [...keys].filter((k) => old[k] !== after[k]);
  const rawDiff = raw ? [...new Set([...Object.keys(old), ...Object.keys(raw)])].filter((k) => old[k] !== raw[k]) : [];
  const regressions = raw ? differs.filter((k) => !rawDiff.includes(k)) : differs;
  const restored = targets.filter((k) => old[k] !== undefined && old[k] === after[k]);
  return { differs_from_old: differs, regressions, targeted_restored: restored, targeted_not_restored: targets.filter((k) => !restored.includes(k)), raw_differs: rawDiff };
}
