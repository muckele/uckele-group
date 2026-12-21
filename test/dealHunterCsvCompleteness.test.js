import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createSqliteStorage } from '../server/storage/sqlite.js';

const sheetUrl = 'https://example.test/required-sheet.csv';
process.env.DEAL_HUNTER_SHEET_CSV_URL = sheetUrl;
delete process.env.DEAL_HUNTER_SHEET_CSV_URLS;
const { importDealOsExport, parseSheetCsvDeals } = await import('../server/services/dealHunter.js');
const { refreshOpportunityScores } = await import('../server/services/dealHunterScoreStore.js');
const { runDealHunterSheetSync } = await import('../server/services/dealHunterSheetSync.js');

test('Sheet CSV rejects unfinished quoted cells even beyond the selected row cap', () => {
  for (const csv of [
    '"Name,Description',
    'Name,Description\nAlpha,"Unfinished',
    'Name,Description\nAlpha,Complete\nBeta,"Unfinished\nGamma,Swallowed',
    'Name,Description\nAlpha,"Escaped quote at the end""',
  ]) {
    assert.throws(() => parseSheetCsvDeals(csv, 0, 1), /unterminated quoted field/i);
  }
});

test('Sheet CSV rejects populated extra columns even beyond the selected row cap', () => {
  const csv = 'Name,Description\nAlpha,Complete\nBeta,Recurring maintenance,unretained data';
  assert.throws(() => parseSheetCsvDeals(csv, 0, 1), /line 3.*more populated fields than the header/i);
});

test('Sheet CSV errors name the physical line, counting blank lines and multiline cells', () => {
  assert.throws(
    () => parseSheetCsvDeals('Name,Description\n\nAlpha,"two\nlines"\nBeta,y,extra', 0, 1),
    /line 5.*more populated fields than the header/i,
  );
  assert.throws(
    () => parseSheetCsvDeals('Name,Description\nAlpha,x\nBeta,"never\nclosed', 0, 1),
    /unterminated quoted field.*line 3/i,
  );
});

test('Sheet CSV rejects stray quote marks instead of merging listings', () => {
  for (const [csv, pattern] of [
    ['Name,Size,Notes\nAlpha,5" pipe,a\nBeta,6" pipe,b\nGamma,x,y', /line 2.*quote mark inside an unquoted field/i],
    ['Name,Description\n"Alpha"Junk,x', /line 2.*text after a closing quote/i],
  ]) {
    assert.throws(() => parseSheetCsvDeals(csv, 0, 1), pattern);
  }
});

test('Sheet CSV still accepts whitespace around quoted cells', () => {
  const csv = 'Name,Description\nAlpha, "Recurring, service" \r\nBeta,"say ""hi"""';
  assert.deepEqual(parseSheetCsvDeals(csv).deals.map(({ name, description }) => ({ name, description })), [
    { name: 'Alpha', description: 'Recurring, service' },
    { name: 'Beta', description: 'say "hi"' },
  ]);
});

test('Sheet CSV retains omitted trailing fields and accepts spare empty cells', () => {
  const csv = 'Name,Description\nAlpha\nBeta,Complete,,, \nGamma,"Recurring, service"';
  assert.deepEqual(parseSheetCsvDeals(csv).deals.map(({ name, description }) => ({ name, description })), [
    { name: 'Alpha', description: '' },
    { name: 'Beta', description: 'Complete' },
    { name: 'Gamma', description: 'Recurring, service' },
  ]);
});

test('Sheet CSV preserves complete multiline quoted cells, escaped quotes and following listings', () => {
  const csv = 'Name,Description\r\n"Alpha, HVAC","Recurring\r\nmaintenance with ""priority"" support"\r\nBeta,Complete';
  const { deals } = parseSheetCsvDeals(csv);
  assert.deepEqual(deals.map(({ name, description }) => ({ name, description })), [
    { name: 'Alpha, HVAC', description: 'Recurring maintenance with "priority" support' },
    { name: 'Beta', description: 'Complete' },
  ]);
});

test('a source row keeps its cells on one line, as they have always been stored', () => {
  const long = 'Serves offices across the county. '.repeat(200);
  const { deals: [deal] } = parseSheetCsvDeals('Name,Description,Notes\n'
    + `Lines HVAC,"First line\n- second\tline  here","${long}"\n`);
  assert.equal(deal.raw.Description, 'First line - second line here');
  assert.equal(deal.raw.Notes, long.slice(0, 5000));
  assert.doesNotMatch(JSON.stringify(deal.raw), /First line\\n/);
});

