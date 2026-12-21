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
const lastYear = new Date().getFullYear() - 1;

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

test('a limit cell with a word that may change its meaning goes to the owner', () => {
  for (const [header, note, values] of [
    ['Asking Price', 'Asking price is not one clear amount', ['$1.6M (50% stake)', '$1,600,000 for 60% ownership', 'Minimum bid $1,500,000',
      'Bids start $1,600,000', '$1.6M starting bid', 'CAD 1,600,000', 'C$1,600,000', '€1,600,000', '1.6M GBP', '$1.6M per location',
      '$1.6M -', '$1,600,000 Cash', '$1,600,000 (3.1x)', '$1,600,000 (reduced by 20%)', '$1,600,000 + FF&E']],
    ['Annual Profit', 'Annual profit is not one clear amount', ['($520,000)', 'SDE ($520,000)', '$520,000 loss', '$520,000 gross profit',
      '$520,000 projected', '$520K pro forma', '$520K adjusted / 310 actual', '$520,000 (2099)', '$520,000 in revenue',
      '$520,000 unverified', '$520,000 (not verified)', '$520,000 before add-backs', `FY ${lastYear} -$520,000`, `FY ${lastYear} ($520,000)`]],
    ['Annual Revenue', 'Annual revenue is not one clear amount', ['$2.1M projected', '$2.1M (run rate)', '$2.1M SDE',
      '$2.1M up 10%', '$2.1M (up 10%)', '$2.1M pre-tax']],
    ['Profit Multiple', 'Profit multiple is not one clear number', ['3x negotiable to more', '3.1x forward', '3.1x+']],
    ['Years Established', 'Years in business is not one clear number', ['60 days', '10 weeks', '25 years combined experience',
      'Owner has 20 years experience', '6 months (seller 20 years in trade)', 'Acquired 1999, formed 2023', '1998 (reopened 2023)',
      '2023 (founder since 1998)', '20 employees', '5 (months)', '5-',
      'Est 1998, purchased 2015', 'Nearly 6 years', '>5', '21 years 30 months', 'Operating at a loss 21 years']],
  ]) {
    for (const text of values) {
      const result = imported({ [header]: text });
      assert.deepEqual([result.group, result.notes], ['review', [note]], `${header}: ${text}`);
    }
  }
});

test('a loss, or a number from long ago, goes to the owner', () => {
  for (const text of ['–$520,000', '−$520,000', '-$520,000']) {
    const result = imported({ 'Annual Profit': text });
    assert.ok(result.failed.includes('profit'), `${text}: a leading minus is a loss`);
  }
  for (const [header, note, values] of [
    ['Annual Profit', 'Annual profit is not one clear amount', ['$520,000–', 'SDE –$520,000', 'SDE −$520,000', `$520,000 (${lastYear - 3})`, '$520,000 (2016)',
      `$520,000 ${lastYear - 3}-${lastYear}`, "$520,000 FY'16", '$520,000 FY19', '$520,000 (12/31/19)', '$520,000 (TTM 6/2019)', '$520,000 FY99']],
    ['Annual Revenue', 'Annual revenue is not one clear amount', ['$2,100,000 in 2017', `FY ${lastYear - 3} - $2,100,000`]],
    ['Asking Price', 'Asking price is not one clear amount', ['$1,600,000 in 2019', '$1,600,000 as of 2021']],
  ]) {
    for (const text of values) {
      const result = imported({ [header]: text });
      assert.deepEqual([result.group, result.notes], ['review', [note]], `${header}: ${text}`);
    }
  }
});

