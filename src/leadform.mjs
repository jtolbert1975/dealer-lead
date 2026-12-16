// Find, fill and submit the vehicle inquiry form on a VDP, then decide whether
// the dealer's site confirmed receipt.

import { scanForms, scanCtas, visibleText, installObserver, readObserver, invalidFields, captchaChallenge, pendingHumanCheck } from './inpage.js';
import { goto, settle, dismissOverlays, BlockedError } from './browser.mjs';
import { extractVin } from './inventory.mjs';

const SUCCESS_RE =
  /thank\s*-?\s*you|\bthanks\b|(has|have) been (received|sent|submitted)|we('ve| have) (received|got)|successfully (sent|submitted|received)|submission (was )?(successful|received|complete)|(request|inquiry|message|lead|form) (was |has been )?(sent|received|submitted)|message sent|we('ll| will) (be in touch|contact you|get back|reach out|respond|follow up)|(someone|a (member|representative)|our team).{0,40}(will|shortly) (contact|be in touch|reach|get back|follow)|confirmation|\bsuccess(ful)?\b|request received|all set/i;
const ERROR_RE = /required|invalid|please (enter|provide|select|fill|complete|check|correct)|is not valid|must be|error|try again|failed|went wrong/i;

function allFrames(page) {
  return page.frames().filter((f) => !f.isDetached());
}

async function scanAllFrames(page) {
  const found = [];
  let n = 0;
  for (const frame of allFrames(page)) {
    const forms = await frame.evaluate(scanForms, `dl${n++}`).catch(() => []);
    for (const f of forms) found.push({ ...f, frame });
  }
  return found.sort((a, b) => b.score - a.score || (b.inDialog ? 1 : 0) - (a.inDialog ? 1 : 0));
}

function goodForm(f) {
  return f && f.score >= 7 && f.hasSubmit && f.fields.some((x) => x.kind === 'email' || x.kind === 'phone');
}

