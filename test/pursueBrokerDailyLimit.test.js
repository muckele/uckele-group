// The owner's rule: no more than one automated email a day to one broker, initial emails and
// follow-ups together, across every listing. Real SQLite under a controlled clock; only the Gmail
// mailbox is the fake provider. Times are 2030 America/Los_Angeles (see the sender fixture).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { getOperationsCenter } from '../server/services/operations.js';
import { BROKER_SEND_DAY_JOB_NAME } from '../server/services/pursueBrokerContact.js';
import { PURSUE_GMAIL_FOLLOW_UP_RECIPIENT_CAP } from '../server/services/pursueGmailCapabilities.js';
import { createSupabaseStorage } from '../server/storage/supabase.js';
import { createSenderFixture } from './fixtures/pursueCimSenderFixture.js';
import { BROKER } from './fixtures/pursueCimGmailGateFixture.js';

const MONDAY_0800 = '2030-10-28T15:00:00.000Z';
const MONDAY_0805 = '2030-10-28T15:05:00.000Z';
const MONDAY_1600 = '2030-10-28T23:00:00.000Z';
const TUESDAY_0800 = '2030-10-29T15:00:00.000Z';
const TUESDAY_0805 = '2030-10-29T15:05:00.000Z';
const WEDNESDAY_0805 = '2030-10-30T15:05:00.000Z';
const THURSDAY_0820 = '2030-10-31T15:20:00.000Z';

/** A campaign to the one shared broker, due at `dueAt` (an 08:00 PDT-style UTC instant). */
const toBroker = (suffix, dueAt = MONDAY_0800, broker = BROKER) =>
  ({ suffix, dueAt, dueLocal: local(dueAt), broker });

/** Los Angeles wall time (PDT, UTC-7) of an instant, as due_local stores it. */
function local(iso) {
  return new Date(Date.parse(iso) - 7 * 60 * 60_000).toISOString().slice(0, 19);
}

const sentTo = (fixture) => fixture.mailProvider.sent.map((message) => fixture.database.prepare(`
  SELECT c.id FROM deal_hunter_cim_transmissions tr
  JOIN deal_hunter_cim_campaigns c ON c.conversation_id = tr.conversation_id
  WHERE tr.id = ?`).get(message.transmissionId).id);

const initialTouch = (fixture, suffix) =>
  fixture.row('deal_hunter_cim_campaign_touches', fixture.campaigns[suffix].touchId);

const followUp = (fixture, suffix) => fixture.touches(fixture.campaigns[suffix].campaignId)
  .find((touch) => touch.kind === 'follow-up-1');

/** Moves a campaign's scheduled follow-up-1, as an earlier deferral would leave it overdue. */
function dueFollowUpAt(fixture, suffix, dueAt) {
  fixture.database.prepare(`UPDATE deal_hunter_cim_campaign_touches SET due_at = ?, due_local = ?
    WHERE id = ?`).run(dueAt, local(dueAt), followUp(fixture, suffix).id);
}

/** Initials of `a` (Monday) and `b` (Tuesday) are sent: both listings have a follow-up-1 next. */
async function twoActiveListings(t) {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [toBroker('a'), toBroker('b', TUESDAY_0800)] });
  assert.equal((await fixture.run()).sentInitial, 1);
  fixture.clock.set(TUESDAY_0805);
  assert.equal((await fixture.run()).sentInitial, 1);
  assert.deepEqual(sentTo(fixture), ['campaign-a', 'campaign-b']);
  return fixture;
}

