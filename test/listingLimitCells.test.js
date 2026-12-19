// A limit cell that says more than one number must never reach the automatic group on the first
// number alone. Every case takes the path a sheet row takes: CSV cell -> deal -> score -> group.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';

const { dedupeDeals, parseSheetCsvDeals } = await import('../server/services/dealHunter.js');
const { evaluateDealCriteria } = await import('../server/services/dealCriteriaProfile.js');
const { dealScoreFingerprint, scoreOpportunity } = await import('../server/services/dealHunterScoring.js');

const strong = 'Recurring maintenance contracts and service agreements with commercial customers. '
  + 'Field technicians, trained staff and a general manager in place.';
const quote = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;

function read(overrides = {}) {
  const row = {
    Name: 'Established Service Company', Industry: 'HVAC', Description: strong, City: 'San Diego',
    County: 'San Diego', State: 'CA', Country: 'USA', 'Annual Profit': '$520,000', 'Annual Revenue': '$2,100,000',
    'Asking Price': '$1,600,000', 'Profit Multiple': '', 'Years Established': '21', '5+ Years In Business': '',
    'Broker Name': 'Pat Example', 'Broker Email': 'pat@example.invalid',
    'Listing URL': 'https://listings.example.invalid/1', ...overrides,
  };
  return parseSheetCsvDeals(`${Object.keys(row).map(quote).join(',')}\n${Object.values(row).map(quote).join(',')}`).deals[0];
}

function judge(deal) {
  const scored = scoreOpportunity(deal);
  const result = evaluateDealCriteria({ ...deal, fitScore: scored.fitScore, gates: scored.gates });
  return { ...result, score: scored.fitScore, notes: result.mustHaves.map((entry) => entry.note).filter(Boolean) };
}

const imported = (overrides) => judge(read(overrides));

test('a limit cell with two amounts goes to the owner and names the cell', () => {
  const cases = [
    ['Asking Price', '$1.5M - $2.5M', 'Asking price lists two amounts'],
    ['Asking Price', '$1,800,000 plus $900,000 real estate', 'Asking price lists two amounts'],
    ['Asking Price', '(Was $1,200,000) $2,500,000', 'Asking price lists two amounts'],
    ['Asking Price', '$1.2M / $1.6M / $2.4M', 'Asking price lists several amounts'],
    ['Annual Revenue', '$1.2M-$6M', 'Annual revenue lists two amounts'],
    ['Annual Profit', '$520,000 SDE / $180,000 EBITDA', 'Annual profit lists two amounts'],
    ['Profit Multiple', '3x to 5x', 'Profit multiple lists two numbers'],
    ['Profit Multiple', '3-5x', 'Profit multiple lists two numbers'],
  ];
  for (const [header, text, note] of cases) {
    const result = imported({ [header]: text });
    assert.equal(result.group, 'review', text);
    assert.deepEqual(result.notes, [note], text);
  }
});

test('a limit cell whose one number is a bound or not the number read goes to the owner', () => {
  for (const [header, text, note] of [
    ['Asking Price', 'Over $1.9M', 'Asking price is not one clear amount'],
    ['Asking Price', 'Starting at $1,900,000', 'Asking price is not one clear amount'],
    ['Asking Price', '$1.9M+', 'Asking price is not one clear amount'],
    ['Annual Revenue', 'Up to $4M', 'Annual revenue is not one clear amount'],
    ['Profit Multiple', 'From 3x', 'Profit multiple is not one clear number'],
    ['Years Established', 'Under 10 years', 'Years in business is not one clear number'],
    ['Years Established', '5 years or less', 'Years in business is not one clear number'],
    ['Years Established', 'Up to 5', 'Years in business is not one clear number'],
    ['Years Established', 'Owner 20 years, business 3 years', 'Years in business is not one clear number'],
  ]) {
    const result = imported({ [header]: text });
    assert.equal(result.group, 'review', text);
    assert.deepEqual(result.notes, [note], text);
  }
  const contradicted = imported({ '5+ Years In Business': 'No' });
  assert.equal(contradicted.group, 'review');
  assert.deepEqual(contradicted.notes, ['Years in business and the 5+ years answer disagree']);
});