// Locate a usable lead form: inline on the VDP, or behind an inquiry CTA.
export async function locateForm(page, log) {
  // lazy-loaded VDP sections (inline forms are often near the bottom)
  for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 1000).catch(() => {}); await page.waitForTimeout(350); }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(600);
  await dismissOverlays(page);

  const vdpUrl = page.url();
  const vin = extractVin(vdpUrl)?.vin || (await page.evaluate(() =>
    (document.body.innerText.match(/\bVIN:?\s*([A-HJ-NPR-Z0-9]{17})\b/i) ||
     document.documentElement.innerHTML.match(/\bvin["']?\s*[:=]\s*["']([A-HJ-NPR-Z0-9]{17})["']/i) || [])[1]).catch(() => null));
  // The inquiry must be made from the vehicle page: drop CTAs that navigate to a
  // generic page (e.g. /contact-us/) unless the link identifies this vehicle
  // (VIN, the platform's vehicle id from the VDP URL, or a vin/vehicleId param).
  const vdpTokens = (new URL(vdpUrl).pathname.match(/[A-Za-z0-9]{10,}/g) || []).filter((t) => /\d/.test(t));
  const offPage = (c) => {
    if (!c.href || c.href.startsWith('#') || /^javascript/i.test(c.href)) return false;
    try { return new URL(c.href, vdpUrl).pathname !== new URL(vdpUrl).pathname; } catch { return false; }
  };
  const forThisVehicle = (href) =>
    (vin && href.toUpperCase().includes(vin.toUpperCase())) || vdpTokens.some((t) => href.includes(t)) || /[?&](vin|vehicleid|itemid|stock(number)?)=/i.test(href);
  const ctas = (await page.evaluate(scanCtas).catch(() => [])).filter((c) => !offPage(c) || forThisVehicle(c.href));
  log(`  CTAs: ${ctas.slice(0, 6).map((c) => `"${c.text}"[${c.score}]`).join(', ') || '(none)'}`);

  // Prefer the dealer's "check availability / request info" modal; it is the
  // inquiry path for that specific vehicle. Fall back to an inline form.
  for (const cta of ctas.slice(0, 5)) {
    if (cta.score < 2) break; // test-drive requests are the last resort
    if (page.url() !== vdpUrl) { await page.goto(vdpUrl, { waitUntil: 'domcontentloaded' }).catch(() => {}); await settle(page, 800); }
    const before = await scanAllFrames(page);
    const beforeIds = new Set(before.filter(goodForm).map((f) => f.text));
    if (offPage(cta)) {
      // vehicle-specific inquiry page (e.g. Dealer.com /request-a-test-drive.htm?vehicleId=...)
      const target = new URL(cta.href, vdpUrl).href;
      log(`  following CTA "${cta.text}" -> ${target}`);
      await goto(page, target, log);
    } else {
      log(`  clicking CTA "${cta.text}"`);
      // tags are lost if we navigated back; re-tag and find this CTA again by text
      let cid = cta.cid;
      if (!(await page.locator(`[data-dl-cta="${cid}"]`).count())) {
        const again = await page.evaluate(scanCtas).catch(() => []);
        cid = again.find((c) => c.text === cta.text)?.cid;
        if (cid == null) continue;
      }
      const el = page.locator(`[data-dl-cta="${cid}"]`).first();
      await el.evaluate((e) => e.removeAttribute('target')).catch(() => {});
      try {
        await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        await el.click({ timeout: 5000 });
      } catch {
        await el.evaluate((e) => e.click()).catch(() => {});
      }
    }
    // modal content (often an iframe) can take a few seconds to render
    for (let w = 0; w < 8; w++) {
      await page.waitForTimeout(800);
      const forms = (await scanAllFrames(page)).filter(goodForm);
      const fresh = forms.filter((f) => f.inDialog || !beforeIds.has(f.text) || page.url() !== vdpUrl);
      if (fresh.length) {
        if (page.url() !== vdpUrl) await settle(page, 800);
        const again = (await scanAllFrames(page)).filter(goodForm);
        const pick = again.find((f) => f.inDialog || !beforeIds.has(f.text) || page.url() !== vdpUrl) || again[0];
        if (pick) return { form: pick, via: `CTA "${cta.text}"${page.url() !== vdpUrl ? ` (${page.url()})` : ''}` };
      }
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(500);
  }
  if (page.url() !== vdpUrl) { await page.goto(vdpUrl, { waitUntil: 'domcontentloaded' }).catch(() => {}); await settle(page, 800); }
  const inline = (await scanAllFrames(page)).filter(goodForm);
  if (inline.length) return { form: inline[0], via: 'inline form on vehicle page' };
  return null;
}

// Phone split across boxes (area / prefix / line): give each box its own slice.
function splitPhone(form, lead) {
  const boxes = form.fields.filter((f) => f.kind === 'phone' && f.tag === 'input');
  if (boxes.length < 2 || boxes.length > 3) return new Map();
  const d = lead.phone.replace(/\D/g, '');
  const parts = boxes.length === 3 ? [d.slice(0, 3), d.slice(3, 6), d.slice(6)] : [d.slice(0, 3), d.slice(3)];
  // only when the boxes really are short (maxlength) — otherwise they're e.g. phone + alt phone
  if (!boxes.every((b, i) => b.maxLength && b.maxLength <= parts[i].length + 1)) return new Map();
  return new Map(boxes.map((b, i) => [b.fid, parts[i]]));
}

function valueFor(field, lead) {
  if (lead.split && lead.split.has(field.fid)) return lead.split.get(field.fid);
  switch (field.kind) {
    case 'first': return lead.firstName;
    case 'last': return lead.lastName;
    case 'name': return `${lead.firstName} ${lead.lastName}`;
    case 'email': return lead.email;
    case 'phone': return field.maxLength && field.maxLength <= 10 ? lead.phone.replace(/\D/g, '') : lead.phone;
    case 'zip': return lead.zip;
    case 'comments': return field.value ? null : lead.comments;
    default: return null;
  }
}

function futureDate(days, fmt) {
  const d = new Date(Date.now() + days * 864e5);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1); // most showrooms closed Sunday
  const p = (n) => String(n).padStart(2, '0');
  return fmt === 'iso' ? `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` : `${p(d.getMonth() + 1)}/${p(d.getDate())}/${d.getFullYear()}`;
}

