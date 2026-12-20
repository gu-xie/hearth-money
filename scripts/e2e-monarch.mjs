// Runs against the unmodified production bundle and a fresh, synthetic Rust
// household in e2e-verify.mjs. No external provider or browser profile is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = JSON.stringify;
const csv = (records) => records.map((r) =>
  r.map((field) => '"' + String(field).replaceAll('"', '""') + '"').join(",")).join("\r\n");

// Capture the actual app while the browser test runs. Disabled in ordinary CI.
async function evidence(cdp, name = "monarch-import") {
  const folder = process.env.HEARTH_MONARCH_PROOF;
  const record = !!folder && process.env.HEARTH_MONARCH_VIDEO === "1";
  const frames = folder && path.join(folder, name + "-frames");
  let stopped = false;
  let count = 0;
  if (folder) fs.mkdirSync(folder, { recursive: true });
  if (record) fs.mkdirSync(frames, { recursive: true });
  const capture = async (name, jpg = false) => {
    const shot = await cdp.send("Page.captureScreenshot", jpg ? { format: "jpeg", quality: 92 } : { format: "png" });
    fs.writeFileSync(name, Buffer.from(shot.data, "base64"));
  };
  const recording = (async () => {
    while (record && !stopped) {
      const start = Date.now();
      let shot;
      try {
        shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 92 });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Not attached to an active page|Target closed|Session closed/i.test(msg)) {
          await delay(Math.max(0, 125 - (Date.now() - start)));
          continue;
        }
        throw err;
      }
      fs.writeFileSync(path.join(frames, String(count++).padStart(5, "0") + ".jpg"), Buffer.from(shot.data, "base64"));
      await delay(Math.max(0, 125 - (Date.now() - start)));
    }
  })();
  return {
    async take(label, seconds = 1.8) {
      if (!folder) return;
      await delay(220);
      await capture(path.join(folder, label + ".png"));
      if (record && !stopped) await delay(seconds * 1000);
    },
    async finish() {
      if (!record || stopped) return;
      stopped = true;
      await recording;
      const result = spawnSync("ffmpeg", ["-loglevel", "error", "-y", "-framerate", "8", "-i",
        path.join(frames, "%05d.jpg"), "-frames:v", String(count * 3), "-vf", "fps=24",
        "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "18", "-movflags", "+faststart",
        path.join(folder, name + ".mp4")], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      for (let i = 0; i < count; i++) fs.unlinkSync(path.join(frames, String(i).padStart(5, "0") + ".jpg"));
    },
  };
}

