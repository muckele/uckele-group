import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';

const { scoreDeal } = await import('../server/services/dealHunter.js');
const { evaluateDealCriteria } = await import('../server/services/dealCriteriaProfile.js');
const {
  acquisitionLimits, businessAgeYears, governingMultiple, isSouthernCalifornia, namesTargetIndustry,
  onlyNamesCustomersOrTools, otherUsStateIn,
} = await import('../server/services/acquisitionCriteria.js');

const strong = 'Recurring maintenance contracts and service agreements with commercial customers. '
  + 'Field technicians, trained staff and a general manager in place.';

function listing(overrides = {}) {
  const deal = {
    name: 'Example Services Co', industry: 'HVAC', description: strong, city: 'Irvine', county: 'Orange',
    state: 'CA', country: 'USA', annualProfit: 500000, annualRevenue: 1800000, askingPrice: 1500000,
    profitMultiple: null, yearsEstablished: 14, fiveYearsFlag: '', remoteFlag: '', franchiseFlag: '',
    brokerName: 'Pat Example', brokerEmail: 'pat@example.invalid', brokerContact: '',
    listingUrl: 'https://listings.example.invalid/1', ...overrides,
  };
  deal.location ??= [deal.city, deal.state].filter(Boolean).join(', ');
  deal.fullText = [deal.name, deal.industry, deal.description, deal.city, deal.county, deal.state].join(' ');
  return deal;
}

/** The group the owner would see, from the real score and the real must-haves. */
function judge(overrides) {
  const deal = listing(overrides);
  const scored = scoreDeal(deal);
  const gates = scored.removeReasons.filter((reason) => /^(Excluded|Franchise)/.test(reason));
  const criteria = evaluateDealCriteria({ ...deal, fitScore: scored.score, gates });
  return { ...criteria, score: scored.score, highFit: scored.actionEligibility.highFit, scored };
}
const withText = (text) => ({ description: `${strong} ${text}` });

test('the owner limits are the ones approved on 2026-12-16', () => {
  assert.deepEqual({ ...acquisitionLimits }, {
    minimumAnnualProfit: 350000, maximumAnnualProfit: 1250000, maximumAskingPrice: 2000000,
    maximumProfitMultiple: 4, minimumYearsEstablished: 5, minimumAnnualRevenue: 1000000,
    maximumAnnualRevenue: 5000000,
  });
});

test('asking price: exactly $2M is accepted, one dollar more is not a high fit', () => {
  const at = judge({ askingPrice: 2000000, annualProfit: 600000 });
  assert.equal(at.highFit, true);
  assert.equal(at.group, 'auto');
  const over = judge({ askingPrice: 2000001, annualProfit: 600000 });
  assert.equal(over.highFit, false);
  assert.deepEqual(over.failed, ['price']);
  assert.ok(over.scored.concerns.includes('Asking price is above the $2M maximum.'));
});

test('an undisclosed price is worked out from the multiple before it is trusted', () => {
  const implied = judge({ askingPrice: null, profitMultiple: 3, annualProfit: 750000 });
  assert.equal(implied.group, 'near-miss');
  assert.deepEqual(implied.failed, ['price']);
  assert.equal(implied.mustHaves.find((entry) => entry.id === 'price').observed, 2250000);
  const unknown = judge({ askingPrice: null });
  assert.equal(unknown.group, 'needs-info');
  assert.deepEqual(unknown.unknown, ['multiple', 'price']);
});

