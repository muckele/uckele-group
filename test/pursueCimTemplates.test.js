import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PURSUE_CIM_FOLLOW_UP_TEMPLATE_VERSION,
  PURSUE_CIM_INITIAL_TEMPLATE_VERSION,
  pursueCimFollowUpVariant,
  pursueCimWordingDigest,
  renderPursueCimEmail,
  pursueCimWordingTagValue,
  pursueSignatureComplete,
  renderPursueCimWordingPreview,
} from '../server/services/pursueCimTemplates.js';
import { sanitizeEmailSignatureHtml, signatureHtmlToText } from '../server/services/emailSignatureHtml.js';
import { sha256 } from '../server/utils/security.js';
import { GMAIL_SIGNATURE_FIXTURE_HTML, GMAIL_SIGNATURE_FIXTURE_TEXT } from './fixtures/gmailSignatureFixture.js';

const sender = { name: 'Pat Example' };
const signatureHtml = sanitizeEmailSignatureHtml(GMAIL_SIGNATURE_FIXTURE_HTML).html;
// The stored snapshot shape: sanitized HTML, its text, and its digest.
const signature = { html: signatureHtml, text: signatureHtmlToText(signatureHtml), digest: sha256(signatureHtml) };
const sampleDeal = { name: 'Sample Plumbing Co.', brokerName: 'Jordan Lee' };
const PINNED_DIGEST = '80627b9da82d0923fd14b7f0507f31e21d415951e25b11d53964ec10186a12ea';

// Copied from docs/superpowers/specs/2026-11-03-gmail-send-runners-design.md section 8.2,
// with the sample deal and the test Gmail signature filled in. A business name that already
// ends in a period is not followed by the template's own period ("Co." once, never "Co..").
// There is no footer: the email ends with "Best," and the owner's Gmail signature.
const INITIAL_FIXTURE = `Hi Jordan,

I'm interested in Sample Plumbing Co. and would like to review the CIM. If you need an NDA first, please send it over and I'll sign it right away.

I'm an owner-operator looking to potentially acquire a service business that I'd run myself. I'm currently founder and engineer at Built and Kept, which builds software and websites for small and medium-sized businesses. I previously co-founded and ran Golden Behavior Connection, an ABA therapy company launched in 2023, where I oversaw operations, staffing, compliance and finances.

I can provide proof of funds, I'm working with an SBA 7(a) lender, and I'm ready to move forward quickly once I've reviewed the financials.

Could you send the CIM, or the NDA if that comes first?

Best,
${GMAIL_SIGNATURE_FIXTURE_TEXT}`;

const FOLLOW_UP_FIXTURES = {
  A: 'Bumping this up. Still interested in Sample Plumbing Co., and happy to sign the NDA today.',
  B: 'Any update on Sample Plumbing Co.? I can send proof of funds, and I can give you a quick read once I see the CIM.',
  C: "If Sample Plumbing Co. is under LOI or the timing is off, just let me know and I'll stop following up.",
  D: 'If someone else handles buyer inquiries for Sample Plumbing Co., could you point me their way?',
  Final: "Last note from me on Sample Plumbing Co. If it comes back to market, I'd still like a look.",
};

const SIGN_OFF_AND_SIGNATURE = `Best,\n${GMAIL_SIGNATURE_FIXTURE_TEXT}`;