test('a misread number is never judged: the amount the cell states is, or none', () => {
  const ids = { 'Annual Revenue': 'revenue', 'Annual Profit': 'profit', 'Asking Price': 'price' };
  // One amount beside a year, a period or a count: scored with that amount.
  for (const [header, amount, value] of [['Annual Revenue', '$2.1M', 2_100_000], ['Annual Profit', '$520K', 520_000], ['Asking Price', '$1.6M', 1_600_000]]) {
    const clean = imported({ [header]: amount });
    for (const text of [`2024: ${amount}`, `FY2024 ${amount}`, `FY24 ${amount}`, `T12 ${amount}`, `TTM 6/2025: ${amount}`, `12 months: ${amount}`,
      `2 locations, ${amount}`, `3yr avg ${amount}`]) {
      const result = imported({ [header]: text });
      const entry = result.mustHaves.find((item) => item.id === ids[header]);
      assert.deepEqual([result.group, result.score, entry.outcome, entry.observed, result.notes.length],
        ['review', clean.score, 'pass', value, 1], `${header}: ${text}`);
    }
  }
  // No single amount: the limit is unknown, for the score too.
  for (const [header, text, note] of [
    ['Asking Price', '$1.5-2.5M', 'Asking price lists two amounts'],
    ['Asking Price', '1.600.000', 'Asking price is not one clear amount'],
    ['Asking Price', '6 figures', 'Asking price is not one clear amount'],
    ['Asking Price', '1.6', 'Asking price is not one clear amount'],
    ['Asking Price', '$2.4M reduced to $1.9M', 'Asking price lists two amounts'],
    ['Annual Revenue', '$2.1-2.5M', 'Annual revenue lists two amounts'],
    ['Annual Revenue', '$900K (2023), $2.1M (2024)', 'Annual revenue lists two amounts'],
    ['Annual Revenue', '$175,000/month', 'Annual revenue is not one clear amount'],
    ['Annual Profit', '$0.5-0.6M', 'Annual profit lists two amounts'],
    ['Annual Profit', 'EBITDA $250K; SDE $520K', 'Annual profit lists two amounts'],
    ['Annual Profit', '$43K monthly', 'Annual profit is not one clear amount'],
  ]) {
    const result = imported({ [header]: text });
    const entry = result.mustHaves.find((item) => item.id === ids[header]);
    assert.deepEqual([result.group, entry.outcome, entry.observed, result.notes], ['review', 'unknown', null, [note]], text);
  }
  assert.equal(read({ 'Asking Price': '$1.5-2.5M' }).askingPrice, 1.5, 'the stored number does not change');
  assert.equal(read({ 'Annual Revenue': '2024: $2.1M' }).annualRevenue, 2024);
});

test('an amount the cell does state is judged as before', () => {
  for (const [header, text, failed] of [
    ['Asking Price', '$2.4M', ['price']], ['Asking Price', '$6,500,000 + $100K inventory', ['price']],
    ['Annual Revenue', '$900K', ['revenue']], ['Annual Revenue', '2024: $900K', ['revenue']],
    ['Annual Profit', '$340K', ['profit']], ['Annual Profit', '-$520,000', ['profit']], ['Annual Profit', '520', ['profit']],
  ]) {
    assert.ok(imported({ [header]: text }).failed.includes(failed[0]), `${header}: ${text}`);
    assert.equal(imported({ [header]: text }).group, 'below-review', `${header}: ${text}`);
  }
  // "Not disclosed" is still missing information to ask for, whatever another cell says.
  assert.equal(imported({ 'Annual Revenue': '' }).group, 'needs-info');
  assert.equal(imported({ 'Asking Price': '', 'Annual Revenue': '$175,000/month' }).group, 'needs-info');
});

test('under five years is a fail, not a question', () => {
  for (const text of ['<5', 'Under 5', 'Less than 5 years', 'fewer than 5 yrs', '< 3 years', '4 years or less', 'Almost 5 years',
    'Less than 12 months']) {
    const result = imported({ 'Years Established': text });
    assert.deepEqual(result.failed, ['age'], text);
    assert.notEqual(result.group, 'auto', text);
    assert.equal(result.mustHaves.find((entry) => entry.id === 'age').observed, null, text);
  }
});

test('one amount with an ordinary note stays automatic', () => {
  for (const [header, values] of Object.entries({
    'Asking Price': ['$1,500,000 (SBA eligible)', '$1.5M + inventory', '$1,950,000 + inventory', '$1.6M OBO', '1.6 million', '$1,900K',
      'USD 1,600,000', '1600000', '$1,600,000.00', '$1,600,000 ($1.6M)', '$1,600,000 (10% down)', '$1.6M, 12,000 sq ft shop',
      '$1.6M - 3 locations', '$1.6M as of 12/2025'],
    'Annual Profit': ['$520,000 (2023)', 'SDE: 520,000', '520K'],
    'Annual Revenue': ['$2,100,000 in 2024', '2.1MM'],
    'Profit Multiple': ['3.1x', '3.1', '3.1x (2024 SDE)'],
    'Years Established': ['Est. 1998 (27 years)', '30 (current owner since 2023)', '25+ years', 'Over 30 years', 'Founded 01/15/1999',
      '3 years under current owner; established 1998', '5', '5+'],
  })) {
    for (const text of values) {
      const result = imported({ [header]: text });
      assert.deepEqual([result.group, result.notes], ['auto', []], `${header}: ${text}`);
    }
  }
});

