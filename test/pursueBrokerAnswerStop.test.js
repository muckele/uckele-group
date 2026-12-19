// The owner's rule: once a broker emails him, whatever it says, nothing automated goes to that
// broker again, on any listing. Real SQLite under a controlled clock; only the Gmail mailbox is
// the fake provider. The owner's whole loop, Request SIM included, is in the end-to-end
// scenarios (test/fixtures/pursueCimEndToEndFixture.js).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

import { createManualCommunication } from '../server/services/communications.js';
import { createGmailCimProvider } from '../server/services/gmailCimProvider.js';
import { encryptRefreshToken } from '../server/services/gmailTokenCrypto.js';
import { getPursueCimReleaseReport } from '../server/services/pursueCimRelease.js';
import { replyFromAddress } from '../server/services/pursueCimReplyClassifier.js';
import { checkPursueBrokerMail, runPursueCimReplyPoll } from '../server/services/pursueCimReplyPoller.js';
import { createSenderFixture } from './fixtures/pursueCimSenderFixture.js';
import { BROKER, SENDER } from './fixtures/pursueCimGmailGateFixture.js';

const MONDAY_0800 = '2030-10-28T15:00:00.000Z';
const MONDAY_0805 = '2030-10-28T15:05:00.000Z';
const MONDAY_1000 = '2030-10-28T17:00:00.000Z';
const TUESDAY_0800 = '2030-10-29T15:00:00.000Z';
const TUESDAY_0805 = '2030-10-29T15:05:00.000Z';
const TUESDAY_1000 = '2030-10-29T17:00:00.000Z';
const WEDNESDAY_0805 = '2030-10-30T15:05:00.000Z';
const THURSDAY_0820 = '2030-10-31T15:20:00.000Z';
const FRIDAY_0820 = '2030-11-01T15:20:00.000Z';
const OTHER = 'sam@otherbrokerage.test';

const local = (iso) => new Date(Date.parse(iso) - 7 * 60 * 60_000).toISOString().slice(0, 19);
const listing = (suffix, dueAt, broker = BROKER) => ({ suffix, dueAt, dueLocal: local(dueAt), broker });

async function world(t, campaigns, { start = MONDAY_0805 } = {}) {
  const fixture = await createSenderFixture(t, { start, campaigns });
  const { database, mailProvider, clock, storage } = fixture;
  const conversation = (suffix) =>
    fixture.row('deal_hunter_broker_conversations', fixture.campaigns[suffix].conversationId);
  const campaign = (suffix) => fixture.row('deal_hunter_cim_campaigns', fixture.campaigns[suffix].campaignId);
  const headers = (from, extra = {}) => ({ from: `Jordan Lee <${from}>`,
    contentType: 'text/plain; charset=UTF-8', ...extra });
  return { ...fixture, conversation, campaign,
    ended: (suffix) => [campaign(suffix).state, campaign(suffix).reason_code],
    touchStates: (suffix) => fixture.touches(fixture.campaigns[suffix].campaignId)
      .map((touch) => [touch.kind, touch.state]),
    replyRows: () => database.prepare(`SELECT * FROM deal_hunter_gmail_reply_messages
      WHERE classification <> 'ours' ORDER BY message_at, gmail_message_id`).all(),
    terminalEvents: () => fixture.count('deal_hunter_cim_terminal_events'),
    sentTo: () => mailProvider.sent.map(({ to }) => to),
    /** The broker answers in a listing's own Gmail thread. */
    replyTo(suffix, bodyPrefix = 'Happy to share.', { from = BROKER, ...extra } = {}) {
      const thread = conversation(suffix).gmail_thread_id;
      const ours = mailProvider.sent.find((message) => message.threadId === thread);
      return mailProvider.injectReply(thread, { internalDate: clock.peek().toISOString(), bodyPrefix,
        headers: headers(from, { inReplyTo: ours.rfcMessageId, references: ours.rfcMessageId, ...extra }) });
    },
    /** The broker starts a new email to the owner. */
    writes(bodyPrefix = 'Calling you about this.', { from = BROKER, at, listMail, ...extra } = {}) {
      return mailProvider.injectNewThread({ bodyPrefix, listMail,
        internalDate: at ?? clock.peek().toISOString(), headers: headers(from, extra) });
    },
    poll: (overrides = {}) => runPursueCimReplyPoll({ storage, mailProvider, now: clock,
      config: fixture.config, ...overrides }) };
}

/** Listings a (sent Monday) and b (sent Tuesday) with one broker, and c with another. */
async function twoListingsSent(t, brokerOfB = BROKER) {
  const w = await world(t, [listing('a', MONDAY_0800), listing('b', TUESDAY_0800, brokerOfB),
    listing('c', MONDAY_0800, OTHER)]);
  assert.equal((await w.run()).sentInitial, 2);
  w.clock.set(TUESDAY_0805);
  assert.equal((await w.run()).sentInitial, 1);
  w.clock.set(TUESDAY_1000);
  return w;
}

