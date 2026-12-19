import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPage, renderToc, renderPreview, renderExternal, contactFooter } from '../src/index.js';

const DOC = '# Getting Started\n\nSome *intro* text.\n\n## Install Steps\n\n- one\n- two\n';

test('page renders headings and body', () => {
  const { html } = renderPage(DOC);
  assert.match(html, /<h1[^>]*>Getting Started<\/h1>/);
  assert.match(html, /<li>one<\/li>/);
});

test('toc lists the headings', () => {
  const { toc } = renderPage(DOC);
  assert.deepEqual(toc.map((t) => t.text), ['Getting Started', 'Install Steps']);
  assert.match(renderToc(toc), /<a href="#install-steps">Install Steps<\/a>/);
});

test('preview renders a paragraph', () => {
  assert.match(renderPreview('hello *world*'), /<p>hello <em>world<\/em><\/p>/);
});

test('external links open in a new tab', () => {
  assert.match(renderExternal('[x](https://example.com)'), /target="_blank"/);
});

test('contact footer produces a link', () => {
  assert.match(contactFooter('team@example.com'), /<a href="mailto:/);
});
