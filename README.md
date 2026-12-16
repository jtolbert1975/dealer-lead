# dealer-lead

A CLI that takes a car dealership's homepage URL and, with no manual steps:

1. finds the **new-vehicle inventory** page,
2. opens a **vehicle details page** (VDP),
3. fills and submits that vehicle's **inquiry form** with the test lead, and
4. reports whether the site **confirmed receipt**.

No LLM calls at runtime. Everything is deterministic heuristics running in a real
Chrome browser driven by Playwright.

## Run it

Requirements: Node 18+ and Google Chrome installed (the tool drives your installed Chrome).

```bash
npm install
node dealer-lead.mjs https://www.jenningschevrolet.com
node dealer-lead.mjs --file urls.txt            # one homepage per line
node dealer-lead.mjs --dry-run <url>            # fill the form but do not submit
```

Each run prints a one-line result and writes `runs/<timestamp>_<host>/` with
`result.json`, `log.txt` and screenshots (`1-inventory`, `2-vehicle`, `3-filled`,
`4-after-submit`). Exit code 0 means every URL was `CONFIRMED`.

Result statuses:

| status | meaning |
|---|---|
| `CONFIRMED` | the site showed an acknowledgement (thank-you text, success message or a thank-you URL). The evidence is quoted. |
| `SUBMITTED_UNCONFIRMED` | the form posted (2xx) but the site showed no acknowledgement. **Not counted as a success.** |
| `FORM_ERROR` | the site rejected the submission with validation errors. |
| `BLOCKED` | bot protection stopped the run (WAF interstitial or an interactive CAPTCHA/Turnstile). |
| `NO_INVENTORY` / `NO_FORM` | could not find new inventory, or no inquiry form on up to 3 vehicle pages. |
| `ERROR` | anything unexpected (message included). |

## How it works

- **Dealer ZIP** (`src/dealer.mjs`): schema.org JSON-LD `postalCode`, then address
  markup, then "City, ST 12345" text weighted toward the footer.
- **New inventory** (`src/inventory.mjs`): scores every link on the homepage by URL
  shape (`/new-inventory`, `/searchnew.aspx`, `/new-vehicles/`, `?type=new`, …) and
  link text ("New Inventory", "Shop New"), penalizing used/CPO/specials/research
  links and model-filtered variants. Falls back to the common platform paths.
- **Vehicle page**: a link is a VDP if its URL carries a **VIN** (validated with
  the check digit) or the Dealer.com-style `/new/Make/2026-Make-Model-<id>.htm`
  pattern. Search facets like `/search/new-ford/?yr=2027` are rejected. The grid
  is scrolled so lazy-loaded cards render.
- **Inquiry form** (`src/leadform.mjs`, `src/inpage.js`): clicks the VDP's inquiry
  CTA, ranked as "Check/Confirm Availability" > "Request Info" > "Contact/Ask" >
  "e-Price/Get Today's Price" > "Test Drive". It then scans every frame, iframes
  included, for a form with email/phone plus name fields. Formless React
  containers count too. Every field is classified from its
  name/id/placeholder/label/autocomplete. CTAs that leave the VDP are only
  followed when the target identifies this vehicle (VIN or vehicle id), so a
  generic `/contact-us/` page is never used.
- **Filling**: first/last/full name, email, phone (typed key-by-key when an input
  mask swallows `fill()`), ZIP, comments if empty, required selects and radios
  (preferring "Email"), and required/consent checkboxes. It never ticks opt-outs
  or marketing subscriptions, never touches hidden honeypot fields, and re-reads
  every value afterwards in case a React re-render cleared it.
- **Confirmation**: before clicking submit it snapshots the visible text of every
  frame and installs a MutationObserver. Then, for up to 25s, it watches for new
  text matching thank-you/received/"we'll be in touch" patterns, or a redirect to
  a thank-you URL. A 2xx form POST with no visible acknowledgement is reported as
  `SUBMITTED_UNCONFIRMED`, not success. If validation errors appear, it refills the
  flagged fields and retries once.

## The blocker

The first version ran Playwright's default **headless** Chromium. On the first
8 dealer sites I probed, 4 never served the dealership's page:

```
golfmillford.com     403  "Just a moment..."               (Cloudflare)
pattypeckhonda.com   403  "Attention Required! | Cloudflare"
westsidelexus.com    403  "Attention Required! | Cloudflare"
toyotaofbedford.com  403  "Access Denied"                  (Akamai, Dealer.com)
```

The tool never saw an inventory page or a form, so it looked like "can't find
inventory". The actual cause was that the WAFs in front of the big dealer
platforms (Dealer.com/Akamai, Dealer Inspire and eProcess/Cloudflare)
fingerprint headless Chromium.

To diagnose it, I ran the same script against the same URLs, changing only one
thing: `headless: false`. All four returned 200 with the real page. The fix is to
drive the locally installed Google Chrome (`channel: 'chrome'`) in normal headed
mode. That is the default; `--headless` is available but expect 403s.

What I deliberately did **not** do: spoof the user agent, patch `navigator.webdriver`,
use "stealth" plugins, or click/solve CAPTCHAs. When a site still challenges the
browser, the tool waits up to 20s for a passive check to clear, then reports
`BLOCKED` with the reason. Examples:

- Some Dealer eProcess sites (e.g. golfmillford.com) escalate to Cloudflare's
  interactive "Verify you are human" on inventory pages.
- Some express/digital-retail price forms embed a Turnstile checkbox in the lead
  form (e.g. toyotaofrichardson.com). Turnstile renders inside a closed shadow
  root, so it is detected through Playwright's frame list rather than the DOM.