test('initial + initial: two listings for one broker get one email a day, oldest due first, whatever the address case', async (t) => {
  // b has been due since Friday; a only since today. The addresses differ in case only.
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [
    toBroker('a', MONDAY_0800, 'Broker@Example.TEST'), toBroker('b', '2030-10-25T15:00:00.000Z')] });
  const first = await fixture.run();
  assert.equal(first.sentInitial, 1, JSON.stringify(first));
  assert.equal(first.skipped.recipient_daily_limit, 1, JSON.stringify(first));
  assert.deepEqual(sentTo(fixture), ['campaign-b']);
  // The deferred email is untouched: still scheduled, never claimed or prepared.
  assert.deepEqual([initialTouch(fixture, 'a').state, initialTouch(fixture, 'a').row_version],
    ['scheduled', 1]);
  assert.equal(fixture.count('deal_hunter_cim_transmissions'), 1);

  // Later the same day it still waits.
  fixture.clock.set(MONDAY_1600);
  const sameDay = await fixture.run();
  assert.equal(sameDay.sentInitial, 0, JSON.stringify(sameDay));
  assert.equal(sameDay.skipped.recipient_daily_limit, 1);

  // It goes out the next day under the ordinary window rules.
  fixture.clock.set(TUESDAY_0805);
  const nextDay = await fixture.run();
  assert.equal(nextDay.sentInitial, 1, JSON.stringify(nextDay));
  assert.deepEqual(sentTo(fixture), ['campaign-b', 'campaign-a']);
});

test('a +tag form of the address is the same broker for the daily limit', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [
    toBroker('a', MONDAY_0800, 'broker+deals@example.test'), toBroker('b', '2030-10-25T15:00:00.000Z')] });
  const first = await fixture.run();
  assert.equal(first.sentInitial, 1, JSON.stringify(first));
  assert.equal(first.skipped.recipient_daily_limit, 1, JSON.stringify(first));
  assert.deepEqual(sentTo(fixture), ['campaign-b']);
  fixture.clock.set(TUESDAY_0805);
  assert.equal((await fixture.run()).sentInitial, 1);
  // Each listing's email goes to the exact address it was written for.
  assert.deepEqual(fixture.mailProvider.sent.map((message) => message.to),
    [BROKER, 'broker+deals@example.test']);
});

test('a Gmail address with or without dots, at gmail.com or googlemail.com, is one broker for the daily limit', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [
    toBroker('a', '2030-10-28T14:57:00.000Z', 'Jane.Doe@gmail.com'),
    toBroker('b', '2030-10-28T14:58:00.000Z', 'janedoe@googlemail.com'),
    // Dots count everywhere else: these are two brokers.
    toBroker('c', '2030-10-28T14:59:00.000Z', 'jane.doe@firm.test'),
    toBroker('d', MONDAY_0800, 'janedoe@firm.test')] });
  const first = await fixture.run();
  assert.equal(first.sentInitial, 3, JSON.stringify(first));
  assert.equal(first.skipped.recipient_daily_limit, 1, JSON.stringify(first));
  fixture.clock.set(TUESDAY_0805);
  assert.equal((await fixture.run()).sentInitial, 1);
  // Each listing's email goes to the exact address it was written for.
  assert.deepEqual(fixture.mailProvider.sent.map((message) => message.to),
    ['Jane.Doe@gmail.com', 'jane.doe@firm.test', 'janedoe@firm.test', 'janedoe@googlemail.com']);
});

test('follow-up + follow-up: one goes out, the other the next weekday morning', async (t) => {
  const fixture = await twoActiveListings(t);
  // Both are due Wednesday; b has waited a minute longer.
  dueFollowUpAt(fixture, 'b', '2030-10-30T14:59:00.000Z');
  fixture.clock.set(WEDNESDAY_0805);
  const wednesday = await fixture.run();
  assert.equal(wednesday.sentFollowUps, 1, JSON.stringify(wednesday));
  assert.equal(wednesday.skipped.recipient_daily_limit, 1, JSON.stringify(wednesday));
  assert.equal(sentTo(fixture).at(-1), 'campaign-b');
  assert.equal(followUp(fixture, 'a').state, 'scheduled');

  fixture.clock.set(THURSDAY_0820);
  const thursday = await fixture.run();
  assert.equal(thursday.sentFollowUps, 1, JSON.stringify(thursday));
  assert.equal(sentTo(fixture).at(-1), 'campaign-a');
  assert.equal(followUp(fixture, 'a').state, 'accepted');
});