test('malformed Sheet CSV cannot replace the last complete source snapshot or scores', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-incomplete-sheet-csv-'));
  const sqlitePath = path.join(directory, 'observations.sqlite');
  const storage = createSqliteStorage({ storage: { sqlitePath } });
  t.after(() => { storage.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const currentDate = new Date().toISOString().slice(0, 10);
  let sourceCsv = [
    'Listing ID,Business Name,Listing URL,State,Date Added,Annual Profit,Description',
    `COMPLETE-1,Alpha HVAC,https://broker.example/complete-alpha,CA,${currentDate},450000,Recurring maintenance`,
    `COMPLETE-2,Beta Plumbing,https://broker.example/complete-beta,CA,${currentDate},475000,Recurring maintenance`,
    `COMPLETE-3,Gamma Electric,https://broker.example/complete-gamma,CA,${currentDate},500000,Recurring maintenance`,
  ].join('\n');
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  globalThis.fetch = async (url) => {
    assert.equal(String(url), sheetUrl, 'only the synthetic Sheet may be fetched');
    return new Response(sourceCsv, { status: 200 });
  };
  const refresh = () => refreshOpportunityScores({ storage, reviewMode: 'full-backfill', actor: 'incomplete-csv-test' });
  const initial = await refresh();
  assert.equal(initial.ok, true, initial.error);
  const database = new Database(sqlitePath, { readonly: true });
  t.after(() => database.close());
  const snapshot = () => ({
    observations: database.prepare('SELECT * FROM deal_hunter_opportunity_source_observations ORDER BY id').all(),
    scores: database.prepare('SELECT * FROM deal_hunter_opportunity_scores ORDER BY opportunity_id').all(),
    // A failed fetch may allocate a generation, but must not accept one.
    freshness: database.prepare(`SELECT source_id, accepted_generation, accepted_run_id,
      accepted_digest, accepted_at, projection_state FROM deal_hunter_source_freshness_state ORDER BY source_id`).all(),
  });
  const before = snapshot();
  assert.equal(new Set(before.observations.map((row) => row.opportunity_id)).size, 3);
  const outreachBefore = await storage.readCimOutreachCounters();

  const completeCsv = sourceCsv;
  for (const { csv, pattern } of [
    // A missing closing quote absorbs Gamma into Beta's description. The
    // lenient parser reports two rows as a complete source and removes Gamma.
    { csv: completeCsv.replace(',475000,Recurring maintenance', ',475000,"Unfinished maintenance'),
      pattern: /unterminated quoted field/i },
    { csv: completeCsv.replace(',475000,Recurring maintenance', ',475000,Recurring maintenance,unretained data'),
      pattern: /more populated fields than the header/i },
    // An even number of stray quotes used to pair up across rows and silently merge them.
    { csv: completeCsv.replace('Beta Plumbing', 'Beta 5" Plumbing').replace('Gamma Electric', 'Gamma 6" Electric'),
      pattern: /quote mark inside an unquoted field/i },
  ]) {
    sourceCsv = csv;
    const failed = await refresh();
    assert.equal(new Set(snapshot().observations.map((row) => row.opportunity_id)).size, 3,
      'the malformed refresh must not remove Gamma from the retained source snapshot');
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 503);
    const sheet = failed.review.sources.find(({ id }) => id === 'sheet-0');
    assert.equal(sheet.fetched, false);
    assert.match(sheet.error, pattern);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(await storage.readCimOutreachCounters(), outreachBefore);

    let pursued = 0;
    const sync = await runDealHunterSheetSync({
      storage, refresh, autoPursue: async () => { pursued += 1; return {}; },
    });
    assert.equal(pursued, 0, 'a malformed required sheet must never reach automatic Pursue');
    assert.equal(sync.ok, false);
    assert.deepEqual(sync.autoPursue, { skipped: 'required_source_failed' });
    assert.deepEqual(snapshot(), before);
  }
});

test('Deal OS rejects malformed CSV before storing an import', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-incomplete-deal-os-csv-'));
  const storage = createSqliteStorage({ storage: { sqlitePath: path.join(directory, 'imports.sqlite') } });
  t.after(() => { storage.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const { csv, pattern } of [
    { csv: 'Listing ID,Business Name,Description\nDOS-1,Alpha,Complete\nDOS-2,Beta,"Unfinished\nDOS-3,Gamma,Swallowed',
      pattern: /unterminated quoted field/i },
    { csv: 'Listing ID,Business Name,Description\nDOS-1,Alpha,Complete\nDOS-2,Beta,Recurring maintenance,unretained data',
      pattern: /more populated fields than the header/i },
  ]) {
    const result = await importDealOsExport({
      fileBuffer: Buffer.from(csv), fileName: 'incomplete.csv', exportedAt: new Date().toISOString(),
      scope: 'saved-search', coverageLabel: 'Synthetic completeness regression',
      importedBy: 'incomplete-csv-test', storage,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 422);
    assert.match(result.error, pattern);
    assert.equal(await storage.getLatestDealHunterDealOsImport(), null);
  }
});