function assertNoFooter(email, label) {
  for (const body of [email.text, email.html]) {
    assert.doesNotMatch(body, /reply (?:"|&quot;)stop/i, label);
    assert.doesNotMatch(body, /reach out about future listings/, label);
    assert.doesNotMatch(body, /Example Way|Portland|97201/, label);
    assert.doesNotMatch(body, /Uckele Group/, label);
  }
}

test('initial text equals the spec draft for the sample deal', () => {
  const email = renderPursueCimEmail({ kind: 'initial', deal: sampleDeal, signature });
  assert.equal(email.subject, 'CIM / NDA request for Sample Plumbing Co.');
  assert.equal(email.text, INITIAL_FIXTURE);
  assert.ok(email.text.endsWith(SIGN_OFF_AND_SIGNATURE));
  assert.ok(email.html.endsWith(`<p>Best,</p>\n<div>${signatureHtml}</div>`));
  assertNoFooter(email, 'initial');
  assert.equal(email.templateVersion, 'pursue-cim-initial-v5');
  assert.equal(email.templateVersion, PURSUE_CIM_INITIAL_TEMPLATE_VERSION);
  assert.equal(email.variant, 'initial');
});

test('every follow-up variant equals the spec draft and ends with Best, and the Gmail signature', () => {
  const cases = [
    { followUpNumber: 1, isFinal: false, variant: 'A' },
    { followUpNumber: 2, isFinal: false, variant: 'B' },
    { followUpNumber: 3, isFinal: false, variant: 'C' },
    { followUpNumber: 4, isFinal: false, variant: 'D' },
    { followUpNumber: 5, isFinal: true, variant: 'Final' },
  ];
  for (const { followUpNumber, isFinal, variant } of cases) {
    const email = renderPursueCimEmail({
      kind: 'follow-up', followUpNumber, isFinal, deal: sampleDeal, signature,
    });
    assert.equal(email.text, `Hi Jordan,\n\n${FOLLOW_UP_FIXTURES[variant]}\n\n${SIGN_OFF_AND_SIGNATURE}`, variant);
    assert.equal(email.html, `<p>Hi Jordan,</p>\n<p>${FOLLOW_UP_FIXTURES[variant].replaceAll("'", '&#39;')}</p>`
      + `\n<p>Best,</p>\n<div>${signatureHtml}</div>`, variant);
    assertNoFooter(email, variant);
    assert.equal(email.variant, variant);
    assert.equal(email.templateVersion, 'pursue-cim-follow-up-v4');
    assert.equal(email.templateVersion, PURSUE_CIM_FOLLOW_UP_TEMPLATE_VERSION);
  }
});

test('variants rotate A,B,C,D,A for numbers 1-5 and Final overrides', () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 8, 9].map((number) => pursueCimFollowUpVariant(number, false)),
    ['A', 'B', 'C', 'D', 'A', 'B', 'D', 'A'],
  );
  assert.equal(pursueCimFollowUpVariant(1, true), 'Final');
  assert.equal(pursueCimFollowUpVariant(7, true), 'Final');
  assert.throws(() => pursueCimFollowUpVariant(0, false), /followUpNumber/);
  assert.throws(() => pursueCimFollowUpVariant(1.5, false), /followUpNumber/);
});

test('follow-up subject is Re: + initial subject', () => {
  const derived = renderPursueCimEmail({
    kind: 'follow-up', followUpNumber: 1, deal: sampleDeal, signature,
  });
  assert.equal(derived.subject, 'Re: CIM / NDA request for Sample Plumbing Co.');
  const explicit = renderPursueCimEmail({
    kind: 'follow-up', followUpNumber: 2, deal: sampleDeal, signature, initialSubject: 'CIM / NDA request for Old Name',
  });
  assert.equal(explicit.subject, 'Re: CIM / NDA request for Old Name');
  const alreadyPrefixed = renderPursueCimEmail({
    kind: 'follow-up', followUpNumber: 2, deal: sampleDeal, signature, initialSubject: 'Re: CIM / NDA request for Old Name',
  });
  assert.equal(alreadyPrefixed.subject, 'Re: CIM / NDA request for Old Name');
});

