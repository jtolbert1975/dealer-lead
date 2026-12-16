// Functions that run inside page frames via frame.evaluate(). Each must be
// self-contained (Playwright serializes the function source).

// Find lead-form candidates in this frame, classify their fields, and tag the
// elements with data-dl-* attributes so Node-side Playwright locators can drive
// them with real input events.
export function scanForms(tagPrefix) {
  const vis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    for (let p = el; p && p.nodeType === 1; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity < 0.05) return false;
    }
    return true;
  };
  const clean = (s) => (s || '').replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\s+/g, ' ').trim();
  const labelFor = (el) => {
    const parts = [];
    if (el.labels) for (const l of el.labels) parts.push(l.innerText);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) lb.split(/\s+/).forEach((id) => { const e = document.getElementById(id); if (e) parts.push(e.innerText); });
    if (!parts.length) {
      // nearest label/legend-ish text in a wrapper that holds only this control
      let p = el.parentElement;
      for (let k = 0; k < 3 && p; k++, p = p.parentElement) {
        if (p.querySelectorAll('input:not([type=hidden]),select,textarea').length > 1) break;
        const l = p.querySelector('label, .label, [class*=label], legend');
        if (l && !l.contains(el)) { parts.push(l.innerText); break; }
      }
    }
    return clean(parts.join(' '));
  };
  const describe = (el) =>
    clean([el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.getAttribute('autocomplete'),
      el.getAttribute('data-name'), el.title, labelFor(el)].filter(Boolean).join(' | ')).toLowerCase();
  const classify = (el, d) => {
    const t = (el.getAttribute('type') || '').toLowerCase();
    if (el.tagName === 'TEXTAREA') return 'comments';
    if (el.tagName === 'SELECT') return 'select';
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    if (['hidden', 'submit', 'button', 'image', 'file', 'reset', 'password', 'range', 'color'].includes(t)) return null;
    if (t === 'email' || /e-?mail/.test(d)) return 'email';
    if (/middle|\bmi\b|initial/.test(d)) return 'other';
    if (/first|fname|given|\bf_name/.test(d)) return 'first';
    if (/last|lname|surname|family|\bl_name/.test(d)) return 'last';
    if (t === 'tel' || /phone|mobile|cell|\btel\b|telephone/.test(d)) return 'phone';
    if (/zip|postal/.test(d)) return 'zip';
    if (t === 'date' || /\bdate\b|_date|date_|day/.test(d)) return 'date';
    if (t === 'time' || /\btime\b/.test(d)) return 'time';
    if (t === 'search' || /search|keyword/.test(d)) return 'search';
    if (/\bname\b|full.?name|your.?name|^name|name$/.test(d) && !/user|company|business|dealer/.test(d)) return 'name';
    if (/comment|message|question|note|inquiry/.test(d)) return 'comments';
    return 'other';
  };
  const isRequired = (el, d) =>
    el.required || el.getAttribute('aria-required') === 'true' || /\*|required/.test(labelFor(el)) || /required/.test(el.className || '');

  // clear old tags
  for (const el of document.querySelectorAll('[data-dl-form],[data-dl-f],[data-dl-submit]')) {
    el.removeAttribute('data-dl-form'); el.removeAttribute('data-dl-f'); el.removeAttribute('data-dl-submit');
  }

  const SUBMIT_TXT = /submit|send|request|get\b.{0,20}\b(price|offer|info|quote|it|started|details|availability)|confirm|check|verify|availab|price|quote|contact|unlock|inquire|ask|reserve|continue|next|schedule|lock|go$|done|finish/i;
  const NOT_SUBMIT = /cancel|close|back|previous|reset|clear|search|sign in|log in|subscribe|chat|call|text us|apply|trade|financ/i;
  const findSubmit = (root) => {
    const btns = [...root.querySelectorAll('button, input[type=submit], input[type=button], [role=button], a.btn, a[class*=button]')].filter(vis);
    // buttons associated via form="id" or rendered in the modal footer, outside the <form>
    if (root.id) btns.push(...[...document.querySelectorAll(`[form="${CSS.escape(root.id)}"]`)].filter(vis));
    if (!btns.some((b) => SUBMIT_TXT.test(clean(b.innerText || b.value)) || (b.getAttribute('type') || '') === 'submit')) {
      // outermost dialog-ish ancestor (".modal-body" sits inside ".modal" whose footer holds the button)
      let dlg = null;
      for (let p = root.parentElement, k = 0; p && p !== document.body && k < 12; p = p.parentElement, k++)
        if (p.matches('[role=dialog], [aria-modal=true], .modal, [class*=modal], [class*=dialog], [class*=drawer]')) dlg = p;
      if (dlg) btns.push(...[...dlg.querySelectorAll('button, input[type=submit], [role=button], a.btn, a[class*=button]')].filter((b) => vis(b) && !root.contains(b)));
    }
    const typed = btns.filter((b) => (b.getAttribute('type') || '').toLowerCase() === 'submit' && !NOT_SUBMIT.test(clean(b.innerText || b.value)));
    if (typed.length) return typed[typed.length - 1];
    const txt = btns.filter((b) => { const t = clean(b.innerText || b.value || b.getAttribute('aria-label')); return t && t.length < 40 && SUBMIT_TXT.test(t) && !NOT_SUBMIT.test(t); });
    return txt[txt.length - 1] || null;
  };

  // Containers: <form>s, plus the nearest wrapper around formless (React/Vue) inputs.
  const containers = new Set();
  const controls = [...document.querySelectorAll('input, textarea, select')];
  for (const el of controls) {
    if (!vis(el)) continue;
    const d = describe(el);
    const kind = classify(el, d);
    if (kind !== 'email' && kind !== 'phone') continue;
    let c = el.closest('form');
    if (!c) {
      let p = el.parentElement;
      for (let k = 0; k < 10 && p && p !== document.body; k++, p = p.parentElement) {
        const n = [...p.querySelectorAll('input:not([type=hidden]), textarea')].filter(vis).length;
        if (n >= 3 && findSubmit(p)) { c = p; break; }
      }
    }
    if (c) containers.add(c);
  }

  const out = [];
  let fi = 0, ci = 0;
  for (const c of containers) {
    const fields = [];
    const counts = {};
    for (const el of c.querySelectorAll('input, textarea, select')) {
      if (!vis(el) && !(el.type === 'checkbox' || el.type === 'radio')) continue;
      // custom-styled checkboxes hide the native input; accept them if the label is visible
      if ((el.type === 'checkbox' || el.type === 'radio') && !vis(el) && !(el.labels && [...el.labels].some(vis)) && !vis(el.parentElement)) continue;
      if (el.disabled || el.readOnly) continue;
      const d = describe(el);
      const kind = classify(el, d);
      if (!kind) continue;
      const fid = `${tagPrefix}-${fi++}`;
      el.setAttribute('data-dl-f', fid);
      counts[kind] = (counts[kind] || 0) + 1;
      fields.push({
        fid, kind, desc: d.slice(0, 160), required: isRequired(el, d), tag: el.tagName.toLowerCase(),
        type: (el.getAttribute('type') || '').toLowerCase(), name: el.name || '', value: el.type === 'checkbox' || el.type === 'radio' ? (el.checked ? 'on' : '') : el.value,
        maxLength: el.maxLength > 0 ? el.maxLength : null,
        options: el.tagName === 'SELECT' ? [...el.options].map((o) => ({ v: o.value, t: clean(o.text), d: o.disabled })) : undefined,
        radioValue: el.type === 'radio' ? clean(el.value + ' ' + labelFor(el)) : undefined,
      });
    }
    if (fields.some((f) => f.type === 'password')) continue;
    const submit = findSubmit(c);
    let score = 0;
    if (counts.email) score += 3;
    if (counts.first && counts.last) score += 4; else if (counts.name || counts.first) score += 3;
    if (counts.phone) score += 2;
    if (counts.comments) score += 1;
    if (submit) score += 1; else score -= 5;
    if (counts.search) score -= 3;
    const text = clean(c.innerText).slice(0, 300);
    if (/sign up|newsletter|subscribe|log ?in|password|trade.?in value|value your trade|credit app|pre-?qual/i.test(text)) score -= 4;
    const inDialog = !!c.closest('[role=dialog], [aria-modal=true], .modal, [class*=modal], [class*=dialog], [class*=drawer], [class*=overlay]');
    const formId = `${tagPrefix}-form${ci++}`;
    c.setAttribute('data-dl-form', formId);
    if (submit) submit.setAttribute('data-dl-submit', formId);
    const r = c.getBoundingClientRect();
    out.push({ formId, score, fields, hasSubmit: !!submit, submitText: submit ? clean(submit.innerText || submit.value).slice(0, 40) : null, text, inDialog, top: r.top + scrollY });
  }
  return out;
}