test('the recorded follow-up capacity stays at three per address: the sender holds a broker to one a day', () => {
  assert.equal(PURSUE_GMAIL_FOLLOW_UP_RECIPIENT_CAP, 3);
});

test('a follow-up held for a day still goes out in the next morning window', async (t) => {
  const fixture = await twoActiveListings(t);
  // Wednesday: a's follow-up is due 09:30 and goes at 09:35; b's, due a minute later, waits.
  dueFollowUpAt(fixture, 'a', '2030-10-30T16:30:00.000Z');
  dueFollowUpAt(fixture, 'b', '2030-10-30T16:31:00.000Z');
  fixture.clock.set('2030-10-30T16:35:00.000Z');
  const wednesday = await fixture.run();
  assert.equal(wednesday.sentFollowUps, 1, JSON.stringify(wednesday));
  assert.equal(wednesday.skipped.recipient_daily_limit, 1, JSON.stringify(wednesday));
  assert.equal(sentTo(fixture).at(-1), 'campaign-a');

  // Thursday 08:00, under 24 hours later: b's late follow-up has only the 08:00 hour.
  fixture.clock.set('2030-10-31T15:00:00.000Z');
  const thursday = await fixture.run();
  assert.equal(thursday.sentFollowUps, 1, JSON.stringify(thursday));
  assert.equal(sentTo(fixture).at(-1), 'campaign-b');
});

test('initial + follow-up: the one due first goes, the other waits for the next day', async (t) => {
  // a's follow-up is due Wednesday 08:00, b's initial one minute later.
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [toBroker('a'), toBroker('b', '2030-10-30T15:01:00.000Z')] });
  assert.equal((await fixture.run()).sentInitial, 1);
  fixture.clock.set(WEDNESDAY_0805);
  const wednesday = await fixture.run();
  assert.deepEqual([wednesday.sentInitial, wednesday.sentFollowUps], [0, 1], JSON.stringify(wednesday));
  assert.equal(wednesday.skipped.recipient_daily_limit, 1);
  fixture.clock.set(THURSDAY_0820);
  const thursday = await fixture.run();
  assert.deepEqual([thursday.sentInitial, thursday.sentFollowUps], [1, 0], JSON.stringify(thursday));
  assert.deepEqual(sentTo(fixture), ['campaign-a', 'campaign-a', 'campaign-b']);
});

test('initial + follow-up: an initial email due before the follow-up goes first', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [toBroker('a'), toBroker('b', TUESDAY_0800)] });
  assert.equal((await fixture.run()).sentInitial, 1);
  // Nothing ran on Tuesday, so b's initial has been due a day longer than a's follow-up.
  fixture.clock.set(WEDNESDAY_0805);
  const wednesday = await fixture.run();
  assert.deepEqual([wednesday.sentInitial, wednesday.sentFollowUps], [1, 0], JSON.stringify(wednesday));
  assert.equal(wednesday.skipped.recipient_daily_limit, 1);
});

test('an initial email held back for an older follow-up still goes out when that follow-up cannot', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, replyPollerRuns: false,
    campaigns: [toBroker('a'), toBroker('b', '2030-10-30T15:01:00.000Z')] });
  assert.equal((await fixture.run()).sentInitial, 1);
  fixture.clock.set(WEDNESDAY_0805);
  const wednesday = await fixture.run();
  assert.equal(wednesday.skipped.reply_poller_stale, 1, JSON.stringify(wednesday));
  assert.deepEqual([wednesday.sentInitial, wednesday.sentFollowUps], [1, 0], JSON.stringify(wednesday));
});