test('a Franchise cell that is not a plain yes or no is the owner\'s to decide', () => {
  for (const text of ['Servpro', 'Existing', 'Resale', 'Licensed brand', 'X', 'Unknown', 'Not disclosed', 'None disclosed', 'TBD', '?', 'Independently owned and operated',
    'Independent Servpro', 'Not applicable - Servpro', 'Former franchise']) {
    const result = imported({ Franchise: text });
    assert.deepEqual([result.group, result.notes], ['review', [`The Franchise column says "${text}"`]], text);
  }
  for (const text of ['', 'No', 'no', 'N', 'FALSE', '0', 'No - independent', 'N/A', 'None', '-', 'Not a franchise', 'Non-franchise', 'No franchise',
    'Independent', 'independent', 'Independent business', 'Independently owned', 'Not applicable', 'Not Applicable.', 'Non-franchise business', 'Non franchise',
    'Non franchise business', 'Non-franchised', 'Not a franchised business', 'Independent (not a franchise)', 'Independent / Non-Franchise']) {
    assert.deepEqual([imported({ Franchise: text }).group, imported({ Franchise: text }).notes], ['auto', []], text);
  }
  for (const text of ['Franchise', 'Independent franchise', 'Independent franchisee']) assert.equal(imported({ Franchise: text }).group, 'review', text);
  // Only the cell is an answer: "No" beside a description that names a franchise is still asked.
  assert.equal(imported({ Franchise: 'No', Description: `${strong} Franchise consulting available.` }).group, 'review');
  for (const text of ['Yes', 'Y', '1', 'Yes - resale']) assert.ok(imported({ Franchise: text }).score <= 34, text);
  // The dropped copy's cell counts too.
  assert.deepEqual(merged({ Franchise: 'No' }, dropped({ Franchise: 'Servpro' })).notes, ['The Franchise column says "Servpro"']);
});

test('a "5+ years" answer that gives fewer years is a "no"', () => {
  for (const answer of ['<5', 'Under 5', 'Less than 5 years', '2 years', '3', '4 yrs', '18 months', `Opened ${lastYear}`, String(lastYear)]) {
    const result = imported({ '5+ Years In Business': answer });
    assert.deepEqual([result.group, result.notes], ['review', ['Years in business and the 5+ years answer disagree']], answer);
    assert.deepEqual(imported({ '5+ Years In Business': answer, 'Years Established': '' }).failed, ['age'], answer);
  }
  for (const answer of ['1', 'Yes', 'Yes (3 locations)', '5+', '21 years', 'Over 5', 'Since 2004', '2 locations', 'X', 'Unknown']) {
    assert.equal(imported({ '5+ Years In Business': answer }).group, 'auto', answer);
  }
});

test('a yes to five years counts with what stands beside it, when no age is given', () => {
  const answered = (answer) => imported({ '5+ Years In Business': answer, 'Years Established': '' });
  const strength = (answer) => scoreOpportunity(read({ '5+ Years In Business': answer, 'Years Established': '' })).strengths
    .includes('Source marks this as 5+ years in business.');
  for (const answer of ['Yes', 'y', 'TRUE', '1', 'Yes - 21 years', 'Yes (2004)', 'Yes, since 2004', 'Yes (3 locations)', '5+', '5+ years',
    'Yes!', 'Yes.', 'YES - est. 1998', 'Yes, over 20 years', 'Yes (family owned since 1975)', '5+ (2004)']) {
    assert.deepEqual([answered(answer).group, strength(answer)], ['auto', true], answer);
  }
  // "Yes" beside fewer years, and anything that is not an answer, is still asked for.
  for (const answer of ['Yes - 3 years', `Yes (${lastYear})`, 'Yes, under 5', 'Unknown', 'N/A', '1 location', '', 'Yes, three years', 'Yes, almost',
    'Yes in 2050', 'Yes/No', 'Yes?', 'Y/N', '5+: No', '5+ (3 yrs)', '5+ No (2 years)', '5+ employees', 'Yes, started 3 years ago']) {
    assert.deepEqual([answered(answer).group, strength(answer)], ['needs-info', false], answer);
  }
  assert.deepEqual(answered('No').failed, ['age']);
});