On a headless Linux server, run it under `xvfb-run` to keep headed Chrome.

## Other problems found while testing (and fixes)

| symptom | cause | fix |
|---|---|---|
| Dealer Inspire modal form found but "no submit" | Gravity Forms' native submit is hidden; the visible button lives in the modal footer, outside `<form>` | search the outermost modal for the submit button, and `form="id"` associations |
| "Get Today’s Price" CTA ignored on Dealer.com/DI | curly apostrophe `’` | normalize quotes before matching |
| Dealer.com VDP CTA rejected as "off page" | a 17-char run inside Dealer.com's 32-hex URL hash was taken for a VIN | VINs must be standalone tokens |
| "Contact Us" CTA went to the generic contact page | CTA navigates away from the VDP | only follow off-page CTAs that carry the VIN/vehicle id |
| eProcess "vehicle" was a search facet (`2027 (305)`) | year-in-URL heuristic | reject `/search/` & filter-param links without a VIN |
| ticked "No, I do not want SMS" | consent regex matched `sms_no_consent` | never tick negatives/opt-outs/marketing |
| Middle-name box got "Test Lead" | "name" matched "Middle Name" | classify middle/initial separately |
| Phone split over 3 boxes got "847" ×3 | area/prefix/line inputs | split digits 3/3/4 by the boxes' maxlength |
| **Live:** Toyota SmartPath form said "Phone number is invalid" for 847-654-3210 | `fill()` sets the value without key events, so the Angular input mask never ran and its validator rejected the raw value | always type phone numbers key by key (the mask then formats it as (847) 654-3210) |
| **Live:** tool landed on smartpath.&lt;dealer&gt;.com instead of the dealer's VDP | the inventory card's "Get Today's Price" link carries the VIN too | penalize other subdomains and CTA-text links when choosing the vehicle |

## Live results

15 dealer homepages, run with no manual steps after entering the URL (screenshots checked by hand):

| dealer | platform | result | evidence |
|---|---|---|---|
| jenningschevrolet.com | DealerOn | CONFIRMED | modal: "Thank You! An Experienced Internet Manager Will Contact You Shortly" |
| mikecalverttoyota.com | DealerOn | CONFIRMED | modal: "Thank You! An experienced Internet Manager will contact you shortly" |
| bobjohnsonchevy.com | DealerOn | CONFIRMED | modal: "Thank You! An Experienced Internet Manager Will Contact You Shortly" |
| longotoyota.com | DealerOn | CONFIRMED | modal: "Thank You! A Longo representative will contact you shortly." |
| toyotaofclermont.com | DealerOn | CONFIRMED | redirect to `/thank-you-ask-a-question/?leadid=…&vin=…` |
| pattypeckhonda.com | Dealer Inspire | CONFIRMED | redirect to `/thank-you-for-submitting-your-pricing-request/?…di_lead_id=…` |
| hondaofthedesert.com | Dealer Inspire | CONFIRMED | redirect to `/thank-you/?di_lead_guid=…&di_lead_id=…` |
| toyotaofbedford.com | Dealer.com | CONFIRMED | "We have received your information and a representative will contact you shortly." |
| toyotaofnaperville.com | Toyota SmartPath | CONFIRMED | "A representative from your dealership will contact you to confirm this vehicle's availability." |
| golfmillford.com | Dealer eProcess | CONFIRMED (unverified) | detected "Thank You, Test!!!", but the screenshot already shows the follow-on AutoFi popup. Cloudflare also blocks this site intermittently |
| toyotaofirving.com | Dealer Inspire → SmartPath | SUBMITTED_UNCONFIRMED | lead POST returned 200 but the page only says "special savings have been unlocked" |
| sterlingmccalltoyota.com | Dealer Inspire | BLOCKED | Cloudflare answered the form POST with 403 + challenge |
| toyotaofrichardson.com | Dealer.com → express | BLOCKED | interactive Turnstile inside the lead form |
| mcgrathcityhonda.com | Dealer eProcess | BLOCKED | Cloudflare challenge on the inventory page never cleared |
| knauzbmw.com | Dealer.com | NO_FORM | the VDP's only CTA is a test-drive page whose form never renders |

**9 confirmed with screenshot proof, plus 1 likely (Golf Mill), out of 15.**

Bugs found only by running live (all fixed):

- **Toyota of Bedford, 1st run:** `SUBMITTED_UNCONFIRMED` because of the SmartPath phone-mask bug (see table above).
- **Sterling McCall and Honda of the Desert:** falsely `CONFIRMED` on the first live pass. Gravity Forms posts through a hidden `gform_ajax_frame` iframe. A non-rendered document's `innerText` falls back to raw text, so a `// Success!` comment in that iframe's script matched. Fix: frames that aren't rendered contribute no text, and the MutationObserver only reports rendered, non-script elements. After the fix, Honda of the Desert confirmed via its real thank-you redirect. Sterling McCall turned out to be a Cloudflare 403 on the POST, which is now detected and reported as `BLOCKED`.

## Files

```
dealer-lead.mjs      CLI and per-site pipeline
src/browser.mjs      Chrome launch, navigation, WAF-interstitial handling, overlay dismissal
src/dealer.mjs       dealer name + ZIP
src/inventory.mjs    new-inventory link scoring, VDP link scoring, VIN validation
src/inpage.js        in-page scanners: forms/fields, CTAs, validation, CAPTCHA widgets
src/leadform.mjs     locate → fill → human-check gate → submit → confirm
```