test('an ambiguous send may have reached the broker, so it counts for its day', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [toBroker('a', '2030-10-28T14:59:00.000Z'), toBroker('b')] });
  fixture.mailProvider.failNext('ambiguous');
  const monday = await fixture.run();
  assert.deepEqual([monday.ambiguous, monday.sentInitial], [1, 0], JSON.stringify(monday));
  assert.equal(monday.skipped.recipient_daily_limit, 1, JSON.stringify(monday));
  assert.equal(fixture.mailProvider.attempts.length, 1);
  fixture.clock.set(TUESDAY_0805);
  const tuesday = await fixture.run();
  assert.equal(tuesday.sentInitial, 1, JSON.stringify(tuesday));
  assert.deepEqual(sentTo(fixture), ['campaign-b']);
});

test('a send whose outcome was never recorded (provider-pending) counts for its day', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [toBroker('a', '2030-10-28T14:59:00.000Z'), toBroker('b')] });
  let crashed = false;
  const storage = new Proxy(fixture.storage, { get(target, name) {
    if (name === 'finalizeCimTransmission' && !crashed) {
      return async () => { crashed = true; throw new Error('synthetic process death'); };
    }
    const value = target[name];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const summary = await fixture.run({ storage });
  assert.equal(crashed, true);
  assert.equal(fixture.row('deal_hunter_cim_transmissions', initialTouch(fixture, 'a').transmission_id).state,
    'provider-pending');
  assert.equal(summary.skipped.recipient_daily_limit, 1, JSON.stringify(summary));
  assert.equal(fixture.mailProvider.attempts.length, 1);
});

test('a definitive failure never reached the broker, so it does not use up the day', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [toBroker('a', '2030-10-28T14:59:00.000Z'), toBroker('b')] });
  fixture.mailProvider.failNext('definitive-failure');
  const monday = await fixture.run();
  assert.deepEqual([monday.failed, monday.sentInitial], [1, 1], JSON.stringify(monday));
});

/** `storage` with some methods replaced; each replacement gets the real method and its arguments. */
const withStorage = (fixture, replaced) => new Proxy(fixture.storage, { get(target, name) {
  const value = target[name];
  if (typeof value !== 'function') return value;
  return Object.hasOwn(replaced, name)
    ? (...args) => replaced[name](value.bind(target), ...args) : value.bind(target);
} });

test('two runs at the same time send one broker one email, not one each', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [toBroker('a'), toBroker('b')] });
  const runs = await Promise.all([fixture.run(), fixture.run()]);
  assert.equal(fixture.mailProvider.attempts.length, 1, JSON.stringify(runs));
  assert.equal(runs[0].sentInitial + runs[1].sentInitial, 1, JSON.stringify(runs));
  fixture.clock.set(TUESDAY_0805);
  assert.equal((await fixture.run()).sentInitial, 1);
  assert.deepEqual(sentTo(fixture).sort(), ['campaign-a', 'campaign-b']);
});

test('a whole run between another run\'s last check and its send emails no one that run is about to email', async (t) => {
  // The two listings were written to the broker in different forms of one address.
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [
    toBroker('a', MONDAY_0800, 'jane.doe@gmail.com'), toBroker('b', MONDAY_0800, 'janedoe+deals@gmail.com'),
    toBroker('c', MONDAY_0800, 'someone-else@example.test')] });
  let between = null;
  const storage = withStorage(fixture, { issueCimLiveProviderAuthorization: async (issue, command) => {
    if (!between) {
      between = {};
      between = await fixture.run();
    }
    return issue(command);
  } });
  const first = await fixture.run({ storage });
  assert.deepEqual([between.sentInitial, between.skipped.recipient_daily_limit], [1, 1], JSON.stringify(between));
  assert.equal(first.sentInitial, 1, JSON.stringify(first));
  assert.deepEqual(sentTo(fixture).sort(), ['campaign-a', 'campaign-c']);
  // No address in the Job history: only counts and codes.
  assert.ok(!JSON.stringify(fixture.database.prepare('SELECT * FROM scheduled_job_runs').all()).includes('jane'));
});