test('a paragraph in a limit cell goes to the owner, whatever follows its first words', () => {
  const result = imported({ 'Asking Price': `$1,600,000${' (asking price)'.repeat(40)} for a 50% stake` });
  assert.deepEqual([result.group, result.notes], ['review', ['Asking price is not one clear amount']]);
});

test('a "no" to five years stays a "no" with a reason behind it', () => {
  for (const answer of ['No (3 yrs)', 'No - 3 years', 'No, opened 2023', 'Not yet']) {
    const result = imported({ '5+ Years In Business': answer });
    assert.deepEqual([result.group, result.notes], ['review', ['Years in business and the 5+ years answer disagree']], answer);
    assert.deepEqual(imported({ '5+ Years In Business': answer, 'Years Established': '' }).failed, ['age'], answer);
  }
  for (const answer of ['N/A', 'No info', 'Not sure']) {
    assert.equal(imported({ '5+ Years In Business': answer }).group, 'auto', answer);
    assert.equal(imported({ '5+ Years In Business': answer, 'Years Established': '' }).group, 'needs-info', answer);
  }
});

test('a count of locations is not the age of the business', () => {
  assert.equal(imported({ 'Years Established': '3 locations, 24 years' }).group, 'auto');
  assert.deepEqual(imported({ 'Years Established': '3 locations, 4 years' }).failed, ['age']);
  assert.equal(imported({ 'Years Established': '3 locations, 1998' }).group, 'auto');
  assert.equal(imported({ 'Years Established': '3rd generation, 1960' }).group, 'review');
});