test('each numeric limit holds at its edge and blocks a high fit just past it', () => {
  for (const [inside, outside, id] of [
    [{ annualProfit: 350000, askingPrice: 1000000 }, { annualProfit: 349999, askingPrice: 1000000 }, 'profit'],
    [{ annualProfit: 1250000, askingPrice: 2000000 }, { annualProfit: 1250001, askingPrice: 2000000 }, 'profit'],
    [{ annualProfit: 400000, askingPrice: 1600000 }, { annualProfit: 400000, askingPrice: 1600001 }, 'multiple'],
    [{ profitMultiple: 4 }, { profitMultiple: 4.1 }, 'multiple'],
    [{ annualRevenue: 1000000 }, { annualRevenue: 999999 }, 'revenue'],
    [{ annualRevenue: 5000000 }, { annualRevenue: 5000001 }, 'revenue'],
    [{ yearsEstablished: 5 }, { yearsEstablished: 4 }, 'age'],
    [{ yearsEstablished: null, fiveYearsFlag: 'Yes' }, { yearsEstablished: null, fiveYearsFlag: 'No' }, 'age'],
  ]) {
    assert.equal(judge(inside).group, 'auto', JSON.stringify(inside));
    const past = judge(outside);
    assert.equal(past.highFit, false, JSON.stringify(outside));
    assert.deepEqual(past.failed, [id], JSON.stringify(outside));
  }
});

test('undisclosed revenue or age asks for information instead of counting against the deal', () => {
  for (const [overrides, id] of [[{ annualRevenue: null }, 'revenue'], [{ yearsEstablished: null }, 'age']]) {
    const result = judge(overrides);
    assert.equal(result.highFit, true, id);
    assert.equal(result.group, 'needs-info', id);
    assert.deepEqual(result.unknown, [id]);
  }
});

test('location: Southern California ranks first, then target states, then the rest of the US', () => {
  const thin = { description: 'Repair work for local homeowners.', yearsEstablished: 6, askingPrice: 400000 };
  const scoreIn = (city, county, state) => judge({ ...thin, city, county, state }).score;
  const socal = scoreIn('Irvine', 'Orange', 'CA');
  const target = scoreIn('Sacramento', 'Sacramento', 'CA');
  const elsewhere = scoreIn('Austin', 'Travis', 'TX');
  assert.ok(socal < 100, 'the comparison is not flattened by the 100-point ceiling');
  assert.equal(socal - target, 3);
  assert.equal(target - elsewhere, 3);
});

test('a strong deal in another US state is the owner\'s call, never automatic', () => {
  const texas = judge({ city: 'Austin', county: '', state: 'TX' });
  assert.ok(texas.score >= 90);
  assert.equal(texas.group, 'review');
  assert.equal(texas.mustHaves.find((entry) => entry.id === 'geography').ownerDecides, true);
  const canada = judge({ city: 'Toronto', county: '', state: 'ON', country: 'Canada' });
  assert.deepEqual(canada.failed, ['geography']);
});

test('other US states are read from the state field or after a comma, never from ordinary words', () => {
  for (const [deal, code] of [
    [{ state: 'TX' }, 'TX'], [{ state: 'texas' }, 'TX'], [{ location: 'Austin, TX' }, 'TX'],
    [{ location: 'Austin, TX 78701' }, 'TX'], [{ location: 'Portland, Oregon' }, 'OR'],
    [{ location: 'Florida' }, 'FL'], [{ location: 'Located in Canada or Mexico' }, ''],
    [{ location: 'Vancouver, BC' }, ''], [{ state: 'ON', location: 'London, OH' }, ''],
    [{ state: 'CA', location: 'Irvine, CA' }, ''], [{}, ''],
    // Places that share a name with a target state, and counties that share one with another state.
    [{ location: 'Nevada, MO' }, 'MO'], [{ state: 'MO', location: 'Nevada, Vernon, MO' }, 'MO'],
    [{ location: 'California, Maryland' }, 'MD'], [{ location: 'Prescott, Nevada County, AR, USA' }, 'AR'],
    [{ location: 'Hudson Falls, Washington, NY, USA' }, ''], [{ state: 'NY', location: 'Delhi, Delaware, NY' }, ''],
    [{ location: 'Seattle, Washington' }, 'WA'], [{ location: 'Dallas, TX, Phoenix, AZ' }, 'TX'],
    [{ state: 'TX, CA' }, 'TX'], [{ state: 'CA / NV' }, ''], [{ location: 'Texas, USA' }, 'TX'],
  ]) assert.equal(otherUsStateIn(deal), code, JSON.stringify(deal));
});