test('a greeting never uses a company, a credential, a phone number or a placeholder as the name', () => {
  for (const [brokerName, greeting] of [
    ['Dr. Jane Lee (Sunbelt)', 'Hi Dr. Lee,'], ['Dr. Jane Lee DDS', 'Hi Dr. Lee,'], ['Dr. Jane Lee, D.D.S.', 'Hi Dr. Lee,'],
    ['(619) 555-1212 Pat Lee', 'Hi Pat,'], ['619-555-1212 Pat Lee', 'Hi Pat,'], ['Pat (Sunbelt)', 'Hi Pat,'], ['Dr. Jane Lee - Sunbelt', 'Hi Dr. Lee,'], ['(Pat Lee)', 'Hi Pat,'],
    ['Pat Lee pat@example.invalid', 'Hi Pat,'], ['Broker: Pat Lee', 'Hi Pat,'], ['Na Kim', 'Hi Na,'],
    ['Owen Private', 'Hi Owen,'], ['Noel Lee', 'Hi Noel,'], ['Pat Lee, Office of Business Sales', 'Hi Pat,'], ['No Kim', 'Hi No,'],
    ['Pat Lee, Broker of Record', 'Hi Pat,'], ['Nott Lee', 'Hi Nott,'], ['Byron Lee', 'Hi Byron,'], ['Lister Lee', 'Hi Lister,'],
    ...['N/A', 'n/a', 'NA', 'None', 'Unknown', 'Broker', 'The Broker', 'Listing Agent', 'Sales Team', 'Not provided', 'TBD', 'Unknown Broker',
      'pat@example.invalid', '619-555-1212', '(619) 555-1212', '1', 'Dr. (Sunbelt)', 'Not listed', 'Not Listed', 'Owner', 'The Owner', 'Private',
      'Private Seller', 'No Name', 'No broker listed', 'Office of Pat Lee', 'The Office of Pat Lee', 'Offices of Lee & Roe',
      'Not Applicable', 'not applicable.', 'Not Specified', 'Broker of Record', 'Broker of Record: Pat Lee', 'Listing Broker of Record', 'Agent of Record',
      'Listed by: Pat Lee', 'LISTED BY Pat Lee', 'Listing by Pat Lee'].map((name) => [name, 'Hi there,']),
  ]) {
    const { text } = renderPursueCimEmail({ kind: 'initial', deal: { name: 'Sample Plumbing Co.', brokerName } });
    assert.equal(text.split('\n')[0], greeting, brokerName);
  }
});

test('greeting falls back to Hi there, when brokerName is blank', () => {
  for (const brokerName of ['', '   ', undefined, null]) {
    const email = renderPursueCimEmail({ kind: 'initial', deal: { name: 'Acme', brokerName }, signature });
    assert.ok(email.text.startsWith('Hi there,\n\n'), String(brokerName));
    assert.ok(email.html.startsWith('<p>Hi there,</p>'), String(brokerName));
  }
  const spaced = renderPursueCimEmail({ kind: 'initial', deal: { name: 'Acme', brokerName: '  Jordan   Lee ' }, signature });
  assert.ok(spaced.text.startsWith('Hi Jordan,\n\n'));
});

test('the greeting drops stray punctuation, and a title alone is not a name', () => {
  for (const [brokerName, greeting] of [
    ['SMITH, John', 'Hi SMITH,'], ['Jordan, CBI', 'Hi Jordan,'], ['(Jordan) Lee', 'Hi Jordan,'], ['"Jordan" Lee', 'Hi Jordan,'],
    ['- Jordan Lee', 'Hi Jordan,'], ['Jordan.', 'Hi Jordan,'], ['Dr. Lee', 'Hi Dr. Lee,'], ['Dr Lee,', 'Hi Dr Lee,'],
    ['Dr. Jane Lee', 'Hi Dr. Lee,'], ['Mr. John Smith Jr.', 'Hi Mr. Smith,'], ['Ms. Ana Ruiz, CPA', 'Hi Ms. Ruiz,'],
    ['Dr.', 'Hi there,'], ['Mr', 'Hi there,'], ['Mrs.,', 'Hi there,'], ['Dr. Jr.', 'Hi there,'], [',', 'Hi there,'], [' - ', 'Hi there,'],
    // Ordinary names are untouched.
    ['Jean-Luc Roy', 'Hi Jean-Luc,'], ["D'Arcy Lee", "Hi D'Arcy,"], ['J.P. Lee', 'Hi J.P.,'], ['J. Lee', 'Hi J.,'], ['José Ruiz', 'Hi José,'],
    ['Drew Lee', 'Hi Drew,'], ['Missy Lee', 'Hi Missy,'],
  ]) {
    const { text } = renderPursueCimEmail({ kind: 'initial', deal: { name: 'X HVAC', brokerName } });
    assert.equal(text.split('\n')[0], greeting, brokerName);
  }
});

