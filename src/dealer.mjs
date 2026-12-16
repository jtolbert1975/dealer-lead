// Dealership facts read off the homepage: name and ZIP (for forms that require one).

export async function dealerInfo(page) {
  for (let i = 0; ; i++) {
    try { return await readInfo(page); }
    catch (e) {
      // homepage did a client-side redirect while we were reading it
      if (i >= 2 || !/context was destroyed|navigation/i.test(e.message)) throw e;
      await page.waitForLoadState('load').catch(() => {});
      await page.waitForTimeout(1500);
    }
  }
}

function readInfo(page) {
  return page.evaluate(() => {
    const zips = [];
    let name = null;
    // 1. schema.org JSON-LD (AutoDealer / LocalBusiness) is the most reliable source
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) return o.forEach(walk);
      const t = [].concat(o['@type'] || []).join(' ');
      if (/dealer|business|organization|store|automotive/i.test(t) && o.name && !name) name = o.name;
      if (o.postalCode && /^\d{5}/.test(String(o.postalCode))) zips.push({ zip: String(o.postalCode).slice(0, 5), w: 10 });
      Object.values(o).forEach(walk);
    };
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { walk(JSON.parse(s.textContent)); } catch {}
    }
    // 2. microdata / address markup
    for (const el of document.querySelectorAll('[itemprop=postalCode], .postal-code, .zip, [class*=postal]')) {
      const m = (el.textContent || '').match(/\b\d{5}\b/);
      if (m) zips.push({ zip: m[0], w: 6 });
    }
    // 3. "City, ST 12345" anywhere in rendered text; footer/address weighted higher
    const re = /\b[A-Z][a-zA-Z .'-]+,?\s+(A[LKZR]|C[AOT]|D[EC]|FL|GA|HI|I[DLNA]|K[SY]|LA|M[EDAINSOT]|N[EVHJMYCD]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[TA]|W[AVIY])\.?,?\s+(\d{5})(-\d{4})?\b/g;
    const scan = (txt, w) => { for (const m of txt.matchAll(re)) zips.push({ zip: m[2], w }); };
    for (const el of document.querySelectorAll('footer, address, [class*=footer], [class*=address], [id*=footer]')) scan(el.innerText || '', 3);
    scan(document.body.innerText || '', 1);
    const tally = {};
    for (const { zip, w } of zips) tally[zip] = (tally[zip] || 0) + w;
    const zip = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    if (!name) name = document.querySelector('meta[property="og:site_name"]')?.content || document.title.split(/[|\-–]/).pop().trim();
    return { name, zip };
  });
}