test('an email refused at the last moment does not use up the broker\'s day', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [toBroker('a')] });
  const refused = await fixture.run({ storage: withStorage(fixture, {
    issueCimLiveProviderAuthorization: async () => ({ issued: false, blockedReason: 'synthetic_refusal' }) }) });
  assert.deepEqual([refused.sentInitial, refused.skipped.synthetic_refusal], [0, 1], JSON.stringify(refused));
  const failed = await fixture.run({ storage: withStorage(fixture, {
    issueCimLiveProviderAuthorization: async () => { throw new Error('synthetic_read_error'); } }) });
  assert.equal(failed.sentInitial, 0, JSON.stringify(failed));
  fixture.clock.set('2030-10-28T15:20:00.000Z');
  assert.equal((await fixture.run()).sentInitial, 1);
});

test('a run that died between its last check and its send leaves that broker without email until the next day', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [toBroker('a'), toBroker('b')] });
  const died = async () => { throw new Error('synthetic process death'); };
  await fixture.run({ storage: withStorage(fixture, {
    issueCimLiveProviderAuthorization: died, transitionScheduledJob: died }) });
  for (const at of ['2030-10-28T15:20:00.000Z', MONDAY_1600]) {
    fixture.clock.set(at);
    const sameDay = await fixture.run();
    assert.equal(sameDay.sentInitial, 0, JSON.stringify(sameDay));
    assert.equal(sameDay.skipped.recipient_daily_limit, 2, JSON.stringify(sameDay));
  }
  fixture.clock.set(TUESDAY_0805);
  assert.equal((await fixture.run()).sentInitial, 1);
});

test('when it is unknown whether a send was recorded, the broker gets nothing more that day', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [toBroker('a'), toBroker('b')] });
  const first = await fixture.run({ storage: withStorage(fixture, {
    authorizeCimProviderPending: async () => { throw new Error('synthetic timeout'); } }) });
  assert.deepEqual([first.skipped.authorization_outcome_unknown, first.skipped.recipient_daily_limit], [1, 1],
    JSON.stringify(first));
  fixture.clock.set(MONDAY_1600);
  assert.equal((await fixture.run()).sentInitial, 0);
  fixture.clock.set(TUESDAY_0805);
  assert.equal((await fixture.run()).sentInitial, 1);
});