// Buttons/links on a vehicle page that open the dealer's inquiry form.
export function scanCtas() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05; };
  const clean = (s) => (s || '').replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\s+/g, ' ').trim();
  const RULES = [
    [/check availability|confirm availability|is (it|this) (still )?available|availability/i, 10],
    [/request (more )?info|more info|get (more )?info|request information/i, 9],
    [/contact (us|dealer|seller|sales)|ask (a |us a )?question|inquire|send (us )?a message|email (us|dealer)/i, 8],
    [/e-?price|get\b.{0,25}\bprice|unlock|get (a )?quote|request (a )?quote|price (alert|quote)|lock in|instant price|reveal|out.the.door/i, 7],
    [/i'?m interested|get started|let'?s talk/i, 5],
    [/test drive/i, 4],
  ];
  const BAD = /trade|financ|credit|apply|pre-?qual|payment|calculat|chat|text us|call|\bsms\b|share|print|compare|save|favorite|sticker|carfax|video|photo|gallery|map|direction|hours|login|sign/i;
  for (const el of document.querySelectorAll('[data-dl-cta]')) el.removeAttribute('data-dl-cta');
  const out = [];
  const seen = new Set();
  let i = 0;
  for (const el of document.querySelectorAll('a, button, [role=button], input[type=button], [onclick], [data-toggle=modal], [data-bs-toggle=modal]')) {
    if (!vis(el)) continue;
    const t = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.title);
    if (!t || t.length > 50 || BAD.test(t)) continue;
    let score = 0;
    for (const [re, s] of RULES) if (re.test(t)) { score = s; break; }
    if (!score) continue;
    const href = el.tagName === 'A' ? el.getAttribute('href') || '' : '';
    if (/^(tel|sms|mailto):/i.test(href)) continue;
    // links that leave the page entirely are a weaker bet than in-page modals
    if (href && !href.startsWith('#') && !/^javascript/i.test(href)) score -= 2;
    const key = t.toLowerCase() + '|' + href;
    if (seen.has(key)) continue;
    seen.add(key);
    const cid = String(i++);
    el.setAttribute('data-dl-cta', cid);
    out.push({ cid, text: t, score, href });
  }
  return out.sort((a, b) => b.score - a.score);
}