export async function verifyMonarchImport(cdp) {
  const get = (route) => cdp.eval("fetch(" + quote("/api/v1/" + route) + ").then(r => r.json())");
  const click = (text) => cdp.clickButtonByText("^" + text + "$", "main");
  const show = (selector, position = "center") => cdp.eval("document.querySelector(" + quote(selector) + ")?.scrollIntoView({block:" + quote(position) + "})");
  const has = (s) => cdp.waitFor("document.querySelector('main')?.innerText.includes(" + quote(s) + ")", s);
  const ready = () => cdp.waitFor("!!document.querySelector('.migration[aria-busy=false]')", "migration is idle");
  const upload = async (files) => {
    await cdp.waitFor("!!document.querySelector('[aria-label=\"Monarch CSV files\"]')", "file picker");
    await cdp.eval("((files) => {" +
      "const picker = document.querySelector('[aria-label=\"Monarch CSV files\"]');" +
      "const dt = new DataTransfer();" +
      "for (const [name, text] of files) dt.items.add(new File([text], name, {type:'text/csv'}));" +
      "picker.files = dt.files; picker.dispatchEvent(new Event('change', {bubbles:true}));" +
      "})(" + quote(files) + ")");
  };
  const totals = () => cdp.eval("Array.from(document.querySelectorAll('.migration-stats strong'), el => Number(el.textContent.replaceAll(',', '')))");
  const fit = async (label) => {
    const x = await cdp.eval("Math.max(document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('main,.migration,.migration-panel,.migration-actions')].map(el => el.scrollWidth - el.clientWidth))");
    assert.ok(x <= 1, label + " has horizontal overflow (" + x + "px)");
  };
  const open = async () => {
    await cdp.clickButtonByText("^Import & Monarch$", ".sidebar-nav");
    await has("Move from Monarch");
    await ready();
  };
  const [options, ledger] = await Promise.all([get("import/monarch"), get("transactions?account_id=acct-checking")]);
  const bank = options.accounts.find((a) => a.id === "acct-checking");
  assert.ok(bank?.connection_id);
  const transactions = ledger.filter((t) => !t.is_pending && !t.parent_transaction_id && !t.is_transfer && t.amount_cents < 0);
  const [same, close] = transactions.filter((t) => !transactions.some((other) =>
    other.id !== t.id && other.amount_cents === t.amount_cents && Math.abs(Date.parse(other.posted_date) - Date.parse(t.posted_date)) < 3 * 86400000));
  assert.ok(same && close);
  const changedDate = new Date(Date.parse(close.posted_date) - 86400000).toISOString().slice(0, 10);
  const alias = "Everyday " + bank.mask;
  const old = "Old travel card";
  const historical = ["book-3", "2023-04-03", "Northside Books", "Books", alias, "NORTHSIDE BOOKS", "Weekend reading", "-43.21", "Family, Reading"];
  const csvFiles = [
    ["Transactions.csv", csv([
      ["Id", "Date", "Merchant", "Category", "Account", "Original Statement", "Notes", "Amount", "Tags"],
      ["same-1", same.posted_date, same.merchant_name, "Home", alias, same.raw_name, "", (same.amount_cents / 100).toFixed(2), ""],
      ["close-2", changedDate, close.merchant_name, "Home", alias, close.raw_name, "", (close.amount_cents / 100).toFixed(2), ""],
      historical, historical,
      ["travel-4", "2023-05-01", "Pine Trail Rentals", "Day trips", old, "PINE TRAIL", "", "-37.85", "Travel"],
    ])],
    ["Account balances.csv", csv([
      ["Date", "Account", "Balance", "Last Four"],
      ["2023-04-30", alias, "4280.25", ""],
      ["2023-05-31", alias, "4570.40", ""],
      ["2023-05-31", alias, "4612.00", ""],
      ["2023-04-30", old, "238.00", "9012"],
      ["2023-05-31", old, "310.00", "9012"],
    ])],
  ];
  await open();
  await verifyLongReview(cdp, { get, click, has, ready, upload, fit, show });
  const proof = await evidence(cdp);
  try {
    await proof.take("01-guide", 3);
    await upload(csvFiles);
    await has("Match your accounts");
    await has("Matching last four");
    await proof.take("02-suggestion");
    assert.equal(await cdp.eval("document.querySelector('[aria-label^=\"Destination for\"]').value"), bank.id);
    assert.equal(await cdp.eval("document.querySelectorAll('.migration-account').length"), 1);
    assert.equal(await cdp.eval("document.querySelector('.migration-steps button:last-child').disabled"), true);
    await click("Confirm & next");
    await has("1 of 2 reviewed");
    await ready();
    assert.equal(await cdp.eval("document.querySelector('.match-choice select').value"), "acct-sapphire");
    // Model keeping the card offline first, then connecting the bank later.
    await cdp.setSelectValue(".match-choice select", "new");
    await ready();
    await has("Old travel card · ••9012");
    await cdp.clickSelector('.migration-account input[aria-label="Reverse balances for Old travel card"]');
    await ready();
    await has("-$310.00");
    await show(".migration-steps", "start");
    await proof.take("03-accounts", 2.5);
    await click("Choose categories");
    await has("Choose how to categorize history");
    const shopping = options.categories.find((c) => /shopping/i.test(c.name)) ?? options.categories.find((c) => !c.is_income && !c.is_transfer);
    await cdp.setSelectValue('[aria-label="Category for Books"]', shopping.id);
    await cdp.setSelectValue('[aria-label="Category for Day trips"]', "review");
    await cdp.clickSelector('input[name="mark-reviewed"]');
    await ready();
    await show(".migration-panel", "start");
    await proof.take("04-categories", 2.5);
    await click("Review transactions");
    await has("1 possible match left to check");
    assert.equal(await cdp.eval("document.querySelector('.transaction-step footer .btn-primary').disabled"), true);
    assert.equal(await cdp.eval("document.querySelector('.migration-steps button:last-child').disabled"), true);
    assert.equal(await cdp.eval("!!document.querySelector('.migration-sticky')"), false);
    await fit("Dedicated transactions step");
    await show(".migration-steps", "start");
    await proof.take("05-compare", 2.5);
    await cdp.clickSelector('.comparison-choices button[aria-label="Same transaction"]');
    await ready();
    await has("All matches reviewed");
    assert.equal((await get("transactions?q=is%3Amonarch")).length, 0);
    await click("Review import");
    await has("Import Preview");
    assert.deepEqual(await totals(), [2, 3, 4, 1]);
    await cdp.clickSelector("details.migration-note.warning summary");
    await show(".migration-panel", "start");
    await proof.take("06-balances", 2.8);
    await show(".migration-sticky");
    await proof.take("07-review", 2.5);
    await click("Import history");
    await has("Import Committed");
    await has("Link previously imported history");
    await proof.take("08-receipt", 2.5);

    const imported = await get("transactions?q=is%3Amonarch");
    assert.equal(imported.length, 4);
    assert.equal(imported.find((t) => t.id === same.id)?.external_id, same.external_id);
    assert.equal(imported.find((t) => t.id === close.id)?.posted_date, close.posted_date);
    const book = imported.find((t) => t.merchant_name === "Northside Books");
    assert.equal(book.account_id, bank.id);
    assert.equal(book.category_id, shopping.id);
    assert.equal(book.is_reviewed, true);
    assert.equal(imported.find((t) => t.merchant_name === "Pine Trail Rentals").is_reviewed, false);
    assert.equal(book.tag_ids.length, 2);
    const after = await get("import/monarch");
    const manual = after.accounts.find((a) => a.name === old);
    assert.equal(manual.current_balance_cents, -31000);
    assert.equal(manual.mask, "9012");
    assert.equal(after.accounts.find((a) => a.id === bank.id).current_balance_cents, bank.current_balance_cents);
    const snapshot = (await get("accounts/net-worth?all=true")).find((p) => p.date === "2023-05-31");
    assert.equal(snapshot?.net_worth_cents, 457040 - 31000);

    await has("Suggested bank");
    assert.equal(await cdp.eval("document.querySelector('.migration-link-fields label:nth-child(2) select').value"), "acct-sapphire");
    await click("Compare history");
    await has("Review account merge");
    await proof.take("09-merge", 2.5);
    await click("Merge accounts");
    await has("History linked");
    await proof.take("10-connected", 2);
    assert.equal((await get("import/monarch")).accounts.some((a) => a.id === manual.id), false);
    assert.equal((await get("transactions?q=is%3Amonarch")).find((t) => t.merchant_name === "Pine Trail Rentals").account_id, "acct-sapphire");
    await click("View net worth");
    await cdp.waitFor("!!document.querySelector('[data-testid=reports-networth-chart] svg')", "net worth opens directly");
    await has("Net Worth History");
    await show("[data-testid=reports-networth-chart]");
    await proof.take("11-net-worth", 2);
    await open();
    await upload(csvFiles);
    await has("Match your accounts");
    await has("Previous choice");
    await click("Confirm & next");
    await has("1 of 2 reviewed");
    await has("Previous choice");
    await click("Choose categories");
    await click("Review import");
    await has("Everything is already up to date");
    assert.deepEqual((await totals()).slice(0, 3), [0, 5, 0]);
    await has("1 conflicting balance");
    await proof.take("12-replay", 2.5);
    await proof.finish();

    await click("Import Another File");
    await cdp.blurActive();
    await cdp.pressKey("l");
    await cdp.waitFor("document.documentElement.dataset.theme === 'light'", "Light import view");
    await cdp.setViewport(390, 844, true);
    await fit("Files");
    await proof.take("13-mobile-files");
    await upload([["One account.csv", "Date,Balance\n2022-09-01,49.12"]]);
    await has("Which Monarch account");
    await cdp.focusAndType(".migration-file input", "Previous savings account with a very long name");
    await click("Assign");
    await click("Match accounts");
    await has("Match your accounts");
    await fit("Mobile account setup");
    await proof.take("14-mobile-accounts");
    await click("Review balances");
    await has("Import Preview");
    await fit("Balance-only review");
    await proof.take("15-mobile-balances");
    await cdp.setViewport(320, 720, true);
    await fit("Narrow balance-only review");
    await click("Import history");
    await has("Import Committed");
    await fit("Mobile receipt");
    await cdp.setViewport(1440, 900, false);
    await cdp.blurActive();
    await cdp.pressKey("l");
    await cdp.waitFor("document.documentElement.dataset.theme === 'dark'", "Restored theme");
    await click("Import Another File");
    await click("Load Sample Monarch Export");
    await click("View transactions");
    await has("REI Co-op");
    await click("Review import");
    await click("Commit \\d+ New Rows");
    await has("Import Committed");
    await click("Manage bank sync");
    await cdp.waitFor("document.activeElement?.getAttribute('aria-label') === 'Connection health' && !!document.querySelector('[aria-label=\"Auto-sync schedule\"]')", "sync handoff focuses the schedule");
    await open();
    await cdp.clickSelector("main .migration-paste summary");
    const mixed = [
      "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags",
      "2026-12-15,Whole Foods Market,Groceries,Household Sapphire Reserve,WHOLEFDS MKT #10421,Weekly groceries,-142.85,",
      "2026-12-15,Patagonia,Shopping,Household Sapphire Reserve,PATAGONIA SEATTLE,Rain shell,-129.00,",
    ].join("\n");
    await cdp.focusAndType("main textarea", mixed);
    await click("Preview & Check Duplicates");
    await click("Choose categories");
    await click("Review import");
    assert.deepEqual((await totals()).slice(0, 2), [1, 1]);
    await click("Import history");
    await has("Import Committed");
    await click("View Transactions");
    await has("Patagonia");
    await has("Northside Books");
    assert.equal((await get("transactions?q=is%3Amonarch")).filter((t) => t.merchant_name === "Northside Books").length, 1);
    await verifyAssets(cdp, { click, get, has, open, upload });
    // Cross the compressed response threshold and search outside page one.
    // Leave this large draft uncommitted to verify that paging is read-only.
    await open();
    await upload([["History.csv", csv([
      ["Id", "Date", "Account", "Merchant", "Amount", "Category"],
      ...Array.from({ length: 1600 }, (_, i) => ["bulk-" + i, "2021-05-02", "Previous card", "Bookstore " + i, "-" + i + ".05", "Shopping"]),
    ])]]);
    await has("Match your accounts");
    await click("Choose categories");
    await cdp.setViewport(390, 844, true);
    await fit("Mobile categories");
    await click("Review import");
    await has("Import Preview");
    await fit("Mobile transaction review");
    assert.equal((await totals())[0], 1600);
    await click("View transactions");
    await click("Next page");
    await has("Bookstore 30");
    await cdp.focusAndType('[aria-label="Search preview"]', "Bookstore 1599");
    await has("Bookstore 1599");
    await fit("Mobile transaction search");
    assert.equal(await cdp.eval("document.querySelectorAll('main .queue-grid .match-list button').length"), 1);
    assert.equal((await get("accounts")).some((a) => a.name === "Previous card"), false);
  } catch (error) {
    await proof.take("failure", 0);
    console.error(await cdp.eval("document.querySelector('main')?.innerText?.slice(0, 2500)"));
    throw error;
  } finally {
    await proof.finish();
  }
}