/** A store that runs `before(call number, args)` ahead of the named method. */
function intercepting(storage, method, before) {
  let calls = 0;
  return new Proxy(storage, { get(target, name) {
    const value = target[name];
    if (name === method) {
      return async (...args) => {
        calls += 1;
        await before(calls, ...args);
        return value.apply(target, args);
      };
    }
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

const failingOnce = (storage, method) => intercepting(storage, method, (call) => {
  if (call === 1) throw new Error('synthetic process death');
});

/** Wednesday: the listing's follow-up goes out first and Gmail's answer is lost. */
async function ambiguousFollowUp(w, suffix) {
  w.database.prepare(`UPDATE deal_hunter_cim_campaign_touches SET due_at = '2030-10-30T14:59:00.000Z'
    WHERE campaign_id = ? AND kind = 'follow-up-1'`).run(w.campaigns[suffix].campaignId);
  w.clock.set(WEDNESDAY_0805);
  w.mailProvider.failNext('ambiguous');
  const run = await w.run();
  assert.equal(run.ambiguous, 1, JSON.stringify(run));
}

/** The rest of the week: only the other broker (c) is ever written to again. */
async function nothingMoreTo(w, broker = BROKER) {
  const before = w.sentTo().filter((to) => to.toLowerCase() === broker).length;
  for (const at of [WEDNESDAY_0805, THURSDAY_0820, FRIDAY_0820]) {
    if (Date.parse(at) < w.clock.peek().getTime()) continue;
    w.clock.set(at);
    await w.run();
  }
  assert.equal(w.sentTo().filter((to) => to.toLowerCase() === broker).length, before);
}

test('a reply about one listing stops every listing of that broker, whatever the address case', async (t) => {
  const w = await twoListingsSent(t, 'Broker@Example.TEST');
  w.replyTo('a', 'It is under LOI.');
  const summary = await w.poll();
  assert.deepEqual([summary.responded, summary.stoppedElsewhere], [1, 1], JSON.stringify(summary));
  assert.deepEqual(w.ended('a'), ['responded', 'reply_received']);
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
  assert.deepEqual(w.touchStates('b'), [['initial', 'accepted'], ['follow-up-1', 'cancelled-before-provider']]);
  // Another broker's campaign goes on.
  assert.equal(w.campaign('c').state, 'active-follow-up');

  // Polling again changes nothing: every stop is recorded once.
  const events = w.terminalEvents();
  const again = await w.poll();
  assert.deepEqual([again.processed, again.responded, again.stoppedElsewhere], [0, 0, 0]);
  assert.equal(w.terminalEvents(), events);
  await nothingMoreTo(w);
  assert.ok(w.sentTo().filter((to) => to === OTHER).length > 1);
});

test('an email in a new thread stops every listing of that broker', async (t) => {
  const w = await twoListingsSent(t);
  const message = w.writes('No longer available.');
  const summary = await w.poll();
  assert.deepEqual([summary.responded, summary.stoppedElsewhere], [1, 2], JSON.stringify(summary));
  for (const suffix of ['a', 'b']) {
    assert.deepEqual(w.ended(suffix), ['stopped', 'broker_replied_elsewhere']);
    assert.deepEqual(w.touchStates(suffix), [['initial', 'accepted'], ['follow-up-1', 'cancelled-before-provider']]);
  }
  assert.equal(w.campaign('c').state, 'active-follow-up');
  // Gmail was asked only for brokers we emailed. The record holds ids and a fingerprint, no text.
  assert.deepEqual(w.mailProvider.senderChecks.at(-1), [BROKER, OTHER]);
  const [row] = w.replyRows();
  assert.deepEqual([w.replyRows().length, row.gmail_message_id, row.gmail_thread_id, row.classification, row.applied],
    [1, message.id, message.threadId, 'reply', 1]);
  assert.equal(JSON.stringify(row).includes('No longer'), false);
  assert.equal(JSON.stringify(row).includes('@'), false);

  const events = w.terminalEvents();
  const again = await w.poll();
  assert.deepEqual([again.processed, again.stoppedElsewhere, w.terminalEvents()], [0, 0, events]);
  // An answered broker is not asked about again.
  assert.deepEqual(w.mailProvider.senderChecks.at(-1), [OTHER]);
  await nothingMoreTo(w);
});

test('a broker writing from the address without its +tag stops the listing emailed with the tag', async (t) => {
  const w = await twoListingsSent(t, 'broker+deals@example.test');
  w.writes('No longer available.', { from: BROKER });
  const summary = await w.poll();
  assert.equal(summary.stoppedElsewhere, 2, JSON.stringify(summary));
  assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
    [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
  await nothingMoreTo(w);
  assert.equal(w.sentTo().filter((to) => to === 'broker+deals@example.test').length, 1);
});

test('a broker writing from a +tag of the address stops every listing', async (t) => {
  const w = await twoListingsSent(t);
  w.writes('It is under LOI.', { from: 'Broker+Listings@example.test' });
  const summary = await w.poll();
  assert.equal(summary.stoppedElsewhere, 2, JSON.stringify(summary));
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
  await nothingMoreTo(w);
});

/**
 * The production Gmail provider over a stand-in for Google that lists a message only when its From
 * is exactly one of the addresses the search names, and nothing in any thread.
 */
async function realGmail(w, messages) {
  const tokenKey = randomBytes(32).toString('base64');
  const config = { ...w.config, dealHunter: { ...w.config.dealHunter, gmail: { ...w.config.dealHunter.gmail, tokenKey } } };
  await w.storage.saveGmailConnection({ emailAddress: SENDER,
    refreshTokenCiphertext: encryptRefreshToken('refresh-token', tokenKey),
    grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'], historyCheckpoint: '1',
    connectedBy: 'fixture-owner', now: w.clock.peek().toISOString() });
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const raw = messages.map(({ from, text }, index) => ({ id: `real-${index}`, threadId: `real-thread-${index}`,
    internalDate: String(w.clock.peek().getTime()), labelIds: ['INBOX'],
    payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: from }],
      body: { data: Buffer.from(text).toString('base64url') } } }));
  return createGmailCimProvider({ storage: w.storage, config, now: () => w.clock.peek(), fetcher: async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/token') return json({ access_token: 'access-token', expires_in: 3599 });
    if (url.pathname.endsWith('/history')) return json({ historyId: '1' });
    if (!url.pathname.endsWith('/messages')) return json(raw.find(({ id }) => url.pathname.endsWith(`/${id}`)));
    const [, terms] = /^from:\(([^()]*)\) after:\d+$/.exec(url.searchParams.get('q'));
    return json({ messages: raw.filter(({ payload }) =>
      terms.split(' OR ').includes(replyFromAddress(payload.headers[0].value))).map(({ id }) => ({ id })) });
  } });
}

for (const [wrote, from] of [
  ['broker+deals@example.test', 'broker@example.test'],
  ['Broker+Deals@example.test', 'Jordan <BROKER+deals@Example.test>'],
  ['jane.doe@gmail.com', 'janedoe@gmail.com'],
  ['janedoe@gmail.com', 'Jane Doe <Jane.Doe@gmail.com>'],
  ['janedoe+deals@gmail.com', 'jane.doe@googlemail.com'],
]) {
  test(`a new email from ${from} is found by the real mailbox search and stops the listing emailed as ${wrote}`, async (t) => {
    const w = await world(t, [listing('a', MONDAY_0800, wrote), listing('c', MONDAY_0800, OTHER)]);
    assert.equal((await w.run()).sentInitial, 2);
    w.clock.set(MONDAY_1000);
    const summary = await w.poll({ mailProvider: await realGmail(w, [{ from, text: 'It is under LOI.' }]) });
    assert.deepEqual([summary.responded, summary.stoppedElsewhere, summary.brokersUnchecked], [1, 1, 0],
      JSON.stringify(summary));
    assert.deepEqual(w.ended('a'), ['stopped', 'broker_replied_elsewhere']);
    assert.equal(w.campaign('c').state, 'active-follow-up');
  });
}

test('the same name with a dot at another domain is someone else: their email stops nothing', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800, 'janedoe@firm.test')]);
  assert.equal((await w.run()).sentInitial, 1);
  const summary = await w.poll({ mailProvider: await realGmail(w, [{ from: 'jane.doe@firm.test', text: 'Hello.' }]) });
  assert.deepEqual([summary.responded, summary.stoppedElsewhere], [0, 0], JSON.stringify(summary));
  assert.equal(w.campaign('a').state, 'active-follow-up');
});