test('the limit is read again right before authorization, after the email was prepared', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [toBroker('a'), toBroker('b', TUESDAY_0800)] });
  assert.equal((await fixture.run()).sentInitial, 1);
  // b falls due the same day, and the first read of the day's sends misses a's email.
  fixture.database.prepare(`UPDATE deal_hunter_cim_campaign_touches SET due_at = ?, due_local = ?
    WHERE id = ?`).run(MONDAY_0800, local(MONDAY_0800), fixture.campaigns.b.touchId);
  let stale = true;
  const storage = new Proxy(fixture.storage, { get(target, name) {
    const value = target[name];
    if (name === 'listPursueBrokerContacts') {
      return async (command) => {
        const contacts = await value.call(target, command);
        if (!command?.recipientAddress || !stale) return contacts;
        stale = false;
        return contacts.map((contact) => ({ ...contact, sends: [] }));
      };
    }
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const second = await fixture.run({ storage });
  assert.equal(stale, false);
  assert.equal(second.sentInitial, 0, JSON.stringify(second));
  assert.equal(second.skipped.recipient_daily_limit, 1, JSON.stringify(second));
  assert.equal(fixture.count('deal_hunter_cim_live_provider_authorizations'), 1);
  // The prepared email is not lost: it is recovered and sent the next day.
  fixture.clock.set(TUESDAY_0805);
  const tuesday = await fixture.run();
  assert.equal(tuesday.sentInitial, 1, JSON.stringify(tuesday));
  assert.deepEqual(sentTo(fixture), ['campaign-a', 'campaign-b']);
});

test('a broker with more held emails than one page of due emails does not hide another broker', async (t) => {
  // 101 listings of one broker, all due Monday 08:00, and one of another broker due a minute later.
  const many = Array.from({ length: 101 }, (_, index) => toBroker(`a${String(index).padStart(3, '0')}`));
  const fixture = await createSenderFixture(t, { start: MONDAY_0805,
    campaigns: [...many, toBroker('z', '2030-10-28T15:01:00.000Z', 'sam@other.test')] });
  // The broker's other 100 emails wait for later days; the other broker's goes out now.
  const run = await fixture.run();
  assert.equal(run.sentInitial, 2, JSON.stringify(run));
  assert.equal(run.skipped.recipient_daily_limit, 100, JSON.stringify(run));
  assert.deepEqual(sentTo(fixture), ['campaign-a000', 'campaign-z']);
});

test('Supabase lists the first page of due emails with the _v1 lists and later pages with the _v2 cursor', async () => {
  const calls = [];
  const storage = createSupabaseStorage({ storage: {} }, { client: {
    async rpc(name, args) {
      calls.push([name, args]);
      return { data: [], error: null };
    },
  } });
  const now = '2030-10-28T15:20:00.000Z';
  const after = { dueAt: '2030-10-28T15:00:00+00:00', touchId: 'touch-100' };
  await storage.listDueCimInitialTouches({ now, limit: 100 });
  await storage.listDueCimInitialTouches({ now, limit: 100, after });
  await storage.listDueCimFollowUpTouches({ now, limit: 100, after });
  assert.deepEqual(calls, [
    ['pursue_cim_list_due_initial_touches_v1', { p_now: now, p_limit: 100 }],
    ['pursue_cim_list_due_initial_touches_v2', { p_now: now, p_limit: 100,
      p_after_due_at: after.dueAt, p_after_touch_id: 'touch-100' }],
    ['pursue_cim_list_due_followup_touches_v2', { p_now: now, p_limit: 100,
      p_after_due_at: after.dueAt, p_after_touch_id: 'touch-100' }],
  ]);
  await assert.rejects(storage.listDueCimInitialTouches({ now, after: { dueAt: after.dueAt } }),
    /Invalid Pursue CIM due selection/);
});

test('the one-a-day claims never show in Operations, and never push real job runs out of its list', async (t) => {
  const fixture = await createSenderFixture(t, { start: MONDAY_0805, campaigns: [
    toBroker('a', MONDAY_0800, 'a@firm.test'), toBroker('b', MONDAY_0800, 'b@firm.test'),
    toBroker('c', MONDAY_0800, 'c@firm.test')] });
  const job = async (jobName, jobKey, status) => {
    const nowIso = fixture.clock.peek().toISOString();
    const claimToken = randomUUID();
    const claim = await fixture.storage.claimScheduledJob({ jobKey, jobName, triggeredBy: 'test',
      claimToken, nowIso });
    assert.equal(claim.applied ?? claim.claimed, true);
    if (status) {
      await fixture.storage.transitionScheduledJob({ jobKey, claimToken, expectedStatuses: ['pending'],
        status, lastError: 'boom', nowIso });
    }
  };
  // A real failure, then a morning of sends to more brokers than the list has rows.
  await job('daily-backup', 'daily-backup:1', 'failed');
  assert.equal((await fixture.run()).sentInitial, 3);
  fixture.clock.advance(60_000);
  for (let index = 0; index < 60; index += 1) await job(BROKER_SEND_DAY_JOB_NAME, `claim-${index}`, 'failed');
  // One claim a run still holds.
  await job(BROKER_SEND_DAY_JOB_NAME, 'claim-held');

  const ok = async () => ({});
  const { scheduler } = await getOperationsCenter({ storage: fixture.storage, now: fixture.clock.peek(),
    checks: { sourceHealth: ok, disk: ok, database: ok, backup: ok, emailReadiness: ok, cimAutomation: ok,
      communications: ok, cimIdentity: ok, pursueCim: ok } });
  // The fixture's reply poller ran too.
  assert.deepEqual(scheduler.runs.map((run) => [run.job_name, run.status]).sort(),
    [['daily-backup', 'failed'], ['pursue-cim-reply-poller', 'completed']]);
  assert.deepEqual([scheduler.failures, scheduler.pending, scheduler.error], [1, 0, '']);
});
