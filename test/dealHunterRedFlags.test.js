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
  ],
  unclear: [
    'The business has declined since 2022.',
    'Reduced revenue.',
    'Sales contracted in 2024.',
    'Distressed.',
    'Underperforming business.',
    'No debt, lawsuits, or liens.',
    'Not worried about declining revenue.',
    'We handle legal disputes for clients.',
    'Helps clients under legal proceedings.',
    'Handles open legal matters.',
    'Revenue is strong, but the number of technicians has declined.',
    'Revenue growth has slowed.',
    'Plant turnarounds and shutdown work.',
    'Volume has declined.',
    'Revenue has not yet recovered from the decline.',
  ],
  none: [
    'Free of any lawsuits.',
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
  for (const unit of ['revenue ', 'declining ', 'no debt, ', 'not or ', 'from $3m to ', 'lawsuit ']) {
    findRedFlags(unit.repeat(Math.ceil(50000 / unit.length)));
  }
  assert.ok(performance.now() - started < 3000);
});