test('a reply from one form of a Gmail address stops the listing emailed at another form', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800, 'jane.doe@gmail.com'), listing('b', TUESDAY_0800, 'janedoe@gmail.com')]);
  assert.equal((await w.run()).sentInitial, 1);
  w.replyTo('a', 'No longer available.', { from: 'jane.doe@gmail.com' });
  assert.equal((await w.poll()).stoppedElsewhere, 1);
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
  await nothingMoreTo(w, 'janedoe@gmail.com');
});

test('a new email that names no listing is credited to none, and stops them all', async (t) => {
  const w = await twoListingsSent(t);
  const message = w.writes('Call me about your search.', { references: '<unrelated@elsewhere.test>' });
  const summary = await w.poll();
  assert.equal(summary.stoppedElsewhere, 2, JSON.stringify(summary));
  assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
    [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
  // Recorded for the broker, under neither listing.
  const [row] = w.replyRows();
  assert.equal(row.gmail_message_id, message.id);
  assert.equal(['a', 'b'].some((suffix) => row.conversation_id === w.campaigns[suffix].conversationId), false);
  const bundles = await w.storage.listPursuitBundles();
  assert.deepEqual(bundles.flatMap((bundle) => bundle.replies)
    .filter((reply) => reply.gmailMessageId === message.id), []);
  await nothingMoreTo(w);
});

test('a reply with a changed subject starts a new Gmail thread and still answers its own listing', async (t) => {
  const w = await twoListingsSent(t);
  const ours = w.mailProvider.sent.find((message) => message.threadId === w.conversation('a').gmail_thread_id);
  w.writes('See attached.', { inReplyTo: ours.rfcMessageId, references: ours.rfcMessageId });
  const summary = await w.poll();
  assert.deepEqual([summary.responded, summary.stoppedElsewhere], [1, 1], JSON.stringify(summary));
  assert.deepEqual(w.ended('a'), ['responded', 'reply_received']);
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
});

test('an auto-reply or a bounce about one listing leaves the others running', async (t) => {
  const w = await twoListingsSent(t);
  const outOfOffice = { subject: 'Out of office until Monday', autoSubmitted: 'auto-replied' };
  w.replyTo('a', 'Back Monday.', outOfOffice);
  w.writes('Back Monday.', outOfOffice);
  const auto = await w.poll();
  assert.deepEqual([auto.autoReplies, auto.stoppedElsewhere], [2, 0], JSON.stringify(auto));
  assert.deepEqual(['a', 'b'].map((suffix) => w.campaign(suffix).state), ['active-follow-up', 'active-follow-up']);

  w.replyTo('a', 'Delivery failed.', { from: 'mailer-daemon@googlemail.com' });
  const bounce = await w.poll();
  assert.deepEqual([bounce.bounced, bounce.stoppedElsewhere], [1, 0], JSON.stringify(bounce));
  assert.deepEqual(w.ended('a'), ['action-required', 'recipient_bounced']);
  assert.equal(w.campaign('b').state, 'active-follow-up');
  w.clock.set(THURSDAY_0820);
  const run = await w.run();
  assert.ok(run.sentFollowUps >= 1, JSON.stringify(run));
  assert.ok(w.sentTo().filter((to) => to === BROKER).length === 3);
});

test('the listing\'s report counts its automatic replies while its campaign runs', async (t) => {
  const w = await twoListingsSent(t);
  const automaticReplies = async (suffix) => (await getPursueCimReleaseReport({ storage: w.storage,
    opportunityId: w.campaigns[suffix].opportunityId, now: w.clock.peek().toISOString(),
    getPauseStatus: async () => ({ paused: false }) })).automaticReplies;
  assert.equal(await automaticReplies('a'), 0);
  w.replyTo('a', 'Back Monday.', { subject: 'Automatic reply: Acme Plumbing', autoSubmitted: 'auto-generated' });
  w.replyTo('a', 'Back Tuesday.', { subject: 'Out of office', autoSubmitted: 'auto-replied' });
  assert.equal((await w.poll()).autoReplies, 2);
  assert.deepEqual([await automaticReplies('a'), await automaticReplies('b')], [2, 0]);
});

test('the owner writing in one listing\'s thread stops that listing only', async (t) => {
  const w = await twoListingsSent(t);
  w.replyTo('a', 'Jordan, calling you now.', { from: SENDER, messageId: '<CAowner@mail.gmail.com>' });
  const summary = await w.poll();
  assert.deepEqual([summary.ownerReplied, summary.stoppedElsewhere], [1, 0], JSON.stringify(summary));
  assert.deepEqual(w.ended('a'), ['stopped', 'owner_replied']);
  assert.equal(w.campaign('b').state, 'active-follow-up');
});

test('after the owner takes over one listing, a reply in its thread from anyone else still stops the others', async (t) => {
  const w = await twoListingsSent(t);
  w.replyTo('a', 'Jordan, calling you now.', { from: SENDER, messageId: '<CAowner@mail.gmail.com>' });
  assert.equal((await w.poll()).ownerReplied, 1);
  assert.deepEqual(w.ended('a'), ['stopped', 'owner_replied']);
  // The broker's assistant answers in that thread, from an address the app never wrote to.
  w.replyTo('a', 'Jordan asked me to send the NDA.', { from: 'assistant@example.test' });
  const summary = await w.poll();
  assert.equal(summary.stoppedElsewhere, 1, JSON.stringify(summary));
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
  assert.equal(w.campaign('c').state, 'active-follow-up');
  await nothingMoreTo(w);
});

test('an automatic email from the broker\'s own address, like an NDA from their system, stops every listing', async (t) => {
  const w = await twoListingsSent(t);
  w.writes('Please sign the attached NDA.', { autoSubmitted: 'auto-generated' });
  const summary = await w.poll();
  assert.equal(summary.stoppedElsewhere, 2, JSON.stringify(summary));
  assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
    [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
  assert.equal(w.campaign('c').state, 'active-follow-up');
});

// Their CRM answers for them and stamps it as an automatic reply.
for (const stamp of [{ autoSubmitted: 'auto-replied' }, { xAutoreply: 'yes' }, { precedence: 'auto_reply' }]) {
  test(`the broker's "under LOI, sign this NDA" stamped ${JSON.stringify(stamp)} stops every listing`, async (t) => {
    const w = await twoListingsSent(t);
    w.replyTo('a', 'This business is under LOI. For other listings, please sign the attached NDA.',
      { subject: 'Re: CIM / NDA request', ...stamp });
    const summary = await w.poll();
    assert.deepEqual([summary.responded, summary.autoReplies, summary.stoppedElsewhere], [1, 0, 1],
      JSON.stringify(summary));
    assert.deepEqual(w.ended('a'), ['responded', 'reply_received']);
    assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
    await nothingMoreTo(w);
  });
}

for (const [name, body, headers] of [
  // R4: Exchange marks its out-of-office as auto-generated; the subject says what it is.
  ['an out-of-office marked auto-generated', 'I am out of the office until Monday.',
    { subject: 'Automatic reply: Acme Plumbing', autoSubmitted: 'auto-generated' }],
  ['an Outlook out-of-office', 'I am away until Monday.',
    { subject: 'Automatic reply: Acme Plumbing', autoSubmitted: 'auto-generated', xAutoResponseSuppress: 'All',
      xMsExchangeInboxRulesLoop: 'broker@example.test' }],
  ['an Exchange out-of-office with an Away: subject', 'I am away until Monday.',
    { subject: 'Away: Acme Plumbing', autoSubmitted: 'auto-generated', xMsExchangeAutoResponse: 'true' }],
  // R8: a read receipt.
  ['a read receipt', 'Your message was read.',
    { subject: 'Read: Acme Plumbing', contentType: 'multipart/report; report-type=disposition-notification; boundary=x' }],
]) {
  test(`${name} from the broker's own address stops nothing`, async (t) => {
    const w = await twoListingsSent(t);
    w.writes(body, headers);
    const summary = await w.poll();
    assert.deepEqual([summary.autoReplies, summary.responded, summary.stoppedElsewhere], [1, 0, 0],
      JSON.stringify(summary));
    assert.deepEqual(['a', 'b', 'c'].map((suffix) => w.campaign(suffix).state),
      ['active-follow-up', 'active-follow-up', 'active-follow-up']);
  });
}

// A missed reply is worse than a false stop: what a person may have typed always counts.
for (const [name, body, headers] of [
  ['a reply whose subject only looks like an out-of-office', 'Back Monday, but here is the CIM.',
    { subject: 'OOO until Monday' }],
  ['a reply carrying only Outlook\'s X-Auto-Response-Suppress', 'Sending the CIM now.',
    { subject: 'Re: Acme Plumbing', xAutoResponseSuppress: 'All' }],
  ['an Exchange inbox-rule email', 'Please sign the attached NDA.',
    { subject: 'NDA attached', xMsExchangeInboxRulesLoop: 'broker@example.test' }],
]) {
  test(`${name} from the broker's own address stops every listing`, async (t) => {
    const w = await twoListingsSent(t);
    w.writes(body, headers);
    const summary = await w.poll();
    assert.equal(summary.stoppedElsewhere, 2, JSON.stringify(summary));
    assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
      [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
    assert.equal(w.campaign('c').state, 'active-follow-up');
  });
}

test('in a listing\'s thread, an automatic email from the broker answers that listing; one from their e-sign service does not', async (t) => {
  const w = await twoListingsSent(t);
  w.replyTo('a', 'Envelope sent.', { from: 'dse@esign.example.test', autoSubmitted: 'auto-generated' });
  assert.equal((await w.poll()).autoReplies, 1);
  assert.equal(w.campaign('a').state, 'active-follow-up');
  w.replyTo('a', 'Your NDA is attached.', { autoSubmitted: 'auto-generated' });
  const summary = await w.poll();
  assert.deepEqual([summary.responded, summary.stoppedElsewhere], [1, 1], JSON.stringify(summary));
  assert.deepEqual(w.ended('a'), ['responded', 'reply_received']);
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
});

test('mail from someone we never emailed is neither asked for nor recorded', async (t) => {
  const w = await twoListingsSent(t);
  w.writes('Hello.', { from: 'friend@elsewhere.test' });
  const summary = await w.poll();
  assert.deepEqual([summary.responded, summary.stoppedElsewhere, w.replyRows().length], [0, 0, 0]);
  assert.ok(w.mailProvider.senderChecks.every((asked) => !asked.includes('friend@elsewhere.test')));
  assert.equal(w.campaign('a').state, 'active-follow-up');
});

test('an email from before our first one to the broker does not stop anything', async (t) => {
  const w = await twoListingsSent(t);
  w.writes('New listing for you.', { at: MONDAY_0800 });
  const summary = await w.poll();
  assert.deepEqual([summary.responded, summary.stoppedElsewhere, w.replyRows().length], [0, 0, 0]);
  assert.equal(w.campaign('a').state, 'active-follow-up');
  w.clock.set(WEDNESDAY_0805);
  assert.ok((await w.run()).sentFollowUps >= 1);
});

test('a stop word in a new thread also suppresses the broker, as it does in the thread', async (t) => {
  const w = await twoListingsSent(t);
  const message = w.writes('Please remove me.');
  const summary = await w.poll();
  assert.equal(summary.stopped, 1, JSON.stringify(summary));
  // The suppression itself ends both campaigns, under its own reason.
  assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
    [['stopped', 'recipient_suppressed'], ['stopped', 'recipient_suppressed']]);
  const suppression = await w.storage.getActiveEmailSuppression(BROKER);
  assert.deepEqual([suppression.source, suppression.source_event_id], ['gmail-reply', `gmail-message:${message.id}`]);
});

test('a broker\'s newsletter stops their emails but is never read as an opt-out', async (t) => {
  const w = await twoListingsSent(t);
  w.writes('To unsubscribe, click here.', { listMail: true });
  const summary = await w.poll();
  assert.deepEqual([summary.stopped, summary.responded, summary.stoppedElsewhere], [0, 1, 2], JSON.stringify(summary));
  assert.equal(await w.storage.getActiveEmailSuppression(BROKER), null);
});

test('a broker who writes after the listing is pursued, before the app has emailed them, is never emailed', async (t) => {
  // a's first email is due Tuesday; the owner pursued it Monday 08:05.
  const w = await world(t, [listing('a', TUESDAY_0800), listing('c', TUESDAY_0800, OTHER)]);
  w.clock.set(MONDAY_1000);
  w.writes('Calling you about this.');
  w.clock.set(TUESDAY_0805);
  const run = await w.run();
  assert.equal(run.sentInitial, 1, JSON.stringify(run));
  assert.deepEqual(w.sentTo(), [OTHER]);
  assert.deepEqual(w.ended('a'), ['stopped', 'broker_replied_elsewhere']);
  assert.deepEqual(w.touchStates('a'), [['initial', 'cancelled-before-provider']]);
  await nothingMoreTo(w);
});

for (const [source, sentBefore] of [
  ['a Stage 1 CIM request', (w) => w.database.prepare(`INSERT INTO deal_hunter_cim_requests (id, created_at,
    updated_at, deal_key, recipient_email, status, provider_message_id, first_provider_accepted_at)
    VALUES ('stage-1', ?, ?, 'deal:a', 'Broker@Example.test', 'sent', 'resend-1', ?)`)
    .run('2030-10-14T15:00:00.000Z', '2030-10-14T15:00:00.000Z', '2030-10-14T15:00:00.000Z')],
  ['a CRM email', (w) => w.database.prepare(`INSERT INTO crm_communications (id, direction, channel, source,
    to_addresses, delivery_state, occurred_at, created_at, updated_at)
    VALUES ('crm-1', 'outbound', 'email', 'crm', '["broker@example.test"]', 'delivered', ?, ?, ?)`)
    .run('2030-10-14T15:00:00.000Z', '2030-10-14T15:00:00.000Z', '2030-10-14T15:00:00.000Z')],
]) {
  test(`a broker who answered ${source} the app sent before the listing was pursued is never emailed`, async (t) => {
    const w = await world(t, [listing('a', MONDAY_0800)]);
    sentBefore(w);
    w.writes('Thanks, it is under LOI.', { at: '2030-10-20T15:00:00.000Z' });
    const run = await w.run();
    assert.equal(run.sentInitial, 0, JSON.stringify(run));
    assert.deepEqual(w.ended('a'), ['stopped', 'broker_replied_elsewhere']);
    assert.equal(w.mailProvider.attempts.length, 0);
  });
}

test('mail from before the listing was pursued, with no earlier email from the app, does not count', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800)]);
  // A Stage 1 request that never reached the provider is no email sent.
  w.database.prepare(`INSERT INTO deal_hunter_cim_requests (id, created_at, updated_at, deal_key,
    recipient_email, status) VALUES ('stage-1', ?, ?, 'deal:a', ?, 'failed')`)
    .run('2030-10-14T15:00:00.000Z', '2030-10-14T15:00:00.000Z', BROKER);
  w.writes('New listing for you.', { at: '2030-10-20T15:00:00.000Z' });
  assert.equal((await w.run()).sentInitial, 1);
});

