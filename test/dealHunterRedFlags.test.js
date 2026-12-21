import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findRedFlags } from '../server/services/dealHunterRedFlags.js';
import { matchDealNarrative } from '../server/services/dealHunterSemanticMatcher.js';

// Broker wording, by what the owner should get: `blocking` keeps the deal out of high fit,
// `unclear` leaves the decision to the owner, `none` is not a problem.
const phrasings = {
  blocking: [
    'With no debt, revenue has declined 15%.',
    'The owner has not invested in marketing and sales have declined.',
    'Company has no website and revenue has been declining.',
    'No marketing is done, but revenue has declined.',
    'Revenue of $1.2M is down from $1.5M.',
    'Revenue of $1.2M declined from $1.5M.',
    'Revenue, which peaked in 2021, has declined.',
    'Revenue for the trailing twelve month period has declined.',
    'Revenue grew until 2022 but has declined since.',
    'Revenue down 20% year over year.',
    'Revenue is trending downward.',
    'Sales have softened.',
    'Declines in revenue since 2022.',
    'Decreased revenue in 2025.',
    'Reduction in revenue.',
    'Loss of revenue after a key client left.',
    'Sales were off 20% last year.',
    'Revenue and profit are lower than last year.',
    'Revenue dipped in 2024.',
    'Needs a turn around.',
    'Turn around opportunity.',
    'This is a turnaround.',
    'A turnaround business.',
    'Classic turnaround.',
    'Turnaround with upside.',
    'Distressed HVAC company.',
    'Filed for Chapter 11.',
    'In Chapter 11.',
    'Not profitable.',
    'Not currently profitable.',
    'The company is no longer profitable.',
    'Had a net loss in 2024.',
    'Currently in litigation.',
    'Litigation with a former partner.',
    'Former employee has sued the company.',
    'Legal dispute with landlord.',
    'A lawsuit was filed.',
    'Pending legal claim.',
    'Revenues have fallen.',
    'Revenue has not recovered and sales have fallen.',
    'Sales never recovered after COVID and revenue has declined.',
    'There is no recurring revenue and sales are down.',
    'Gross revenues have been steadily going down.',
    'Profits have been cut in half.',
    'Cash-flow has declined.',
    'Top line has declined.',
    'Seller is not facing any issues, however a lawsuit is pending.',
    'No employees; lawsuit pending.',
    'Owner does not live locally, a lawsuit is pending.',
    'No debt, lawsuit pending.',
    'No debt, declining revenue.',
    'The owner is not involved in the lawsuit.',
    'Revenue went from $3.1M in 2022 to $2.4M in 2023.',
    'Operating at a loss.',
    'Revenue, however, has declined.',
    'Revenue/profit declined.',
    'Declining revenue and profits.',
    'Lawsuit pending.',
    'The company is being sued.',
    'Subject to litigation.',
    'There is an active legal dispute.',
    'A distressed turnaround.',
    'The seller filed for bankruptcy.',
    'Currently unprofitable.',
    'Revenue has slowly declined since 2022.',
    'Sales and profits fell last year.',
    'Sales are down this year.',
    'A decline in annual revenue.',
    'Revenue grew while profits declined.',
    'Sales down 8% year over year.',
    'EBITDA margins have shrunk',
    // Second review (2026-12-16): a "no" or "not" elsewhere in the sentence denies nothing.
    'Revenue with no marketing has declined 15%.',
    'Revenue vs. last year is down 15%.',
    'Revenue at Acme Inc. has declined 20%.',
    'Pending lawsuit: Yes',
    'Relocatable: No Pending lawsuit: Yes',
    '2024 was a down year, with revenue off roughly $300,000.',
    'Revenue has come down from its 2021 peak after two large communities went out to bid.',
    'SDE dropped from $740K to $510K over two years as labor costs rose.',
  ],
  unclear: [
    'The business has declined since 2022.',
    'Reduced revenue.',
    'Sales contracted in 2024.',
    'Distressed.',
    'Underperforming business.',
    'Not worried about declining revenue.',
    'We handle legal disputes for clients.',
    'Helps clients under legal proceedings.',
    'Handles open legal matters.',
    'Revenue is strong, but the number of technicians has declined.',
    'Revenue growth has slowed.',
    'Plant turnarounds and shutdown work.',
    'Volume has declined.',
    'Revenue has not yet recovered from the decline.',
    // "Not" that governs something else leaves the problem for the owner.
    'The company has not settled a lawsuit brought by a former customer.',
    'Not just one lawsuit but several are open.',
    'Seller did not win a lawsuit against a supplier.',
    'The business has not recovered from declining sales during COVID.',
    // Other words brokers use for the same problems (second review, 2026-12-16).
    'The owner is currently defending a wage claim in court brought by two former plumbers.',
    'The company is a party to a civil suit with a former general contractor.',
    'An ex-partner has filed suit over ownership percentages.',
    'The company is defending two construction defect suits, both covered by insurance.',
    'The seller is being taken to court by a former employee over unpaid overtime.',
    'The seller has a dispute with a supplier that is headed to arbitration.',
    'There is an outstanding judgment against the company of about $85,000.',
    'The seller is in the middle of a court-supervised reorganization.',
    'The company is operating under a forbearance agreement.',
    'The owner is motivated because the company can no longer cover its loan payments.',
    'Seller needs a fast sale because of mounting tax debt and creditors calling.',
    'The business is behind on its payroll taxes.',
    'What it needs now is the right operator to get it back on track.',
    'A fixer-upper for an experienced operator.',
    'Gross sales came in at $2.1M in 2023 versus $2.6M the year before.',
    'Annual sales were $2.9M in 2021, $2.5M in 2022 and $2.1M in 2023.',
    '2022 Revenue: $2.5M\n2023 Revenue: $2.1M',
    'Revenues peaked at $3.4 million in 2021 and have since settled around $2.2 million.',
    'Year-to-date revenue is trailing the prior year by double digits.',
    'The company is running about 20% behind last year.',
    'Earnings are about half of what they were three years ago.',
    'Gross receipts have slid every year since the pandemic.',
    'Top line results have been soft for the last eight quarters.',
    'Profitability took a hit in 2023.',
    'Income suffered after the 2022 relocation.',
    'Sales volume has tapered off.',
    'Business is off from prior years.',
    'We have completed fewer jobs each year since 2021.',
    'Business has been slower the past two years.',
    'Revenue is not what it once was.',
    'The last two years have been tough.',
  ],
  none: [
    'Free of any lawsuits.',
    'No debt, lawsuits, or liens.',
    'Zero lawsuits.',
    'Free of litigation, no pending litigation.',
    'Sales tax is down.',
    'Income tax returns were falling behind',
    'Sales team members declined to sign non-competes',
    'Cost of sales decreased.',
    'Cost of sales has decreased while margins improved.',
    'Revenue concentration has decreased.',
    'Revenue seasonality has dropped.',
    'Sales staff turnover dropped.',
    'Demand is recession resistant; revenue did not fall even in 2020.',
    'Income from water damage when pipes fall',
    'Restores homes from fallen trees and sales rise',
    'Services distressed properties',
    'Revenue is up and expenses are falling.',
    'Revenue increased as debt declined.',
    'Billings errors have declined.',
    'No lawsuits or pending litigation.',
    'Leaders in litigation support.',
    'Known for fast turnaround times.',
    '24-hour turnaround on every job.',
    'Revenue has never declined.',
    'There was no decline in revenue.',
    'No revenue decline in ten years.',
    'Sales did not drop.',
    'Revenue grew while costs declined.',
    'Sales price with 10% down.',
    'Sales price with 10% down payment.',
    'Specialists in foreclosure cleanouts.',
    'Free of lawsuits.',
    'The company has never been sued.',
    'The company has not been subject to any pending lawsuits.',
    'This is not a turnaround.',
    'Contracted revenue of $1.2M under multi-year agreements.',
    '85% of revenue is contracted.',
    'Revenue grew from $1.2M in 2022 to $1.8M in 2024.',
    'Sales peak in summer and fall.',
    'Seller has declined several offers.',
    'Offers income tax services; declining health of owner.',
    'Reason for sale: declining health.',
    'Water loss restoration and fire damage repair.',
    'Highly profitable.',
    'Not only profitable but growing.',
    'No signs of decline in revenue.',
    'Revenue has shown no decline.',
    'Lower costs increase profits.',
    // Second review (2026-12-16): clean wording that must not hold or hide a deal.
    'Revenue from the largest client is less than 8% of the total.',
    'Revenue comes from irrigation repair and erosion control.',
    'Revenue is steady, with only a small dip each January.',
    'Reports are used by attorneys in construction litigation.',
    'Revenue stays steady in a downturn.',
    'Lawsuits: None',
    'Pending litigation: none.',
    'Free of liens, lawsuits and debt.',
    'No debt, lawsuits, or liens.',
    'Sales and service of water softening systems.',
    'Many competitors saw their sales fall in 2020.',
    'Lower than average labor turnover.',
    'Priced at less than three times earnings.',
    'Accounts receivable are down to 30 days.',
    'Revenue rises in storm season when limbs drop in high winds.',
    'Demand does not slow down in a weak economy.',
    'Workers comp claims have decreased three years running.',
    'Revenue was $2.1M in 2022 and $2.6M in 2023.',
    'Revenue of $2.6M in 2023 versus $2.1M in 2022.',
    'YTD revenue of $1.2M through June compared with $2.1M for all of 2023.',
    'This business would suit an owner-operator.',
    'Tennis court resurfacing and court striping.',
    'The general manager uses sound judgment.',
    'Most work is insurance claims for water damage.',
    'Lien waivers are collected on every job.',
    'Revenue is not dependent on any single customer.',
  ],
};

