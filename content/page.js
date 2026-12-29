// Runs in every frame (including about:blank / srcdoc). Answers content and
// snapshot requests, and performs actions addressed by refs like "e12".
//
// Element discovery pierces open shadow roots. Each frame owns its own ref
// space; the side panel prefixes refs with the frame id when several frames
// are reachable, so the model sees "f2:e12" and the executor routes it back
// to the right frame.

(() => {
  if (window.__pageAgentLoaded) return;
  window.__pageAgentLoaded = true;

  const refMap = new Map(); // ref -> element
  const refOf = new WeakMap(); // element -> ref
  let refCounter = 0;

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    'details',
    'label[for]',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="option"]',
    '[role="switch"]',
    '[role="slider"]',
    '[role="combobox"]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
    '[draggable="true"]',
  ].join(',');

  const BLOCK_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'TEMPLATE']);

  /* ---------------- shadow-aware traversal ---------------- */

  /** Collect elements matching selector, descending into open shadow roots. */
  function deepQueryAll(selector, root = document, out = [], depth = 0) {
    if (depth > 12) return out;
    try {
      for (const el of root.querySelectorAll(selector)) out.push(el);
    } catch {}
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    const roots = [];
    while ((node = walker.nextNode())) {
      if (node.shadowRoot) roots.push(node.shadowRoot);
    }
    // the walker does not enter shadow trees, so recurse explicitly
    for (const sr of roots) deepQueryAll(selector, sr, out, depth + 1);
    return out;
  }

  function deepElementFromPoint(x, y, root = document, depth = 0) {
    if (depth > 12) return null;
    let el = root.elementFromPoint?.(x, y);
    if (!el) return null;
    let cur = el;
    while (cur?.shadowRoot) {
      const inner = cur.shadowRoot.elementFromPoint?.(x, y);
      if (!inner || inner === cur) break;
      cur = inner;
    }
    return cur;
  }

  function composedParent(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode?.();
    return root?.host || null;
  }

  /** Offset of this frame's viewport inside the tab's viewport, summed over
   *  every ancestor frame. CDP input is dispatched in tab coordinates, so a
   *  click on a button 28px inside an iframe at (400,300) must go to
   *  (428+..., 328+...) — sending the frame-local point hits whatever sits at
   *  that spot in the parent document instead. Cross-origin ancestors cannot
   *  be measured (window.frameElement throws), so say so and let the caller
   *  fall back to DOM events, which do not need absolute coordinates. */
  function frameOffset() {
    let x = 0;
    let y = 0;
    let win = window;
    try {
      while (win !== win.top) {
        const fe = win.frameElement;
        if (!fe) break;
        const r = fe.getBoundingClientRect();
        // the child viewport starts inside the iframe's border, not at its edge
        x += r.left + (fe.clientLeft || 0);
        y += r.top + (fe.clientTop || 0);
        win = win.parent;
      }
    } catch {
      return { x: null, y: null, crossOrigin: true };
    }
    return { x, y, crossOrigin: false };
  }

  function topScroll() {
    try {
      let win = window;
      while (win !== win.top) win = win.parent;
      return { x: win.scrollX || 0, y: win.scrollY || 0 };
    } catch {
      return { x: 0, y: 0 };
    }
  }

  /** A selector that does not parse is not "0 matches": deepQueryAll's
   *  try/catch swallows it so one bad shadow root cannot stop traversal, and
   *  without this an extract or wait_for on a typo reports the selector as
   *  absent instead of malformed. */
  function selectorError(sel) {
    try {
      document.querySelector(sel);
      return '';
    } catch (e) {
      return `"${String(sel).slice(0, 80)}" is not a valid CSS selector (${e?.message || 'syntax error'}). Fix the selector — attribute selectors take one pair of brackets, e.g. div[data-id="x"].`;
    }
  }

  function composedText(el) {
    // innerText does not exist on shadow-free clones; textContent is safe
    return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /* ---------------- visibility / labels ---------------- */

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    // opacity:0 is how sites hide a real control behind a prettier one: the
    // file input under ChatGPT's paperclip is a full-size transparent input,
    // and dropping it makes upload_file impossible to address. Only inert
    // transparency (also pointer-events:none) is treated as hidden.
    if (style.opacity === '0') {
      const fileInput = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file';
      if (!fileInput && style.pointerEvents === 'none') return false;
    }
    if (style.pointerEvents === 'none' && el.tagName === 'BODY') return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.closest?.('[hidden]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    // keep a generous window; long pages are reached by scrolling
    if (r.bottom < -1500 || r.top > window.innerHeight + 8000) return false;
    return true;
  }

  const MAX_LABEL = 120;

  /** Icon-only controls carry their name somewhere other than their text: an
   *  <svg><title>, the alt of an <img>, or an icon-font class. Without this a
   *  toolbar button reads as `[button] ""` and the model has to click blind. */
  function iconName(el) {
    const svgTitle = el.querySelector?.('svg title, svg > title');
    if (svgTitle) {
      const t = composedText(svgTitle);
      if (t) return t;
    }
    const img = el.querySelector?.('img[alt]');
    const alt = img?.getAttribute('alt')?.trim();
    if (alt) return alt;
    const use = el.querySelector?.('svg use');
    const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
    const frag = href.split('#').pop();
    if (frag && frag !== href) return frag.replace(/[-_]+/g, ' ');
    return '';
  }

  function labelFor(el) {
    const aria = el.getAttribute?.('aria-label');
    if (aria) return aria.trim().slice(0, MAX_LABEL);
    const lb = el.getAttribute?.('aria-labelledby');
    if (lb) {
      const parts = lb
        .split(/\s+/)
        .map((id) => document.getElementById(id) || el.getRootNode()?.getElementById?.(id))
        .filter(Boolean)
        .map((n) => composedText(n));
      if (parts.length) return parts.join(' ').slice(0, MAX_LABEL);
    }
    if (el.id) {
      const root = el.getRootNode();
      const lab = root.querySelector?.(`label[for="${CSS.escape(el.id)}"]`);
      if (lab) {
        const t = composedText(lab);
        if (t) return t.slice(0, MAX_LABEL);
      }
    }
    const closest = el.closest?.('label');
    if (closest) {
      const t = composedText(closest);
      if (t) return t.slice(0, MAX_LABEL);
    }
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return (
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        el.getAttribute('name') ||
        el.getAttribute('value') ||
        ''
      ).slice(0, MAX_LABEL);
    }
    // What the user sees first, then the names that only exist in attributes.
    const text = composedText(el);
    if (text) return text.slice(0, 140);
    return (
      el.getAttribute?.('title') ||
      el.getAttribute?.('data-tooltip') ||
      el.getAttribute?.('data-original-title') ||
      el.getAttribute?.('data-bs-original-title') ||
      iconName(el) ||
      el.getAttribute?.('name') ||
      // Last resort for anonymous overlays (a bare div banner): an id is at
      // least something the model can quote back or style-hint from.
      (el.id ? `#${el.id}` : '') ||
      ''
    ).slice(0, MAX_LABEL);
  }

  /** Why an element cannot be clicked, in words the model can act on instead of
   *  a bare `disabled` that reads like a property dump. `hard` means the browser
   *  itself will not fire the action; `soft` is advisory (aria-disabled), which
   *  many components still honour as a real click target, so it warns instead
   *  of refusing. */
  function blockedReason(el) {
    if (el.disabled) return { hard: 'disabled' };
    if (el.closest?.('fieldset[disabled]')) return { hard: 'disabled (parent fieldset)' };
    if (el.getAttribute?.('aria-disabled') === 'true') return { soft: 'aria-disabled' };
    return null;
  }

  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const bits = [];
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      bits.push(`input(${type})`);
      if (type === 'password') bits.push('value=•••');
      else if (el.value) bits.push(`value="${String(el.value).slice(0, 40)}"`);
      if (el.type === 'checkbox' || el.type === 'radio') bits.push(el.checked ? 'checked' : 'unchecked');
      if (el.readOnly) bits.push('readonly');
      if (el.required) bits.push('required');
      if (el.multiple) bits.push('multiple');
      if (type === 'file') bits.push('file-upload');
    } else if (tag === 'a') {
      bits.push('link');
      try {
        bits.push(`-> ${new URL(el.getAttribute('href'), location.href).href.slice(0, 120)}`);
      } catch {}
      if (el.target === '_blank') bits.push('target=_blank');
    } else if (tag === 'select') {
      const opts = Array.from(el.options || [])
        .slice(0, 12)
        .map((o) => (o.selected ? `*${o.text}` : o.text))
        .join('|');
      bits.push(`select value="${el.value}" [${opts}]`);
      if (el.multiple) bits.push('multiple');
    } else if (tag === 'textarea') {
      bits.push('textarea');
      if (el.value) bits.push(`value="${String(el.value).slice(0, 60)}"`);
      if (el.readOnly) bits.push('readonly');
      if (el.required) bits.push('required');
    } else if (el.isContentEditable) {
      bits.push('editable');
    } else {
      bits.push(tag);
      const role = el.getAttribute('role');
      if (role) bits.push(`role=${role}`);
      if (el.getAttribute('aria-expanded') != null) bits.push(`expanded=${el.getAttribute('aria-expanded')}`);
      if (el.getAttribute('aria-checked') != null) bits.push(`checked=${el.getAttribute('aria-checked')}`);
      if (el.getAttribute('aria-pressed') != null) bits.push(`pressed=${el.getAttribute('aria-pressed')}`);
      if (el.getAttribute('aria-selected') != null) bits.push(`selected=${el.getAttribute('aria-selected')}`);
      if (el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('role') === 'combobox') bits.push('custom-dropdown');
    }
    if (tag === 'input' || tag === 'textarea') {
      // Hidden constraints are the usual reason typed text silently changes:
      // say so in the snapshot instead of only after a failed-looking type.
      if (el.maxLength > 0) bits.push(`maxlength=${el.maxLength}`);
      const pattern = el.getAttribute?.('pattern');
      if (pattern) bits.push(`pattern=${pattern.slice(0, 40)}`);
    }
    const blocked = blockedReason(el);
    if (blocked) bits.push(blocked.hard || `${blocked.soft} (advisory)`);
    const label = labelFor(el);
    return `[${bits.join(' ')}] ${label ? `"${label}"` : ''}`.trim();
  }

  function refFor(el) {
    let ref = refOf.get(el);
    if (!ref) {
      ref = 'e' + ++refCounter;
      refOf.set(el, ref);
    }
    refMap.set(ref, el);
    return ref;
  }

  /** Text from the nearest table row / list item / card that is not the
   *  element's own label. Three "Download invoice" buttons in a table become
   *  distinguishable ("INV-1042", "INV-1043") instead of identical strings the
   *  model has to guess between. */
  function contextText(el) {
    const host = el.closest?.('tr, li, [role="row"], [role="listitem"], article, .card');
    if (!host) return '';
    // textContent, not innerText: this runs for every element in the snapshot,
    // and innerText forces a layout pass on each one.
    const raw = (n) => (n.textContent || '').replace(/\s+/g, ' ').trim();
    // A row that is itself an article can hold the whole page; giving up on
    // those is cheaper than sending 90 chars of unrelated prose.
    if (host.textContent.length > 600) return '';
    const all = raw(host);
    const own = raw(el);
    if (!all || all === own) return '';
    const around = own ? all.replace(own, ' ').replace(/\s+/g, ' ').trim() : all;
    return around.length > 2 ? around.slice(0, 90) : '';
  }

  function collectInteractive(limit = 300, includeOffscreen = true) {
    const nodes = deepQueryAll(INTERACTIVE_SELECTOR);
    const inView = [];
    const outView = [];
    const seen = new Set();
    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (BLOCK_TAGS.has(el.tagName)) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      const entry = { el, top: r.top + window.scrollY };
      if (r.bottom > 0 && r.top < window.innerHeight) inView.push(entry);
      else if (includeOffscreen) outView.push(entry);
    }
    inView.sort((a, b) => a.top - b.top);
    outView.sort((a, b) => a.top - b.top);
    return [...inView, ...outView].slice(0, limit).map(({ el }) => {
      const ref = refFor(el);
      const ctx = contextText(el);
      return `[${ref}] ${describe(el)}${ctx ? ` (row: ${ctx})` : ''}`;
    });
  }

  /* ---------------- text extraction ---------------- */

  function bestTextRoot() {
    const candidates = [...document.querySelectorAll('article, main, [role="main"], section, div')];
    let best = null;
    let bestScore = -Infinity;
    for (const node of candidates) {
      const len = (node.textContent || '').trim().length;
      if (len < 80) continue;
      let linkLen = 0;
      node.querySelectorAll('a').forEach((a) => (linkLen += (a.textContent || '').length));
      const score = len * (1 - linkLen / len) - node.querySelectorAll('div').length * 8;
      if (score > bestScore) {
        bestScore = score;
        best = node;
      }
    }
    return best;
  }

  function extractMainText() {
    const root = bestTextRoot() || document.body;
    let text = '';
    if (root) {
      const clone = root.cloneNode(true);
      clone
        .querySelectorAll(
          'script,style,noscript,svg,canvas,iframe,nav,aside,footer,[aria-hidden="true"],.ad,.ads,[role="navigation"],[role="banner"],[role="complementary"]'
        )
        .forEach((n) => n.remove());
      text = (clone.innerText || clone.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    }
    return { title: document.title, url: location.href, text };
  }

  function pageOutline() {
    return [...deepQueryAll('h1,h2,h3,h4')]
      .filter(isVisible)
      .slice(0, 40)
      .map((h) => `${h.tagName.toLowerCase()}: ${composedText(h).slice(0, 110)}`);
  }

  /* ---------------- actions ---------------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function resolveRef(ref) {
    return refMap.get(ref) || null;
  }

  /** Ref lookup with an error that says what to do next. A ref that survived a
   *  re-snapshot is stale because the node was replaced; a ref that never
   *  existed is a different mistake (wrong frame prefix, or invented). */
  function refFailure(ref) {
    if (ref == null) return { ok: false, error: 'No ref given. Call snapshot and use a ref from its list.' };
    const known = /^e\d+$/.test(String(ref));
    return {
      ok: false,
      staleRef: known,
      error: known
        ? `Ref ${ref} is no longer on the page — it was invalidated by a re-render or navigation. Call snapshot again and use the new ref.`
        : `Ref ${ref} was never issued. Refs look like e12, or f3:e12 for an iframe, and come from snapshot.`,
    };
  }

  /** What is actually painted at the point an action targeted. A click landing
   *  on a cookie banner or a loading overlay looks identical to a broken click,
   *  so name the blocker instead of returning a bare success or a timeout. */
  function coveringElement(el, x, y) {
    const top = deepElementFromPoint(x, y);
    if (!top || top === el || el.contains(top) || top.contains(el)) return null;
    return top;
  }

  /** Note appended to an action result when something sat on top of the target.
   *  Call after the coordinates were computed, so it checks the real click
   *  point rather than scrolling the element again. */
  function blockerNote(el, x, y) {
    const top = coveringElement(el, x, y);
    if (!top) return '';
    // A dismissed cookie banner is often still mounted but inert; reporting it
    // as a blocker would send the model chasing a phantom.
    const style = getComputedStyle(top);
    const inert = style.pointerEvents === 'none' || style.visibility === 'hidden';
    if (inert) return '';
    const desc = describe(top).slice(0, 160);
    return ` Warning: another element is on top at that point — ${desc}. It may have intercepted the click. If nothing changed, snapshot, then read or dismiss it (Escape, or its close button) before retrying.`;
  }

  function flash(el) {
    try {
      const target = el.getRootNode()?.host && el.getRootNode() !== document ? el : el;
      const prev = target.style.outline;
      target.style.outline = '2px solid #e11d48';
      target.style.outlineOffset = '1px';
      setTimeout(() => {
        target.style.outline = prev;
        target.style.outlineOffset = '';
      }, 900);
    } catch {}
  }

  function centerOf(el) {
    // `inline: 'center'` scrolls the page sideways even when the element is
    // already fully visible, as soon as anything off-canvas (a drawer parked
    // beyond the right edge) widens scrollWidth. That shifts the whole page
    // left and leaves a blank band on the right of the viewport; `nearest`
    // only scrolls horizontally when the target really is out of view.
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), rect: r };
  }

  /** Scroll an element into view and report where it ended up, not where it
   *  started.
   *
   *  The page may set `scroll-behavior: smooth`, and `scrollIntoView` then
   *  animates: the rect read on the next line is the pre-scroll one, so
   *  "Brought … into view at y=2773" was quoting a position the element had
   *  already left (measured: scrollY=0, top=2773 at return; 800ms later
   *  scrollY=2359, top=414). A fixed sleep is the same guess that failed for
   *  page-level scroll: a loaded tab can take longer. So ask for instant
   *  positioning where the browser honours it, then wait for the scroll
   *  position to actually settle.
   *
   *  `container` is null when the element scrolls with the document. */
  async function scrollElementIntoView(el, { inline = 'nearest' } = {}) {
    // 'instant' overrides a page's smooth-behavior in current Chrome; if it is
    // ignored, the settle loop below still measures the truth.
    el.scrollIntoView({ block: 'center', inline, behavior: 'instant' });
    // The nearest scrollable ancestor (if any) is what moves for a nested
    // list; the document is what moves for everything else. Track both, so a
    // scroll that chains up from an inner list is seen as movement too.
    const scrollers = [];
    for (let n = composedParent(el); n && n !== document.body && n !== document.documentElement; n = composedParent(n)) {
      const s = getComputedStyle(n);
      if (/(auto|scroll|overlay)/.test(s.overflowY + s.overflowX) && n.scrollHeight > n.clientHeight) scrollers.push(n);
      if (scrollers.length >= 2) break;
    }
    const pos = () => scrollers.map((n) => Math.round(n.scrollTop)).join(',') + '|' + Math.round(window.scrollY);
    let last = pos();
    let stable = 0;
    // 2s cap: an inertial smooth scroll on a long page can take ~1s; waiting
    // for two identical samples 50ms apart costs nothing when it was instant.
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      const now = pos();
      stable = now === last ? stable + 1 : 0;
      last = now;
      if (stable >= 2) break;
    }
    // Let layout apply before the rect is read. rAF does not fire in a
    // background tab, and the panel routinely acts on tabs nobody is looking
    // at — awaiting it outright would hang the tool, so race it with a timer.
    await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), sleep(150)]);
    const r = el.getBoundingClientRect();
    const visible = r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth && r.width > 0 && r.height > 0;
    return { rect: r, visible };
  }

  function mouseEvent(type, { x, y, button = 0, detail = 1, shift = false, ctrl = false, alt = false, meta = false }) {
    return new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      button,
      buttons: type.endsWith('down') ? 1 : 0,
      detail,
      shiftKey: shift,
      ctrlKey: ctrl,
      altKey: alt,
      metaKey: meta,
    });
  }

  function nativeSetValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  function setContentEditable(el, text) {
    el.focus?.();
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
  }

  /** Insert into a rich-text editor the way a person does.
   *
   *  Editors such as Lexical (e.g. a chat box), ProseMirror and Slate own
   *  the DOM: they hold a model, render from it, and treat a direct textContent
   *  write as foreign — the next render puts their text back. What they do
   *  honour is the browser's editing pipeline: a selection plus
   *  execCommand('insertText'/'delete') produces the beforeinput/input events
   *  they listen for, so the edit lands in their model too.
   *
   *  Returns false when the command was refused, so the caller can fall back to
   *  the direct write for editors that were never listening anyway. */
  function editThroughPipeline(el, text, append) {
    el.focus?.();
    const sel = window.getSelection?.();
    if (!sel) return false;
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      if (append) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      if (!text) return document.execCommand('delete');
      return document.execCommand('insertText', false, text);
    } catch {
      return false;
    }
  }

  /** Empty a field, trying each path a real editor is known to honour.
   *
   *  A rich-text editor that owns its selection (Lexical — e.g. a chat box)
   *  reports execCommand('delete') as successful while changing nothing,
   *  and reverts a textContent write on its next render. What it does honour is
   *  the keydown pair a person produces, provided the events carry the
   *  keyCode/which its handler checks. So: keys first, verify, then the
   *  editing pipeline, then the direct write for editors that never listened.
   */
  async function clearEditable(el) {
    el.focus?.();
    const current = () => (el.isContentEditable ? composedText(el) : String(el.value ?? ''));
    if (current() === '') return true;

    if (el.isContentEditable) {
      const selectAll = { ctrlKey: true, shiftKey: false, altKey: false, metaKey: false };
      dispatchKey(el, 'keydown', 'a', selectAll);
      dispatchKey(el, 'keyup', 'a', selectAll);
      dispatchKey(el, 'keydown', 'Backspace', {});
      dispatchKey(el, 'keyup', 'Backspace', {});
      await sleep(220);
      if (current() === '') return true;
      // Editors that repaint asynchronously get one more frame before the
      // DOM-only fallbacks are allowed to fight their model.
      await sleep(350);
      if (current() === '') return true;
      editThroughPipeline(el, '', false);
      await sleep(120);
      if (current() === '') return true;
      setContentEditable(el, '');
      return true;
    }
    nativeSetValue(el, '');
    return true;
  }

  /** Perform the browser default an editing key would have performed.
   *
   *  Used only on the non-CDP path, where events are synthetic and no default
   *  action follows them. Returns a short description when something changed,
   *  null when the key has no editing effect here. */
  async function editingDefault(el, key, mods) {
    const tag = el.tagName;
    const textField = tag === 'INPUT' || tag === 'TEXTAREA';
    const editable = el.isContentEditable;
    if (!textField && !editable) return null;
    const value = () => (textField ? String(el.value ?? '') : composedText(el));
    // Select-all: mark the whole field so the user (and the next key) knows.
    if (mods.ctrlKey && String(key).toLowerCase() === 'a') {
      const sel = window.getSelection?.();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (textField) {
        // A synthetic select() gives inputs a real selection the next key acts on.
        try {
          el.select();
        } catch {}
      }
      return 'selected everything in the field (press Backspace or Delete next to remove it, or call type_text to replace it)';
    }
    if (key === 'Backspace' || key === 'Delete') {
      // If everything is selected, the default is "remove the selection".
      const sel = window.getSelection?.();
      const hasSelection = sel && !sel.isCollapsed;
      if (hasSelection) {
        await clearEditable(el);
        return 'the selection was deleted, so the field is empty';
      }
      if (textField) {
        // No DOM selection: emulate the caret default at the end of the value.
        const before = value();
        if (!before) return null;
        const next = key === 'Backspace' ? before.slice(0, -1) : '';
        nativeSetValue(el, next);
        return `removed ${key === 'Backspace' ? 'the last character' : 'the text after the caret'}`;
      }
      const before = value();
      if (!before) return null;
      // Keep it simple and honest: no caret is known, so say what was cleared.
      await clearEditable(el);
      return 'the field was emptied (no caret position was known in this editor)';
    }
    if (key === 'Space') {
      const spacer = ' ';
      if (textField) nativeSetValue(el, value() + spacer);
      else editThroughPipeline(el, spacer, true);
      return 'a space was inserted';
    }
    if (key === 'Enter') {
      if (textField && tag !== 'TEXTAREA') {
        el.closest?.('form')?.requestSubmit?.();
        return 'the form was submitted';
      }
      if (editable) {
        editThroughPipeline(el, '\n', true);
        return 'a new line was inserted';
      }
      return null;
    }
    return null;
  }

  /** KeyboardEvent fields a real key press carries.
   *
   *  Frameworks do not read the modern `key` alone: Lexical (e.g. a chat box),
   *  ProseMirror and most shortcut handlers key off `keyCode`/`which`,
   *  and `KeyboardEvent` leaves both at 0 unless they are set. Dispatching
   *  `{key: 'Backspace'}` without them produced a keydown that every listener
   *  accepted and ignored — the field never changed and the tool still said
   *  "Pressed Backspace". */
  const KEY_CODES = {
    Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ' ': 32,
    ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
    Home: 36, End: 35, PageUp: 33, PageDown: 34,
  };
  function keyEventInit(key, mods) {
    const k = key === 'Space' ? ' ' : key;
    const upper = k.length === 1 ? k.toUpperCase() : '';
    const code =
      k.length === 1 && /[a-z0-9]/i.test(k)
        ? /[0-9]/.test(k)
          ? `Digit${k}`
          : `Key${upper}`
        : k === ' '
          ? 'Space'
          : k;
    const keyCode = KEY_CODES[k] ?? (k.length === 1 ? upper.charCodeAt(0) : 0);
    return { key: k, code, keyCode, which: keyCode, ...mods };
  }

  /** dispatchEvent for a key, with keyCode/which defined.
   *
   *  KeyboardEvent's constructor ignores keyCode/which, so they are attached
   *  as read-only accessors to match the fields a real event exposes. */
  function dispatchKey(el, type, key, mods) {
    const init = keyEventInit(key, mods);
    const ev = new KeyboardEvent(type, { bubbles: true, composed: true, cancelable: true, ...init });
    for (const field of ['keyCode', 'which', 'charCode']) {
      if (field === 'charCode' && init.key.length !== 1) continue;
      Object.defineProperty(ev, field, { get: () => (field === 'charCode' ? init.key.charCodeAt(0) : init.keyCode) });
    }
    return el.dispatchEvent(ev);
  }

  async function act(action, args = {}) {
    switch (action) {
      case 'click':
      case 'double_click':
      case 'right_click': {
        const count = action === 'double_click' ? 2 : 1;
        const button = action === 'right_click' ? 2 : 0;
        const el =
          args.ref != null
            ? resolveRef(args.ref)
            : args.x != null && args.y != null
              ? deepElementFromPoint(args.x, args.y)
              : null;
        if (!el) {
          if (args.ref != null) return refFailure(args.ref);
          return { ok: false, error: `Nothing clickable at (${args.x},${args.y}) in this frame. Call snapshot for the current elements.` };
        }
        const blocked = blockedReason(el);
        if (blocked?.hard) {
          return {
            ok: false,
            blocked: blocked.hard,
            error: `The target is ${blocked.hard}, so clicks do nothing: ${describe(el).slice(0, 160)}. Do not retry; find the control that enables it, or report this to the user.`,
          };
        }
        // aria-disabled is advisory: plenty of components still respond. Go
        // ahead, but say so, because a no-op here is not a broken click.
        const softDisabled = blocked?.soft ? ` Note: this control is ${blocked.soft}, so it may ignore the click. If nothing happened, look for what enables it first.` : '';
        const { x, y } = centerOf(el);
        const cover = blockerNote(el, x, y);
        flash(el);
        el.focus?.({ preventScroll: true });
        const mods = {
          shift: !!args.shift,
          ctrl: !!(args.ctrl || args.ctrlKey),
          alt: !!args.alt,
          meta: !!(args.meta || args.cmd),
        };
        for (let i = 1; i <= count; i++) {
          const opts = { x, y, button, detail: i, ...mods };
          el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, bubbles: true, composed: true, pointerType: 'mouse' }));
          el.dispatchEvent(mouseEvent('mousedown', opts));
          el.dispatchEvent(new PointerEvent('pointerup', { ...opts, bubbles: true, composed: true, pointerType: 'mouse' }));
          el.dispatchEvent(mouseEvent('mouseup', opts));
          // A right click opens a context menu; it never produces a click event.
          if (action !== 'right_click') el.dispatchEvent(mouseEvent('click', { ...opts, detail: i }));
          if (action === 'double_click') await sleep(60);
        }
        if (action === 'double_click') el.dispatchEvent(mouseEvent('dblclick', { x, y, detail: 2, ...mods }));
        if (action === 'right_click') el.dispatchEvent(mouseEvent('contextmenu', { x, y, button: 2, ...mods }));
        await sleep(action === 'click' ? 250 : 350);
        return { ok: true, note: `${action} at (${x},${y}).${softDisabled}${cover}`, covered: !!cover, ...(softDisabled ? { ariaDisabled: true } : {}) };
      }
      case 'hover': {
        const el = args.ref != null ? resolveRef(args.ref) : deepElementFromPoint(args.x, args.y);
        if (!el) return args.ref != null ? refFailure(args.ref) : { ok: false, error: `Nothing at (${args.x},${args.y}) in this frame.` };
        const { x, y } = centerOf(el);
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, composed: true, clientX: x, clientY: y, pointerType: 'mouse' }));
        el.dispatchEvent(mouseEvent('mouseover', { x, y }));
        el.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false, composed: true, clientX: x, clientY: y, pointerType: 'mouse' }));
        el.dispatchEvent(mouseEvent('mouseenter', { x, y }));
        el.dispatchEvent(mouseEvent('mousemove', { x, y }));
        await sleep(450);
        return { ok: true, note: `Hovered at (${x},${y}); menu may now be open.` };
      }
      case 'type': {
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        const blocked = blockedReason(el);
        if (blocked?.hard) {
          return { ok: false, blocked: blocked.hard, error: `The field is ${blocked.hard}, so text cannot go in: ${describe(el).slice(0, 160)}. Look for what enables it (a checkbox, a previous step) or tell the user.` };
        }
        const softDisabled = blocked?.soft ? ` Note: the field is ${blocked.soft}, so the site may reject the text.` : '';
        if (el.readOnly) {
          return { ok: false, blocked: 'readonly', error: `The field is readonly: ${describe(el).slice(0, 160)}. Typing will not change it.` };
        }
        if (!(el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
          // A <select>, <button> or plain div cannot hold typed text, and the
          // native setter throws "Illegal invocation" on them, which reads like
          // an extension bug rather than a wrong tool choice.
          const hint =
            el.tagName === 'SELECT'
              ? 'Use select_option.'
              : el.tagName === 'BUTTON' || el.getAttribute?.('role') === 'button'
                ? 'This is a button; use click.'
                : 'Only inputs, textareas and contenteditable elements accept text.';
          return { ok: false, error: `Ref ${args.ref} is not a text field: ${describe(el).slice(0, 160)}. ${hint}` };
        }
        centerOf(el);
        flash(el);
        el.focus?.({ preventScroll: true });
        const text = args.text ?? '';
        if (el.isContentEditable) {
          // Clearing a rich-text editor goes through the same verified path as
          // the clear action: Lexical reports execCommand('delete') as
          // successful while changing nothing, so a direct write is the last
          // resort, not the first.
          if (args.clear !== false) await clearEditable(el);
          if (!editThroughPipeline(el, text, args.clear === false)) {
            setContentEditable(el, args.clear === false ? (composedText(el) || '') + text : text);
          }
        } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          nativeSetValue(el, args.clear === false ? (el.value || '') + text : text);
        } else {
          nativeSetValue(el, text);
        }
        // A site that rejects characters (numbers-only, maxlength) accepts the
        // event but changes the value; echo what the field actually holds so the
        // model sees the difference without a second step. Compare normalised
        // text: a rich-text editor repaints "<p><span>x</span></p>", and
        // innerText also folds whitespace, so a literal compare would call an
        // exact match a clamp.
        const actual = el.value ?? el.textContent ?? '';
        const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
        const clamped = norm(actual) !== norm(text) && !(args.clear === false);
        if (args.submit) {
          const form = el.closest?.('form');
          for (const type of ['keydown', 'keypress', 'keyup']) {
            el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, composed: true }));
          }
          if (form && !args.noFormSubmit) {
            try {
              if (form.requestSubmit) form.requestSubmit();
              else form.submit();
            } catch {}
          }
          await sleep(500);
        }
        const echo = clamped
          ? ` The field now holds "${String(actual).slice(0, 80)}" instead of the exact text — the site may enforce a format or maxlength.`
          : el.isContentEditable && text
            ? ' If the editor keeps its own model, give it a moment, then read the field back before assuming the text is missing.'
            : '';
        return { ok: true, note: `${args.submit ? 'Typed and submitted.' : 'Typed.'}${echo}${softDisabled}`, clamped, isContentEditable: !!el.isContentEditable };
      }
      case 'select_option': {
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        if (el.tagName !== 'SELECT') {
          // A custom dropdown (role=combobox + listbox) is not a <select>; say
          // which shape it is so the model switches to click/hover instead of
          // retrying select_option on the same element.
          const role = el.getAttribute?.('role');
          const hint =
            role === 'combobox' || el.getAttribute?.('aria-haspopup') === 'listbox'
              ? 'It is a custom dropdown: click it, wait, snapshot, then click the option ref.'
              : 'Use type_text for text fields, check for checkboxes.';
          return { ok: false, error: `Ref ${args.ref} is not a <select>: ${describe(el).slice(0, 160)}. ${hint}` };
        }
        const blocked = blockedReason(el);
        if (blocked?.hard) return { ok: false, blocked: blocked.hard, error: `The select is ${blocked.hard}; changing it has no effect.` };
        const want = String(args.value ?? args.label ?? '');
        const opt = [...el.options].find(
          (o) => o.value === want || o.text.trim().toLowerCase() === want.toLowerCase() || String(o.index) === want
        );
        if (!opt) {
          return {
            ok: false,
            available: [...el.options].map((o) => o.text).slice(0, 40),
            error: `No option "${want}" in this select. Available: ${[...el.options].map((o) => o.text).join(' | ').slice(0, 300)}`,
          };
        }
        if (el.multiple) {
          opt.selected = true;
        } else {
          el.value = opt.value;
        }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        await sleep(200);
        return { ok: true, note: `Selected "${opt.text}".` };
      }
      case 'check': {
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        if (el.tagName !== 'INPUT' || (el.type !== 'checkbox' && el.type !== 'radio')) {
          return { ok: false, error: `Ref ${args.ref} is not a checkbox or radio: ${describe(el).slice(0, 160)}. Use click instead.` };
        }
        const blocked = blockedReason(el);
        if (blocked?.hard) return { ok: false, blocked: blocked.hard, error: `The checkbox is ${blocked.hard}, so its state cannot change.` };
        const want = args.checked ?? !el.checked;
        if (el.checked !== want) el.click();
        const ok = el.checked === want;
        return {
          ok,
          note: ok ? `Checked=${want}.` : `Asked for checked=${want} but the box stayed ${el.checked}. A script on the page is likely preventing the change.`,
          ...(ok ? {} : { error: `Checkbox did not change: ${describe(el).slice(0, 160)}.` }),
        };
      }
      case 'press': {
        const el = args.ref != null ? resolveRef(args.ref) : document.activeElement || document.body;
        if (!el) return refFailure(args.ref);
        el.focus?.({ preventScroll: true });
        const combo = args.combo ? String(args.combo).split('+').map((p) => p.trim()) : [];
        // The key of a shortcut is the last part of "Ctrl+A"; ignoring it in
        // favour of args.key meant every combo dispatched Enter.
        const key = args.key || (combo.length ? combo[combo.length - 1] : 'Enter');
        const mods = {
          ctrlKey: combo.includes('Ctrl') || !!args.ctrl,
          shiftKey: combo.includes('Shift') || !!args.shift,
          altKey: combo.includes('Alt') || !!args.alt,
          metaKey: combo.includes('Meta') || !!args.meta,
        };
        let prevented = false;
        for (const type of ['keydown', 'keypress', 'keyup']) {
          if (!dispatchKey(el, type, key, mods)) prevented = true;
        }
        await sleep(120);
        // dispatchEvent only runs listeners: it never performs the browser's
        // default action. Without CDP, "Ctrl+A then Backspace" therefore
        // selected and deleted nothing while the tool reported success — the
        // field looked impossible to clear. Do what the key would have done.
        const done = prevented ? null : await editingDefault(el, key, mods);
        return {
          ok: true,
          note: done ? `Pressed ${args.combo || key}; ${done}.` : `Pressed ${args.combo || key}.`,
          // `handled` means the page's own listeners did something with the
          // key (a rich-text editor implements Ctrl+A itself). `effective`
          // additionally means this code performed the browser default, so the
          // caller only repairs the field when neither happened.
          handled: prevented,
          effective: done != null,
        };
      }
      case 'scroll': {
        const dir = args.direction || 'down';
        const amount = Number(args.amount) || Math.round(window.innerHeight * 0.85);
        // A ref/selector with a direction means "scroll the box that contains
        // this element", not "jump the element to the middle" — a nested
        // overflow:auto list scrolls its own scrollTop and the page must stay
        // put. Without a direction the old behaviour (bring into view) is what
        // was asked for, so keep it.
        if ((args.ref || args.selector) && !args.direction && args.intoView !== false) {
          let el = null;
          if (args.ref) el = resolveRef(args.ref);
          else {
            const bad = selectorError(args.selector);
            if (bad) return { ok: false, error: bad, badSelector: true };
            el = deepQueryAll(args.selector)[0] || null;
          }
          if (!el) return args.ref ? refFailure(args.ref) : { ok: false, error: `No element matches "${args.selector}".` };
          // Read the position after the scroll settles, not on the next line:
          // a smooth-behavior page animates and the immediate rect is the one
          // from before the scroll (see scrollElementIntoView).
          const { rect, visible } = await scrollElementIntoView(el);
          return {
            ok: true,
            note: `Brought ${describe(el).slice(0, 100)} into view at y=${Math.round(rect.top)}${visible ? '' : ' — it is still outside the viewport (something may be scrolling it back, or it sits in another scroll container)'}.`,
            visible,
          };
        }
        // Find the scroll container nearest to the target (or the page).
        let target = null;
        if (args.ref) {
          target = resolveRef(args.ref);
          if (!target) return refFailure(args.ref);
        } else if (args.selector) {
          const bad = selectorError(args.selector);
          if (bad) return { ok: false, error: bad, badSelector: true };
          target = deepQueryAll(args.selector)[0] || null;
          if (!target) return { ok: false, error: `No element matches "${args.selector}". Scroll the page without a selector instead.` };
        }
        const scrollable = (node) => {
          if (!node || node.nodeType !== 1) return false;
          const s = getComputedStyle(node);
          if (!/(auto|scroll|overlay)/.test(s.overflowY + s.overflowX)) return false;
          return node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth;
        };
        // The document is scrollable whenever its content is taller than the
        // viewport, whatever `overflow` computes to: the default `visible` on
        // <html> still scrolls the viewport. Requiring overflow:auto here made
        // a 5181px-tall page look unscrollable, so the tool scrolled a nested
        // container instead and the page never moved.
        const docScrollable = () =>
          document.documentElement.scrollHeight > window.innerHeight + 1 ||
          document.body.scrollHeight > window.innerHeight + 1;
        let box = null;
        // With no ref/selector: the page, unless the document itself cannot
        // scroll. A chat app keeps the conversation in an inner overflow:auto
        // list and locks the body, so "scroll down" with no target must find
        // that list instead of reporting the page as stuck at its limit.
        //
        // Which list depends on the direction. Picking the one with the most
        // content picked a 4726px panel that showed a 140px sliver above the
        // fold, so "scroll up 400" landed on it at scrollTop 0 and reported
        // "already at its top limit" while the list the reader was in had
        // 400px to give back (#6 in the selftest report).
        const biggestScroller = () => {
          const moveUp = dir === 'up' || dir === 'top';
          let best = null; // most content, substantially on screen
          let bestRoom = 0;
          let anyMover = null; // can move this way, however little is visible
          let anyRoom = 0;
          let mover = null; // can move this way and is mostly on screen
          let bestScore = 0;
          for (const n of deepQueryAll('*')) {
            if (!scrollable(n)) continue;
            // the list that is actually on screen and holds the most content
            const r = n.getBoundingClientRect();
            if (r.width < 80 || r.height < 80) continue;
            const onScreen = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
            if (onScreen < 80) continue;
            // How much of the box the reader can see. A tall panel that only
            // peeks into view is not what "scroll the page" means, however
            // much content it holds.
            const frac = onScreen / Math.min(r.height, window.innerHeight);
            const room = n.scrollHeight - n.clientHeight;
            if (frac >= 0.25 && room > bestRoom) {
              bestRoom = room;
              best = n;
            }
            // Room in the direction asked, not total room: a container at
            // scrollTop 0 cannot scroll up, so it must not win "scroll up".
            const roomDir = moveUp ? n.scrollTop : room - n.scrollTop;
            if (roomDir <= 0) continue;
            if (roomDir > anyRoom) {
              anyRoom = roomDir;
              anyMover = n;
            }
            // Visibility counts twice, so a mostly-hidden panel with a huge
            // scrollHeight does not outrank the list the reader is looking at.
            if (frac < 0.25) continue;
            const score = roomDir * frac * frac;
            if (score > bestScore) {
              bestScore = score;
              mover = n;
            }
          }
          // A sliver that can move beats scrolling a page that cannot move at
          // all; when nothing can move, naming the biggest list is still the
          // most useful answer for the error below.
          return mover || anyMover || best;
        };
        if (target) {
          // scrolling the element itself is what "scroll this container" means
          for (let n = target; n && n !== document.body; n = composedParent(n)) {
            if (scrollable(n)) {
              box = n;
              break;
            }
          }
        } else if (!docScrollable()) {
          // The page cannot scroll; an app that keeps its conversation in an
          // inner overflow:auto list should still be scrollable.
          box = biggestScroller();
        }
        const readPos = () => (box ? { top: box.scrollTop, left: box.scrollLeft } : { top: window.scrollY, left: window.scrollX });
        const maxPos = () =>
          box ? Math.max(0, box.scrollHeight - box.clientHeight) : Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        const beforePos = readPos();
        const max = Math.round(maxPos());
        // Where the scroll should end up, so a smooth scroll can be checked
        // against its destination instead of sampled mid-animation.
        let wantTop = beforePos.top;
        if (dir === 'top') wantTop = 0;
        else if (dir === 'bottom') wantTop = max;
        else wantTop = Math.max(0, Math.min(max, beforePos.top + (dir === 'up' ? -amount : amount)));
        if (box) {
          // scrollTop assignment is instant and does not animate, so it is
          // always safe and always lands exactly where asked.
          box.scrollTop = wantTop;
        } else {
          // `behavior: 'smooth'` is asynchronous: reading scrollY on the next
          // tick returns the *old* position, and in a background tab the
          // animation can take far longer than a fixed sleep. That is how the
          // tool reported "Nothing moved" while the page had in fact scrolled
          // (measured 500ms later: scrollY=800). Jump instantly and, if the
          // page still moves asynchronously, wait for the position below.
          window.scrollTo({ top: wantTop, left: window.scrollX, behavior: 'instant' });
        }
        // Poll until the position reaches the target (or stops changing), so a
        // smooth/animated scroll by the page is measured at rest, not mid-flight.
        const goal = Math.round(wantTop);
        let afterPos = readPos();
        for (let i = 0; i < 20; i++) {
          if (Math.abs(Math.round(afterPos.top) - goal) <= 1) break;
          await sleep(100);
          afterPos = readPos();
        }
        const moved = Math.round(afterPos.top - beforePos.top);
        if (moved === 0) {
          // Saying "Scrolled down." when nothing moved is what makes the model
          // retry the same step forever.
          const where = box ? `the scroll container ${describe(box).slice(0, 80)}` : 'the page';
          // Which limit it is at depends on the direction, not on a guess: a
          // page that cannot scroll at all is at both, and naming the wrong one
          // sends the model to scroll the other way for nothing.
          const at = beforePos.top <= 0 ? 'top' : beforePos.top >= max ? 'bottom' : 'middle';
          const limit =
            max === 0
              ? `it does not scroll at all (content ${box ? Math.round(box.scrollHeight) : Math.round(document.documentElement.scrollHeight)}px fits the ${box ? Math.round(box.clientHeight) : window.innerHeight}px viewport)`
              : at === 'middle'
                ? 'the position did not change even though there is room'
                : `it is already at its ${at} limit`;
          return {
            ok: false,
            noMovement: true,
            scrollTop: Math.round(afterPos.top),
            max: max,
            error: `Nothing moved: ${where} — ${limit} (scrollTop ${Math.round(afterPos.top)} of ${max}). Look for the content another way${max === 0 ? '; this page has no scrollable area, so screenshot or read_page instead' : ''}.`,
          };
        }
        return {
          ok: true,
          note: `Scrolled ${dir} by ${Math.abs(moved)}px in ${box ? `a nested container (${describe(box).slice(0, 60)})` : 'the page'} (now at ${Math.round(afterPos.top)} of ${Math.round(maxPos())}).`,
          moved,
          scrollTop: Math.round(afterPos.top),
        };
      }
      case 'drag': {
        const from = resolveRef(args.fromRef);
        if (!from) return refFailure(args.fromRef);
        const to = resolveRef(args.toRef);
        if (!to) return refFailure(args.toRef);
        const a = centerOf(from);
        const b = centerOf(to);
        from.focus?.();
        // draggable=true is the HTML5 DnD contract: the target only accepts the
        // drop if dragstart ran and set data, and dragenter/dragover must be
        // accepted. A plain mouse-only drag (CDP path) never produces those
        // events, so file drop zones and kanban boards ignore it.
        const draggable = from.draggable === true || from.getAttribute?.('draggable') === 'true';
        const dt = new DataTransfer();
        const fire = (el, type, x, y, opts = {}) =>
          el.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: x,
              clientY: y,
              dataTransfer: dt,
              ...opts,
            })
          );
        let started = false;
        const setDefaultData = () => {
          // The browser fills dataTransfer on a real dragstart. Synthetic events
          // do not, and a drop zone that reads types/text/plain sees an empty
          // transfer and quietly ignores the drop.
          try {
            if (!dt.types.length) {
              dt.setData('text/plain', composedText(from).slice(0, 200) || from.id || from.tagName);
            }
            if (!dt.effectAllowed || dt.effectAllowed === 'none') dt.effectAllowed = 'all';
            dt.dropEffect = 'move';
          } catch {}
        };
        if (draggable) {
          // dragstart is cancelable: a cancelled start means the page refuses
          // this drag, and firing drop anyway would claim a move that never
          // happened.
          setDefaultData();
          started = fire(from, 'dragstart', a.x, a.y);
          if (started) fire(from, 'drag', a.x, a.y);
        }
        // pointer/mouse gestures run for both kinds: sortable libraries
        // (SortableJS, react-dnd's mouse backend) listen on these, not on DnD.
        const pe = (el, type, x, y) =>
          el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, pointerType: 'mouse', buttons: type === 'pointerdown' || type === 'pointermove' ? 1 : 0 }));
        const me = (el, type, x, y) =>
          el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, buttons: type === 'mousedown' || type === 'mousemove' ? 1 : 0 }));
        pe(from, 'pointerdown', a.x, a.y);
        me(from, 'mousedown', a.x, a.y);
        const steps = 6;
        for (let i = 1; i <= steps; i++) {
          const x = a.x + ((b.x - a.x) * i) / steps;
          const y = a.y + ((b.y - a.y) * i) / steps;
          pe(from, 'pointermove', x, y);
          me(from, 'mousemove', x, y);
          if (draggable && started) fire(from, 'drag', x, y);
        }
        pe(to, 'pointermove', b.x, b.y);
        me(to, 'mousemove', b.x, b.y);
        if (draggable && started) {
          fire(to, 'dragenter', b.x, b.y);
          fire(to, 'dragover', b.x, b.y);
          fire(to, 'drop', b.x, b.y);
          fire(from, 'dragend', b.x, b.y);
        }
        me(to, 'mouseup', b.x, b.y);
        pe(to, 'pointerup', b.x, b.y);
        await sleep(400);
        const path = draggable ? (started ? 'HTML5 drag-and-drop events' : 'mouse events (dragstart was cancelled by the page)') : 'pointer/mouse events';
        return { ok: true, note: `Dragged to (${b.x},${b.y}) with ${path}.`, html5: draggable && started };
      }
      case 'navigate': {
        if (!args.url) return { ok: false, error: 'url required' };
        location.href = args.url;
        await sleep(400);
        return { ok: true, note: `Navigating to ${args.url}` };
      }
      case 'back': {
        history.back();
        await sleep(400);
        return { ok: true, note: 'Went back.' };
      }
      case 'forward': {
        history.forward();
        await sleep(400);
        return { ok: true, note: 'Went forward.' };
      }
      case 'reload': {
        location.reload();
        await sleep(400);
        return { ok: true, note: 'Reloading.' };
      }
      case 'wait': {
        const ms = Math.min(Math.max(Number(args.ms) || 1000, 100), 10000);
        await sleep(ms);
        return { ok: true, note: `Waited ${ms}ms.` };
      }
      case 'wait_for': {
        const sel = args.selector;
        if (!sel) return { ok: false, error: 'selector required' };
        const bad = selectorError(sel);
        if (bad) return { ok: false, error: bad, badSelector: true };
        const timeout = Math.min(Math.max(Number(args.timeout) || 8000, 200), 20000);
        // Optional: wait for the match to *hold* a text value (a message that
        // appears, a count that changes). Without this, "wait until the answer
        // shows up" matches the empty container that was there all along.
        const wanted = String(args.text ?? '');
        const wantText = args.text != null && wanted !== '';
        const wantTextRe = args.textRegex ? new RegExp(String(args.textRegex), 'i') : null;
        const matches = (n) => (wantTextRe ? wantTextRe.test(composedText(n)) : composedText(n).toLowerCase().includes(wanted.toLowerCase()));
        const started = Date.now();
        while (Date.now() - started < timeout) {
          // Every match counts, not just the first: a page with two <h2>s was
          // reported as "none contains AUTOMATION" because the tool only ever
          // looked at matches[0]. A condition is met if *any* visible match
          // satisfies it.
          const found = deepQueryAll(sel).find(
            (n) => isVisible(n) && (!wantText && !wantTextRe ? true : matches(n))
          );
          if (found) {
            return { ok: true, note: `Condition met after ${Date.now() - started}ms.`, ref: refFor(found) };
          }
          await sleep(150);
        }
        // Distinguish "never in the DOM" from "in the DOM but invisible/off
        // screen": the first means a wrong selector, the second means the page
        // is still loading or the element is hidden behind a state change.
        const present = deepQueryAll(sel);
        if (present.length) {
          const visible = present.filter(isVisible);
          if (wantText || wantTextRe) {
            // Show what the matches actually say, several of them: with one
            // sample the model cannot tell that its text is in a sibling
            // match, which is exactly the trap that made this check lie.
            const said = visible
              .slice(0, 3)
              .map((n) => `"${composedText(n).replace(/\s+/g, ' ').trim().slice(0, 80)}"`);
            let says;
            if (said.length > 1) says = `They currently say ${said.join(', ')}`;
            else if (said.length === 1) says = `It currently says ${said[0]}`;
            else {
              // Nothing visible: still quote the first match — "" tells the
              // caller the box is empty, and the note says why it is the only
              // sample there is.
              says = `It currently says "${composedText(present[0]).replace(/\s+/g, ' ').trim().slice(0, 80)}" (that match is not visible)`;
            }
            return {
              ok: false,
              foundHidden: !visible.length,
              error: `Timed out: ${present.length} element(s) match "${sel}" but none contains ${wantTextRe ? `/${wantTextRe.source}/i` : `"${wanted}"`}. ${says}. The text may arrive elsewhere or in a different element — snapshot instead of waiting again.`,
            };
          }
          return {
            ok: false,
            foundHidden: !visible.length,
            error: `Timed out: ${present.length} element(s) match "${sel}" but none is visible (display:none, zero size, or off screen). Snapshot to see whether the surrounding UI changed state.`,
          };
        }
        return {
          ok: false,
          error: `Timed out after ${timeout}ms: nothing matches "${sel}" in this frame. The selector may target a different frame, or the element only appears after another action — snapshot and act on what the page shows rather than waiting again.`,
        };
      }
      case 'read': {
        const data = extractMainText();
        return { ok: true, title: data.title, url: data.url, text: data.text.slice(0, Number(args.maxChars) || 8000) };
      }
      case 'extract': {
        // structured extraction: all matches for a selector
        const sel = args.selector || 'a[href]';
        const bad = selectorError(sel);
        if (bad) return { ok: false, error: bad, badSelector: true };
        const nodes = deepQueryAll(sel).slice(0, Number(args.limit) || 60);
        return {
          ok: true,
          count: nodes.length,
          items: nodes.map((n) => ({
            text: composedText(n).slice(0, 300),
            href: n.href || n.getAttribute?.('href') || undefined,
            value: n.value,
            tag: n.tagName.toLowerCase(),
          })),
        };
      }
      case 'box': {
        // geometry for trusted-input dispatch: tab-viewport coords for CDP,
        // plus the frame-local rect for callers that only need the element.
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const off = frameOffset();
        const top = topScroll();
        // What a real click at the centre would hit. CDP input goes through the
        // browser's hit test, so an overlay intercepts it even though the ref
        // itself is fine — the caller has to know before claiming success.
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        let covered = null;
        if (r.width > 0 && r.height > 0) {
          const topEl = deepElementFromPoint(cx, cy);
          if (topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el)) covered = topEl;
        }
        return {
          ok: true,
          rect: {
            // tab coordinates: what Input.dispatchMouseEvent expects
            x: off.crossOrigin ? r.left : r.left + off.x,
            y: off.crossOrigin ? r.top : r.top + off.y,
            width: r.width,
            height: r.height,
            // absolute document coordinates in the top document, for logging
            pageX: r.left + off.x + top.x,
            pageY: r.top + off.y + top.y,
            localX: r.left,
            localY: r.top,
            crossOrigin: off.crossOrigin,
            scrollY: Math.round(window.scrollY),
          },
          draggable: el.draggable === true || el.getAttribute?.('draggable') === 'true',
          hit: covered ? { covered: true, by: describe(covered).slice(0, 160) } : { covered: false },
          note: off.crossOrigin
            ? 'Coordinates are frame-local: a cross-origin parent frame hides its offset, so trusted clicks may land in the wrong place. Use DOM events instead.'
            : undefined,
        };
      }
      case 'element': {
        // Preflight for typed text: the trusted path types into whatever has
        // focus, so "this is a button / readonly / disabled" has to be known
        // before the keystrokes are sent, and the value read back afterwards
        // proves whether the page actually accepted them.
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        const tag = el.tagName;
        const type = String(el.type || el.getAttribute?.('type') || '').toLowerCase();
        const editable = el.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA';
        // A rich-text editor (Lexical, ProseMirror, Slate) keeps its own model
        // and rewrites the DOM on the next frame, so innerText can briefly be
        // empty right after a keystroke even though the text landed. Let the
        // caller ask again instead of reporting a value that has not settled.
        const settle = Number(args.settle) > 0 ? Number(args.settle) : 0;
        if (settle && editable) await sleep(Math.min(settle, 3000));
        const raw = el.isContentEditable ? composedText(el) : String(el.value ?? el.textContent ?? '');
        return {
          ok: true,
          tag,
          type,
          editable,
          isContentEditable: !!el.isContentEditable,
          readOnly: !!el.readOnly,
          disabled: !!el.disabled,
          ariaDisabled: el.getAttribute?.('aria-disabled') === 'true',
          isFile: tag === 'INPUT' && type === 'file',
          value: editable && type !== 'password' ? raw.slice(0, 400) : '',
          hasValue: editable && type !== 'password',
          description: describe(el).slice(0, 160),
        };
      }
      case 'clear': {
        // DOM-level clearing for fields the focused keystroke path failed to
        // empty (a re-rendered rich-text editor whose select-all selected
        // nothing). Reports what the field holds afterwards so the caller can
        // verify instead of assuming.
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        if (!(el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
          return { ok: false, error: `Ref ${args.ref} does not hold typed text: ${describe(el).slice(0, 160)}.` };
        }
        if (el.readOnly || el.disabled) {
          return { ok: false, error: `The field is ${el.disabled ? 'disabled' : 'readonly'}, so it cannot be cleared: ${describe(el).slice(0, 160)}.` };
        }
        await clearEditable(el);
        await sleep(args.settle > 0 ? Math.min(Number(args.settle), 3000) : 120);
        const left = el.isContentEditable ? composedText(el) : String(el.value ?? '');
        return {
          ok: true,
          empty: left === '',
          value: left.slice(0, 120),
          note: left === '' ? 'Cleared the field.' : `Tried every clear path (keys, editing pipeline, DOM), but the field still reads "${left.slice(0, 80)}" — the page is restoring it, so treat it as not clearable and say so.`,
        };
      }
      case 'focus': {
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        el.focus?.({ preventScroll: true });
        // clicking first is what most custom dropdowns listen for
        if (args.clickFirst) {
          el.click?.();
          await sleep(150);
        }
        const active = document.activeElement;
        const got = active === el || el.contains(active);
        // CDP sends typed text to whatever is focused *in this frame*, so a
        // field that refused focus would receive nothing (or the text would go
        // to a page-level handler), and the tool would still report success.
        return {
          ok: true,
          focused: got,
          activeIsBody: active === document.body || active == null,
          activeDescription: active && active !== el ? describe(active).slice(0, 120) : '',
          note: got ? 'Focused.' : `Focus stayed on ${active ? describe(active).slice(0, 120) : 'nothing'}; this field refuses focus and typing may go to the wrong place.`,
        };
      }
      case 'upload': {
        const el = resolveRef(args.ref);
        if (!el) return refFailure(args.ref);
        if (el.tagName !== 'INPUT' || el.type !== 'file') {
          return {
            ok: false,
            error: `Ref ${args.ref} is not <input type="file">: ${describe(el).slice(0, 160)}. If the page hides the real input behind a styled button, snapshot again and look for a file-upload input.`,
          };
        }
        const bin = atob(args.base64 || '');
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], args.name || 'file', { type: args.mime || 'application/octet-stream' });
        const dt = new DataTransfer();
        dt.items.add(file);
        el.files = dt.files;
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return { ok: true, note: `Attached ${args.name} (${bytes.length} bytes).` };
      }
      case 'clipboard_read': {
        // Runs in the tab, not the side panel: the panel document is not
        // focused, so navigator.clipboard there rejects with "Document is not
        // focused" no matter what the user is looking at.
        try {
          const text = await navigator.clipboard.readText();
          return { ok: true, value: text, note: `Read ${text.length} chars from the clipboard.` };
        } catch (e) {
          return {
            ok: false,
            error: `The page cannot read the clipboard (${e?.message || e}). Chrome needs the page focused and clipboard permission; click the page once and retry.`,
          };
        }
      }
      case 'clipboard_write': {
        try {
          await navigator.clipboard.writeText(String(args.text ?? ''));
          return { ok: true, note: `Copied ${String(args.text ?? '').length} chars to the clipboard.` };
        } catch (e) {
          return {
            ok: false,
            error: `The page cannot write the clipboard (${e?.message || e}). Chrome needs the page focused; click the page once and retry.`,
          };
        }
      }
      case 'storage': {
        const dump = (s) => {
          const o = {};
          try {
            for (let i = 0; i < s.length; i++) {
              const k = s.key(i);
              o[k] = String(s.getItem(k)).slice(0, 500);
            }
          } catch {}
          return o;
        };
        return {
          ok: true,
          local: dump(localStorage),
          session: dump(sessionStorage),
          cookieNames: document.cookie
            .split('; ')
            .filter(Boolean)
            .map((c) => c.split('=')[0]),
        };
      }
      case 'set_storage': {
        const store = args.area === 'session' ? sessionStorage : localStorage;
        store.setItem(args.key, args.value ?? '');
        return { ok: true, note: `Set ${args.area || 'local'}Storage["${args.key}"]` };
      }
      case 'snapshot':
        return buildSnapshot();
      default:
        return { ok: false, error: `Unknown action ${action}` };
    }
  }

  function buildSnapshot() {
    return {
      ok: true,
      title: document.title,
      url: location.href,
      selection: (window.getSelection()?.toString() || '').slice(0, 4000),
      outline: pageOutline(),
      interactive: collectInteractive(),
      viewport: {
        scrollY: Math.round(window.scrollY),
        height: window.innerHeight,
        width: window.innerWidth,
        pageHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
      },
      dialogs: [...deepQueryAll('dialog[open],[role="dialog"],[role="alertdialog"]')]
        .filter(isVisible)
        .slice(0, 5)
        .map((d) => `[${refFor(d)}] dialog "${composedText(d).slice(0, 200)}"`),
      forms: [...deepQueryAll('form')]
        .filter(isVisible)
        .slice(0, 5)
        .map((f) => `form action=${f.getAttribute('action') || '(none)'} fields=${f.querySelectorAll('input,textarea,select').length}`),
    };
  }

  /* ---------------- message plumbing ---------------- */

  const IS_TOP = window === window.top;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.channel !== 'page-agent') return;
    (async () => {
      try {
        switch (msg.type) {
          case 'ping':
            sendResponse({ ok: true, top: IS_TOP, url: location.href, title: document.title });
            break;
          case 'content': {
            const data = extractMainText();
            const max = msg.maxChars || 10000;
            sendResponse({
              ok: true,
              top: IS_TOP,
              title: data.title,
              url: data.url,
              selection: (window.getSelection()?.toString() || '').slice(0, 4000),
              text: data.text.slice(0, max),
              truncated: data.text.length > max,
            });
            break;
          }
          case 'selection':
            sendResponse({
              ok: true,
              title: document.title,
              url: location.href,
              text: (window.getSelection()?.toString() || '').slice(0, 20000),
            });
            break;
          case 'snapshot':
            sendResponse(buildSnapshot());
            break;
          case 'act':
            sendResponse(await act(msg.action, msg.args));
            break;
          default:
            sendResponse({ ok: false, error: 'unknown type' });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  });
})();