async function typeInto(loc, value) {
  await loc.click({ timeout: 3000 }).catch(() => {});
  await loc.fill('').catch(() => {});
  await loc.pressSequentially(value, { delay: 25 });
}

export async function fillForm(page, form, lead, log) {
  const { frame } = form;
  lead = { ...lead, split: splitPhone(form, lead) };
  const filled = [];
  const radiosDone = new Set();
  for (const f of form.fields) {
    const loc = frame.locator(`[data-dl-f="${f.fid}"]`).first();
    try {
      if (f.kind === 'checkbox') {
        const consent = /agree|consent|terms|acknowledg|authori[sz]|privacy|tcpa|understand|accept|opt.?in to (be )?contact/.test(f.desc);
        // never tick opt-outs ("No, I do not want...") or optional marketing subscriptions
        const negative = /\bno\b|do not|don'?t|opt.?out|unsubscribe/.test(f.desc);
        const marketing = /newsletter|subscribe|special offers|promotion|marketing/.test(f.desc);
        if (!f.value && !negative && (f.required || (consent && !marketing))) {
          await loc.check({ timeout: 3000, force: true }).catch(async () => { await loc.evaluate((e) => e.click()); });
          filled.push(`[x] ${f.desc.slice(0, 50)}`);
        }
        continue;
      }
      if (f.kind === 'radio') {
        if (radiosDone.has(f.name)) continue;
        const group = form.fields.filter((x) => x.kind === 'radio' && x.name === f.name);
        if (group.some((x) => x.value)) { radiosDone.add(f.name); continue; }
        const pick = group.find((x) => /e-?mail/i.test(x.radioValue)) || group.find((x) => /\bno\b/i.test(x.radioValue) && group.length === 2) || group[0];
        if (f.required || /contact|prefer|method/.test(f.desc) || group.length > 1) {
          await frame.locator(`[data-dl-f="${pick.fid}"]`).first().check({ timeout: 3000, force: true }).catch(() => {});
          filled.push(`(•) ${pick.radioValue.slice(0, 40)}`);
        }
        radiosDone.add(f.name);
        continue;
      }
      if (f.kind === 'select') {
        if (f.value && f.value !== '' && !/select|choose|^-+$/i.test(f.value)) continue;
        const opts = f.options.filter((o) => o.v && !o.d && !/select|choose|^-+$|please/i.test(o.t));
        if (!opts.length) continue;
        const pick = opts.find((o) => /e-?mail/i.test(o.t)) || opts.find((o) => /^(new|other|no)$/i.test(o.t)) || opts[0];
        await loc.selectOption(pick.v, { timeout: 3000 });
        filled.push(`${f.desc.split('|')[0].trim() || 'select'} = ${pick.t}`);
        continue;
      }
      if (f.kind === 'date') {
        if (f.value) continue;
        const v = futureDate(3, f.type === 'date' ? 'iso' : 'us');
        if (f.type === 'date') await loc.fill(v); else await typeInto(loc, v);
        filled.push(`date = ${v}`);
        continue;
      }
      let v = valueFor(f, lead);
      if (v == null && f.kind === 'other' && f.required && !f.value) v = 'Test';
      if (v == null && f.kind === 'time' && f.required && !f.value) v = '10:00 AM';
      if (v == null) continue;
      if (f.kind === 'zip' && !v) { log('  ! form wants a ZIP but none was found on the dealer site'); continue; }
      // phone inputs are usually masked (Angular/React masks only react to key events,
      // and a value set by fill() can be flagged invalid), so type phones key by key
      if (f.kind === 'phone') await typeInto(loc, v);
      else await loc.fill(v, { timeout: 4000 });
      let got = await loc.inputValue().catch(() => '');
      // masked inputs (phone "(___) ___-____") often swallow fill(); type it instead
      const digitsOnly = (s) => s.replace(/\D/g, '');
      if ((f.kind === 'phone' && digitsOnly(got) !== digitsOnly(v)) || (f.kind !== 'phone' && got !== v)) {
        await typeInto(loc, f.kind === 'phone' ? digitsOnly(v) : v);
        got = await loc.inputValue().catch(() => '');
      }
      await loc.blur().catch(() => {});
      filled.push(`${f.kind} = ${got}`);
    } catch (e) {
      log(`  ! could not fill ${f.kind} (${f.desc.slice(0, 40)}): ${e.message.split('\n')[0]}`);
    }
  }
  // React/Vue-controlled inputs sometimes drop a value when a sibling re-renders:
  // read every text value back and re-type anything that went missing.
  for (const f of form.fields) {
    const want = valueFor(f, lead);
    if (!want || ['checkbox', 'radio', 'select', 'comments'].includes(f.kind)) continue;
    const loc = frame.locator(`[data-dl-f="${f.fid}"]`).first();
    const got = await loc.inputValue().catch(() => null);
    if (got === null || got.replace(/\D/g, '') === want.replace(/\D/g, '') && (f.kind === 'phone' || got === want)) continue;
    log(`  re-typing ${f.kind} (value was "${got}")`);
    await typeInto(loc, f.kind === 'phone' ? want.replace(/\D/g, '') : want).catch(() => {});
    await loc.blur().catch(() => {});
  }
  return filled;
}