const answer = ({ blocking, unclear }) => (blocking.length > 0 ? 'blocking' : unclear.length > 0 ? 'unclear' : 'none');

for (const [expected, texts] of Object.entries(phrasings)) {
  test(`red flags: ${texts.length} phrasings read as ${expected}`, () => {
    for (const text of texts) {
      assert.equal(answer(findRedFlags(text)), expected, `${text} ${JSON.stringify(findRedFlags(text))}`);
    }
  });
}

test('a red flag is found inside a long description, and the phrase is quoted back', () => {
  const long = `Established HVAC company with trained staff. ${'Serves commercial accounts under contract. '.repeat(60)}`;
  const found = findRedFlags(`${long}With no debt, revenue has declined 15%. ${long}`);
  assert.deepEqual(found.blocking, ['revenue has declined']);
  assert.deepEqual(findRedFlags(long), { blocking: [], unclear: [], denied: [] });
});

test('a comma ends a denied risk for the other risk words too', () => {
  const profile = { customerConcentrationRiskKeywords: ['one customer', 'customer concentration'] };
  const risks = (text) => matchDealNarrative(text, profile).matches.concentrationRisk;
  assert.deepEqual(risks('No debt, one customer accounts for 60% of revenue.'), ['one customer']);
  assert.deepEqual(risks('No customer concentration.'), []);
  assert.deepEqual(risks('The company does not rely on one customer.'), []);
  assert.deepEqual(risks('No seasonality, customer concentration or deferred maintenance.'), []);
});