test('a place named like a target state in another state is never automatic', () => {
  for (const place of [{ city: 'Nevada', county: 'Vernon', state: 'MO' }, { city: 'California', county: '', state: 'MD' },
    { city: 'Prescott', county: 'Nevada County', state: 'AR' }, { city: '', county: '', state: 'TX, CA' }]) {
    assert.equal(judge(place).group, 'review', JSON.stringify(place));
  }
  assert.equal(judge({ city: 'Irvine', state: 'CALIFORNIA' }).score, judge({ city: 'Irvine', state: 'CA' }).score);
});

test('the higher of the stated and worked-out multiple decides', () => {
  assert.deepEqual(governingMultiple({ profitMultiple: 2, askingPrice: 2000000, annualProfit: 400000 }), { value: 5, stated: false });
  assert.deepEqual(governingMultiple({ profitMultiple: 3.5, askingPrice: 1500000, annualProfit: 500000 }), { value: 3.5, stated: true });
  assert.equal(governingMultiple({ profitMultiple: null, askingPrice: 2000000, annualProfit: null }), null);
  const hidden = judge({ askingPrice: 2000000, annualProfit: 350000, profitMultiple: 2 });
  assert.equal(hidden.highFit, false);
  assert.deepEqual(hidden.failed, ['multiple']);
});

test('a founding year in the age field is read as an age', () => {
  assert.equal(businessAgeYears(2024, 2026), 2);
  assert.equal(businessAgeYears(1998, 2026), 28);
  assert.equal(businessAgeYears(12, 2026), 12);
  assert.equal(businessAgeYears(0, 2026), 0);
  for (const unusable of [null, undefined, 900, 2030, 99999]) assert.equal(businessAgeYears(unusable, 2026), null);
  assert.deepEqual(judge({ yearsEstablished: new Date().getFullYear() - 2 }).failed, ['age']);
  assert.equal(judge({ yearsEstablished: 1998 }).group, 'auto');
});

test('Southern California needs a California deal and a Southern California place', () => {
  assert.equal(isSouthernCalifornia({ state: 'CA', city: 'Long Beach' }), true);
  assert.equal(isSouthernCalifornia({ state: 'CA', county: 'San Diego County' }), true);
  assert.equal(isSouthernCalifornia({ state: 'CA', city: 'San Francisco' }), false);
  assert.equal(isSouthernCalifornia({ state: 'NJ', city: 'Orange' }), false);
  assert.equal(isSouthernCalifornia({ state: 'NY', city: 'Riverside' }), false);
});

test('the approved industries pass in singular and plural', () => {
  for (const industry of ['Healthcare Services', 'Professional Services', 'Landscaping', 'Landscape Service',
    'Pest Control', 'Commercial Cleaning', 'Electricians', 'Electric Contractor', 'Plumbers', 'Home Services',
    'HVAC', 'Veterinary', 'Pet Care', 'Health Care Services', 'Home Health Care', 'Accounting Firm',
    'Engineering Services', 'Lawn Care', 'Pest Management', 'Exterminators', 'Custodial Services', 'Maid Service',
    'Tree Services', 'Cleaning Services', 'House Cleaners', 'Residential Cleaning', 'Carpet Cleaning', 'Office Cleaning Company',
    'Heating and Cooling', 'Heating Contractor', 'Plumbing & Heating', 'Home Healthcare', 'Non-Medical Home Care']) {
    assert.equal(namesTargetIndustry(industry), true, industry);
    const broad = ['Healthcare Services', 'Professional Services', 'Health Care Services', 'Veterinary', 'Pet Care'].includes(industry);
    assert.equal(judge({ industry }).group, broad ? 'review' : 'auto', industry);
  }
  for (const industry of ['Carpet Store', 'Petroleum', 'Wasted Youth Apparel', 'Health Care & Fitness', '']) {
    assert.equal(namesTargetIndustry(industry), false, industry);
  }
});

