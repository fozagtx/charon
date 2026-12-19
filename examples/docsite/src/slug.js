// Anchor slug used by the table of contents (mirrors the ids the renderer is expected to emit).
export function slug(text) {
  return text.toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
}