test('digest changes with the sender name or the signature digest, and not with the deal', () => {
  const base = pursueCimWordingDigest(sender, signature);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(pursueCimWordingDigest({ ...sender }, { ...signature }), base);
  assert.notEqual(pursueCimWordingDigest({ name: 'Pat Example x' }, signature), base, 'name');
  assert.notEqual(pursueCimWordingDigest(sender, { ...signature, digest: sha256('<b>new</b>') }), base,
    'signature digest');
  assert.notEqual(pursueCimWordingDigest(sender, null), base, 'no signature');
  // Title, phone and postal address are no longer part of the wording.
  assert.equal(pursueCimWordingDigest({ ...sender, title: 'Founder', phone: '555-0100',
    postalAddress: '1 Example Way' }, signature), base);
  // Per-deal values never enter the digest, so two deals share it by construction.
  const previewA = renderPursueCimWordingPreview(signature);
  const previewB = renderPursueCimWordingPreview(signature);
  assert.deepEqual(previewA, previewB);
  assert.equal(pursueCimWordingDigest(sender, signature), base);
  // Rendering other deals does not alter it either.
  renderPursueCimEmail({ kind: 'initial', deal: { name: 'Other Co', brokerName: 'Sam' }, signature });
  assert.equal(pursueCimWordingDigest(sender, signature), base);
});

test('a business name ending in a period keeps one period before the template period, and the digest is unchanged', () => {
  // The digest of the current wording for this sender and signature. It changes only when the
  // wording does.
  assert.equal(pursueCimWordingDigest(sender, signature), PINNED_DIGEST);
  const emails = [renderPursueCimEmail({ kind: 'initial', deal: sampleDeal, signature }),
    ...[1, 2, 3, 4].map((followUpNumber) => renderPursueCimEmail({ kind: 'follow-up', followUpNumber,
      deal: sampleDeal, signature })),
    renderPursueCimEmail({ kind: 'follow-up', followUpNumber: 5, isFinal: true, deal: sampleDeal, signature })];
  for (const email of emails) {
    assert.doesNotMatch(email.text, /Co\.\./, email.variant);
    assert.doesNotMatch(email.html, /Co\.\./, email.variant);
    assert.match(email.text, /Sample Plumbing Co\.(?!\.)/, email.variant);
  }
  assert.equal(emails[0].subject, 'CIM / NDA request for Sample Plumbing Co.');
  for (const item of renderPursueCimWordingPreview(signature)) assert.doesNotMatch(item.text, /Co\.\./);

  // Only one period is dropped, and only before the template's period.
  const plain = renderPursueCimEmail({ kind: 'follow-up', followUpNumber: 5, isFinal: true,
    deal: { name: 'Acme Plumbing', brokerName: 'Sam' }, signature });
  assert.match(plain.text, /on Acme Plumbing\. If it comes back to market/);
  const dots = renderPursueCimEmail({ kind: 'follow-up', followUpNumber: 5, isFinal: true,
    deal: { name: 'Acme Inc...', brokerName: 'Sam' }, signature });
  assert.match(dots.text, /on Acme Inc\.\.\. If it comes back to market/);
  assert.equal(pursueCimWordingDigest(sender, signature), PINNED_DIGEST);
});

test('pursueSignatureComplete needs the sender name and a non-empty Gmail signature', () => {
  assert.equal(pursueSignatureComplete(sender, signature), true);
  for (const name of ['', '  ', undefined]) {
    assert.equal(pursueSignatureComplete({ name }, signature), false, String(name));
  }
  for (const missing of [null, undefined, {}, { html: '' }, { html: '<div><br></div>&nbsp;' }]) {
    assert.equal(pursueSignatureComplete(sender, missing), false, JSON.stringify(missing));
  }
  // The plain-text part must be signed too: an image needs alt text to count.
  assert.equal(pursueSignatureComplete(sender, { html: '<img src="https://x.example/logo.png">', text: '' }), false);
  assert.equal(pursueSignatureComplete(sender,
    { html: '<img src="https://x.example/logo.png" alt="Pat Example">', text: 'Pat Example' }), true);
  // Title, phone and postal address are not needed.
  assert.equal(pursueSignatureComplete({ name: 'Pat Example', title: '', phone: '', postalAddress: '' }, signature),
    true);
  assert.equal(pursueSignatureComplete(null, signature), false);
});