test('reading a very long text stays fast', () => {
  const started = performance.now();
  for (const unit of ['revenue ', 'declining ', 'no debt, ', 'not or ', 'from $3m to ', 'lawsuit ', 'revenue dipped, ',
    'revenue dipped in 2020, then grew every year since, ', 'helps reduce slip lawsuits ']) {
    findRedFlags(unit.repeat(Math.ceil(50000 / unit.length)));
  }
  assert.ok(performance.now() - started < 3000);
});

// Third scoring review, 2026-12-16: wording that slipped through or was wrongly held.
test('the third review cases read as the owner wants', () => {
  const cases = {
    blocking: [
      'Sales are lower than a year ago.',
      'Profit is lower than three years ago.',
      '2024 revenue was lower than the $2.6M posted in 2023.',
      'Revenue is less than half of 2021 levels.',
      'In line with the industry, revenue declined 8% in 2024.',
      'Like many competitors, our revenue declined in 2024.',
      'Sales dipped 15% last winter and have not recovered.',
      'No debt, pending lawsuit.',
      'Free of debt, open lawsuit.',
      'Revenue has\ndeclined 20% since 2022.',
      'The seller is not affiliated with ABC Inc. Litigation is pending with a former customer.',
      'The seller has no plans to leave Ventura Blvd. A lawsuit is pending against the company.',
      'Pending lawsuit: Yes',
    ],
    unclear: [
      'Revenue: 2022 - $2.6M, 2023 - $2.3M, 2024 - $2.0M.',
      'Gross revenue: $2.4M (2022), $2.1M (2023), $1.8M (2024).',
      'Revenue\n2022: $2.6M\n2023: $2.3M\n2024: $2.0M',
      'Annual Revenue\n• 2022: $2.6M\n• 2024: $2.0M',
      'The business generated $610K of SDE in 2022 but only $455K in 2024.',
      'The company generated $2.6M in revenue in 2022 and $2.1M in 2024.',
      'SDE of $610K (2022) and $455K (2024).',
      'Revenue: $2.4M (2023) / $2.1M (2024)',
      'TTM revenue of $1.6M compares with $2.0M for calendar 2022.',
      'Revenue vs. 2023: -9%.',
      'YoY revenue change: -12%',
      'Revenue growth: -8% (2024)',
      'Revenue trend: Down',
      'Revenue has not declined as much as the industry average.',
      'Revenue has not recovered to its 2021 level.',
      'Has not been subject to a lawsuit, though one former tech has threatened to sue.',
      'The company has not been party to any lawsuits except one that is still pending.',
      'Litigation: none, other than a small claims matter.',
      'The company is a defendant in a breach of contract suit.',
      'A wrongful death suit related to a 2022 vehicle accident is pending.',
      'The business is named in a wrongful termination action brought by a former manager.',
      'The company was served with a complaint by a homeowner in October.',
      'There is a pending complaint against the company before the state contractors board.',
      'The company is in mediation with a former subcontractor over a payment dispute.',
      'A former dispatcher has an EEOC charge against the company that remains open.',
      'The business is operating in the red.',
      'EBITDA turned negative in 2024.',
      'The company ran at a deficit last year.',
      'Revenue was flat to down.',
      'Revenue is 15% under 2023.',
      'A buyer could restore profitability.',
      'A buyer could turn things around.',
      'A lender-directed sale.',
      'Gross margins compressed from 42% to 31%.',
      'Profit margin has narrowed to 9% from 16% in 2021.',
      'Annual revenues have contracted by roughly a quarter since 2021.',
      'The active customer count has fallen from 1,400 to 950 accounts.',
      'The business needs a capital infusion to keep the doors open.',
      'A recovery play for a buyer with field service experience.',
      'Sales are running off pace from last year.',
      'The owner is selling under pressure from the bank.',
    ],
    none: [
      'The company has never filed for bankruptcy or been party to a lawsuit.',
      'Neither the company nor the seller is a party to any pending litigation.',
      'The seller is unaware of any pending or threatened litigation.',
      'No claims or lawsuits have ever been filed against the company.',
      'Lawsuits:\nNone',
      'Pending lawsuits - none.',
      'Lawsuits: Not aware of any.',
      'Any pending litigation? No.',
      'Pending Lawsuits\nNone',
      'Pending Litigation\tNone',
      'Litigation (pending or threatened): None.',
      'Free and clear of:\n- Liens\n- Lawsuits\n- Back taxes',
      'No\nlawsuits.',
      'Revenue at Acme Inc. has declined 20%.'.replace('has declined 20%', 'has grown 20%'),
      'Revenue: $2.1M (2023) vs. $2.5M (2024).',
      'The business has never been part of a lawsuit.',
      'Seller has never had to go to court.',
      'The company has not been named in any lawsuit since 2015, when a wrongful termination claim was settled.',
      'Revenue dips each January.',
      'Sales team members declined to sign non-competes.',
      '85% of revenue is contracted.',
      'Specializes in court-ordered property cleanouts for receivers and trustees.',
      'Maintenance contracts with HOA boards of trustees.',
      'Files mechanics liens for subcontractors as part of its collections service.',
      'Customer complaints have fallen every year.',
    ],
  };
  for (const [want, list] of Object.entries(cases)) {
    for (const text of list) {
      const found = findRedFlags(text);
      const got = found.blocking.length > 0 ? 'blocking' : found.unclear.length > 0 ? 'unclear' : 'none';
      assert.equal(got, want, `${text} -> ${JSON.stringify(found)}`);
    }
  }
});

