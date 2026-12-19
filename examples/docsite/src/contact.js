import { marked } from 'marked';

/** Footer contact line: relies on the renderer turning bare addresses into mailto links. */
export function contactFooter(email) {
  return marked.parseInline(`Questions? Write to <${email}>.`);
}