test('the sender checks for broker mail itself before it sends anything', async (t) => {
  // b is due, and nothing has polled since the broker wrote.
  const w = await world(t, [listing('a', MONDAY_0800), listing('b', TUESDAY_0800), listing('c', TUESDAY_0800, OTHER)]);
  assert.equal((await w.run()).sentInitial, 1);
  w.clock.set(MONDAY_1000);
  w.writes('Let us talk.');
  w.clock.set(TUESDAY_0805);
  const run = await w.run();
  assert.equal(run.sentInitial, 1, JSON.stringify(run));
  assert.deepEqual(w.sentTo(), [BROKER, OTHER]);
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
  assert.deepEqual(w.touchStates('b'), [['initial', 'cancelled-before-provider']]);
  await nothingMoreTo(w);
});

test('a run with nothing due does not read the mailbox', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800)]);
  assert.equal((await w.run()).sentInitial, 1);
  const checks = w.mailProvider.senderChecks.length;
  w.clock.set(MONDAY_1000);
  await w.run();
  assert.equal(w.mailProvider.senderChecks.length, checks);
});

test('an email that falls due only after the mail check point waits for the next run', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800)]);
  // Nothing is due when the run decides whether to check the mailbox; the email is due a moment
  // later, when the run lists what to send.
  let lists = 0;
  const storage = new Proxy(w.storage, { get(target, name) {
    const value = target[name];
    if (name !== 'listDueCimInitialTouches') return typeof value === 'function' ? value.bind(target) : value;
    return async (...args) => (++lists === 1 ? [] : value.apply(target, args));
  } });
  const run = await w.run({ storage });
  assert.equal(run.sentInitial, 0, JSON.stringify(run));
  assert.deepEqual([w.mailProvider.attempts.length, w.mailProvider.senderChecks.length], [0, 0]);
  // The next run sends.
  w.clock.set(MONDAY_1000);
  assert.equal((await w.run()).sentInitial, 1);
});