test('a clean label answer clears the keyword lists too', () => {
  const { matches } = matchDealNarrative('Customer concentration: none, largest client under 5%.', {
    customerConcentrationRiskKeywords: ['customer concentration'],
  });
  assert.deepEqual(matches.concentrationRisk, []);
  const { matches: stated } = matchDealNarrative('Customer concentration: top client is 40% of revenue.', {
    customerConcentrationRiskKeywords: ['customer concentration'],
  });
  assert.deepEqual(stated.concentrationRisk, ['customer concentration']);
});

// Fourth scoring review, 2026-12-16: joined bullets and a lone dash had let problems through, and
// wide rules held clean wording.
test('the fourth review cases read as the owner wants', () => {
  const cases = {
    blocking: [
      'Revenue dipped 12% in 2024, and every crew lost hours.',
      'Sales dipped in 2024 as they usually do not.',
      'One lawsuit is pending - no trial date has been set.',
      'The company filed Chapter 11 in 2023 - no other filings since.',
      'Why sell after a lawsuit? No succession plan in the family.',
      'Operations run smoothly.\n- One open lawsuit\n- No liens or judgments',
    ],
    unclear: [
      'Revenue 2022: $3.1M | 2023: $2.8M | 2024: $2.5M',
      'Asking Price: $1,600,000\n2023 Revenue: $2,500,000\n2024 Revenue: $2,100,000',
      'Revenue for 2024 came in below plan and below 2023.',
      'Revenue came in lower than anticipated in 2024.',
    ],
    none: [
      'Priced at 3.5x EBITDA, lower than the 2024 average for the sector.',
      'Overhead as a share of revenue is less than the 2023 industry benchmark.',
      'SDE add-backs total less than $40K, all documented in the 2024 tax return.',
      'Priced at less than 3.1x SDE, lower than area competitors.',
      'Revenue dipped in December, as it does every year.',
      'Sales dipped during the winter months, which is normal for HVAC.',
      'Revenue dipped in January and February, as it typically does.',
      'Demand continues to outpace capacity, and winter is the only slower season.',
      "Competitors' total revenue fell during COVID while this company grew 6%.",
      'Revenue grew 9% in 2024 while the industry declined.',
      'Revenue +11%, overhead -4% after the new routing software.',
      'No litigation, and no debt other than two truck loans paid off at closing.',
      'Compressed air system service contracts.',
      'Units that shut down in summer heat get priority service.',
      'Handles billing disputes for property managers.',
      'Response times dropped 40% after the dispatch upgrade.',
      'No accounts were lost when prices rose.',
      'Accounts payable decreased in 2024.',
      'There is a deficit of licensed technicians in the region.',
      'Located in the Red Hills area.',
      'Three complaints with the BBB, all resolved.',
      'Customers renew under 2025 pricing.',
      'Diversified customer base\n- Pending litigation: none',
    ],
  };
  for (const [want, list] of Object.entries(cases)) {
    for (const text of list) {
      const found = findRedFlags(text);
      const got = found.blocking.length > 0 ? 'blocking' : found.unclear.length > 0 ? 'unclear' : 'none';
      assert.equal(got, want, `${text} -> ${JSON.stringify(found)}`);
    }
  }
});

