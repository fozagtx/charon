import { marked } from 'marked';

/** Renderer that opens external links in a new tab. */
export function renderExternal(markdown) {
  const renderer = new marked.Renderer();
  const base = renderer.link.bind(renderer);
  renderer.link = (href, title, text) => {
    const out = base(href, title, text);
    return /^https?:/.test(href) ? out.replace('<a ', '<a target="_blank" rel="noopener" ') : out;
  };
  return marked.parse(markdown, { renderer });
}