for (const [name, breakCheck] of [
  ['the search for new broker mail', (w) => { w.mailProvider.failSenderCheckNext(); return {}; }],
  ['the thread read', (w) => ({ mailProvider: { ...w.mailProvider, listThreadChanges: async () => {
    throw Object.assign(new Error('gmail_history_failed'), { code: 'gmail_history_failed' });
  } } })],
  ['recording what was found', (w) => {
    w.writes('Hello.', { from: OTHER });
    return { storage: failingOnce(w.storage, 'recordGmailReplyMessage') };
  }],
  ['reading what each broker was sent', (w) => ({ storage: failingOnce(w.storage, 'listPursueBrokerContacts') })],
]) {
  test(`when ${name} fails, nothing is sent in that run, initial emails included`, async (t) => {
    // Wednesday: a's follow-up and b's initial are both due, to two brokers.
    const w = await world(t, [listing('c', MONDAY_0800, OTHER), listing('b', '2030-10-30T15:00:00.000Z')]);
    assert.equal((await w.run()).sentInitial, 1);
    w.clock.set(WEDNESDAY_0805);
    const held = await w.run(breakCheck(w));
    assert.deepEqual([held.sentInitial, held.sentFollowUps, held.stoppedFor], [0, 0, 'broker_mail_check_failed'],
      JSON.stringify(held));
    assert.equal(held.skipped.broker_mail_check_failed, 1);
    assert.equal(w.mailProvider.attempts.length, 1);
    // The next run tries again and sends.
    w.clock.set('2030-10-30T15:20:00.000Z');
    const next = await w.run();
    assert.equal(next.stoppedFor, undefined, JSON.stringify(next));
    assert.equal(next.sentInitial, 1, JSON.stringify(next));
  });
}

