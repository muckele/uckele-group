import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';

const { parseSheetCsvDeals, scoreDeal } = await import('../server/services/dealHunter.js');
const { evaluateDealCriteria } = await import('../server/services/dealCriteriaProfile.js');

// The whole path a sheet row takes in production: CSV cell -> deal -> score -> group. Testing the
// reader alone once hid that the import erased line breaks (second scoring review, 2026-12-16).
const strong = 'Recurring maintenance contracts and service agreements with commercial customers. '
  + 'Field technicians, trained staff and a general manager in place.';
const quote = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;

function imported(overrides = {}) {
  const row = {
    Name: 'Established Service Company', Industry: 'HVAC', Description: strong, City: 'San Diego',
    County: 'San Diego', State: 'CA', Country: 'USA', 'Annual Profit': '$520,000', 'Annual Revenue': '$2,100,000',
    'Asking Price': '$1,600,000', 'Years Established': '21', 'Broker Name': 'Pat Example',
    'Broker Email': 'pat@example.invalid', 'Listing URL': 'https://listings.example.invalid/1', ...overrides,
  };
  const csv = `${Object.keys(row).map(quote).join(',')}\n${Object.values(row).map(quote).join(',')}`;
  const [deal] = parseSheetCsvDeals(csv).deals;
  const scored = scoreDeal(deal);
  const gates = scored.removeReasons.filter((reason) => /^(?:Excluded|Franchise)/.test(reason));
  return { deal, score: scored.score, ...evaluateDealCriteria({ ...deal, fitScore: scored.score, gates }) };
}

test('a strong listing imported from the sheet is automatic', () => {
  assert.equal(imported().group, 'auto');
});

test('each line of a listing is read on its own, as the source wrote it', () => {
  const cases = {
    'line breaks': `${strong}\nReal estate not included\nLawsuit pending with former partner`,
    'star bullets': `${strong}\n* Relocatable: No\n* Pending lawsuit: Yes`,
    'html list': `<ul><li>${strong}</li><li>Real estate not included</li><li>Lawsuit pending</li></ul>`,
    'html bold': `${strong} <b>Revenue</b> has <b>declined</b> 20%.`,
    'past 5,000 characters': `${strong} ${'Serves commercial accounts under contract. '.repeat(130)}Lawsuit pending.`,
  };
  for (const [label, description] of Object.entries(cases)) {
    const result = imported({ Description: description });
    assert.equal(result.group, 'below-review', label);
    assert.ok(result.score <= 72, label);
  }
  const keptLines = imported({ Description: `${strong}\nLawsuit pending` }).deal.description;
  assert.match(keptLines, /\nLawsuit pending$/);
});

test('the name never runs into the description', () => {
  const result = imported({ Name: 'HVAC Company - Owner Not Involved', Description: `Lawsuit pending with a former partner. ${strong}` });
  assert.notEqual(result.group, 'auto');
});

test('a franchise in the flag or the name is removed, and a mention waits for the owner', () => {
  assert.equal(imported({ Franchise: 'Yes - resale' }).group, 'below-review');
  assert.equal(imported({ Name: 'HVAC Franchise' }).group, 'below-review');
  assert.equal(imported({ Description: `${strong} This is a resale of an existing franchise location.` }).group, 'review');
  assert.equal(imported({ Description: `${strong} Independently owned, not a franchise.` }).group, 'auto');
});

test('practices and shops are excluded, unless a trade names them as customers', () => {
  const excluded = [
    { Name: 'Dental Office', Industry: 'Healthcare Services' },
    { Name: 'Veterinary Clinic', Industry: 'Veterinary' },
    { Name: 'Medical Clinic', Industry: 'Healthcare Services' },
    { Name: 'Family Practice', Industry: 'Healthcare Services' },
    { Name: 'Pet Store', Industry: 'Pet' },
    { Name: 'Law Firm', Industry: 'Professional Services' },
  ];
  for (const fields of excluded) assert.equal(imported(fields).group, 'below-review', fields.Name);
  assert.equal(imported({ Industry: 'Commercial Cleaning', Description: `${strong} Nightly service to medical offices and law firms.` }).group, 'auto');
  assert.equal(imported({ Name: 'Restaurant Hood Cleaning', Industry: 'Commercial Cleaning' }).group, 'review');
  assert.equal(imported({ Industry: 'Heating and Air Conditioning' }).group, 'auto');
});

test('a city is not a category', () => {
  assert.equal(imported({ City: 'Diamond Bar', County: 'Los Angeles' }).group, 'auto');
  assert.equal(imported({ City: 'Diamond Bar', County: 'Los Angeles', Name: 'Home Health Agency', Industry: 'Healthcare Services' }).group, 'auto');
});

test('a place outside the United States fails geography, even when part of it reads like California', () => {
  for (const fields of [
    { City: 'Toronto', County: '', State: 'ON', Country: 'CA' },
    { City: 'Tijuana', County: '', State: 'Baja California', Country: 'Mexico' },
    { City: 'Vancouver', County: '', State: 'BC', Country: '' },
  ]) {
    const result = imported(fields);
    assert.equal(result.group, 'near-miss', fields.City);
    assert.deepEqual(result.failed, ['geography'], fields.City);
  }
  assert.equal(imported({ City: 'Ontario', County: 'San Bernardino', State: 'CA' }).group, 'auto');
});

test('the years field reads founding dates and months', () => {
  assert.equal(imported({ 'Years Established': 'Founded 01/15/1999' }).group, 'auto');
  assert.deepEqual(imported({ 'Years Established': '18 months' }).failed, ['age']);
  assert.deepEqual(imported({ 'Years Established': '3/1/2023' }).failed, ['age']);
});