test('a dash answers a label only when the answer ends the line', () => {
  const profile = { ownerDependencyRiskKeywords: ['owner operated'] };
  assert.deepEqual(matchDealNarrative('Owner operated - no managers or lead techs in place.', profile).matches.ownerDependency, ['owner operated']);
  assert.deepEqual(matchDealNarrative('Owner operated - no.', profile).matches.ownerDependency, []);
});

// Fifth scoring review, 2026-12-16: narrow fixes for wording the fourth round's changes misread.
test('the fifth review cases read as the owner wants', () => {
  const cases = {
    blocking: [
      'Sales dipped 12% in 2024 as our usual rebate program ended.',
      'Revenue dipped 10% in 2024, and margins were below normal.',
      'Revenue dipped 12% in 2024 when our largest client, normally 15% of sales, left.',
      'Free and clear of:\n- Liens\n- Judgments\nPending Litigation\n- A wage claim filed in 2024',
    ],
    unclear: [
      'Revenue tracked the industry decline in 2024.',
      'Revenue (2023): $2,500,000\nRevenue (2024): $2,100,000',
      'SDE (2023): $610,000\nSDE (2024): $470,000',
      '2024 SDE: $395,000 (2023: $560,000).',
      'Revenue by year\n2022: $2.6M\n2023: $2.4M\n2024: $2.1M',
      'Revenue Trend\n2022 $2.6M\n2023 $2.4M\n2024 $2.1M',
      'Sales history:\n• 2022 – $2.6M\n• 2023 – $2.4M\n• 2024 – $2.1M',
      'A contract dispute with a supplier is expected to be resolved by closing.',
      'A wage dispute with a former employee should be settled soon.',
    ],
    none: [
      'The company has never been\tparty to any lawsuit.',
      'Commercial HVAC company. General manager in place. Pending Litigation\tNone',
      'No debt,\tlawsuits or liens.',
      'No debt, lawsuits or liens.',
      'Free and clear of liens, judgments and pending litigation.',
      'Any pending litigation? None that the seller is aware of.',
      'Any pending litigation? None that the seller is aware of\nOwner retiring - 90-day transition',
      'Pending lawsuits - none known.',
      'Litigation - none to our knowledge.',
      'Free and clear of\n- Liens\n- Lawsuits',
      'Revenue dips every\nJanuary and February and rebounds by March.',
      'Revenue\n2021: $2.0M\n2022: $2.1M\n2023: $2.3M\n2024 (YTD Sept): $1.9M',
      'SDE is higher than in 2023 and lower than only one prior year, 2021.',
      'Residential customers lost power during the 2023 storms.',
      'Union grievance procedures are documented in the CBA.',
    ],
  };
  for (const [want, list] of Object.entries(cases)) {
    for (const text of list) {
      const found = findRedFlags(text);
      const got = found.blocking.length > 0 ? 'blocking' : found.unclear.length > 0 ? 'unclear' : 'none';
      assert.equal(got, want, `${text} -> ${JSON.stringify(found)}`);
    }
  }
});