async function verifyAssets(cdp, { click, get, has, open, upload }) {
  const proof = await evidence(cdp, "asset-tracking");
  const modal = (text) => cdp.clickButtonByText("^" + text + "$", ".asset-dialog");
  const fit = async () => {
    const overflow = await cdp.eval("Math.max(...[...document.querySelectorAll('main,.asset-section,.asset-dialog,.asset-window,.asset-body,.asset-card')].map(el => el.scrollWidth - el.clientWidth))");
    assert.ok(overflow <= 1, "Asset layout overflow by " + overflow + "px");
  };
  try {
    await open();
    const base = (await get("accounts/net-worth")).at(-1).net_worth_cents;
    await upload([["Property balances.csv", "Account,Date,Balance\nMaple house,2024-01-01,470000\nMaple house,2025-03-12,500000"]]);
    await has("New asset");
    await proof.take("16-home-import");
    await click("Review balances");
    await has("New · Real estate");
    await click("Import history");
    await has("Import Committed");
    await click("Manage assets");
    await has("Maple house");
    await has("Monarch · 2025-03-12");
    const home = (await get("accounts")).find((a) => a.name === "Maple house");
    assert.equal(home.account_subtype, "real_estate");
    await click("Value & history");
    await has("Value history (2)");
    await cdp.clickSelector(".asset-history summary");
    await proof.take("17-value-history");
    await cdp.clickSelector(".asset-history summary");
    await cdp.clickSelector(".asset-lookup summary");
    await cdp.focusAndType(".asset-lookup input", "https://www.zillow.com/homedetails/example/5678_zpid/");
    await cdp.focusAndType(".asset-dialog input[inputmode=decimal]", "519,000");
    await cdp.setSelectValue(".asset-body > div:last-child .select", "acct-mortgage");
    await has("Current equity");
    await proof.take("18-loan");
    await modal("Save changes");
    await has("Equity");
    const saved = await get("accounts/assets/" + home.id);
    assert.equal(saved.loan_id, "acct-mortgage");
    assert.equal(saved.reference, "5678");
    assert.equal(saved.history[0].value_cents, 51900000);
    assert.equal(saved.history.length, 3);
    assert.equal((await get("accounts/net-worth")).at(-1).net_worth_cents - base, 51900000);
    await proof.take("19-equity");

    await click("Add asset");
    await modal("Vehicle");
    await cdp.focusAndType(".asset-dialog input[placeholder='Family car']", "Family car");
    await cdp.focusAndType(".asset-dialog input[inputmode=decimal]", "16542.55");
    await cdp.setSelectValue(".asset-fields select", "private");
    await cdp.clickSelector(".asset-lookup summary");
    await cdp.focusAndType(".asset-lookup input", "testcar0000000000");
    await has("Demo mode uses manual values");
    await proof.take("20-car");
    await modal("Save asset");
    await has("Family car");
    await has("Vehicle · Private");
    assert.equal((await get("accounts/net-worth")).at(-1).net_worth_cents - base, 53554255);
    await proof.take("21-assets");
    await proof.finish();

    await cdp.setViewport(390, 844, true);
    await fit();
    await proof.take("22-mobile-assets");
    await cdp.clickSelector("[aria-label='Edit asset Family car']");
    await has("Value history (1)");
    await cdp.focusAndType(".asset-dialog input[inputmode=decimal]", "16600");
    await has("Replace the manual value");
    assert.ok(await cdp.eval("document.querySelector('.asset-dialog button[type=submit]').disabled"));
    await fit();
    await proof.take("23-mobile-correction");
    await cdp.setViewport(320, 720, true);
    await fit();
    await cdp.clickSelector(".asset-replace input");
    await modal("Save changes");
    await has("$16,600.00");
    const car = (await get("accounts")).find((a) => a.name === "Family car");
    const details = await get("accounts/assets/" + car.id);
    assert.equal(details.history.length, 1);
    assert.equal(details.history[0].value_cents, 1660000);
    assert.equal(details.reference, "TESTCAR0000000000");
    await cdp.setViewport(1440, 900, false);
  } finally {
    await proof.finish();
  }
}