test('a broker whose mail cannot be searched is held alone; the other brokers are still checked', async (t) => {
  const w = await twoListingsSent(t);
  w.writes('Not interested.', { from: OTHER });
  w.mailProvider.failSenderCheckFor(BROKER);
  const summary = await w.poll();
  assert.deepEqual([summary.brokersUnchecked, summary.stoppedElsewhere], [1, 1], JSON.stringify(summary));
  assert.deepEqual(w.ended('c'), ['stopped', 'broker_replied_elsewhere']);
  assert.equal(w.campaign('a').state, 'active-follow-up');
});

test('when one broker\'s mail cannot be checked, only that broker\'s email waits', async (t) => {
  // Wednesday: a's follow-up (BROKER) and c's follow-up (OTHER) are both due.
  const w = await twoListingsSent(t);
  w.clock.set(WEDNESDAY_0805);
  w.mailProvider.failSenderCheckFor(BROKER);
  const run = await w.run();
  assert.equal(run.stoppedFor, undefined, JSON.stringify(run));
  assert.equal(run.sentFollowUps, 1, JSON.stringify(run));
  assert.ok(run.skipped.broker_mail_unchecked >= 1, JSON.stringify(run));
  // However many of the broker's emails waited, it is one broker the run couldn't check.
  assert.equal(run.brokersUnchecked, 1, JSON.stringify(run));
  assert.equal(w.sentTo().at(-1), OTHER);
  // Checked again in the next run, the broker gets their email.
  w.clock.set('2030-10-30T15:20:00.000Z');
  const next = await w.run();
  assert.equal(next.sentFollowUps, 1, JSON.stringify(next));
  assert.equal(w.sentTo().at(-1), BROKER);
});

for (const [name, contactsFor] of [
  ['finds no broker at all', () => []],
  ['finds the broker without the listing being emailed', (contacts) =>
    contacts.map((contact) => ({ ...contact, openCampaigns: [] }))],
]) {
  test(`when the check right before authorization ${name}, that broker's email waits`, async (t) => {
    const w = await world(t, [listing('a', '2030-10-28T14:59:00.000Z'), listing('c', MONDAY_0800, OTHER)]);
    // Only the check's own read is wrong: it is the second read of this broker after preparation
    // (the sender's records read comes first).
    let reads = null;
    const storage = new Proxy(intercepting(w.storage, 'prepareCimTransmission', (call) => {
      if (call === 1) reads = 0;
    }), { get(target, method) {
      const value = target[method];
      if (method !== 'listPursueBrokerContacts') return value;
      return async (command) => {
        const contacts = await value(command);
        if (reads === null || command?.recipientAddress !== BROKER) return contacts;
        reads += 1;
        return reads === 2 ? contactsFor(contacts) : contacts;
      };
    } });
    const run = await w.run({ storage });
    assert.equal(reads >= 2, true);
    assert.deepEqual(w.sentTo(), [OTHER], JSON.stringify(run));
    assert.equal(run.skipped.broker_mail_unchecked, 1, JSON.stringify(run));
    // Last runs says how many brokers were not emailed because of this.
    assert.equal(run.brokersUnchecked, 1, JSON.stringify(run));
    w.clock.set('2030-10-28T15:20:00.000Z');
    assert.equal((await w.run()).sentInitial, 1);
    assert.deepEqual(w.sentTo(), [OTHER, BROKER]);
  });
}