test('a dash answer may say how it is known', () => {
  const profile = { ownerDependencyRiskKeywords: ['owner operated'] };
  assert.deepEqual(matchDealNarrative('Owner operated - none known.', profile).matches.ownerDependency, []);
  assert.deepEqual(matchDealNarrative('Owner operated - no managers in place.', profile).matches.ownerDependency, ['owner operated']);
});

// Re-review of the fifth round, 2026-12-16: holes the fifth round's fixes opened, and answers every
// version had missed.
test('the fifth round re-review cases read as the owner wants', () => {
  const cases = {
    blocking: [
      'Sales dipped 20% in 2024, about double what is normal.',
      'Revenue dipped 15% in 2024, far more than is typical for the season.',
      'Revenue dipped 14% in 2024 - deeper than what is usual for HVAC.',
      'Sales dipped 18% in 2024, well below what is typical for the trade.',
      'The company has no debt and an open lawsuit.',
      'No debt and a single pending lawsuit.',
      'The business carries no liens and an active lawsuit.',
      'The business is free of liens and a pending lawsuit.',
      'The company has no debt\tLawsuit pending with a former employee',
      'The business has no liens or debt\tLitigation pending with landlord',
    ],
    unclear: [
      'Revenue was flat in 2023 but followed the industry downturn in 2024.',
      'Sales held up until 2023, but then tracked the industry slump.',
      'Revenue grew through 2022, but has tracked the industry decline since.',
      'But revenue followed the industry decline in 2024.',
    ],
    none: [
      'Revenue grew 9% even as the industry declined.',
      'Revenue grew 6% in 2024 although the industry declined.',
      'Revenue rose 5%, but the industry declined.',
      'No debt, liens and pending litigation.',
      'No debt, liens and any pending litigation.',
      'Any lawsuits? Not that the seller is aware of.',
      'Annual Revenue\n2024: $2.6M\n2025 (Jan-Jun): $1.3M',
      'Pending Litigation\tNone\tLiens\tNone',
      'Not party to any\tlawsuit.',
      'Annual Revenue\n2024: $2.6M\n2025 (Jan - Jun): $1.3M',
      'Revenue dips every January after the holidays.',
    ],
  };
  // A full fiscal or calendar year written as a month range is still a year.
  cases.unclear.push('Revenue\nFY2023 (Jul-Jun): $2.6M\nFY2024 (Jul-Jun): $2.1M',
    'Revenue for FY2023 (Jul-Jun) was $2.6M and for FY2024 (Jul-Jun) $2.1M.',
    'Revenue (Jan-Dec 2023): $2.6M; Revenue (Jan-Dec 2024): $2.1M.');
  cases.blocking.push('Gross revenue for the last three fiscal years\tDeclined 12% overall',
    'Sales dipped 20% in 2024, which was normal for our market after the rebate program ended.',
    // "Which is normal" without a time of year does not excuse a dip.
    'Revenue dipped 12% in 2024, which is normal for a business between owners.',
    // "Last quarter" and "the past few months" say when, not that it recurs.
    'Sales dipped over the past few months, as is typical for a business being sold.',
    'Revenue dipped 10% last quarter, which is normal for a business between owners.',
    'Revenue dipped in the months after the founder stepped back, which is normal.');
  // A partial range labels only its own amount.
  cases.unclear.push('Revenue: $2.6M in 2023, $2.1M in 2024, Jan-Jun 2025 $1.0M.');
  cases.none.push('Sales dipped in Q1 2024 after a mild winter, which is typical for HVAC.',
    'Revenue dipped in the first quarter because of the holidays, as is normal.',
    'Revenue: $2.6M in 2024, $1.3M (Jan-Jun 2025).',
    'Revenue dipped in May, as is typical for HVAC.',
    'Revenue dips in the off-season, which is normal.',
    'Revenue dipped in the first quarter, as is typical for HVAC.');
  for (const [want, list] of Object.entries(cases)) {
    for (const text of list) {
      const found = findRedFlags(text);
      const got = found.blocking.length > 0 ? 'blocking' : found.unclear.length > 0 ? 'unclear' : 'none';
      assert.equal(got, want, `${text} -> ${JSON.stringify(found)}`);
    }
  }
});

