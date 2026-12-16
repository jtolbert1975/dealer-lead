// Locating the new-vehicle inventory page and a vehicle details page (VDP),
// using URL/text heuristics that hold across the big dealer-site platforms
// (Dealer.com, DealerOn, Dealer Inspire, Dealer eProcess, Team Velocity, ...).

import { goto, dismissOverlays } from './browser.mjs';

const BAD_WORDS =
  /used|pre-?owned|certified|\bcpo\b|special|offer|incentive|lease|research|showroom|compare|review|financ|credit|service|parts|coupon|schedule|blog|news|about|career|contact|trade|sell|value|model-info|build|reserve|express|collision|accessor|privacy|rebate|warranty|rental|employee/;

function sameSite(u, base) {
  const strip = (h) => h.replace(/^www\./, '');
  const a = strip(u.hostname), b = strip(base.hostname);
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

export function scoreInventoryLink(link, base) {
  let u;
  try { u = new URL(link.href); } catch { return -99; }
  if (!/^https?:$/.test(u.protocol) || !sameSite(u, base)) return -99;
  const path = decodeURIComponent(u.pathname + u.search).toLowerCase();
  const text = link.text.toLowerCase();
  let s = 0;
  if (/(^|\/)(new-inventory|new-vehicles|new-cars|newinventory|searchnew|new-car-inventory|inventory\/new|vehicles\/new|new-vehicle-inventory|cars\/new|new-for-sale|search\/new|new)(\/|\.|$|\?|-)/.test(path)) s += 10;
  else if (/\bnew\b/.test(path.replace(/[-_/.?=&]/g, ' '))) s += 3;
  if (/condition=new|type=new|status=new|[?&]new\b/.test(path)) s += 8;
  if (/inventory|vehicles|search|for-sale|cars/.test(path)) s += 2;
  if (/^(view |shop |search |browse |see )?(all )?new( \w+)?( vehicles?| inventory| cars?| trucks?| suvs?| models?)?( inventory| for sale| in stock)?$/.test(text)) s += 8;
  else if (/\bnew\b/.test(text) && /inventory|vehicles|cars|in stock|shop|search/.test(text)) s += 5;
  if (BAD_WORDS.test(path) || BAD_WORDS.test(text)) s -= 8;
  // OEM-run subdomains (e.g. smartpath.<dealer>.com) are a different storefront
  if (u.hostname.replace(/^www\./, '') !== base.hostname.replace(/^www\./, '')) s -= 4;
  if (/coming soon|in.transit|on order|commercial|fleet/.test(path + ' ' + text)) s -= 3;
  // model/trim-filtered variants of the inventory page: prefer the unfiltered one
  const depth = u.pathname.split('/').filter(Boolean).length;
  s -= Math.max(0, depth - 2);
  if (u.search.length > 30) s -= 2;
  return s;
}

const FALLBACK_PATHS = [
  '/new-inventory/index.htm', '/searchnew.aspx', '/new-vehicles/', '/inventory/new', '/new-inventory/',
  '/search/new/', '/new-cars/', '/vehicles/new', '/new/', '/inventory?type=new',
];

export async function collectLinks(page) {
  // retry once if a client-side redirect swaps the document mid-read
  for (let i = 0; i < 3; i++) {
    try { return await readLinks(page); } catch (e) { if (i === 2 || !/context was destroyed|navigation/i.test(e.message)) throw e; await page.waitForTimeout(1500); }
  }
}
function readLinks(page) {
  return page.$$eval('a[href]', (as) =>
    as.map((a) => ({
      href: a.href,
      text: (a.innerText || a.textContent || a.getAttribute('aria-label') || a.title || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    })),
  );
}

export async function findNewInventory(page, homeUrl, log) {
  const base = new URL(homeUrl);
  const links = await collectLinks(page);
  const byHref = new Map();
  for (const l of links) {
    const href = l.href.split('#')[0];
    const s = scoreInventoryLink(l, base);
    if (s < 8) continue;
    const prev = byHref.get(href);
    // links repeated in header + footer + mega-menu are the canonical ones
    if (prev) { prev.score = Math.max(prev.score, s) + 0.5; prev.text ||= l.text; }
    else byHref.set(href, { href, text: l.text, score: s });
  }
  const ranked = [...byHref.values()].sort((a, b) => b.score - a.score || a.href.length - b.href.length);
  const candidates = ranked.slice(0, 4).map((c) => c.href);
  for (const p of FALLBACK_PATHS) candidates.push(new URL(p, base.origin).href);
  log(`  inventory candidates: ${ranked.slice(0, 4).map((c) => `${c.href} [${c.score}]`).join(', ') || '(none from links, trying common paths)'}`);

  const tried = new Set();
  for (const href of candidates) {
    if (tried.has(href)) continue;
    tried.add(href);
    log(`  opening ${href}`);
    const resp = await goto(page, href, log);
    if (resp && resp.status() >= 400 && resp.status() !== 403) { log(`  -> HTTP ${resp.status()}`); continue; }
    const vehicles = await findVehicleLinks(page, log);
    if (vehicles.length) return { inventoryUrl: page.url(), vehicles };
    log(`  -> no vehicle links found here`);
  }
  return { inventoryUrl: null, vehicles: [] };
}

// --- vehicle detail links ---------------------------------------------------

// a VIN is a standalone 17-char token (Dealer.com's 32-hex URL hashes must not match)
const VIN_CHARS = /(?<![A-Za-z0-9])[A-HJ-NPR-Z0-9]{17}(?![A-Za-z0-9])/gi;
function vinCheck(vin) {
  const map = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
  const w = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  vin = vin.toUpperCase();
  for (let i = 0; i < 17; i++) { const c = vin[i]; sum += (/\d/.test(c) ? +c : map[c] || 0) * w[i]; }
  const r = sum % 11;
  return (r === 10 ? 'X' : String(r)) === vin[8];
}
export function extractVin(str) {
  for (const m of str.match(VIN_CHARS) || []) {
    if (/\d/.test(m) && /[a-z]/i.test(m) && /^[A-HJ-NPR-Z0-9]+$/i.test(m)) return { vin: m.toUpperCase(), valid: vinCheck(m) };
  }
  return null;
}

export function scoreVehicleLink(link, base, inventoryUrl) {
  let u;
  try { u = new URL(link.href); } catch { return -99; }
  if (!/^https?:$/.test(u.protocol) || !sameSite(u, base)) return -99;
  const inv = new URL(inventoryUrl);
  if (u.pathname === inv.pathname) return -99; // pagination / filters
  const path = decodeURIComponent(u.pathname).toLowerCase();
  const full = path + decodeURIComponent(u.search).toLowerCase();
  let s = 0;
  const vin = extractVin(u.pathname + u.search);
  if (vin) s += vin.valid ? 12 : 6;
  if (/(19|20)\d{2}[-_ ]?[a-z]/.test(path)) s += 4;
  if (/\/(new|inventory|vehicle|vdp|details?|auto|cars?)s?[\/-]/.test(path)) s += 2;
  if (/(^|[\/-])new([\/-]|$)/.test(path)) s += 2;
  if (/\.html?$/.test(path) && /(19|20)\d{2}-/.test(path)) s += 2; // Dealer.com: /new/Make/2025-Make-Model-<hash>.htm
  if (/used|pre-owned|certified|\bcpo\b/.test(full)) s -= 15;
  if (/\.(jpe?g|png|webp|gif|pdf)$/.test(path)) s -= 20;
  if (/compare|financ|credit|trade|calculat|schedule|sticker|monroney|carfax|autocheck|share|print|payment|apply|incentive|special|offer/.test(full)) s -= 10;
  if (/\b(19|20)\d{2}\b/.test(link.text)) s += 2;
  // the dealer's own VDP beats an OEM storefront subdomain (smartpath.<dealer>.com)
  if (u.hostname.replace(/^www\./, '') !== base.hostname.replace(/^www\./, '')) s -= 5;
  // CTA buttons on inventory cards ("Get Today's Price") point at pricing tools, not the VDP
  if (/price|availability|unlock|confirm|contact|apply|trade/i.test(link.text) && !/\b(19|20)\d{2}\b/.test(link.text)) s -= 4;
  if (!vin) {
    // search-result facets ("2027 (305)", /search/new-ford/?yr=2027) are not vehicles
    if (/\/search\/|searchnew|\/inventory\/?$/.test(path) || /[?&](yr|year|md|model|mk|make|tp|type|trim|body|page|sort)=/.test(u.search.toLowerCase())) s -= 10;
    if (/\(\d+\)\s*$/.test(link.text)) s -= 6;
  }
  return s;
}

export async function findVehicleLinks(page, log, { timeoutMs = 14000 } = {}) {
  const base = new URL(page.url());
  const inventoryUrl = page.url();
  const deadline = Date.now() + timeoutMs;
  let best = [];
  let pass = 0;
  while (Date.now() < deadline) {
    const links = await collectLinks(page).catch(() => []);
    const byHref = new Map();
    for (const l of links) {
      const href = l.href.split('#')[0];
      const s = scoreVehicleLink(l, base, inventoryUrl);
      if (s < 8) continue;
      const prev = byHref.get(href);
      if (!prev || prev.score < s) byHref.set(href, { href, text: l.text || prev?.text || '', score: s });
      else if (!prev.text && l.text) prev.text = l.text;
    }
    best = [...byHref.values()].sort((a, b) => b.score - a.score);
    if (best.length >= 3 || (best.length && pass >= 3)) break;
    // inventory grids are usually rendered client-side and lazy-load on scroll
    await page.mouse.wheel(0, 1200).catch(() => {});
    if (pass === 1) await dismissOverlays(page);
    await page.waitForTimeout(1200);
    pass++;
  }
  if (best.length) log(`  found ${best.length} vehicle links, e.g. ${best[0].href}`);
  return best;
}