// A visible, unsolved human-verification widget on the form: give a passive
// check a few seconds to pass on its own, otherwise report it (never solve it).
// Widgets are found through Playwright's frame list because Turnstile renders its
// iframe inside a closed shadow root that page scripts cannot query.
const HUMAN_CHECKS = [
  [/challenges\.cloudflare\.com/, 'Cloudflare Turnstile "Verify you are human"', 'input[name="cf-turnstile-response"]'],
  [/recaptcha\/(api2|enterprise)\/anchor(?!.*size=invisible)/, 'reCAPTCHA "I\'m not a robot"', 'textarea[name="g-recaptcha-response"]'],
  [/hcaptcha\.com.*checkbox/, 'hCaptcha', '[name="h-captcha-response"]'],
];
async function visibleHumanCheck(page, form) {
  for (const f of allFrames(page)) {
    const hit = HUMAN_CHECKS.find(([re]) => re.test(f.url()));
    if (!hit) continue;
    const el = await f.frameElement().catch(() => null);
    const box = el && (await el.boundingBox().catch(() => null));
    if (!box || box.width < 40 || box.height < 30) continue;
    const solved = await form.frame.evaluate((sel) => [...document.querySelectorAll(sel)].some((t) => t.value), hit[2]).catch(() => false);
    if (!solved) return hit[1];
  }
  return null;
}
export async function humanGate(page, form) {
  let human = null;
  for (let i = 0; i < 8; i++) {
    human = (await visibleHumanCheck(page, form)) || (await form.frame.evaluate(pendingHumanCheck, form.formId).catch(() => null));
    if (!human) return null;
    await page.waitForTimeout(1000);
  }
  return `form requires an interactive ${human}`;
}

