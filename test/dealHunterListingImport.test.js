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
  const keptLines = imported({ Description: `${strong}\nLawsuit pending` }).deal.scoringDescription;
  assert.match(keptLines, /\nLawsuit pending$/);
});

test('the name never runs into the description', () => {
  const result = imported({ Name: 'HVAC Company - Owner Not Involved', Description: `Lawsuit pending with a former partner. ${strong}` });
  assert.notEqual(result.group, 'auto');
});

test('a franchise in the flag, the name or a plain statement is removed, and a mention waits for the owner', () => {
  assert.equal(imported({ Franchise: 'Yes - resale' }).group, 'below-review');
  assert.equal(imported({ Name: 'HVAC Franchise' }).group, 'below-review');
  assert.equal(imported({ Description: `${strong} This is a resale of an existing franchise location.` }).group, 'below-review');
  // "Independently owned and operated" is the standard franchise disclaimer, not a denial.
  assert.equal(imported({ Description: `Franchise resale of a national HVAC brand. Each location is independently owned and operated. ${strong}` }).group, 'below-review');
  assert.equal(imported({ Description: `${strong} The owner has considered franchising the model.` }).group, 'review');
  assert.equal(imported({ Description: `${strong} Independently owned, not a franchise.` }).group, 'auto');
  assert.equal(imported({ Name: 'Non-Franchise HVAC Company' }).group, 'auto');
  assert.equal(imported({ Name: 'Independent HVAC Company (Not a Franchise)' }).group, 'auto');
  // Not a yes, and not a plain no either.
  assert.equal(imported({ Franchise: '1 location' }).group, 'review');
});

test('only a country known to be foreign fails the location', () => {
  for (const country of ['U.S.', 'U.S.A.', 'US', 'United States', 'N/A', '-', 'Unknown', 'America']) {
    assert.equal(imported({ Country: country }).group, 'auto', country);
  }
  assert.equal(imported({ Country: 'Canada' }).group, 'near-miss');
});

test('the years field reads the age first and a founding year second', () => {
  const result = imported({ 'Years Established': '30 (current owner since 2023)' });
  assert.equal(result.deal.yearsEstablished, 30);
  assert.equal(result.group, 'auto');
});

test('HTML from a listing site reads as the text a person sees', () => {
  for (const description of [
    `${strong} The company hasn&rsquo;t been sued.`,
    `${strong} The company hasn&#8217;t been sued in 25 years.`,
    `${strong} There are no&#160;lawsuits pending.`,
    `${strong}<table><tr><td>Pending Litigation</td><td>None</td></tr></table>`,
    `${strong}<dl><dt>Lawsuits</dt><dd>None</dd></dl>`,
  ]) {
    assert.equal(imported({ Description: description }).group, 'auto', description);
  }
  const table = '<table><tr><th>Year</th><th>Revenue</th><th>SDE</th></tr>'
    + '<tr><td>2022</td><td>$2.6M</td><td>$700K</td></tr><tr><td>2024</td><td>$2.0M</td><td>$520K</td></tr></table>';
  assert.equal(imported({ Description: `${strong}${table}` }).group, 'review');
  const across = '<table><tr><th>Metric</th><th>2022</th><th>2024</th></tr>'
    + '<tr><td>Revenue</td><td>$2.6M</td><td>$2.0M</td></tr></table>';
  assert.equal(imported({ Description: `${strong}${across}` }).group, 'review');
});

test('a hard-wrapped line is one sentence, and a new line in capitals is another', () => {
  assert.equal(imported({ Description: `${strong}\nRevenue has\ndeclined 20% since 2022.` }).group, 'below-review');
  assert.equal(imported({ Description: `${strong}\nRevenue was $2.8M in 2022 and\n$2.3M in 2024.` }).group, 'review');
  assert.equal(imported({ Description: `${strong}\nNo\nlawsuits.` }).group, 'auto');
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

// Fourth scoring review, 2026-12-16.
test('the fourth review cases import as the owner wants', () => {
  assert.equal(imported({ Description: `${strong}\nPending Litigation\tNone` }).group, 'auto');
  assert.equal(imported({ Description: `${strong} Pending Lawsuits\nNone` }).group, 'auto');
  assert.equal(imported({ Description: `${strong}\n- One open lawsuit\n- No liens or judgments` }).group, 'below-review');
  assert.equal(imported({ Description: `${strong}\nAsking Price: $1,600,000\n2023 Revenue: $2,500,000\n2024 Revenue: $2,100,000` }).group, 'review');
  for (const years of ['3 years under current owner; established 1998', '2 (current owner), founded 1990']) {
    assert.equal(imported({ 'Years Established': years }).group, 'auto', years);
  }
  for (const text of [
    'Serves every franchise location of a regional gym chain.',
    'Holds an exclusive franchise agreement with the City of Glendale for commercial waste collection.',
  ]) {
    assert.equal(imported({ Description: `${strong} ${text}` }).group, 'review', text);
  }
  assert.equal(imported({ Description: `${strong} Independently owned and operated; competes with national franchises.` }).group, 'auto');
  for (const country of ['Brazil', 'México']) assert.equal(imported({ Country: country }).group, 'near-miss', country);
});

test('a very large cell imports quickly', () => {
  const started = performance.now();
  imported({ Description: `${strong} ${'<table><tr><td>x</td>'.repeat(10_000)}` });
  imported({ Description: `${strong} ${'Serves commercial accounts under contract. '.repeat(5_000)}` });
  assert.ok(performance.now() - started < 2_000, `${Math.round(performance.now() - started)} ms`);
});

// Fifth scoring review, 2026-12-16.
test('the fifth review cases import as the owner wants', () => {
  const ttm = '<table><tr><th>Year</th><th>Revenue</th></tr><tr><td>2022</td><td>$2.6M</td></tr>'
    + '<tr><td>2023</td><td>$2.4M</td></tr><tr><td>2024 (TTM)</td><td>$2.1M</td></tr></table>';
  assert.equal(imported({ Description: `${strong} ${ttm}` }).group, 'review');
  assert.equal(imported({ Description: `${strong} Pending Litigation\tNone` }).group, 'auto');
  assert.equal(imported({ Description: `${strong} The company has never been\tparty to any lawsuit.` }).group, 'auto');
});