export async function verifyMonarchSampleSafety(cdp) {
  await cdp.clickButtonByText("Import Monarch, CSV, or OFX", 'section[aria-label="Welcome to Hearth Money"]');
  await cdp.clickButtonByText("Load Sample Monarch Export", "main");
  await cdp.waitFor("document.querySelector('main')?.innerText.includes('Import Preview')", "sample in real vault");
  assert.equal(await cdp.eval("document.querySelector('main').innerText.includes('Preview only')"), true);
  assert.equal(await cdp.eval("Array.from(document.querySelectorAll('main button')).some(b => /Commit .*New Rows|Import history/.test(b.textContent))"), false);
  await cdp.clickButtonByText("^Use my files$", "main");
  assert.equal(await cdp.eval("fetch('/api/v1/accounts').then(r => r.json()).then(a => a.length)"), 0);
  await cdp.clickButtonByText("^Dashboard$", ".sidebar-nav");
}

export async function verifyMonarchPersistence(cdp, replay) {
  const has = (s) => cdp.waitFor("document.querySelector('main')?.innerText.includes(" + quote(s) + ")", s);
  const click = (text) => cdp.clickButtonByText("^" + text + "$", "main");
  await cdp.clickButtonByText("^Import & Monarch$", ".sidebar-nav");
  await has("Move from Monarch");
  if (replay) {
    await has("Reopen for cleanup");
    await click("Resume draft");
    await has("1 possible match left");
    await has("1 of 2 decided");
    await has("Autosave on");
    await click("Exit to imports");
    await click("Delete draft");
    await cdp.clickButtonByText("^Delete draft$", ".history-dialog");
    await cdp.waitFor("!document.querySelector('.history-dialog') && !document.querySelector('.saved-import .tone-green')", "discarded restored draft");
  }
  await cdp.clickSelector("main .migration-paste summary");
  await cdp.focusAndType("main textarea", "Date,Merchant,Category,Account,Amount,Id,Tags\n2022-01-12,Copper Canyon Books,Shopping,Former checking,-26.40,legacy-1,Quiet library");
  await click("Preview & Check Duplicates");
  await has("Match your accounts");
  if (!replay) {
    await cdp.setSelectValue('select[aria-label="Sharing for Former checking"]', "private");
  } else {
    await has("Previous choice");
  }
  await click("Choose categories");
  if (!replay) {
    await cdp.clickSelector('input[name="mark-reviewed"]');
    await has("Autosave on");
  }
  await click("Review import");
  if (replay) {
    await has("Everything is already up to date");
    assert.equal(await cdp.eval("document.querySelector('.migration-stats strong')?.innerText"), "0");
  } else {
    await has("1 new transaction will be marked as reviewed");
    await has("New category and tag names are visible to your household");
    await has("Quiet library");
    await has("Autosave on");
    assert.equal(await cdp.eval("document.querySelector('.migration-sticky .btn-primary').disabled"), true);
    await cdp.clickSelector('input[name="accept-warnings"]');
    await click("Import history");
    await has("Import Committed");
  }
  const [history, accounts] = await cdp.eval("Promise.all(['transactions?q=is%3Amonarch','accounts'].map(p => fetch('/api/v1/'+p).then(r => r.json())))");
  assert.equal(history.length, 1);
  assert.equal(history[0].merchant_name, "Copper Canyon Books");
  assert.equal(history[0].is_reviewed, true);
  assert.equal(history[0].tag_ids.length, 1);
  assert.equal(accounts.find((a) => a.id === history[0].account_id)?.visibility, "private");
  if (!replay) {
    // Deliberately pause mid-queue, sign out and restart the production-mode vault.
    await click("Import Another File");
    await cdp.clickSelector("main .migration-paste summary");
    await cdp.focusAndType("main textarea", [
      "Date,Merchant,Account,Amount",
      "2021-04-05,Maple Weekend,Other card,-7", "2021-04-05,Maple Weekend,Other card,-7",
      "2021-02-02,Pier Ferry,Other card,-10", "2021-02-02,Pier Ferry,Other card,-10",
    ].join("\n"));
    await click("Preview & Check Duplicates");
    await click("Choose categories");
    await click("Review transactions");
    await has("2 possible matches left");
    await cdp.clickSelector('.comparison-choices button[aria-label="Same transaction"]');
    await has("1 possible match left");
    await has("Autosave on");
    await click("Exit to imports");
    await has("Resume draft");
    assert.equal(await cdp.eval("fetch('/api/v1/transactions?q=is%3Amonarch').then(r=>r.json()).then(rows=>rows.length)"), 1);
  }
  assert.equal(await cdp.eval("/Copper Canyon Books|Maple Weekend|Pier Ferry/.test(JSON.stringify([localStorage,sessionStorage]))"), false);
}

