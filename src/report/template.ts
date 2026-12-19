// Static, self-contained HTML report (no external requests). Data is injected at the DATA marker.
export const TEMPLATE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Charon migration report</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#0e1116;--fg:#d7dde5;--mut:#8a94a3;--card:#161b22;--line:#252c36;--ok:#3fb950;--bad:#f85149;--warn:#d29922;--acc:#58a6ff;--add:#12351e;--del:#3d1519}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif}
header,section{max-width:1180px;margin:0 auto;padding:18px 20px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;border-bottom:1px solid var(--line);padding-bottom:6px;margin-top:28px}
.kv{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:8px}.kv div{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px 10px}
.kv b{display:block;color:var(--mut);font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}th{color:var(--mut);font-weight:500}
.tag{display:inline-block;padding:1px 7px;border-radius:10px;font-size:11px;border:1px solid var(--line)}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
code,pre{font:12px/1.45 ui-monospace,Menlo,Consolas,monospace}pre{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px;overflow:auto;margin:6px 0}
.ev{display:grid;grid-template-columns:1fr 1fr;gap:10px}@media(max-width:800px){.ev{grid-template-columns:1fr}}
.ln{display:block;white-space:pre}.ln i{color:var(--mut);font-style:normal;display:inline-block;width:42px;text-align:right;margin-right:8px}.hit{background:#3b3300}.pl{background:var(--add)}.mi{background:var(--del)}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:10px 0}button{background:#21262d;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:3px 9px;cursor:pointer}
.small{color:var(--mut);font-size:12px}
</style></head><body>
<header><h1>Charon migration report</h1><div class="small" id="sub"></div><div class="kv" id="hdr"></div></header>
<section><h2>Limitations and honesty notes</h2><div id="lim"></div></section>
<section><h2>Pipeline (state machine and gates)</h2><div id="gates"></div><table id="tl"></table></section>
<section><h2>Baseline, raw upgrade, codemod</h2><div id="base"></div></section>
<section><h2>Behavioral-delta catalog</h2><div id="deltas"></div></section>
<section><h2>Risk map and dual-evidence viewer</h2><div id="risks"></div></section>
<section><h2>Patch review</h2><div id="patches"></div></section>
<section><h2>Dismissed, needs-review and rejected</h2><div id="held"></div></section>
<section><h2>Packing</h2><div id="pack"></div></section>
<section><h2>Benchmark</h2><div id="bench"></div></section>
<script id="data" type="application/json">/*DATA*/</script>
<script>
const D=JSON.parse(document.getElementById('data').textContent);
const $=id=>document.getElementById(id);const E=s=>String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const num=n=>n==null?'[measured]':n.toLocaleString();
const H=D.header;$('sub').textContent=H.repo+' @ '+H.commit+' | run '+H.run_id;
$('hdr').innerHTML=[['Library',H.library+' '+H.from+' -> '+H.to],['Mode',H.mode],['Requests',H.requests],['Tokens in request ('+(H.token_count_kind||'n/a')+')',num(H.tokens_in_request)],
['Cost (USD, from API usage)',H.cost_usd==null?'[measured]':H.cost_usd.toFixed(4)],['Sandbox',H.sandbox],['Ledger',H.ledger_status],['Usage index',H.usage_backend||'n/a']].map(([k,v])=>'<div><b>'+E(k)+'</b>'+E(v)+'</div>').join('');
$('lim').innerHTML=(H.limitations.length?'<ul>'+H.limitations.map(l=>'<li>'+E(l)+'</li>').join('')+'</ul>':'<span class="small">none recorded</span>')+(H.usage_backend_note?'<p class="small">'+E(H.usage_backend_note)+'</p>':'');
$('gates').innerHTML=D.gates.length?D.gates.map(g=>'<span class="tag '+(g.ok?'ok':'bad')+'" title="'+E(g.detail)+'">'+g.phase+' '+g.gate+(g.ok?' pass':' FAIL')+'</span> ').join(''):'<span class="small">no gates evaluated</span>';
$('tl').innerHTML='<tr><th>#</th><th>from</th><th>to</th><th>event</th><th>actor</th><th>tokens in/cached/out</th><th>hash</th></tr>'+D.timeline.map(e=>'<tr><td>'+e.seq+'</td><td>'+e.from+'</td><td>'+e.to+'</td><td>'+E(e.event)+'</td><td>'+E(e.actor)+'</td><td>'+(e.usage?e.usage.prompt_tokens+' / '+(e.usage.cached_tokens??0)+' / '+e.usage.completion_tokens:'')+'</td><td><code>'+e.hash+'</code></td></tr>').join('');
const bs=(b,l)=>b?'<tr><td>'+l+'</td><td>'+b.steps.map(s=>s.name+':'+(s.skipped?'n/a':s.ok?'ok':'FAIL')).join(' ')+'</td><td>'+(b.tests?b.tests.passed+' pass / '+b.tests.failed+' fail':'n/a')+'</td></tr>':'';
$('base').innerHTML=D.baseline?'<table><tr><th>stage</th><th>steps</th><th>tests</th></tr>'+bs(D.baseline,'baseline (old)')+bs(D.raw,'raw upgrade')+(D.codemod?'<tr><td>codemod</td><td></td><td>'+D.codemod.tests.passed+' pass / '+D.codemod.tests.failed+' fail</td></tr>':'')+'</table>':'<span class="small">baseline not recorded in this run</span>';
function ev(r){const rows=r.lines.map(l=>{const c=r.corpus==='lib_diff'?(l.t[0]==='+'?'pl':l.t[0]==='-'?'mi':''):'';return '<span class="ln '+(l.hit?'hit ':'')+c+'"><i>'+l.n+'</i>'+E(l.t)+'</span>'}).join('');
return '<div><div class="small"><b>'+r.corpus+'</b> '+E(r.path)+':'+r.start_line+'-'+r.end_line+(r.missing?' (missing)':'')+'</div><pre>'+rows+'</pre></div>'}
$('deltas').innerHTML=D.deltas.length?D.deltas.map(d=>{const x=d.delta;return '<div class="card"><b>'+E(x.delta_id)+'</b> '+E(x.title)+' <span class="tag">'+x.kind+'</span> <span class="tag '+(x.documented?'ok':'warn')+'">'+(x.documented?'documented':'undocumented')+'</span> <span class="tag '+(d.status==='accepted'?'ok':'bad')+'">'+d.status+'</span><div>'+E(x.description)+'</div>'+(d.errors&&d.errors.length?'<div class="bad small">'+d.errors.map(e=>e.code+': '+E(e.message)).join(' | ')+'</div>':'')+'<details><summary>library citations</summary><div class="ev">'+d.refs.map(ev).join('')+'</div></details></div>'}).join(''):'<span class="small">no deltas in this run</span>';
$('risks').innerHTML=D.risks.length?'<table><tr><th>risk</th><th>deltas</th><th>observability</th><th>adversary</th><th>patch</th></tr>'+D.risks.map(r=>'<tr><td>'+E(r.risk.risk_id)+'</td><td>'+r.risk.delta_ids.join(', ')+'</td><td>'+r.risk.observability+'</td><td><span class="tag '+(r.status==='confirmed'?'ok':r.status==='dismissed'?'bad':'warn')+'">'+r.status+'</span></td><td>'+(r.patch.map(p=>p.id+' ('+p.status+')').join(', ')||'-')+'</td></tr>').join('')+'</table>'+D.risks.map(r=>'<div class="card"><b>'+E(r.risk.risk_id)+'</b> confidence '+r.risk.confidence+'<div><b>before:</b> '+E(r.risk.behavior_before)+'</div><div><b>after:</b> '+E(r.risk.behavior_after)+'</div><div class="ev">'+r.refs.map(ev).join('')+'</div></div>').join(''):'<span class="small">no accepted risks</span>';
$('patches').innerHTML=D.patches.length?D.patches.map(p=>'<div class="card"><b>'+E(p.id)+'</b> <span class="tag '+(p.status==='accepted'?'ok':'bad')+'">'+p.status+'</span> risks: '+p.risks.join(', ')+' revisions: '+p.revisions+(p.reason?'<div class="small">'+E(p.reason)+'</div>':'')+'<pre>'+E(p.diff)+'</pre><details><summary>sandbox attempts</summary><pre>'+E(JSON.stringify(p.attempts,null,1))+'</pre></details></div>').join('')+(D.final_sandbox?'<pre>'+E(JSON.stringify(D.final_sandbox,null,1))+'</pre>':''):'<span class="small">no patches (analyze mode, none confirmed, or not reached)</span>';
$('held').innerHTML=D.risks.filter(r=>r.status!=='confirmed').map(r=>'<div class="card"><b>'+E(r.risk.risk_id)+'</b> '+r.status+(r.adjudication?': '+E(r.adjudication.reason):'')+'</div>').join('')+D.rejected_risks.map(r=>'<div class="card"><b>'+E(r.risk.risk_id)+'</b> rejected by the verifier: '+r.errors.map(e=>e.code).join(', ')+'</div>').join('')||'<span class="small">none</span>';
$('pack').innerHTML='<table><tr><th>segment</th><th>tokens (est.)</th><th>cap</th><th>files</th><th>dropped</th></tr>'+H.segments.map(s=>'<tr><td>'+s.name+'</td><td>'+num(s.tokens)+'</td><td>'+(s.cap?num(s.cap):'')+'</td><td>'+s.files+'</td><td>'+s.dropped_files+'</td></tr>').join('')+'</table>'+(H.exclusions.length?'<p class="warn">'+H.exclusions.length+' exclusions: context is not lossless.</p>':'');
$('bench').innerHTML=D.benchmark?'<pre>'+E(JSON.stringify(D.benchmark,null,1))+'</pre>':'<span class="small">[measured] no benchmark results attached to this run (run: charon bench)</span>';
</script></body></html>`;