export function visibleText() {
  // A display:none iframe (e.g. Gravity Forms' gform_ajax_frame) is not rendered, and
  // innerText then falls back to raw text, scripts included. Such frames show nothing.
  if (!document.body || window.innerWidth < 2 || window.innerHeight < 2 || !document.body.getClientRects().length) return '';
  return document.body.innerText || '';
}

// Record nodes added/changed after the submit click (toasts can be brief). Only
// text that is actually rendered counts: <script>/<style>/<template> contents and
// hidden elements are ignored (a DI page injecting "// Success!" JS is not a
// confirmation).
export function installObserver() {
  window.__dlNodes = new Set();
  window.__dlSeen = [];
  if (window.__dlObs) window.__dlObs.disconnect();
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|LINK|META|IFRAME|SVG|PATH)$/i;
  const add = (n) => {
    const el = n.nodeType === 1 ? n : n.parentElement;
    if (!el || SKIP.test(el.nodeName) || el.closest('script,style,noscript,template')) return;
    window.__dlNodes.add(el);
  };
  window.__dlObs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'childList') m.addedNodes.forEach(add);
      else add(m.target);
    }
  });
  window.__dlObs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'] });
}
export function readObserver() {
  const rendered = (el) => {
    if (!el.isConnected || !el.getClientRects().length) return false;
    for (let p = el; p && p.nodeType === 1; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity < 0.05) return false;
    }
    return true;
  };
  for (const el of window.__dlNodes || []) {
    if (!rendered(el)) continue;
    const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (t && t.length < 600) window.__dlSeen.push(t);
  }
  window.__dlNodes = new Set();
  return window.__dlSeen || [];
}

// Fields the browser or the site's validator flags as invalid after a submit attempt.
export function invalidFields(formId) {
  const c = document.querySelector(`[data-dl-form="${formId}"]`);
  if (!c) return [];
  const out = [];
  for (const el of c.querySelectorAll('input, select, textarea')) {
    const bad = (el.matches(':invalid') && el.type !== 'hidden') || el.getAttribute('aria-invalid') === 'true' || /(^|\s)(error|invalid|is-invalid|has-error)(\s|$)/.test(el.className || '');
    if (bad) out.push({ fid: el.getAttribute('data-dl-f'), name: el.name, msg: el.validationMessage || '' });
  }
  return out;
}

export function captchaChallenge() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 80 && r.height > 80 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05; };
  for (const f of document.querySelectorAll('iframe')) {
    const src = f.src || '';
    if (/recaptcha\/api2\/bframe|recaptcha\/enterprise\/bframe|hcaptcha\.com.*challenge|challenges\.cloudflare\.com/.test(src) && vis(f)) return src.split('?')[0];
  }
  return null;
}

// An interactive human-verification widget inside/near the form that has not
// been passed (Turnstile checkbox, reCAPTCHA v2 "I'm not a robot"). We report
// these as BLOCKED; solving them is out of scope by design.
export function pendingHumanCheck(formId) {
  const c = document.querySelector(`[data-dl-form="${formId}"]`);
  const scope = (c && (c.closest('[role=dialog], .modal, [class*=modal]') || c.parentElement)) || document;
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 40 && r.height > 30 && s.visibility !== 'hidden' && s.display !== 'none'; };
  for (const f of scope.querySelectorAll('iframe')) {
    const src = f.src || '';
    if (!vis(f)) continue;
    if (/challenges\.cloudflare\.com/.test(src)) {
      const tok = scope.querySelector('input[name="cf-turnstile-response"]') || document.querySelector('input[name="cf-turnstile-response"]');
      if (!tok || !tok.value) return 'Cloudflare Turnstile "Verify you are human"';
    }
    if (/recaptcha\/(api2|enterprise)\/anchor/.test(src) && !/size=invisible/.test(src)) {
      const tok = scope.querySelector('textarea[name="g-recaptcha-response"]') || document.querySelector('textarea[name="g-recaptcha-response"]');
      if (!tok || !tok.value) return 'reCAPTCHA "I\'m not a robot" checkbox';
    }
    if (/hcaptcha\.com/.test(src)) {
      const tok = document.querySelector('[name="h-captcha-response"]');
      if (!tok || !tok.value) return 'hCaptcha checkbox';
    }
  }
  return null;
}