// Production mode, test vault only. The synthetic credential should round-trip
// through encrypted storage without ever being returned or used on the wire.
export async function verifyAssetPersistence(cdp, restart) {
  const has = (s) => cdp.waitFor("document.querySelector('main')?.innerText.includes(" + quote(s) + ")", s);
  const modal = (text) => cdp.clickButtonByText("^" + text + "$", ".asset-dialog");
  const read = (route) => cdp.eval("fetch('/api/v1/accounts/" + route + "').then(r => r.json())");
  await cdp.clickButtonByText("^Property & vehicles$", ".sidebar-nav");
  await has("Tracked assets");
  if (!restart) {
    await cdp.clickButtonByText("^Add asset$", "main");
    await modal("Vehicle");
    await cdp.focusAndType(".asset-body [placeholder='Family car']", "Copper Valley coupe");
    await cdp.setSelectValue(".asset-fields select", "private");
    await cdp.clickSelector(".asset-lookup summary");
    await cdp.focusAndType(".asset-lookup input", "TESTCAR0000000000");
    await modal("Set up VinAudit access");
    await cdp.focusAndType(".asset-lookup input[type=password]", "synthetic-no-network");
    await modal("Save access");
    await has("Access saved");
    await cdp.focusAndType(".asset-dialog input[inputmode=decimal]", "27890.50");
    await modal("Save asset");
  }
  await has("Vehicle · Private");
  await has("$27,890.50");
  const index = await read("assets");
  assert.equal(index.assets.length, 1);
  assert.equal(index.access.vinaudit, true);
  assert.ok(!JSON.stringify(index).includes("TESTCAR"));
  const saved = await read("assets/" + index.assets[0].account_id);
  assert.equal(saved.reference, "TESTCAR0000000000");
  assert.equal(saved.history.length, 1);
  assert.equal(saved.history[0].value_cents, 2789050);
  assert.ok(!JSON.stringify([index, saved]).includes("synthetic-no-network"));
  assert.ok(await cdp.eval("!/(TESTCAR0000000000|synthetic-no-network|Copper Valley coupe)/.test(JSON.stringify([localStorage,sessionStorage]))"));
  if (restart) {
    await cdp.clickSelector("[aria-label='Edit asset Copper Valley coupe']");
    await has("Value history (1)");
    await cdp.clickSelector(".asset-lookup summary");
    await has("Get VinAudit estimate");
    await modal("Manage access");
    assert.equal(await cdp.eval("document.querySelector('.asset-lookup input[type=password]').value"), "");
    await modal("Remove VinAudit access");
    await modal("Confirm removal for all my assets");
    await has("Access removed");
    await modal("Cancel");
    assert.equal((await read("assets")).access.vinaudit, false);
  }
}

