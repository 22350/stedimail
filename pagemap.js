// Page map (Paul, 2026-12-10): with a report, StediMail, StediTask and StediNote send an outline of the
// page as it was, so the helper that fixes reports can see how the page is built and try its fix on a
// copy (a screenshot shows nothing of that; report #13's fix guessed Keep's labels wrong and did nothing).
//
// Private words never leave: every text and every attribute that could hold mail, notes, names or labels
// is masked (letters become x, digits 0, so sizes stay about the same). Kept are the page's structure,
// its classes, roles and styles, and only the app's own button and menu wording:
//  - StediMail/StediTask: a text is kept only if it appears in the app's own code (app.js, comments removed).
//  - StediNote (on Keep): a text is kept only on Keep's own controls (buttons, tabs, menu items, tooltips,
//    headings) and never inside Keep's user content (.notranslate, editable areas).
// Pictures, scripts, frames and videos are left out. Shared file: the website loads it, build.sh copies it
// into the extension for StediMail/StediTask and for StediNote.
// OFF SWITCH (Paul, 2026-12-11: page maps are on hold, but releases stay automatic). While PAGE_MAPS is
// false this file defines nothing, so no report window sends a page map (both callers check that
// window.stediPageMap exists). Turn page maps on by setting it to true; nothing else needs changing.
const PAGE_MAPS = false;
(function () {
  if (!PAGE_MAPS) return;
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
  const DROP = new Set(['script', 'noscript', 'template', 'object', 'embed', 'base']);
  const BOXED = new Set(['iframe', 'video', 'audio', 'canvas']);           // kept as an empty box of the same size
  const UI_ROLES = new Set(['button', 'tab', 'menuitem', 'tooltip', 'heading', 'menuitemradio', 'link', 'switch', 'columnheader']);
  const UI_TAGS = new Set(['button', 'h1', 'h2', 'h3', 'h4', 'label', 'summary', 'th', 'legend']);
  const TEXTY = new Set(['aria-label', 'title', 'alt', 'placeholder', 'aria-description', 'aria-valuetext', 'aria-roledescription', 'data-tooltip', 'data-tooltip-text', 'aria-placeholder']);
  const PLAIN = new Set(['id', 'class', 'role', 'type', 'tabindex', 'draggable', 'contenteditable', 'hidden', 'dir', 'lang', 'disabled', 'checked', 'selected', 'open', 'width', 'height', 'rel', 'media', 'for', 'colspan', 'rowspan', 'spellcheck', 'autocomplete', 'inputmode', 'jsname', 'jsaction', 'jscontroller', 'jsmodel', 'viewbox', 'd', 'fill', 'stroke', 'stroke-width', 'xmlns', 'points', 'cx', 'cy', 'r', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'transform', 'rx', 'ry', 'preserveaspectratio', 'focusable', 'tabIndex', 'accept', 'multiple', 'min', 'max', 'step', 'maxlength', 'rows', 'cols', 'wrap', 'readonly', 'required', 'method', 'target']);
  const realFetch = window.fetch.bind(window);   // before anything wraps fetch
  const mask = (s) => String(s).replace(/\p{L}/gu, 'x').replace(/\p{N}/gu, '0');
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escA = (s) => esc(s).replace(/"/g, '&quot;');

  async function knownWords(sources) {
    let text = '';
    for (const u of sources || []) {
      try { text += '\n' + (await (await realFetch(u)).text()); } catch {}
    }
    // Comments can hold names; only code counts.
    return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
  }

  // mode: 'own' (StediMail/StediTask: our own page, keep only words in our code) or 'keep' (Google Keep).
  window.stediPageMap = async function (opts) {
    const { app, version = '', mode = 'own', sources = [], maxBytes = 9e6 } = opts || {};
    const code = mode === 'own' ? await knownWords(sources) : '';
    const privateArea = (el) => !!el?.closest?.('.notranslate, [contenteditable=""], [contenteditable="true"], textarea, input, select, [data-private]');
    const uiOwner = (el) => {
      for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
        const role = e.getAttribute('role');
        if (role) return UI_ROLES.has(role);
        const t = e.localName;
        if (UI_TAGS.has(t) || (t === 'a' && e.hasAttribute('href'))) return true;
      }
      return false;
    };
    const keepText = (s, el) => {
      const t = String(s).trim();
      if (!t || !/\p{L}|\p{N}/u.test(t)) return true;
      if (privateArea(el)) return false;
      if (mode === 'own') return t.length >= 2 && t.length <= 120 && !/@/.test(t) && code.includes(t);
      return t.length <= 80 && !/@/.test(t) && uiOwner(el);
    };
    const word = (s, el) => (keepText(s, el) ? s : mask(s));
    const attr = (el, name, v) => {
      const n = name.toLowerCase();
      if (n.startsWith('on') || n === 'nonce' || n === 'integrity' || n === 'srcset' || n === 'src' || n === 'poster' || n === 'value' || n === 'action' || n === 'jsdata' || n === 'jslog' || n === 'data-ved') return null;
      if (n === 'style') return v.replace(/url\([^)]*\)/gi, 'url()');
      if (n === 'href') {
        if (el.localName === 'link') return el.href || v;                // stylesheets: where they come from
        if (v.startsWith('#')) return '#' + v.slice(1).split('/').map((p, i) => (i === 0 ? p : mask(decodeURIComponent(p)))).join('/');
        try { const u = new URL(v, location.href); return u.protocol === 'mailto:' ? 'mailto:x' : u.origin + mask(u.pathname); } catch { return mask(v); }
      }
      if (TEXTY.has(n)) return word(v, el);
      if (PLAIN.has(n) || n.startsWith('aria-')) return n.startsWith('aria-') && !/^[\w\s.:#-]{0,60}$/.test(v) ? mask(v) : v;
      // data-*: numbers, ids and on/off stay; words only if they pass the same test as text (a label name doesn't).
      if (n.startsWith('data-')) return /^((?=[0-9a-f]*\d)[0-9a-f]{6,}|-?\d+(\.\d+)?|true|false|on|off)?$/i.test(v) ? v : word(v, el);
      return mask(v);
    };
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === 3) { const p = node.parentElement; parts.push(p && (p.localName === 'style') ? node.data : esc(word(node.data, p))); return; }
      if (node.nodeType !== 1) return;
      const el = node, tag = el.localName;
      if (DROP.has(tag) || el.dataset?.stediNoMap !== undefined) return;
      if (tag === 'dialog' && el.open && /feedback|report/i.test(el.getAttribute('aria-label') || el.className)) return;   // the report window itself
      const r = el.getBoundingClientRect();
      if (BOXED.has(tag)) { parts.push(`<div data-was="${tag}" style="width:${Math.round(r.width)}px;height:${Math.round(r.height)}px;display:inline-block"></div>`); return; }
      let a = '';
      for (const { name, value } of el.attributes) {
        const v = attr(el, name, value);
        if (v !== null) a += ` ${name}="${escA(v)}"`;
      }
      if (tag === 'img') a += ` width="${Math.round(r.width)}" height="${Math.round(r.height)}"`;
      if ((tag === 'input' && (el.type === 'checkbox' || el.type === 'radio') && el.checked)) a += ' checked';
      if (el.scrollTop || el.scrollLeft) a += ` data-stedi-scroll="${el.scrollLeft},${el.scrollTop}"`;
      parts.push(`<${tag}${a}>`);
      if (VOID.has(tag)) return;
      if (tag === 'textarea') { parts.push(esc(mask(el.value))); }
      else for (const c of el.childNodes) walk(c);
      parts.push(`</${tag}>`);
    };
    // Page address without anything private: origin, path masked past the first part, Keep/StediMail's #view.
    const hashView = location.hash.split('/')[0];
    const info = {
      app, version, mode, time: new Date().toISOString(), url: location.origin + location.pathname + hashView,
      viewport: [innerWidth, innerHeight], scroll: [scrollX, scrollY], dpr: devicePixelRatio,
      classes: { html: document.documentElement.className, body: document.body.className },
    };
    walk(document.documentElement);
    let html = `<!DOCTYPE html>\n<!-- stedi-page-map ${JSON.stringify(info).replace(/--/g, '- -')} -->\n` + parts.join('');
    html = html.replace(/<title>[\s\S]*?<\/title>/, (t) => '<title>' + mask(t.slice(7, -8)) + '</title>');
    const blob = new Blob([html]).stream().pipeThrough(new CompressionStream('gzip'));
    const buf = new Uint8Array(await new Response(blob).arrayBuffer());
    if (buf.length > maxBytes) return null;                                  // too big to send; the report goes without it
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { name: `${app}-page-map.html.gz`, type: 'application/gzip', data: btoa(bin), size: html.length };
  };
})();
