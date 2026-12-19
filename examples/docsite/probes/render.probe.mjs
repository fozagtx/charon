// Characterization probe (user-written): print observable rendering behavior as {"key","value"} lines.
import { renderPage, renderPreview, renderExternal, contactFooter } from '../src/index.js';

const DOC = '# Getting Started\n\nSome *intro* text.\n\n## Install Steps\n\n- one\n- two\n\n### Config & Env\n\nfin\n';
const page = renderPage(DOC);
const out = (key, value) => console.log(JSON.stringify({ key, value }));
out('page.html', page.html);
out('page.toc', page.toc);
// Every TOC href must resolve to an id attribute in the rendered HTML.
out('page.toc-links-resolve', page.toc.map((t) => page.html.includes(`id="${t.href.slice(1)}"`)));
out('preview.html', renderPreview(DOC));
out('external.html', renderExternal('[x](https://example.com) and [y](/local)'));
// Entities are decoded so only the semantic mailto target is compared (the old renderer randomizes entity encoding).
const decode = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d));
out('contact.decoded', decode(contactFooter('team@example.com')));
out('inline.html', page.html.length > 0 && renderPreview('line one\nline two'));