test('a broker the app has no listing for is not "checked"; one who already answered is', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800)]);
  const check = (address) => checkPursueBrokerMail({ storage: w.storage, mailProvider: w.mailProvider,
    now: () => w.clock.peek(), config: w.config, address });
  assert.equal(await check('nobody@example.test'), false);
  assert.equal(await check(BROKER), true);
  w.writes('It is under LOI.');
  assert.equal(await check(BROKER), true);
  assert.deepEqual(w.ended('a'), ['stopped', 'broker_replied_elsewhere']);
  // Nothing is left to ask about, and the records already refuse this broker (broker_already_replied).
  assert.equal(await check(BROKER), true);
});

test('an address the mailbox search cannot take is never emailed, and holds no one else', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800, '-jordan@example.test'), listing('c', MONDAY_0800, OTHER)]);
  const run = await w.run();
  assert.equal(run.stoppedFor, undefined, JSON.stringify(run));
  assert.equal(run.sentInitial, 1, JSON.stringify(run));
  assert.equal(run.skipped.broker_address_unsearchable, 1, JSON.stringify(run));
  assert.deepEqual(w.sentTo(), [OTHER]);
  assert.equal(w.touchStates('a')[0][1], 'scheduled');
  // The run says how many brokers it couldn't check, and the listing says why it waits.
  assert.equal(run.brokersUnchecked, 1, JSON.stringify(run));
  const report = (suffix) => getPursueCimReleaseReport({ storage: w.storage,
    opportunityId: w.campaigns[suffix].opportunityId, now: w.clock.peek().toISOString(),
    getPauseStatus: async () => ({ paused: false }) });
  assert.equal((await report('a')).recipientAuthority.searchable, false);
  assert.deepEqual((await report('a')).hold, ['address-unsearchable']);
  assert.equal((await report('c')).recipientAuthority.searchable, true);
});

test('a broker who writes after the run\'s mail check is caught by the check right before authorization', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800), listing('b', TUESDAY_0800)]);
  assert.equal((await w.run()).sentInitial, 1);
  w.clock.set(TUESDAY_0805);
  // The broker's email arrives while b is being prepared, after the run's own check.
  const storage = intercepting(w.storage, 'prepareCimTransmission', (call) => {
    if (call === 1) w.writes('It is under LOI.');
  });
  const run = await w.run({ storage });
  assert.equal(run.sentInitial, 0, JSON.stringify(run));
  assert.equal(run.skipped.broker_already_replied, 1, JSON.stringify(run));
  assert.equal(w.mailProvider.attempts.length, 1);
  assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
    [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
  assert.deepEqual(w.database.prepare('SELECT state FROM deal_hunter_cim_transmissions WHERE conversation_id = ?')
    .all(w.campaigns.b.conversationId).map(({ state }) => state), ['cancelled-before-provider']);
  // That check asked Gmail about this one broker only.
  assert.deepEqual(w.mailProvider.senderChecks.at(-1), [BROKER]);
  await nothingMoreTo(w);
});

for (const [name, breakCheck] of [
  ['cannot search this broker\'s mail', (w) => w.mailProvider.failSenderCheckFor(BROKER)],
  ['cannot reach the mailbox', (w) => w.mailProvider.failSenderCheckNext()],
]) {
  test(`when the check right before authorization ${name}, only that broker's email waits`, async (t) => {
    // a (BROKER) is due first, then c (another broker).
    const w = await world(t, [listing('a', '2030-10-28T14:59:00.000Z'), listing('c', MONDAY_0800, OTHER)]);
    const storage = intercepting(w.storage, 'prepareCimTransmission', (call) => {
      if (call === 1) breakCheck(w);
    });
    const run = await w.run({ storage });
    assert.equal(run.stoppedFor, undefined, JSON.stringify(run));
    assert.equal(run.skipped.broker_mail_unchecked, 1, JSON.stringify(run));
    assert.equal(run.brokersUnchecked, 1, JSON.stringify(run));
    assert.equal(run.sentInitial, 1, JSON.stringify(run));
    assert.deepEqual(w.sentTo(), [OTHER]);
    // a keeps its prepared email, and goes once its claim lapses and the broker is checked.
    w.clock.set('2030-10-28T15:20:00.000Z');
    assert.equal((await w.run()).sentInitial, 1);
    assert.deepEqual(w.sentTo(), [OTHER, BROKER]);
  });
}

test('an answer recorded after an email was prepared is caught right before authorization', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800), listing('b', TUESDAY_0800)]);
  assert.equal((await w.run()).sentInitial, 1);
  w.clock.set(TUESDAY_0805);
  // The reply poller records the broker's email while b is being prepared.
  const storage = intercepting(w.storage, 'prepareCimTransmission', async () => {
    await w.storage.recordGmailReplyMessage({ gmailMessageId: 'mid-run', gmailThreadId: 'mid-run-thread',
      conversationId: w.campaigns.a.conversationId, classification: 'reply', fromFingerprint: null,
      messageAt: TUESDAY_0805, applied: true, now: TUESDAY_0805 });
  });
  const run = await w.run({ storage });
  assert.equal(run.sentInitial, 0, JSON.stringify(run));
  assert.equal(run.skipped.broker_already_replied, 1, JSON.stringify(run));
  assert.equal(w.mailProvider.attempts.length, 1);
  const [touch] = w.touches(w.campaigns.b.campaignId);
  assert.equal(w.row('deal_hunter_cim_transmissions', touch.transmission_id).state, 'prepared');

  // The next poll stops the campaign and cancels the email that was prepared but never authorized.
  assert.equal((await w.poll()).stoppedElsewhere, 2);
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
  assert.equal(w.row('deal_hunter_cim_transmissions', touch.transmission_id).state, 'cancelled-before-provider');
  await nothingMoreTo(w);
});

