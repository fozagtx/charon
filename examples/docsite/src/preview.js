import { marked } from 'marked';

/** Editor preview: explicitly turns heading ids off (previews have no anchors). */
export function renderPreview(markdown) {
  return marked.parse(markdown, { headerIds: false, mangle: false });
}
