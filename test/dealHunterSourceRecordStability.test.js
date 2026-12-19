// The stored record of an unchanged listing must never change because the reader changed: a new
// record digest is new accepted source evidence, and that puts every running campaign on hold
// (campaign-source-authority-changed). The digests below were produced by main at 144660a, before
// the scorer read listings with their line breaks. If this test fails, carry the better value for
// scoring only (see cellsAsWritten in dealHunter.js) instead of updating a digest.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import Database from 'better-sqlite3';
import { strToU8, zipSync } from 'fflate';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-source-record-'));
process.env.ADMIN_SESSION_SECRET = 'source-record-secret';
process.env.SECURE_DOCUMENTS_TOKEN_SECRET = 'source-record-document-secret';
process.env.SQLITE_PATH = path.join(tempDir, 'default.sqlite');
process.env.SECURE_DOCUMENTS_STORAGE_DIR = path.join(tempDir, 'documents');
process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH = path.join(tempDir, 'source-health.json');
process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = 'https://docs.google.com/spreadsheets/d/stability/gviz/tq?tqx=out:csv&gid=7';
delete process.env.DEAL_HUNTER_SHEET_CSV_URLS;

const { createSqliteStorage } = await import('../server/storage/sqlite.js');
const { runDealHunterSheetSync } = await import('../server/services/dealHunterSheetSync.js');

const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const strong = 'Recurring maintenance contracts and service agreements with commercial customers. '
  + 'Field technicians, trained staff and a general manager in place.';
const listings = [
  { name: 'Plain HVAC Co', digest: 'a9d0f2fbf9d941090740f49c5e3324347e14627dc76ff5522703345296c1012e' },
  { name: 'Bulleted HVAC Co', digest: 'fe76f89d719d7c32385eb6f4d0a965a51467f38ea350481e79b20692018ff645',
    Description: `About the business:\n- ${strong}\n- No lawsuits\n\nFacility\tLeased` },
  { name: 'Markup HVAC &amp; Plumbing Co', digest: '25e4d16042e7d12ccb45cb1742e38a5ebf38ff004552b97f40160b477566b347',
    Description: `<p>Owner&nbsp;retiring &amp; moving.</p><ul><li>${strong}</li><li>Est.&#160;1998</li></ul>`,
    'Broker Contact': 'Pat Broker\npat2@brokerfirm2.example\n(555) 010-0101' },
  { name: 'Long HVAC Co', digest: 'b2fffa29291a62358461bbb88cbe386f180d976d4d8c887d25d7939e59f7a48e',
    Description: `${strong}\n${'Serves offices across the county. '.repeat(210)}\nCurrently being sued by a former customer.` },
  { name: 'Founding Date HVAC Co', digest: '6d7dfe2772ee0773c8f9cdaa7a4edafaac2875baa54b7b82ce3c2875e3b9358b', 'Years Established': 'Founded 01/15/1999' },
  { name: 'Months HVAC Co', digest: 'ab13eaa052a4b9908be6a799eaf9de7fc3429ca642a7291ecf4e041979bd0f3b', 'Years Established': '18 months' },
  { name: 'Young HVAC Co', digest: '265db38dc07835ab6568a9a1b72a35822145a2e87cd8c6f0391c40a604b444f8', 'Years Established': 'Less than 5 years' },
  { name: 'Noted HVAC Co', digest: '27108d1360c04596d07a019fc55b7134ddc441a79982e6e52d29180c521a8d30',
    'Years Established': 'Est. 1998 (27 years)', 'Asking Price': '$1,500,000 (SBA eligible)' },
  { name: 'Range HVAC Co', digest: '9a284f0b6d1f3be5a573a9be760cebba512e43821dfe7cd0d4b9bbf2a297b386',
    'Asking Price': '$1.5M - $2.5M', 'Annual Revenue': '$1.2M-$6M', 'Profit Multiple': '3x to 5x' },
];

function serveSheet() {
  const rows = listings.map(({ name, digest: _digest, ...cells }, index) => ({
    'Business Name': name, 'View Listing': 'View Listing', City: 'San Diego', State: 'CA', 'Date Added': '2026-12-15',
    'Annual Profit': '520000', 'Annual Revenue': '2100000', 'Asking Price': '1600000', 'Profit Multiple': '',
    'Years Established': '21', Industry: 'HVAC', Description: strong, 'Broker Name': 'Pat Broker',
    'Broker Email': `pat${index}@brokerfirm${index}.example`, 'Broker Contact': '', ...cells,
  }));
  const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
  const csv = [Object.keys(rows[0]), ...rows.map((row) => Object.values(row))]
    .map((cells) => cells.map(quote).join(',')).join('\n');
  const xml = (value) => value.replaceAll('&', '&amp;');
  const worksheetRows = rows.map((row, index) => `<row r="${index + 2}">`
    + `<c r="A${index + 2}" t="inlineStr"><is><t>${xml(row['Business Name'])}</t></is></c>`
    + `<c r="B${index + 2}" t="str"><f>HYPERLINK(&quot;https://broker.example/l/${index + 1}&quot;, &quot;View Listing&quot;)</f><v>View Listing</v></c></row>`).join('');
  const workbook = zipSync({ 'xl/worksheets/sheet1.xml': strToU8('<?xml version="1.0"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>View Listing</t></is></c></row>'
    + `${worksheetRows}</sheetData></worksheet>`) });
  globalThis.fetch = async (url) => {
    if (String(url).includes('/gviz/tq')) return new Response(csv, { status: 200 });
    if (String(url).includes('/export?')) return new Response(workbook, { status: 200 });
    return new Response('not found', { status: 404 });
  };
}

test('an unchanged listing keeps the record digest main stored, while the scorer reads the cell as written', async (t) => {
  serveSheet();
  const sqlitePath = path.join(tempDir, 'storage.sqlite');
  const storage = createSqliteStorage({ storage: { sqlitePath }, protection: { rateLimitRetentionMs: 0 } });
  t.after(() => storage.close());

  const result = await runDealHunterSheetSync({ storage });
  assert.equal(result.ok, true, JSON.stringify(result));

  const database = new Database(sqlitePath, { readonly: true });
  t.after(() => database.close());
  const stored = database.prepare(`SELECT DISTINCT o.value AS name, e.record_digest AS digest
    FROM deal_hunter_freshness_evidence e JOIN deal_hunter_opportunity_source_observations o
      ON o.source_record_id = e.source_record_id AND o.field = 'name'`).all();
  assert.deepEqual(Object.fromEntries(stored.map((row) => [row.name, row.digest])),
    Object.fromEntries(listings.map((listing) => [listing.name, listing.digest])));

  const groups = Object.fromEntries(database.prepare('SELECT name, criteria_group FROM deal_hunter_opportunity_scores')
    .all().map((row) => [row.name, row.criteria_group]));
  assert.equal(groups['Plain HVAC Co'], 'auto');
  assert.equal(groups['Founding Date HVAC Co'], 'auto', 'founded 1999 is not one year old');
  assert.equal(groups['Long HVAC Co'], 'below-review', 'the lawsuit after 5,000 characters is read');
  assert.equal(groups['Months HVAC Co'], 'below-review', 'eighteen months is not eighteen years');
});