test('helping clients avoid lawsuits, and a fall that was followed by growth, are for the owner to judge', () => {
  const cases = {
    unclear: [
      'The company helps clients reduce slip-and-fall lawsuits.',
      'Our floor audits help property owners avoid lawsuits.',
      'Revenue dipped in 2020, then grew every year since.',
      'Revenue declined in 2020 but has grown every year since.',
      'Sales fell 10% in 2020 and have since grown each year.',
    ],
    // The guard stays up for the business's own problems.
    blocking: [
      'The buyer should help reduce the open lawsuits.',
      'The seller helps clients, and two lawsuits are pending.',
      'Helps clients reduce a pending lawsuit.',
      'Customers have filed lawsuits.',
      'The company helps clients reduce slip-and-fall lawsuits. A lawsuit is pending.',
      'Revenue grew until 2020, then dipped every year since.',
      'Revenue has grown every year since 2015 but dipped in 2024.',
      'Revenue dipped in 2020, then grew every year since, but declined in 2024.',
      'Revenue dipped 20% in 2024 after growing every year.',
      'Revenue dipped 20% in 2024 but historically grew every year.',
      'Revenue grew every year until it dipped in 2024.',
      'Revenue declined in 2020 and debt has grown every year since.',
      'Revenue declined in 2020 and has not grown since.',
      'Revenue declined in 2024 and increased costs since.',
      'Revenue declined in 2020, then grew until 2022.',
      'Revenue declined in 2023, then grew in 2024.',
    ],
    none: [
      'Revenue dips every January and grows every year.',
      'Revenue grows every year with a dip each winter.',
      'Revenue dipped in December, as it does every year, and grew overall.',
    ],
  };
  for (const [expected, texts] of Object.entries(cases)) {
    for (const text of texts) assert.equal(answer(findRedFlags(text)), expected, `${text} ${JSON.stringify(findRedFlags(text))}`);
  }
});