// Submit and watch for the site's acknowledgement. Returns { status, evidence, ... }.
export async function submitAndConfirm(page, form, lead, log, { attempts = 2 } = {}) {
  const { frame } = form;
  const startUrl = page.url();
  const posts = [];
  const onResp = async (resp) => {
    const req = resp.request();
    if (!['POST', 'PUT'].includes(req.method())) return;
    const u = resp.url();
    if (/google-analytics|analytics|collect|doubleclick|googlesyndication|pagead|\/measurement\/|recaptcha|challenge-platform|facebook|pixel|hotjar|clarity|segment|bing|tiktok|snap|adsystem|log|metrics|telemetry|beacon|rum|sentry|newrelic|datadog|fullstory|optimizely|launchdarkly|featureassets|prodregistry|getIP/i.test(u)) return;
    let sameSite = false;
    try { sameSite = new URL(u).hostname.replace(/^www\./, '').split('.').slice(-2).join('.') === new URL(startUrl).hostname.replace(/^www\./, '').split('.').slice(-2).join('.'); } catch {}
    posts.push({ url: u.slice(0, 140), status: resp.status(), sameSite });
  };
  page.on('response', onResp);

  const frames = () => allFrames(page);
  const before = new Map();
  for (const f of frames()) {
    const txt = await f.evaluate(visibleText).catch(() => '');
    before.set(f, { lines: new Set(txt.split('\n').map((s) => s.trim()).filter(Boolean)), flat: txt.replace(/\s+/g, ' ') });
    await f.evaluate(installObserver).catch(() => {});
  }

  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const btn = frame.locator(`[data-dl-submit="${form.formId}"]`).first();
      log(`  submitting (attempt ${attempt}) via "${form.submitText}"`);
      try { await btn.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {}); await btn.click({ timeout: 6000 }); }
      catch { await btn.evaluate((e) => e.click()).catch(() => {}); }

      const deadline = Date.now() + 25000;
      let errors = [];
      while (Date.now() < deadline) {
        await page.waitForTimeout(700);
        // 1. navigation to a thank-you page
        const url = page.url();
        if (url !== startUrl && /thank|confirm|success|submitted|received/i.test(url)) {
          await settle(page, 800);
          return { status: 'CONFIRMED', evidence: `redirected to ${url}`, posts };
        }
        // 2. new on-screen text that acknowledges the inquiry
        for (const f of frames()) {
          const prev = before.get(f) || { lines: new Set(), flat: '' };
          const lines = (await f.evaluate(visibleText).catch(() => '')).split('\n').map((s) => s.trim()).filter(Boolean);
          const added = lines.filter((l) => !prev.lines.has(l));
          // text inserted/revealed after the click that was not already on screen
          const observed = (await f.evaluate(readObserver).catch(() => [])).filter((t) => !prev.flat.includes(t));
          const hit = [...added, ...observed].find((l) => l.length < 400 && SUCCESS_RE.test(l) && !ERROR_RE.test(l));
          if (hit) return { status: 'CONFIRMED', evidence: hit.slice(0, 200), posts };
          const err = added.filter((l) => l.length < 200 && ERROR_RE.test(l));
          if (err.length) errors = err;
        }
        // 3. interactive CAPTCHA => blocked (we never try to solve one)
        for (const f of frames()) {
          const cap = await f.evaluate(captchaChallenge).catch(() => null);
          if (cap) return { status: 'BLOCKED', evidence: `CAPTCHA challenge shown (${cap})`, posts };
        }
        // stop waiting early if the form is plainly complaining
        if (errors.length && Date.now() > deadline - 17000) break;
      }
      // The site's WAF refused the form POST itself (Cloudflare answers 403 + challenge).
      const waf = posts.find((p) => p.sameSite && (p.status === 403 || p.status === 429));
      if (waf) return { status: 'BLOCKED', evidence: `form submission rejected by bot protection (HTTP ${waf.status} on POST ${waf.url})`, posts };
      const invalid = await frame.evaluate(invalidFields, form.formId).catch(() => []);
      if (attempt < attempts && (errors.length || invalid.length)) {
        log(`  validation problems: ${[...errors, ...invalid.map((i) => `${i.name}: ${i.msg}`)].slice(0, 4).join(' / ')}`);
        // rescan the form (fields can appear after the first attempt, e.g. multi-step) and fill gaps
        // (rescanning re-tags elements, so match the flagged fields by name, not tag id)
        const rescanned = (await frame.evaluate(scanForms, 'dlR' + attempt).catch(() => [])).sort((a, b) => b.score - a.score)[0];
        if (rescanned) {
          const badNames = new Set(invalid.map((i) => i.name).filter(Boolean));
          for (const fl of rescanned.fields) if (badNames.has(fl.name) || badNames.size === 0) fl.required = true;
          form = { ...rescanned, frame };
          await fillForm(page, form, lead, log);
        }
        continue;
      }
      if (posts.some((p) => p.status >= 200 && p.status < 300)) {
        return { status: 'SUBMITTED_UNCONFIRMED', evidence: `form posted (${posts.filter((p) => p.status < 300).map((p) => `${p.status} ${p.url}`).slice(0, 2).join('; ')}) but no confirmation shown`, posts };
      }
      if (errors.length || invalid.length) {
        return { status: 'FORM_ERROR', evidence: [...errors, ...invalid.map((i) => `${i.name}: ${i.msg}`)].slice(0, 4).join(' / '), posts };
      }
      return { status: 'NOT_CONFIRMED', evidence: 'submit clicked; no confirmation, error or form post detected', posts };
    }
  } finally {
    page.off('response', onResp);
  }
}

export { BlockedError };