test('an answer recorded in the CRM after an email was prepared is caught right before authorization', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800), listing('b', TUESDAY_0800)]);
  assert.equal((await w.run()).sentInitial, 1);
  w.clock.set(TUESDAY_0805);
  const storage = intercepting(w.storage, 'prepareCimTransmission', async () => {
    const logged = await createManualCommunication({ submissionId: w.campaign('a').crm_submission_id,
      storage: w.storage, actor: 'owner', input: { direction: 'inbound', channel: 'email',
        subject: 'Re: your listing', body: "It's under LOI", fromAddress: BROKER, occurredAt: TUESDAY_0805 } });
    assert.equal(logged.ok, true, JSON.stringify(logged));
  });
  const run = await w.run({ storage });
  assert.equal(run.sentInitial, 0, JSON.stringify(run));
  assert.equal(run.skipped.broker_already_replied, 1, JSON.stringify(run));
  assert.equal(w.mailProvider.attempts.length, 1);
  assert.equal((await w.poll()).stoppedElsewhere, 2);
  assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
    [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
  const [event] = w.database.prepare(`SELECT evidence_type, evidence_id FROM deal_hunter_cim_terminal_events
    WHERE campaign_id = ?`).all(w.campaigns.b.campaignId);
  assert.equal(event.evidence_type, 'recorded-broker-answer');
  assert.match(event.evidence_id, /^crm-communication:[0-9a-f-]{36}$/);
  await nothingMoreTo(w);
});

test('a listing whose last email is ambiguous stops too, and stays stopped', async (t) => {
  const w = await twoListingsSent(t);
  await ambiguousFollowUp(w, 'a');
  assert.equal(w.campaign('a').state, 'provider-ambiguous');
  w.writes('It is under LOI.');
  const summary = await w.poll();
  assert.equal(summary.stoppedElsewhere, 2, JSON.stringify(summary));
  assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
    [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
  await nothingMoreTo(w);
});

test('a reply to the ambiguous listing itself waits for it, while the broker\'s other listing stops now', async (t) => {
  const w = await twoListingsSent(t);
  await ambiguousFollowUp(w, 'a');
  assert.equal(w.conversation('a').state, 'provider-ambiguous');
  w.replyTo('a', 'No longer available.');
  const summary = await w.poll();
  assert.deepEqual([summary.pending, summary.stoppedElsewhere], [1, 1], JSON.stringify(summary));
  // It is never called answered elsewhere: this is the listing they answered.
  assert.equal(w.campaign('a').state, 'provider-ambiguous');
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
  await nothingMoreTo(w);
});

for (const method of ['appendCimTerminalEvent', 'recordGmailReplyMessage']) {
  test(`a poll that dies at ${method} is finished by the next one, once`, async (t) => {
    const w = await twoListingsSent(t);
    w.writes('It is under LOI.');
    await w.poll({ storage: failingOnce(w.storage, method) }).catch(() => {});
    await w.poll();
    assert.deepEqual(['a', 'b'].map((suffix) => w.ended(suffix)),
      [['stopped', 'broker_replied_elsewhere'], ['stopped', 'broker_replied_elsewhere']]);
    assert.equal(w.replyRows().length, 1);
    const events = w.terminalEvents();
    await w.poll();
    assert.equal(w.terminalEvents(), events);
  });
}

test('thread replies are applied even when the search for new broker mail fails', async (t) => {
  const w = await twoListingsSent(t);
  w.replyTo('a');
  w.mailProvider.failSenderCheckNext();
  await assert.rejects(w.poll(), { code: 'gmail_broker_check_failed' });
  assert.deepEqual(w.ended('a'), ['responded', 'reply_received']);
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
});

test('a broker who answered before messages were logged stays answered', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800), listing('b', TUESDAY_0800)]);
  assert.equal((await w.run()).sentInitial, 1);
  // An older reply, applied without a message record and before other listings were stopped.
  w.replyTo('a');
  // (Reading the contacts fails once the reply is applied.)
  await assert.rejects(w.poll({ storage: intercepting(w.storage, 'listPursueBrokerContacts', () => {
    if (w.campaign('a').state === 'responded') throw new Error('synthetic read failure');
  }) }));
  w.database.prepare('DELETE FROM deal_hunter_gmail_reply_messages').run();
  const [contact] = await w.storage.listPursueBrokerContacts({ recipientAddress: BROKER });
  assert.deepEqual([contact.responded, contact.answers.length, contact.openCampaigns.length], [true, 0, 1]);
  w.clock.set(TUESDAY_0805);
  const run = await w.run();
  assert.equal(run.sentInitial, 0, JSON.stringify(run));
  assert.deepEqual(w.ended('b'), ['stopped', 'broker_replied_elsewhere']);
});

test('a deal the owner closed in the tracker is not emailed, even while its stop keeps failing', async (t) => {
  const w = await world(t, [listing('a', MONDAY_0800)]);
  const { opportunityId } = w.campaigns.a;
  w.database.prepare(`INSERT INTO deal_hunter_pursuit_stage_events (id, idempotency_key, request_digest, opportunity_id,
    previous_event_id, kind, from_stage, stage, actor, policy_version, created_at)
    VALUES ('passed-1', 'key-passed', ?, ?, 'genesis', 'stage-move', 'cim-requested', 'passed', 'owner',
      'pursuit-tracker-v1', ?)`).run('a'.repeat(64), opportunityId, MONDAY_0805);
  const failing = new Proxy(w.storage, { get(target, name) {
    if (name === 'appendCimTerminalEvent') return async () => { throw new Error('synthetic failure'); };
    return typeof target[name] === 'function' ? target[name].bind(target) : target[name];
  } });
  const held = await w.run({ storage: failing });
  assert.deepEqual([held.sentInitial, held.skipped.broker_mail_unchecked], [0, 1], JSON.stringify(held));
  assert.deepEqual(w.sentTo(), []);
  await w.poll();
  assert.deepEqual(w.ended('a'), ['stopped', 'campaign_stopped']);
  await nothingMoreTo(w);
});
