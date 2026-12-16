#!/usr/bin/env node
// dealer-lead: homepage URL -> new inventory -> vehicle details page -> test inquiry -> confirmation.
//
//   node dealer-lead.mjs https://www.somedealer.com [more urls...] [--dry-run] [--headless] [--out runs]
//   node dealer-lead.mjs --file urls.txt
//
// No LLM calls at runtime: navigation, form detection and confirmation are deterministic heuristics.

import fs from 'node:fs';
import path from 'node:path';
import { launch, goto, dismissOverlays, BlockedError } from './src/browser.mjs';
import { findNewInventory } from './src/inventory.mjs';
import { dealerInfo } from './src/dealer.mjs';
import { locateForm, fillForm, submitAndConfirm, humanGate } from './src/leadform.mjs';

const LEAD = {
  firstName: 'Test',
  lastName: 'Lead',
  phone: '847-654-3210',
  email: 'test@gmail.com',
  comments: 'Test inquiry: is this vehicle still available?',
};

function parseArgs(argv) {
  const opts = { urls: [], dryRun: false, headless: false, out: 'runs', maxVehicles: 3 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--headless') opts.headless = true;
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--file') opts.urls.push(...fs.readFileSync(argv[++i], 'utf8').split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#')));
    else if (a === '-h' || a === '--help') { opts.help = true; }
    else opts.urls.push(a);
  }
  opts.urls = opts.urls.map((u) => (/^https?:\/\//.test(u) ? u : `https://${u}`));
  return opts;
}

async function runOne(context, homeUrl, opts) {
  const started = Date.now();
  const host = new URL(homeUrl).hostname.replace(/^www\./, '');
  const dir = path.join(opts.out, `${new Date().toISOString().replace(/[:.]/g, '-')}_${host}`);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  const log = (m) => { lines.push(m); console.error(m); };
  const result = { dealer: homeUrl, status: 'ERROR', step: 'homepage', evidence: null };
  const page = await context.newPage();
  const shot = (name) => page.screenshot({ path: path.join(dir, `${name}.png`) }).catch(() => {});

  try {
    log(`\n=== ${homeUrl}`);
    await goto(page, homeUrl, log);
    await dismissOverlays(page);
    const info = await dealerInfo(page);
    result.dealerName = info.name;
    result.zip = info.zip;
    log(`  dealer: ${info.name || '?'}  ZIP: ${info.zip || '(not found)'}`);

    result.step = 'inventory';
    const { inventoryUrl, vehicles } = await findNewInventory(page, homeUrl, log);
    if (!inventoryUrl) { result.status = 'NO_INVENTORY'; result.evidence = 'could not find a new-vehicle inventory page with vehicle links'; return result; }
    result.inventoryUrl = inventoryUrl;
    await shot('1-inventory');

    for (const v of vehicles.slice(0, opts.maxVehicles)) {
      result.step = 'vehicle';
      log(`  vehicle: ${v.text.slice(0, 70) || '(no text)'} -> ${v.href}`);
      await goto(page, v.href, log);
      result.vehicleUrl = page.url();
      await shot('2-vehicle');

      result.step = 'form';
      const located = await locateForm(page, log);
      if (!located) { log('  no inquiry form on this vehicle page, trying another vehicle'); continue; }
      const { form, via } = located;
      log(`  form via ${via}: fields [${form.fields.map((f) => f.kind + (f.required ? '*' : '')).join(', ')}], submit "${form.submitText}"`);
      result.formVia = via;

      const filled = await fillForm(page, form, { ...LEAD, zip: info.zip }, log);
      result.filled = filled;
      log(`  filled: ${filled.join('; ')}`);
      await shot('3-filled');

      const gate = await humanGate(page, form);
      if (gate) { result.status = 'BLOCKED'; result.evidence = gate; return result; }

      if (opts.dryRun) {
        result.status = 'DRY_RUN';
        result.evidence = 'form filled, not submitted (--dry-run)';
        return result;
      }

      result.step = 'submit';
      const outcome = await submitAndConfirm(page, form, { ...LEAD, zip: info.zip }, log);
      Object.assign(result, { status: outcome.status, evidence: outcome.evidence, posts: outcome.posts });
      await shot('4-after-submit');
      return result;
    }
    result.status = 'NO_FORM';
    result.evidence = `no inquiry form found on ${Math.min(vehicles.length, opts.maxVehicles)} vehicle page(s)`;
    return result;
  } catch (e) {
    if (e instanceof BlockedError) { result.status = 'BLOCKED'; result.evidence = e.message; }
    else { result.status = 'ERROR'; result.evidence = e.message.split('\n')[0]; }
    await shot('error');
    return result;
  } finally {
    result.seconds = Math.round((Date.now() - started) / 1000);
    result.artifacts = dir;
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
    fs.writeFileSync(path.join(dir, 'log.txt'), lines.join('\n') + '\n');
    await page.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.urls.length) {
    console.log('usage: node dealer-lead.mjs <dealer homepage url> [...more] [--file urls.txt] [--dry-run] [--headless] [--out dir]');
    process.exit(opts.help ? 0 : 2);
  }
  const { browser, context } = await launch({ headless: opts.headless });
  const results = [];
  try {
    for (const url of opts.urls) {
      const r = await runOne(context, url, opts);
      results.push(r);
      console.log(`${r.status.padEnd(22)} ${url}  ${r.evidence ? '— ' + r.evidence : ''}`);
    }
  } finally {
    await browser.close();
  }
  if (results.length > 1) {
    const ok = results.filter((r) => r.status === 'CONFIRMED').length;
    console.log(`\n${ok}/${results.length} confirmed`);
    console.log(results.map((r) => `  ${r.status.padEnd(22)} ${r.dealer}`).join('\n'));
  }
  fs.writeFileSync(path.join(opts.out, 'last-summary.json'), JSON.stringify(results, null, 2));
  process.exit(results.every((r) => r.status === 'CONFIRMED' || r.status === 'DRY_RUN') ? 0 : 1);
}

main();
