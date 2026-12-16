import { chromium } from 'playwright';

// Interstitials served by Cloudflare / Akamai / Imperva / DataDome when they decide
// the visitor is a bot. A real (non-headless) Chrome normally sails through the
// passive JS checks; an interactive challenge is reported as BLOCKED, never solved.
const CHALLENGE_TITLE =
  /just a moment|attention required|access denied|verify you are human|security check|pardon our interruption|request unsuccessful|are you a robot|checking your browser/i;

export class BlockedError extends Error {
  constructor(msg) { super(msg); this.name = 'BlockedError'; }
}

export async function launch({ headless = false } = {}) {
  // Use the locally installed Google Chrome rather than Playwright's bundled
  // headless shell: headless Chromium is fingerprinted and 403'd by the WAFs that
  // front most dealer platforms (see README, "The blocker").
  const browser = await chromium.launch({
    channel: 'chrome',
    headless,
    args: ['--window-size=1400,1000', '--no-first-run', '--no-default-browser-check', '--disable-features=Translate'],
  });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
  });
  context.setDefaultTimeout(15000);
  return { browser, context };
}

export async function settle(page, ms = 1500) {
  await page.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(ms);
}

export async function goto(page, url, log = () => {}) {
  let resp = null;
  try {
    resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) {
    if (!/timeout/i.test(e.message)) throw e;
    log(`  (navigation timed out, continuing with what loaded)`);
  }
  await settle(page);
  await waitOutChallenge(page, log);
  return resp;
}

export async function waitOutChallenge(page, log = () => {}) {
  let title = await page.title().catch(() => '');
  if (!CHALLENGE_TITLE.test(title)) return;
  log(`  bot-protection interstitial ("${title}"), waiting up to 20s for it to clear`);
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(1000);
    title = await page.title().catch(() => '');
    if (!CHALLENGE_TITLE.test(title)) { await settle(page); return; }
  }
  throw new BlockedError(`bot protection did not clear: "${title}" at ${page.url()}`);
}

// Close promo modals, cookie banners and chat teasers that sit on top of the page.
export async function dismissOverlays(page) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    // cookie banners: decline non-essential rather than accept
    const txt = /^(no,? thanks?|close|dismiss|not now|maybe later|×|✕|x|reject( all)?( cookies)?|decline( all)?( cookies)?|deny( \w+)?( cookies)?|got it)$/i;
    for (const el of document.querySelectorAll('button, a, [role=button], span, div')) {
      if (!vis(el)) continue;
      const label = (el.getAttribute('aria-label') || el.innerText || '').trim();
      if (label.length > 26) continue;
      if (!txt.test(label) && !/^close( (dialog|modal|popup))?$/i.test(el.getAttribute('aria-label') || '')) continue;
      // only things inside fixed/sticky layers (modals, banners), not page content
      let p = el, fixed = false;
      for (let k = 0; k < 12 && p; k++, p = p.parentElement) { const pos = getComputedStyle(p).position; if (pos === 'fixed' || pos === 'sticky') { fixed = true; break; } }
      if (fixed && !el.closest('form')) { try { el.click(); } catch {} }
    }
  }).catch(() => {});
  await page.waitForTimeout(400);
}