test('html escapes business names, and inserts the sanitized signature unescaped', () => {
  const email = renderPursueCimEmail({
    kind: 'initial',
    deal: { name: 'Smith & <b>Sons</b> "Plumbing"', brokerName: '<i>Jo</i>' },
    signature,
  });
  assert.ok(!email.html.includes('<b>Sons'));
  assert.ok(!email.html.includes('<i>Jo'));
  assert.ok(email.html.includes('Smith &amp; &lt;b&gt;Sons&lt;/b&gt; &quot;Plumbing&quot;'));
  assert.ok(email.html.includes('Hi &lt;i&gt;Jo&lt;/i&gt;,'));
  assert.ok(email.html.includes('<b><font color="#1a1a1a" size="4">Pat Example</font></b>'));
  assert.ok(email.html.includes('<a href="mailto:pat@example.com">pat@example.com</a>'));
  // Plain text is not escaped.
  assert.ok(email.text.includes('Smith & <b>Sons</b> "Plumbing"'));
});

test('html mirrors the text: paragraphs in <p>, Best, then the signature in a <div>', () => {
  const email = renderPursueCimEmail({ kind: 'initial', deal: sampleDeal, signature });
  const paragraphs = email.html.match(/<p>[\s\S]*?<\/p>/g);
  assert.equal(paragraphs.length, 6);
  assert.equal(paragraphs[0], '<p>Hi Jordan,</p>');
  assert.match(paragraphs[1], /^<p>I&#39;m interested in Sample Plumbing Co\. and would like to review the CIM\./);
  assert.match(paragraphs[3], /^<p>I can provide proof of funds, I&#39;m working with an SBA 7\(a\) lender/);
  assert.equal(paragraphs[5], '<p>Best,</p>');
  assert.ok(email.html.endsWith(`<p>Best,</p>\n<div>${signatureHtml}</div>`));
});

test('subject strips line breaks so a business name cannot inject headers', () => {
  const email = renderPursueCimEmail({
    kind: 'initial', deal: { name: 'Evil\r\nBcc: x@example.com', brokerName: '' }, signature,
  });
  assert.equal(email.subject, 'CIM / NDA request for Evil Bcc: x@example.com');
  assert.ok(!/[\r\n]/.test(email.subject));
});

test('wording preview renders every variant for the sample deal, text and html', () => {
  const preview = renderPursueCimWordingPreview(signature);
  assert.deepEqual(preview.map((entry) => entry.variant), ['initial', 'A', 'B', 'C', 'D', 'Final']);
  assert.equal(preview[0].subject, 'CIM / NDA request for Sample Plumbing Co.');
  assert.equal(preview[0].text, INITIAL_FIXTURE);
  assert.equal(preview[1].subject, 'Re: CIM / NDA request for Sample Plumbing Co.');
  assert.ok(preview[5].text.includes('Last note from me on Sample Plumbing Co. If it comes back'));
  for (const entry of preview) {
    assert.deepEqual(Object.keys(entry).sort(), ['html', 'subject', 'text', 'variant']);
    assert.ok(entry.html.endsWith(`<p>Best,</p>\n<div>${signatureHtml}</div>`), entry.variant);
  }
});

test('without a signature the email ends with Best, alone (previews only; sending is refused)', () => {
  for (const missing of [null, undefined, { html: '', text: '' }]) {
    const email = renderPursueCimEmail({ kind: 'initial', deal: sampleDeal, signature: missing });
    assert.ok(email.text.endsWith('if that comes first?\n\nBest,'));
    assert.ok(email.html.endsWith('<p>Best,</p>'));
    assertNoFooter(email, 'unsigned');
  }
});

test('unknown kinds are rejected', () => {
  assert.throws(() => renderPursueCimEmail({ kind: 'nope', deal: sampleDeal, signature }), /kind/);
});

test('the wording tag value is read only from exactly one well-formed cim_wording tag', () => {
  const value = 'a'.repeat(64);
  assert.equal(pursueCimWordingTagValue(['cim_touch_id=t', `cim_wording=${value}`]), value);
  for (const tags of [
    [], undefined, null, 'cim_wording=' + value, ['cim_touch_id=t'],
    [`cim_wording=${value}`, `cim_wording=${value}`],
    [`cim_wording=${value}`, `cim_wording=${'b'.repeat(64)}`],
    [`cim_wording=${'g'.repeat(64)}`], [`cim_wording=${'A'.repeat(64)}`],
    [`cim_wording=${'a'.repeat(63)}`], [`cim_wording=${'a'.repeat(65)}`], ['cim_wording='],
    [`cim_wording_x=${value}`], [{ name: 'cim_wording', value }],
  ]) {
    assert.equal(pursueCimWordingTagValue(tags), null, JSON.stringify(tags));
  }
});