test('a misread number is never judged: the amount the cell states is, or none', () => {
  const ids = { 'Annual Revenue': 'revenue', 'Annual Profit': 'profit', 'Asking Price': 'price' };
  // One amount beside a year, a period or a count: scored with that amount.
  for (const [header, amount, value] of [['Annual Revenue', '$2.1M', 2_100_000], ['Annual Profit', '$520K', 520_000], ['Asking Price', '$1.6M', 1_600_000]]) {
    const clean = imported({ [header]: amount });
    for (const text of [`2024: ${amount}`, `FY 2024 - ${amount}`, `FY2024: ${amount}`, `FY24 ${amount}`, `T12 ${amount}`, `TTM 6/2025: ${amount}`, `12 months: ${amount}`,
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

test('a small number is the age only in a plain cell', () => {
  const clean = imported();
  const recent = new Date().getFullYear() - 3;
  for (const text of ['Over 2 decades', '2 decades', '3 generations', '4th generation, 60 years', '2 yrs under current owner, est 1985',
    '2 yrs under current owner', '4 years w/ current owner; 30 years total', 'Apr-04', '4+ years', 'Over 4 years', '24 employees, 3 years',
    '4-6 years', `Reopened ${recent}`]) {
    const result = imported({ 'Years Established': text });
    const age = result.mustHaves.find((entry) => entry.id === 'age');
    assert.deepEqual([result.group, age.outcome, age.observed, result.notes], ['review', 'unknown', null,
      ['Years in business is not one clear number']], text);
    assert.ok(result.score >= clean.score - 6, `${text}: no cap, got ${result.score}`);
  }
  for (const text of ['4', '4 years', '4.5 yrs', `Est. ${recent}`, `Founded in ${recent} (3 years)`, `March ${recent}`, `3/1/${recent}`,
    '18 months', '1 year 6 months', '2-3 years', 'Under 5 years', '3 years in business', `Opened ${recent}; acquired by current owner ${recent + 1}`]) {
    const result = imported({ 'Years Established': text });
    assert.deepEqual([result.group, result.failed, result.notes], ['below-review', ['age'], []], text);
  }
  // A plain answer to "5+ years?" still counts beside a cell that cannot be read.
  assert.equal(imported({ 'Years Established': '3 generations', '5+ Years In Business': 'Yes' }).mustHaves.find((entry) => entry.id === 'age').outcome, 'pass');
  // A copy that takes the cell over takes its question too.
  assert.equal(merged({ 'Years Established': '' }, dropped({ 'Years Established': '3 generations' })).group, 'review');
});

test('one amount with an ordinary note stays automatic', () => {
  for (const [header, values] of Object.entries({
    'Asking Price': ['$1,500,000 (SBA eligible)', '$1.5M + inventory', '$1,950,000 + inventory', '$1.6M OBO', '1.6 million', '$1,900K',
      'USD 1,600,000', '1600000', '$1,600,000.00', '$1,600,000 ($1.6M)', '$1,600,000 (10% down)',
      '$1.6M - 3 locations', `$1.6M as of 12/${lastYear}`, 'Asking: US$1,600,000', '$1,600,000 (3.1x SDE)', '$1.6M, SBA pre-qualified, firm',
      '$1,600,000 (seller financing for 10%)', '$1.6M or best offer', '$1.6M (inventory not included)',
      '$1,600,000 Reduced', '$1,600,000 (price reduced)', '$1,600,000 (SBA)', '$1,600,000 SBA financing available', '$1,600,000 (incl. FF&E)',
      '$1,600,000 Includes FF&E', '$1,600,000 + inv.', '$1,600,000 plus inv', '$1,600,000 w/ seller financing', '$1,600,000 neg.'],
    'Annual Profit': [`$520,000 (${lastYear - 2})`, 'SDE: 520,000', '520K', '$520k/yr', '$520,000 adj. EBITDA', '$520,000 + owner perks',
      '$520,000 (25% margin)', 'Approx. $520,000', '~$520,000', `$520,000 (TTM 6/${lastYear})`, 'Cash Flow $520,000', '$520,000 SDE (last 12 months)',
      '$520,000 average', '$520,000 avg', '$520,000 (verified)', `$520,000 (${lastYear} tax return)`, `$520,000 per ${lastYear} tax returns`,
      '$520,000 normalized', '$520,000 recast', '$520,000 with add-backs', '$520,000 incl. addbacks', '$520,000 p.a.', '$520,000 pre-tax'],
    'Annual Revenue': [`$2,100,000 in ${lastYear}`, '2.1MM', '$2,100,000 gross', `$2.1M FY'${String(lastYear).slice(2)}`, '$2.1M LTM', '$2.1M annual sales', '$2.1M turnover',
      '$2,100,000 average', '$2,100,000 verified', '$2,100,000 (tax returns)'],
    'Profit Multiple': ['3.1x', '3.1', '3.1x (2024 SDE)', '3.1 times earnings', '3.1x EBITDA'],
    'Years Established': ['Est. 1998 (27 years)', '30 (current owner since 2023)', '25+ years', 'Over 30 years', 'Founded 01/15/1999',
      '3 years under current owner; established 1998', '5', '5+', '24 yrs, same owner', '20 plus', 'March 2001', "est. 1960's", '1990s',
      'Family owned and operated since 1978', '1985; acquired by current owner 2022', '25 years (3 locations)', 'In business 24 years',
      '2001-03-15', 'January 15, 1999', '1998 - present', 'Formed 2004', 'Operating since 2004', 'Nearly 30 years', 'Almost 30 years',
      '>20', '> 20 years', 'Circa 1990', 'c. 1990', '21 years 3 months', '21 years and 6 months'],
  })) {
    for (const text of values) {
      const result = imported({ [header]: text });
      assert.deepEqual([result.group, result.notes], ['auto', []], `${header}: ${text}`);
    }
  }
});

test('an asterisk points to a footnote, so the owner decides', () => {
  for (const [header, text] of [['Asking Price', '$1,600,000*'], ['Asking Price', '1600000 *'], ['Annual Profit', '$520,000*'],
    ['Annual Revenue', '*$2.1M'], ['Profit Multiple', '3.1x*'], ['Years Established', '21*'], ['Years Established', '4*']]) {
    const result = imported({ [header]: text });
    assert.deepEqual([result.group, result.notes.length], ['review', 1], `${header}: ${text}`);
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
  const filled = merged({ 'Annual Revenue': '' }, dropped({ 'Annual Revenue': '2024: $2.1M' }));
  assert.deepEqual([filled.group, filled.notes], ['review', ['Annual revenue is not one clear amount']]);
  // A multiple is price over profit, so two in-limit prices can still disagree on it.
  const implied = merged({ 'Asking Price': '$1,900,000', 'Annual Profit': '$480,000' }, { 'Asking Price': '$1,980,000', 'Annual Profit': '$480,000' });
  assert.notEqual(implied.group, 'auto');
  assert.ok(implied.notes.includes('Sources disagree on profit multiple'));
});

const orders = (list) => (list.length < 2 ? [list]
  : list.flatMap((item, at) => orders(list.toSpliced(at, 1)).map((rest) => [item, ...rest])));

/** One listing that several sources carry, judged for every order its copies can arrive in. */
function copies(...rows) {
  return orders(rows).map((list) => {
    const deals = dedupeDeals(list.map((row, index) => ({ ...read(row), sourceId: `sheet-${index}`, id: `sheet-${index}:1` })));
    assert.equal(deals.length, 1, `the records describe one listing: ${JSON.stringify(list)}`);
    return judge(deals[0]);
  });
}

test('sources that disagree on a limit never hide a listing, whichever copy is kept', () => {
  const cases = [
    ['price', [{ 'Asking Price': '$2,100,000', 'Annual Profit': '$600,000' }, { 'Asking Price': '$1,900,000', 'Annual Profit': '$600,000' }]],
    ['revenue', [{ 'Annual Revenue': '$980,000' }, { 'Annual Revenue': '$1,020,000' }]],
    ['profit', [{ 'Annual Profit': '$340,000', 'Asking Price': '$1,200,000' }, { 'Annual Profit': '$360,000', 'Asking Price': '$1,200,000' }]],
    ['profit', [{ 'Annual Profit': '$0' }, {}]],
    ['age', [{ 'Years Established': '4' }, { 'Years Established': '2004' }]],
    ['age', [{ 'Years Established': '4' }, { 'Years Established': '', '5+ Years In Business': 'Yes' }]],
    ['age', [{ 'Years Established': '4', '5+ Years In Business': 'No' }, { 'Years Established': '', '5+ Years In Business': 'Yes' }]],
    ['age', [{ 'Years Established': '4' }, { 'Years Established': '3 generations' }]],
    ['age', [{ 'Years Established': '3 generations', '5+ Years In Business': 'No' }, { 'Years Established': '21' }]],
    ['multiple', [{ 'Profit Multiple': '4.2' }, { 'Profit Multiple': '3.1' }]],
    ['multiple', [{ 'Asking Price': '$1,900,000', 'Annual Profit': '$450,000' }, { 'Asking Price': '$1,700,000', 'Annual Profit': '$450,000' }]],
    ['multiple', [{ 'Profit Multiple': '4.5', 'Asking Price': '' }, { 'Profit Multiple': '' }]],
    ['price', [{ 'Asking Price': '$2,100,000', 'Annual Profit': '$600,000' }, { 'Asking Price': '$1.5M - $2.5M', 'Annual Profit': '$600,000' }]],
    // The profit that passes makes the multiple fail, and the other copy's multiple passes.
    ['multiple', [{ 'Asking Price': '$1,900,000', 'Annual Profit': '$1,300,000' }, { 'Asking Price': '$1,900,000', 'Annual Profit': '$450,000' }]],
  ];
  for (const [id, rows] of cases) {
    for (const list of [rows, [...rows, rows[0]], [...rows, rows[1]]]) {
      const results = copies(...list);
      for (const result of results) {
        const at = `${id} ${JSON.stringify(list)}: ${JSON.stringify([result.score, result.failed, result.notes])}`;
        assert.deepEqual([result.group, result.failed], ['review', []], at);
        assert.ok(result.mustHaves.find((entry) => entry.id === id).note, at);
      }
    }
  }
});

test('a limit that every source fails stays failed', () => {
  for (const [id, ...rows] of [
    ['price', { 'Asking Price': '$2,100,000', 'Annual Profit': '$600,000' }, { 'Asking Price': '$2,200,000', 'Annual Profit': '$600,000' }],
    ['price', { 'Asking Price': '$2,100,000', 'Annual Profit': '$600,000' }, { 'Asking Price': 'Call', 'Annual Profit': '$600,000' }],
    ['revenue', { 'Annual Revenue': '$980,000' }, { 'Annual Revenue': '$970,000' }, { 'Annual Revenue': '' }],
    ['profit', { 'Annual Profit': '$340,000', 'Asking Price': '$1,200,000' }, { 'Annual Profit': '$345,000', 'Asking Price': '$1,200,000' }],
    ['age', { 'Years Established': '4' }, { 'Years Established': 'Under 5' }, { 'Years Established': '', '5+ Years In Business': 'No' }],
    ['multiple', { 'Profit Multiple': '4.2' }, { 'Profit Multiple': '4.3' }],
  ]) {
    for (const result of copies(...rows)) {
      assert.deepEqual([result.group, result.failed.includes(id)], ['below-review', true], `${id} ${JSON.stringify(rows)}`);
    }
  }
});

// Fewer filled fields, so this copy is the one that is dropped.
const dropped = (overrides) => ({ 'Annual Revenue': '', 'Years Established': '', County: '', 'Broker Name': '', ...overrides });

test('what the dropped copy of a listing says still reaches the owner', () => {
  for (const [kept, other, note] of [
    [{ Franchise: 'No' }, { Franchise: 'Yes' }, 'Another copy says this is a franchise'],
    [{}, { Description: 'This is a franchise resale with royalties to the franchisor.' }, 'Another copy says this is a franchise'],
    [{}, { Industry: 'Restaurants' }, 'Another copy lists the industry as "Restaurants" · Another copy names restaurant'],
    [{}, { Industry: 'Manufacturing' }, 'Another copy lists the industry as "Manufacturing"'],
    [{}, { Industry: 'Property Investment' }, 'Another copy lists the industry as "Property Investment"'],
    [{}, { Description: 'A lawsuit is pending against the company.' }, 'Another copy says: lawsuit'],
    [{}, { Description: 'Revenue is down 30% this year.' }, 'Another copy says: revenue is down'],
  ]) {
    for (const [first, second] of [[kept, dropped(other)], [dropped(other), kept]]) {
      const result = merged(first, second);
      assert.deepEqual([result.group, result.notes.join(' · ')], ['review', note], note);
    }
  }
  // A third copy does not lose what the second one said.
  const copies = [read({ Franchise: 'No' }), read({ ...dropped({ Franchise: 'Yes' }), 'Listing URL': 'https://b.example.invalid/9' }),
    read({ ...dropped({}), 'Listing URL': 'https://c.example.invalid/8' })];
  const [deal, ...rest] = dedupeDeals(copies.map((copy, index) => ({ ...copy, sourceId: `sheet-${index}`, id: `sheet-${index}:${copy.id}` })));
  assert.equal(rest.length, 0);
  assert.equal(deal.sourceRecords.length, 3);
  assert.deepEqual(judge(deal).notes, ['Another copy says this is a franchise']);
});

test('a question about one copy never replaces a question about another', () => {
  const law = { Description: 'A lawsuit is pending against the company.' };
  const cell = (text) => `The Franchise column says "${text}"`;
  for (const [rows, notes] of [
    [[{ Franchise: 'Unknown' }, dropped({ ...law, Franchise: 'Unknown' })], [cell('Unknown'), 'Another copy says: lawsuit']],
    [[{}, dropped({ ...law, Franchise: 'TBD' })], [cell('TBD'), 'Another copy says: lawsuit']],
    [[{ Franchise: 'Unknown' }, dropped({ Franchise: 'Yes' })], [cell('Unknown'), 'Another copy says this is a franchise']],
    [[{ Franchise: 'Unknown' }, dropped({ Franchise: 'TBD' })], [cell('Unknown'), cell('TBD')]],
    [[{ Franchise: 'Unknown' }, { Franchise: 'Unknown' }], [cell('Unknown')]],
    [[{ Franchise: 'No' }, dropped({ ...law, Franchise: 'No' }), dropped({ Franchise: 'Yes' })], ['Another copy says: lawsuit', 'Another copy says this is a franchise']],
    [[{}, dropped(law), dropped({ ...law, Franchise: 'TBD' })], ['Another copy says: lawsuit', cell('TBD')]],
    [[{}, dropped({ Industry: 'Manufacturing' }), dropped({ Industry: 'Property Investment' })],
      ['Another copy lists the industry as "Manufacturing"', 'Another copy lists the industry as "Property Investment"']],
    [[{ 'Asking Price': '$1.6M plus $200K inventory' }, { 'Asking Price': '$1,600,000*' }], ['Asking price lists two amounts', 'Asking price is not one clear amount']],
  ]) {
    for (const result of copies(...rows)) {
      assert.equal(result.group, 'review', JSON.stringify(rows));
      assert.deepEqual(result.notes.flatMap((note) => note.split(' · ')).sort(), [...notes].sort(), JSON.stringify(rows));
    }
  }
});

test("a problem of the kept copy's own does not hide another that only the dropped copy has", () => {
  const says = (text) => ({ Description: `Commercial HVAC maintenance. ${text}` });
  for (const [kept, other, notes] of [
    ['Customer concentration is high.', 'A lawsuit is pending.', ['Another copy says: lawsuit']],
    ['A lawsuit is pending.', 'A lawsuit is pending. Revenue is down 30% this year.', ['Another copy says: revenue is down']],
    ['A lawsuit is pending.', 'Ask about the pending lawsuit.', []],
  ]) {
    const result = merged(says(kept), dropped(says(other)));
    assert.deepEqual(result.notes.filter((note) => note.startsWith('Another copy')), notes, other);
    assert.notEqual(result.group, 'auto', other);
  }
});

test('a dropped copy that says nothing against the listing changes nothing', () => {
  for (const other of [{}, { Franchise: 'No' }, { Industry: '' }, { Industry: 'Other' }, { Industry: 'Service Businesses' },
    { Industry: 'Building & Construction' }, { Industry: 'Plumbing' }, { Description: '' }, { Industry: 'Mechanical Contractors' },
    { Industry: 'Specialty Trade Contractors' }, { Industry: 'Property Services' }, { Industry: 'Facilities Services' }, { Industry: 'Skilled Trades' },
    { Industry: '', Description: 'Serves restaurants and retail stores.' }, { Description: 'No lawsuits. Not a franchise.' }]) {
    const result = merged({}, dropped(other));
    assert.deepEqual([result.group, result.notes], ['auto', []], JSON.stringify(other));
  }
});

test('a description taken from the other copy is scored', () => {
  const alone = imported();
  const result = merged({ Description: '' }, dropped({ Description: strong }));
  assert.deepEqual([result.group, result.score], ['auto', alone.score]);
  const sued = merged({ Description: '' }, dropped({ Description: `${strong} A lawsuit is pending against the company.` }));
  assert.equal(sued.group, 'below-review');
});

test('sources that agree, or differ inside the limits, stay automatic', () => {
  assert.equal(merged({}, {}).group, 'auto');
  assert.equal(merged({}, { 'Asking Price': '$1,590,000', 'Years Established': '22' }).group, 'auto');
  assert.equal(merged({ 'Years Established': '' }, { 'Years Established': '21' }).group, 'auto');
});
