import { marked } from 'marked';
import { slug } from './slug.js';

marked.setOptions({ gfm: true, breaks: false });

/** Render one documentation page: body HTML plus a table of contents linking to heading anchors. */
export function renderPage(markdown) {
  const html = marked.parse(markdown);
  const toc = marked
    .lexer(markdown)
    .filter((t) => t.type === 'heading' && t.depth <= 3)
    .map((t) => ({ depth: t.depth, text: t.text, href: `#${slug(t.text)}` }));
  return { html, toc };
}

export function renderToc(toc) {
  return toc.map((e) => `${'  '.repeat(e.depth - 1)}<a href="${e.href}">${e.text}</a>`).join('\n');
}