test('an answer that is left open or taken back is not a "no"', () => {
  const profile = { customerConcentrationRiskKeywords: ['customer concentration'] };
  const open = ['no comment', 'none disclosed until NDA', 'N/A for 2022, present in 2024', '0 resolved, 2 open', 'none, but see notes',
    'no information', 'none in 2024'];
  const plain = ['none', 'no', 'N/A', 'none, largest client under 5%', 'none known', 'none at present', 'none that the seller is aware of',
    'no single customer over 5%', 'none (seller confirms)', 'not aware of any', 'none Liens: none'];
  for (const value of open) {
    assert.equal(answer(findRedFlags(`Pending litigation: ${value}.`)), 'unclear', value);
    assert.notEqual(matchDealNarrative(`Customer concentration: ${value}.`, profile).matches.concentrationRisk.length, 0, value);
  }
  for (const value of plain) {
    assert.equal(answer(findRedFlags(`Pending litigation: ${value}.`)), 'none', value);
    assert.deepEqual(matchDealNarrative(`Customer concentration: ${value}.`, profile).matches.concentrationRisk, [], value);
  }
  assert.equal(answer(findRedFlags('Any pending litigation? No comment.')), 'unclear');
  assert.equal(answer(findRedFlags('Any pending litigation? No.')), 'none');
});

test('a "no" beside a client share or a number that says the opposite is not a "no"', () => {
  const profile = { customerConcentrationRiskKeywords: ['customer concentration'] };
  const risks = (text) => matchDealNarrative(text, profile).matches.concentrationRisk.length;
  const unclear = (text) => matchDealNarrative(text, profile).unclearRedFlags;
  for (const value of ['no, 2 clients are 70%', 'none. One client is 60% of revenue', 'none, top client 45%', 'no. 35% of sales come from one customer',
    'none; largest customer is 30 percent', 'no, two accounts make up most of revenue', 'none. Serves local offices. The top 3 customers are 55%',
    'none. Largest customer is sixty percent', 'none. Top client is more than 40%',
    'none. One client is two-thirds of revenue', 'none, largest client under 5%, 2 clients are 70%', 'none. Largest client is 8% and the next is 60%']) {
    assert.notEqual(risks(`Customer concentration: ${value}.`), 0, value);
  }
  // A large share of the revenue that names no client may be one client's, or ordinary: the owner looks.
  for (const value of ['no. Three contracts provide 80% of revenue', 'none. The county provides 75% of revenue', 'none. Kaiser is 55% of sales',
    'no, one GC is most of our revenue', 'none. 60% of revenue comes from Kaiser', 'none. Kaiser is more than half of sales',
    'none. Residential work is 60% of revenue', 'none. Most of our business is word of mouth']) {
    assert.deepEqual([risks(`Customer concentration: ${value}.`), unclear(`Customer concentration: ${value}.`)], [0, ['customer concentration']], value);
  }
  for (const value of ['none, largest client under 5%', 'none. Top client is 4%', 'no single customer over 5%', 'no one customer over 25%', 'none, largest client under 25%',
    'none. 60% residential and 40% commercial customers', 'none, top 10 clients are 30%', 'none. 1,200 customers, 80% on contract', 'none. Revenue grew 25%',
    'no, 3 active contracts', 'None, largest client under 5%, 90% repeat business', 'none. Top client is 4% and 80% of revenue is recurring',
    'none. Over 85% of revenue is under contract', 'none. Most of our revenue comes from repeat customers', 'none. No client accounts for over 25% of sales',
    'none. No customer is more than 20% of revenue', 'none, top client is no more than 25% of sales', 'none. Largest customer is never greater than 25%', 'none. Top client is lower than 25%', 'none\nRecurring revenue: 60% of sales']) {
    assert.deepEqual([risks(`Customer concentration: ${value}.`), unclear(`Customer concentration: ${value}.`)], [0, []], value);
  }
  // A term in two keyword lists is named once.
  assert.deepEqual(matchDealNarrative('Customer concentration: none. Residential work is 60% of revenue.',
    { ...profile, financialRiskKeywords: ['customer concentration'] }).unclearRedFlags, ['customer concentration']);
  // The share says nothing about another risk's "none".
  assert.deepEqual(unclear('Pending litigation: none. Payroll is 35% of revenue.'), []);
  for (const value of ['no, 2 pending', 'none, 1 claim settled', 'no, one open lawsuit', 'none, two small liens']) {
    assert.notEqual(answer(findRedFlags(`Pending litigation: ${value}.`)), 'none', value);
  }
  for (const value of ['none in the last 10 years', 'none, 12 employees', 'no, 0 claims', 'none, 2 locations', 'no major claims', 'no single claim']) {
    assert.equal(answer(findRedFlags(`Pending litigation: ${value}.`)), 'none', value);
  }
});