test('a shop, a pharmacy or a fuel dealer is not a target industry because of one shared word', () => {
  for (const [name, industry] of [
    ['Dry Cleaners - 2 Locations', 'Dry Cleaning'], ['Dry Cleaning Business', 'Other Personal Services'],
    ['Dry-Cleaning Service', 'Cleaning Services'], ['Drycleaner', 'Commercial Cleaning'], ['Elite Cleaners', 'Cleaning Services'],
    ['Sparkle Cleaners', 'Personal Services'], ['Coin Laundry & Cleaners', 'Laundromat'], ['Laundromat', 'Cleaning Services'],
    ['Wash & Fold Laundry Service', 'Residential Cleaning'], ['Nail Salon Cleaning', 'Beauty'], ['Nail Salon', 'Healthcare Services'],
    ['Nail Salon', 'Cleaning Services'], ['Pharmacy', 'Healthcare'], ['Compounding Pharmacy', 'Healthcare Services'],
    ['Assisted Living Facility', 'Healthcare'], ['Assisted Living Facility', 'Healthcare Services'],
    ['Assisted Living Home Care', 'Health Care Services'], ['Heating Oil Delivery', 'Fuel'], ['Home Heating Oil Dealer', 'Energy'],
    ['Heating Fuel Company', 'Distribution'], ['Cleaning Products Amazon Brand', 'E-commerce'], ['Bar Cleaning Equipment Maker', 'Manufacturing'],
    ['Established Company', 'Cleaners'], ['Established Company', 'Healthcare'],
  ]) {
    assert.equal(namesTargetIndustry(`${name} ${industry}`), false, `${name} / ${industry}`);
    assert.notEqual(judge({ name, industry }).group, 'auto', `${name} / ${industry}`);
  }
  // Another trade in the name still counts, as it always has.
  for (const text of ['Laundry Equipment Repair', 'Assisted Living Facility Maintenance', 'Pharmacy HVAC Contractor',
    'Commercial Window Cleaners', 'Restaurant Hood Cleaning', 'Medical Office Cleaning']) {
    assert.equal(namesTargetIndustry(text), true, text);
  }
});

test('a trade is judged by what it is, not by who it serves or the software it uses', () => {
  for (const overrides of [
    withText('Serves restaurants, retail stores and hotels.'),
    withText('Uses scheduling software.'),
    { name: 'HVAC Service for Restaurants' },
    { industry: 'Commercial Cleaning', ...withText('Clients include a dental practice and two hotels.') },
    { name: 'CPA Firm', industry: 'Professional Services', ...withText('Clients include restaurants and retail stores.') },
    { industry: 'Professional Services', ...withText('Clients include restaurants and retail stores.') },
    { industry: 'Healthcare Services', ...withText('The team uses scheduling software.') },
    { industry: 'Home Services', ...withText('Serves retail stores and restaurants.') },
  ]) {
    const result = judge(overrides);
    assert.equal(result.highFit, true, JSON.stringify(overrides));
    assert.equal(result.group, 'review', 'a mention still needs the owner to look');
  }
});

test('a mention is a customer or a tool only when the sentence says so every time', () => {
  assert.equal(onlyNamesCustomersOrTools('Clients include restaurants, hotels and a dental practice.', 'dental practice'), true);
  assert.equal(onlyNamesCustomersOrTools('An established dental practice.', 'dental practice'), false);
  assert.equal(onlyNamesCustomersOrTools('Serving patients for 20 years, this dental practice is busy.', 'dental practice'), false);
  assert.equal(onlyNamesCustomersOrTools('Serves restaurants. The restaurant is busy.', 'restaurant'), false);
  assert.equal(onlyNamesCustomersOrTools('No mention here.', 'restaurant'), false);
});

test('a business that is itself in an excluded category stays excluded', () => {
  for (const overrides of [
    { name: 'Italian Restaurant', industry: 'Restaurants' },
    { name: 'Great Opportunity', industry: 'Other', ...withText('A busy restaurant.') },
    { name: 'Landscaping Software Company', industry: 'Software' },
    { industry: 'Healthcare Services', ...withText('An established dental practice.') },
    { industry: 'Professional Services', ...withText('A digital marketing agency.') },
    withText('Buyer must be a physician.'),
    { franchiseFlag: 'Yes' },
  ]) {
    const result = judge(overrides);
    assert.equal(result.scored.shouldRemove, true, JSON.stringify(overrides));
    assert.ok(result.score <= 34);
  }
});