// Two accounts with existing, settled charges plus a historical pension.
// Reconcile an entire filtered queue, reload mid-review, change a decision,
// commit, and reverse just that batch. No third-party classifier or bank.
async function verifyLongReview(cdp, { get, click, has, ready, upload, fit, show }) {
  const proof = await evidence(cdp, "transaction-review");
  const post = (route, body) => cdp.eval("fetch(" + quote("/api/v1/import/monarch/" + route) +
    ",{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(" + quote(body) + ")}).then(r=>r.json())");
  const choose = (label, option) => cdp.setSelectValue('[aria-label="' + label + '"]', option);
  const setDate = (input, date) => cdp.eval("((el,v)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}))})(document.querySelector(" + quote(input) + ")," + quote(date) + ")");
  const saved = () => cdp.waitFor("document.querySelector('.draft-bar [role=status]')?.textContent.includes('Autosave on')", "checkpoint saved");
  const current = () => cdp.eval("document.querySelector('.queue-pager span')?.textContent");
  const button = (pattern) => cdp.clickButtonByText(pattern, ".transaction-step");
  const history = () => get("import/monarch/history");
  const selectAction = (label) => cdp.clickSelector('.comparison-choices button[aria-label="' + label + '"]');
  const confirmPurge = () => cdp.clickSelector(".history-dialog .migration-check:last-of-type input");
  const a = "Everyday purchases";
  const b = "Travel purchases";
  const closed = "Closed benefit";
  const car = "2024 Lexus GX Luxury";
  const prior = Array.from({length:195}, (_,i) => [
    "2021-04-15", i<100 ? a : b, i<100 ? "Willow Stationery" : "Juniper Transit", "-" + (35 + i) + ".25",
  ]);
  const seed = {
    files:[{name:"Seed.csv",content:csv([["Date","Account","Merchant","Amount"], ...prior])}],
    mappings:{[a]:{target:"acct-checking"}, [b]:{target:"acct-sapphire"}},
  };
  const next = prior.map(([,account,merchant,amount],i) => [
    "purchase-" + i,"2021-04-16", account, i<100 ? merchant + " Shop" : merchant,amount,
  ]);
  try {
    const prepared = await post("preview",seed);
    assert.equal(prepared.summary.new_rows,195);
    const inserted = await post("commit",{input:seed,revision:prepared.revision});
    assert.equal(inserted.summary.new_rows,195);
    const baseline = await get("transactions?q=is%3Amonarch");
    await upload([
      ["Household history.csv",csv([["Id","Date","Account","Merchant","Amount"],...next])],
      ["AssetsAndClosed.csv",csv([
        ["Date","Account","Balance","Institution","Account Type"],
        ["2020-04-30",closed,400,"Harbor Services","Defined benefit"],
        ["2021-04-16",car,81729.70,"",""],
      ])],
    ]);
    await has("Match your accounts");
    await saved();
    assert.equal(await cdp.eval("document.querySelector('select[aria-label=\"Type for " + car + "\"]')?.value || ''"), "vehicle");
    await click("Confirm & next");
    await has("Possibly closed");
    await click("Ask Decision API");
    await has("No amounts, dates, notes or files");
    await click("Classify & prefill .* questions");
    await has("Auto-filled");
    await ready();
    await has("Decision API 96%");
    assert.equal(await cdp.eval("document.querySelector('select[aria-label=\"Type for " + closed + "\"]').value"), "investment");
    assert.equal(await cdp.eval("document.querySelector('.migration-cutoff input[type=date]').value"), "2020-05-01");
    await show(".match-panel","start");
    await proof.take("20-account-advice");
    await click("Review in bulk \\(\\d+\\)");
    await has("Review accounts in bulk");
    await cdp.clickButtonByText("Confirm \\d+ ready accounts?", ".bulk-account-dialog");
    await ready();
    await has("4 of 4 reviewed");
    await click("Choose categories");
    await cdp.focusAndType('input[aria-label="Session tag"]', "monarch-e2e-session");
    await ready();
    await click("Review transactions");
    await has("195 possible matches left");
    await saved();
    await show(".migration-steps","start");
    await fit("Large review");
    await proof.take("21-queue");
    await choose("Filter preview accounts",a);
    await click("Ask Decision API");
    await has("Check 1 question");
    await proof.take("22-permission");
    await click("Check 1 question");
    await has("Decision API suggests “Same transaction”");
    await show(".transaction-step","start");
    await proof.take("23-suggestions");
    await button("Review in bulk");
    await has("100 eligible pairs");
    await click("Next");
    await has("26–50 of 100");
    await choose("Decision 26 for Willow Stationery Shop","");
    await has("Apply 99 decisions");
    await click("Use suggestions");
    await proof.take("24-bulk");
    await click("Apply 100 decisions");
    await ready();
    await has("95 possible matches left");
    await has("No transactions in this view");
    await click("Undo 100 decisions");
    await ready();
    await has("195 possible matches left");
    await button("Review in bulk");
    await click("Apply 100 decisions");
    await ready();
    await click("Show all 95 remaining");
    await click("Next page");
    await selectAction("Same transaction");
    await ready();
    await has("94 possible matches left");
    await saved();
    const focus = await current();
    await click("Exit to imports");
    await has("Resume draft");
    await cdp.reload();
    await has("Resume draft");
    await has("94 decisions left");
    await proof.take("25-resume");
    assert.equal(await cdp.eval("JSON.stringify([localStorage,sessionStorage]).includes('Willow Stationery')"),false);
    assert.equal((await get("transactions?q=is%3Amonarch")).length,baseline.length);
    await click("Resume draft");
    await has("94 possible matches left");
    await saved();
    assert.equal(await current(),focus);
    await show(".migration-steps","start");
    await proof.take("26-restored");
    await button("Your decisions");
    await selectAction("Keep both");
    await ready();
    await has("You chose to keep both");
    await click("Show all 94 remaining");
    await button("Review in bulk");
    await click("Apply 94 decisions");
    await ready();
    await has("All matches reviewed");
    await proof.take("27-complete");
    await click("Review import");
    await saved();
    await has("Import Preview");
    await show(".migration-panel","start");
    await proof.take("28-summary");
    assert.deepEqual(await cdp.eval("Array.from(document.querySelectorAll('.migration-stats strong'),el=>Number(el.innerText))"),[1,194,3,0]);
    await has("monarch-e2e-session");
    await click("Import history");
    await has("Import Committed");
    await has("View this batch");
    assert.equal((await get("transactions?q=tag%3Amonarch-e2e-session")).length, 195);
    await click("Manage imports");
    await has("Reopen for cleanup");
    const completed = (await history()).find((item) => item.saved);
    assert.equal(completed.summary.new_rows,1);
    const added = (await get("accounts")).find((acct) => acct.name===closed);
    assert.equal(added.current_balance_cents,0);
    assert.equal(added.account_type,"investment");
    await click("Reopen for cleanup");
    await has("Editing a copy");
    await ready();
    await cdp.clickSelector('.migration-steps button[aria-label="Files"]');
    await click("Clear all");
    await has("Discard changes");
    await click("Discard changes");
    await has("Reopen for cleanup");
    await cdp.clickSelector(".saved-import .purge-link");
    await has("I understand this changes");
    assert.equal(await cdp.eval("document.querySelector('.danger-action').disabled"),true);
    await fit("Purge review");
    await proof.take("29-purge");
    await confirmPurge();
    await click("Purge & redo");
    await has("Match your accounts");
    await saved();
    assert.equal((await get("accounts")).some((acct) => acct.name===closed),false);
    assert.equal((await get("accounts")).some((acct) => acct.name===car),false);
    assert.equal((await get("transactions?q=tag%3Amonarch-e2e-session")).length,0);
    assert.equal((await get("transactions?q=is%3Amonarch")).length,baseline.length);
    await click("Review in bulk \\(\\d+\\)");
    await cdp.clickButtonByText("Confirm \\d+ ready accounts?", ".bulk-account-dialog");
    await ready();
    await click("Choose categories");
    await click("Review import");
    await click("Edit 195 decisions");
    await click("Reset decision");
    await ready();
    await has("1 possible match left");
    await click("Show all 1 remaining");
    await saved();
    await proof.take("30-redo");
    await proof.finish();
    await button("Your decisions");
    await click("Reset decision");
    await ready();
    await click("Show all 2 remaining");
    await saved();
    for (const width of [390,320]) {
      await cdp.setViewport(width,844,true);
      await fit("Match comparison " + width);
      // Verify filters and comparison cards stack to single column for readability at <=390px.
      const cardWidths = await cdp.eval("Array.from(document.querySelectorAll('.entry-pair article'), el => Math.round(el.getBoundingClientRect().width))");
      assert.ok(cardWidths.length === 2 && cardWidths.every((w) => w >= width - 90), "Comparison cards too narrow at " + width + "px: " + JSON.stringify(cardWidths));
      const filterWidths = await cdp.eval("Array.from(document.querySelectorAll('.transaction-step .migration-filters select'), el => Math.round(el.getBoundingClientRect().width))");
      assert.ok(filterWidths.length >= 2 && filterWidths.every((w) => w >= width - 90), "Filter selects too narrow at " + width + "px: " + JSON.stringify(filterWidths));
      await show(".comparison","center");
      await proof.take("31-mobile-review-" + width);
      await button("Review in bulk");
      await has("2 eligible pairs");
      await fit("Bulk review " + width);
      await proof.take("32-mobile-bulk-" + width);
      await click("Cancel");
    }
    await cdp.setViewport(1440,900,false);
    await click("Exit to imports");
    await has("Delete draft");
    await click("Delete draft");
    await cdp.clickButtonByText("^Delete draft$",".history-dialog");
    await cdp.waitFor("!document.querySelector('.history-dialog') && !document.querySelector('.saved-import .tone-green')","discarded draft");
    await click("Review purge");
    await has("I understand this changes");
    await confirmPurge();
    await click("Purge import");
    await cdp.waitFor("!document.querySelector('.saved-import')","seed history removed");
    assert.deepEqual(await history(),[]);
    assert.equal((await get("transactions?q=is%3Amonarch")).length,0);
    await cdp.eval("document.querySelector('.import-workspace').scrollIntoView({block:'start'})");
  } catch (err) {
    await proof.take("queue-failure",0);
    console.error(await cdp.eval("document.querySelector('main')?.innerText?.slice(0, 3000)"));
    throw err;
  } finally {
    await proof.finish();
  }
}
