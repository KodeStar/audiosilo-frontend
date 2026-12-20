// The render guard (reader/src/render-guard.js) on the vendored paginator itself, not a
// stand-in (fe#257): a re-vendored foliate whose paginator no longer renders through
// `this.render()`, or is named otherwise, would leave the guard dead with its own tests green.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { JSDOM } from 'jsdom';

import { guardRender } from '../src/render-guard.js';

const { window } = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
/** The callbacks of the ResizeObservers watching something: the paginator's own (its
 * container; the section's only watches once it has loaded). */
let watching = [];
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  customElements: window.customElements,
  getComputedStyle: window.getComputedStyle.bind(window),
  CustomEvent: window.CustomEvent,
  Range: window.Range,
  NodeFilter: window.NodeFilter,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {
      watching.push(this.callback);
    }
    unobserve() {}
  },
});
window.Range.prototype.getBoundingClientRect ??= () => ({ left: 0, right: 0, width: 0, height: 0 });
await import('../vendor/foliate-js/paginator.js');

/** The paginator with a section asked for whose frame never loads: what it shows meanwhile
 * is the frame's `about:blank`, which has a root element and a body. */
async function loading({ guarded }) {
  watching = [];
  const renderer = document.createElement('foliate-paginator');
  document.body.append(renderer);
  if (guarded) assert.equal(guardRender(renderer), true);
  const book = { dir: 'ltr', sections: [{ load: () => 'blob:never', unload() {} }] };
  renderer.open(book);
  void renderer.goTo({ index: 0 });
  await new Promise((resolve) => setTimeout(resolve));
  const [{ doc }] = renderer.getContents();
  // Until the section's document has come a browser's frame holds `about:blank`, a whole empty
  // page; jsdom's holds nothing, at the section's address already.
  assert.equal(doc.documentElement, null);
  const page = doc.createElement('html');
  page.append(doc.createElement('head'), doc.createElement('body'));
  doc.append(page);
  Object.defineProperty(doc, 'URL', { value: 'about:blank' });
  const relocates = [];
  renderer.addEventListener('relocate', (e) => relocates.push(e.detail));
  assert.equal(watching.length, 1);
  return { resize: () => watching[0](), doc, relocates };
}

/** foliate sized the document into columns (`columnize`). */
const laidOut = (doc) => doc.body.style.getPropertyValue('max-height') === 'none';

test("foliate's own relayout lays out the blank page of a section still loading", async () => {
  const { resize, doc } = await loading({ guarded: false });
  resize();
  assert.equal(laidOut(doc), true);
});

test('the guard keeps that relayout from the blank page, and no place is said', async () => {
  const { resize, doc, relocates } = await loading({ guarded: true });
  resize();
  assert.equal(laidOut(doc), false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(relocates, []);
});