// test/dealHunterRedFlags.test.js has the full list of phrasings; these check what each answer does.
test('a stated problem blocks a high fit', () => {
  for (const text of ['With no debt, revenue has declined 15%.', 'Owner does not live locally, a lawsuit is pending.',
    'Turn around opportunity.', 'Filed for Chapter 11.', 'Revenue of $1.2M declined from $1.5M.']) {
    const result = judge(withText(text));
    assert.equal(result.highFit, false, text);
    assert.equal(result.group, 'below-review', text);
  }
});

test('wording that may mean a problem goes to the owner, never to automatic outreach', () => {
  for (const text of ['The company is a party to a civil suit.', 'The business has declined since 2022.', 'Reduced revenue.']) {
    const result = judge(withText(text));
    assert.equal(result.highFit, true, text);
    assert.equal(result.group, 'review', text);
    assert.ok(result.scored.concerns.some((reason) => reason.startsWith('Possible problem to check:')), text);
  }
});

test('language that only sounds like a red flag is not one', () => {
  for (const text of ['No lawsuits or pending litigation.', 'No debt, lawsuits, or liens.', 'Known for fast turnaround times.', 'Revenue has never declined.',
    'Cost of sales decreased.', 'Sales price with 10% down payment.']) {
    assert.equal(judge(withText(text)).group, 'auto', text);
  }
});

test('an industry that is only broad is the owner\'s to decide, and a trade beside it settles it', () => {
  for (const [name, industry] of [
    ['ABA Therapy Clinic', 'Healthcare Services'], ['Physical Therapy Center', 'Health Care Services'],
    ['Architects Collaborative', 'Professional Services'], ['Perfect Paws Boarding', 'Pet Services'],
    ['Vet Supply Direct', 'Veterinary Supplies'],
  ]) {
    const result = judge({ name, industry });
    const entry = result.mustHaves.find((item) => item.id === 'industry');
    assert.deepEqual([result.group, entry.outcome, entry.ownerDecides], ['review', 'pass', true], name);
    assert.equal(entry.note, `"${industry}" does not say what the business does`, name);
  }
  for (const [name, industry] of [
    ['Home Health Agency', 'Healthcare Services'], ['Medical Equipment Repair', 'Healthcare Services'],
    ['Bookkeeping & Tax Practice', 'Professional Services'], ['Pet Waste Removal', 'Pet Services'],
    ['Established Company', 'Electric'], ['Established Company', 'Home Services'], ['In-Home Senior Care', 'Home Care'],
  ]) {
    assert.equal(judge({ name, industry }).group, 'auto', `${name} / ${industry}`);
  }
});