test('the price limit is $2,000,000 exactly', () => {
  const at = (price) => imported({ 'Asking Price': price, 'Annual Profit': '$600,000' });
  assert.equal(at('$2,000,000').failed.length, 0);
  assert.deepEqual(at('$2,000,001').failed, ['price']);
});

test('the stored number is the one the source record has always had', () => {
  assert.equal(read({ 'Asking Price': '$1.5M - $2.5M' }).askingPrice, 1_500_000);
  assert.equal(read({ 'Annual Revenue': '$1.2M-$6M' }).annualRevenue, 1_200_000);
  assert.equal(read({ 'Years Established': '<5' }).yearsEstablished, 5);
});

test('a changed limit cell re-scores the deal even when its first number did not change', () => {
  assert.notEqual(dealScoreFingerprint(read({ 'Asking Price': '$1.5M' })),
    dealScoreFingerprint(read({ 'Asking Price': '$1.5M - $2.5M' })));
  assert.notEqual(dealScoreFingerprint(read({ 'Annual Revenue': '2024: $2.1M' })),
    dealScoreFingerprint(read({ 'Annual Revenue': '2024: $2.4M' })));
});

// The same listing on two sites, joined by its broker, title, place and money.
function merged(first, second) {
  const deals = dedupeDeals([read(first), read({ 'Listing URL': 'https://other.example.invalid/9', ...second })]
    .map((deal, index) => ({ ...deal, sourceId: `sheet-${index}`, id: `sheet-${index}:${deal.id}` })));
  assert.equal(deals.length, 1, 'the two records describe one listing');
  return judge(deals[0]);
}

test('sources that disagree on a limit go to the owner when one of them is outside it', () => {
  const cases = [
    [{ 'Asking Price': '$1,980,000', 'Annual Profit': '$600,000' }, { 'Asking Price': '$2,050,000', 'Annual Profit': '$600,000' }, 'Sources disagree on asking price'],
    [{ 'Annual Profit': '$351,000', 'Asking Price': '$1,000,000' }, { 'Annual Profit': '$345,000', 'Asking Price': '$1,000,000' }, 'Sources disagree on annual profit'],
    [{ 'Annual Revenue': '$1,010,000' }, { 'Annual Revenue': '$990,000' }, 'Sources disagree on annual revenue'],
    [{ 'Profit Multiple': '3.9' }, { 'Profit Multiple': '4.1' }, 'Sources disagree on profit multiple'],
    [{ 'Years Established': '21' }, { 'Years Established': 'Under 5' }, 'Sources disagree on years in business'],
    [{ 'Years Established': '21' }, { 'Years Established': '', '5+ Years In Business': 'No' }, 'Sources disagree on years in business'],
    [{ 'Asking Price': '$1.6M' }, { 'Asking Price': '$1.6M - $2.5M' }, 'Asking price lists two amounts'],
  ];
  for (const [first, second, note] of cases) {
    for (const result of [merged(first, second), merged(second, first)]) {
      assert.notEqual(result.group, 'auto', note);
      assert.ok(result.notes.includes(note), `${note}: got ${result.notes}`);
    }
  }
  // A number filled in from the other source keeps what its cell stated.
  const filled = merged({ 'Annual Revenue': '' }, { 'Annual Revenue': '2024: $2.1M' });
  assert.deepEqual([filled.group, filled.notes], ['review', ['Annual revenue is not one clear amount']]);
  // A multiple is price over profit, so two in-limit prices can still disagree on it.
  const implied = merged({ 'Asking Price': '$1,900,000', 'Annual Profit': '$480,000' }, { 'Asking Price': '$1,980,000', 'Annual Profit': '$480,000' });
  assert.notEqual(implied.group, 'auto');
  assert.ok(implied.notes.includes('Sources disagree on profit multiple'));
});

test('sources that agree, or differ inside the limits, stay automatic', () => {
  assert.equal(merged({}, {}).group, 'auto');
  assert.equal(merged({}, { 'Asking Price': '$1,590,000', 'Years Established': '22' }).group, 'auto');
  assert.equal(merged({ 'Years Established': '' }, { 'Years Established': '21' }).group, 'auto');
});