test('repair, maintenance, restoration, waste and the like need their trade beside them', () => {
  for (const [name, industry, note] of [
    ['Elite Auto Repair', 'Automotive Repair', '"Automotive Repair" may not be a target industry'],
    ['Windshield Repair', 'Auto Glass', '"Auto Glass" does not say what the business does'],
    ['Credit Repair Company', 'Financial Services', '"Financial Services" does not say what the business does'],
    ['Hair Restoration Center', 'Healthcare Services', '"Healthcare Services" does not say what the business does'],
    ['Waste Paper Broker', 'Waste & Recycling', '"Waste & Recycling" may not be a target industry'],
    ['Environmental Labs', 'Environmental Testing', '"Environmental Testing" may not be a target industry'],
    ['Shoe Repair & Alterations', 'Repair Services'], ['Commercial Truck Repair', 'Commercial Services'], ['Auto Window Repair', 'Automotive'],
    ['Auto Repair With Building', 'Automotive'], ['Skyline Aircraft Maintenance', 'Aviation'], ['Home Computer Repair', 'Technology'],
    ['Furniture Restoration', 'Furniture'], ['Established Company', 'Maintenance'], ['Established Company', 'Field Services'],
    ['Established Company', 'Commercial Services'], ['Established Company', 'Waste Management'],
  ]) {
    const result = judge({ name, industry });
    const entry = result.mustHaves.find((item) => item.id === 'industry');
    assert.deepEqual([result.group, entry.outcome, entry.ownerDecides], ['review', 'pass', true], `${name} / ${industry}`);
    if (note) assert.equal(entry.note, note);
  }
  for (const [name, industry] of [
    ['Garage Door Repair & Service', 'Building Services'], ['Elevator Maintenance', 'Building Services'], ['Roof Repair Company', 'Construction'],
    ['Fire & Water Restoration', 'Restoration Services'], ['Water Damage Restoration', 'Restoration'], ['Mold Restoration Inc', 'Restoration'],
    ['Kitchen Equipment Repair Co', 'Repair Services'], ['Appliance Repair Pros', 'Appliance Repair'], ['Palm Property Maintenance', 'Other'],
    ['Parking Lot Sweeping and Maintenance', 'Property Services'], ['Home Improvement & Repair', 'Construction'], ['Handyman Repair', 'Repair'],
    ['Building and Grounds Maintenance', 'Other'], ['ABC Maintenance', 'Facilities Services'], ['Industrial Maintenance Contractor', 'Industrial'],
    ['Septic Pumping Service', 'Environmental Services'], ['Grease Trap Service', 'Waste Services'], ['Environmental Remediation Co', 'Environmental Services'],
    ['Waste Hauling Company', 'Waste Management'], ['Medical Waste Disposal', 'Waste Management'], ['Established Company', 'Industrial equipment repair'],
    ['Established Company', 'Facility maintenance company'], ['Auto Shop HVAC Repair', 'HVAC'],
  ]) {
    const result = judge({ name, industry });
    assert.deepEqual([result.mustHaves.find((item) => item.id === 'industry').ownerDecides, result.group], [undefined, 'auto'], `${name} / ${industry}`);
  }
  // "Restoration" alone is settled by a description of the damage it restores.
  const restoration = { name: 'ABC Restoration', industry: 'Restoration' };
  assert.equal(judge({ ...restoration, ...withText('Handles fire loss and flood damage for homeowners.') }).group, 'auto');
  assert.equal(judge({ ...restoration, ...withText('Classic cars restored to show condition.') }).group, 'review');
});

test('"Home Care" beside an academy, a pediatric or a therapy name is the owner\'s to decide', () => {
  for (const [name, industry] of [['Tiny Tots Academy', 'Home Care'], ['Pediatric Therapy Group', 'Home Health Care'],
    ['Paediatric Partners', 'Home Health'], ['Speech Therapists of SD', 'Home Care']]) {
    const result = judge({ name, industry });
    assert.deepEqual([result.group, result.failed], ['review', []], name);
    assert.equal(result.mustHaves.find((item) => item.id === 'industry').note, `"${industry}" does not say what the business does`);
  }
  assert.equal(judge({ name: 'Coastal Home Care', industry: 'Home Health Care', ...withText('Physical therapy visits and pediatric care at home.') }).group, 'auto');
});

test('home care is not a daycare or a residential care home', () => {
  for (const [name, industry] of [
    ['Little Stars Home Daycare', 'Home Care'], ['Sunny Hills RCFE', 'Home Care'], ['Day Care Center', 'Home Care'],
    ['Bright Start Child Care', 'Home Care'], ['Six Bed Elder Care Home', 'Home Health Care'],
  ]) {
    assert.deepEqual(judge({ name, industry }).failed, ['industry'], name);
  }
  // Only the description says so: the owner decides.
  for (const text of ['Two licensed six-bed elder care homes.', 'A licensed RCFE with long-term residents.', 'A home daycare with 12 children.']) {
    assert.equal(judge({ name: 'Sunny Hills', industry: 'Home Care', ...withText(text) }).group, 'review', text);
  }
  const agency = withText('Caregivers visit clients at home and in assisted living communities.');
  assert.equal(judge({ name: 'Sunny Hills', industry: 'Home Care', ...agency }).group, 'auto');
});
