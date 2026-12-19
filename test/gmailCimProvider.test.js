import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSqliteStorage } from '../server/storage/sqlite.js';
import { encryptRefreshToken } from '../server/services/gmailTokenCrypto.js';
import { assertCimMailProvider } from '../server/services/cimMailProvider.js';
import { GMAIL_REQUEST_TIMEOUT_MS, createGmailCimProvider } from '../server/services/gmailCimProvider.js';
import { buildRfc5322Message } from '../server/services/rfc5322.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REFRESH_TOKEN = '1//refresh-token-secret-value';
const ACCESS_TOKEN = 'ya29.access-token-secret-value';
const CLIENT_SECRET = 'client-secret-value';
const SECRETS = [REFRESH_TOKEN, ACCESS_TOKEN, CLIENT_SECRET];
const at = '2026-11-03T15:00:00.000Z';
const METADATA_HEADERS = ['From', 'Message-ID', 'In-Reply-To', 'References', 'Auto-Submitted',
  'X-Autoreply', 'X-Autorespond', 'Precedence', 'Content-Type', 'Subject', 'X-Auto-Response-Suppress',
  'X-MS-Exchange-Inbox-Rules-Loop'];

function makeConfig(overrides = {}) {
  return {
    server: { origin: 'https://app.uckele.test', outboundRequestTimeoutMs: 1000 },
    dealHunter: {
      gmail: {
        clientId: 'client-id.apps.googleusercontent.com',
        clientSecret: CLIENT_SECRET,
        senderAddress: 'Owner@Domain.com',
        tokenKey: randomBytes(32).toString('base64'),
        ...overrides,
      },
    },
  };
}

function openStorage(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-gmail-cim-provider-'));
  const storage = createSqliteStorage({ storage: { sqlitePath: path.join(directory, 'gmail.sqlite') },
    protection: { rateLimitRetentionMs: 0 } });
  t.after(() => {
    storage.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return storage;
}

async function connect(storage, config, { emailAddress = 'owner@domain.com', tokenOkAt = null } = {}) {
  await storage.saveGmailConnection({
    emailAddress,
    refreshTokenCiphertext: encryptRefreshToken(REFRESH_TOKEN, config.dealHunter.gmail.tokenKey),
    grantedScopes: ['https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/gmail.readonly'],
    historyCheckpoint: '100',
    connectedBy: 'admin',
    now: '2026-11-03T12:00:00.000Z',
  });
  if (tokenOkAt) await storage.recordGmailTokenCheck({ ok: true, now: tokenOkAt });
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A Google stand-in: the token endpoint plus a per-test Gmail route table, recording every call. */
function fakeGoogle(route = () => undefined, { refresh = 'ok' } = {}) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const call = { url: new URL(String(url)), method: init.method || 'GET', headers: init.headers || {},
      body: init.body, signal: init.signal };
    calls.push(call);
    if (String(url) === TOKEN_URL) {
      if (refresh === 'invalid_grant') {
        return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      }
      if (refresh === 'network') throw new TypeError('fetch failed');
      if (refresh === '503') return json(503, { error: 'backend_error' });
      return json(200, { access_token: ACCESS_TOKEN, expires_in: 3599, token_type: 'Bearer' });
    }
    const response = await route(call);
    if (response === undefined) throw new Error(`unexpected fetch ${url}`);
    return response;
  };
  return { fetcher, calls, gmailCalls: () => calls.filter((call) => String(call.url) !== TOKEN_URL) };
}

function provider({ storage, config, google }) {
  return createGmailCimProvider({ storage, config, fetcher: google.fetcher, now: () => new Date(at) });
}

function decodeRaw(raw) {
  assert.match(raw, /^[A-Za-z0-9_-]+$/, 'raw is base64url without padding');
  return Buffer.from(raw, 'base64url').toString('utf8');
}

/** Splits an RFC 5322 message into unfolded header lines. */
function headerLines(message) {
  const head = message.slice(0, message.indexOf('\r\n\r\n'));
  assert.doesNotMatch(head.replace(/\r\n/g, ''), /[\r\n]/, 'no bare CR or LF in the header block');
  return head.replace(/\r\n[ \t]/g, ' ').split('\r\n');
}

function header(message, name) {
  const prefix = `${name.toLowerCase()}:`;
  const lines = headerLines(message).filter((line) => line.toLowerCase().startsWith(prefix));
  return lines.map((line) => line.slice(prefix.length).trim());
}

function decodeEncodedWords(value) {
  return value.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=\s*/g,
    (_, data) => Buffer.from(data, 'base64').toString('utf8')).trim();
}

function assertNoSecrets(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, 'no secret leaks');
}

const followUp = {
  transmissionId: 'tx-follow-1',
  to: { name: 'Broker Bob', address: 'bob@brokerage.com' },
  from: { name: 'Matt Uckele', address: 'owner@domain.com' },
  subject: 'Re: Acme Widgets',
  text: 'Hello again.',
  html: '<p>Hello again.</p>',
  threadId: '18c0ffee12345678',
  inReplyTo: '<tx-initial-1@domain.com>',
  references: ['<tx-initial-1@domain.com>'],
};

test('provider satisfies the CIM mail provider interface and is named gmail', (t) => {
  const storage = openStorage(t);
  const gmail = provider({ storage, config: makeConfig(), google: fakeGoogle() });
  assert.equal(assertCimMailProvider(gmail), gmail);
  assert.equal(gmail.name, 'gmail');
  assert.throws(() => assertCimMailProvider({ ...gmail, findSent: undefined }), /findSent/);
  assert.throws(() => assertCimMailProvider(null), /cim_mail_provider_invalid/);
});

test('send posts base64url raw with threadId for follow-ups and our Message-ID header', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = fakeGoogle((call) => {
    if (call.url.href === `${API}/messages/send`) return json(200, { id: 'msg-200', threadId: followUp.threadId });
    return undefined;
  });
  const result = await provider({ storage, config, google }).send(followUp);

  assert.deepEqual(result, { outcome: 'accepted', messageId: 'msg-200', threadId: followUp.threadId,
    rfcMessageId: '<tx-follow-1@domain.com>', code: 'accepted' });
  assertNoSecrets(result);
  const [send] = google.gmailCalls();
  assert.equal(send.method, 'POST');
  assert.equal(send.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(send.headers['Content-Type'], 'application/json');
  assert.ok(send.signal instanceof AbortSignal);
  const body = JSON.parse(send.body);
  assert.deepEqual(Object.keys(body).sort(), ['raw', 'threadId']);
  assert.equal(body.threadId, followUp.threadId);
  const message = decodeRaw(body.raw);
  assert.deepEqual(header(message, 'Message-ID'), ['<tx-follow-1@domain.com>']);
  assert.deepEqual(header(message, 'In-Reply-To'), ['<tx-initial-1@domain.com>']);
  assert.deepEqual(header(message, 'References'), ['<tx-initial-1@domain.com>']);
  assert.deepEqual(header(message, 'From'), ['"Matt Uckele" <owner@domain.com>']);
  assert.deepEqual(header(message, 'To'), ['"Broker Bob" <bob@brokerage.com>']);
  assert.deepEqual(header(message, 'Subject'), ['Re: Acme Widgets']);
  assert.deepEqual(header(message, 'Date'), ['Tue, 03 Nov 2026 15:00:00 +0000']);
  assert.deepEqual(header(message, 'MIME-Version'), ['1.0']);
  assert.match(header(message, 'Content-Type')[0], /^multipart\/alternative; boundary="[^"]+"$/);
  const boundary = header(message, 'Content-Type')[0].match(/boundary="([^"]+)"/)[1];
  const parts = message.split(`--${boundary}`);
  assert.equal(parts.length, 4, 'preamble, two parts, closing delimiter');
  assert.ok(parts[3].startsWith('--'));
  const decodePart = (part) => Buffer.from(part.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64')
    .toString('utf8');
  assert.match(parts[1], /Content-Type: text\/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64/);
  assert.equal(decodePart(parts[1]), 'Hello again.');
  assert.match(parts[2], /Content-Type: text\/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64/);
  assert.equal(decodePart(parts[2]), '<p>Hello again.</p>');

  const initialGoogle = fakeGoogle((call) => (call.url.pathname.endsWith('/messages/send')
    ? json(200, { id: 'msg-201', threadId: 'thread-new' }) : undefined));
  const initial = await provider({ storage, config, google: initialGoogle }).send({
    transmissionId: 'tx-initial-1', to: 'bob@brokerage.com', from: 'owner@domain.com',
    subject: 'Acme Widgets', text: 'Hello.',
  });
  assert.equal(initial.outcome, 'accepted');
  assert.equal(initial.threadId, 'thread-new');
  const initialBody = JSON.parse(initialGoogle.gmailCalls()[0].body);
  assert.deepEqual(Object.keys(initialBody), ['raw']);
  const initialMessage = decodeRaw(initialBody.raw);
  assert.deepEqual(header(initialMessage, 'Message-ID'), ['<tx-initial-1@domain.com>']);
  assert.deepEqual(header(initialMessage, 'In-Reply-To'), []);
  assert.deepEqual(header(initialMessage, 'References'), []);
  assert.deepEqual(header(initialMessage, 'Content-Type'), ['text/plain; charset=UTF-8']);
});

test('each status maps to the documented outcome', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  assert.equal(GMAIL_REQUEST_TIMEOUT_MS, 30_000);
  const timeoutError = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const cases = [
    [() => json(200, { id: 'msg-1', threadId: 'thread-1' }), 'accepted', 'accepted'],
    [() => json(400, { error: { code: 400, message: 'Invalid To header' } }), 'definitive-failure', 'gmail_400'],
    [() => json(404, { error: { code: 404, message: 'Requested entity was not found.' } }),
      'definitive-failure', 'gmail_404'],
    [() => json(403, { error: { code: 403, errors: [{ reason: 'forbidden' }] } }),
      'definitive-failure', 'gmail_403'],
    [() => json(429, { error: { code: 429, message: 'Too many requests' } }), 'quota', 'gmail_429'],
    [() => json(401, { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } }),
      'not-attempted', 'gmail_token_invalid'],
    [() => json(403, { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }),
      'not-attempted', 'gmail_access_denied'],
    [() => json(403, { error: { code: 403, errors: [{ reason: 'authError' }] } }),
      'not-attempted', 'gmail_access_denied'],
    [() => json(403, { error: { code: 403, errors: [{ reason: 'domainPolicy' }] } }),
      'definitive-failure', 'gmail_403'],
    [() => json(500, { error: { code: 500, message: 'Backend Error' } }), 'ambiguous', 'gmail_500'],
    [() => json(503, { error: { code: 503 } }), 'ambiguous', 'gmail_503'],
    [() => new Response('<html>bad gateway</html>', { status: 502 }), 'ambiguous', 'gmail_502'],
    [() => json(200, { threadId: 'thread-1' }), 'ambiguous', 'gmail_response_invalid'],
    [() => new Response('not json', { status: 200 }), 'ambiguous', 'gmail_response_invalid'],
    [() => { throw new TypeError('fetch failed'); }, 'ambiguous', 'gmail_network_error'],
    [() => { throw timeoutError; }, 'ambiguous', 'gmail_timeout'],
  ];
  for (const [respond, outcome, code] of cases) {
    const google = fakeGoogle((call) => (call.url.pathname.endsWith('/messages/send') ? respond() : undefined));
    const result = await provider({ storage, config, google }).send({ ...followUp, threadId: undefined });
    assert.equal(result.outcome, outcome, code);
    assert.equal(result.code, code);
    assert.equal(result.rfcMessageId, '<tx-follow-1@domain.com>');
    if (outcome !== 'accepted') {
      assert.equal(result.messageId, null);
      assert.equal(result.threadId, null);
    }
    assertNoSecrets(result);
    assert.doesNotMatch(JSON.stringify(result), /Backend Error|bad gateway|Invalid To header|Invalid Credentials/);
  }
});

test('quota reasons map to quota, access reasons to not-attempted, other 403 to definitive-failure', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const cases = [
    ['rateLimitExceeded', 'quota', 'gmail_403_rateLimitExceeded'],
    ['userRateLimitExceeded', 'quota', 'gmail_403_userRateLimitExceeded'],
    ['dailyLimitExceeded', 'quota', 'gmail_403_dailyLimitExceeded'],
    ['insufficientPermissions', 'not-attempted', 'gmail_access_denied'],
    ['authError', 'not-attempted', 'gmail_access_denied'],
    ['domainPolicy', 'definitive-failure', 'gmail_403'],
    [null, 'definitive-failure', 'gmail_403'],
  ];
  for (const [reason, outcome, code] of cases) {
    const body = { error: { code: 403, message: 'denied', errors: reason ? [{ domain: 'usageLimits', reason }] : [] } };
    const google = fakeGoogle((call) => (call.url.pathname.endsWith('/messages/send') ? json(403, body) : undefined));
    const result = await provider({ storage, config, google }).send(followUp);
    assert.deepEqual({ outcome: result.outcome, code: result.code }, { outcome, code }, String(reason));
  }
});

test('findSent finds by rfc822msgid and returns threadId', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = fakeGoogle((call) => {
    if (call.url.pathname === '/gmail/v1/users/me/messages') {
      const q = call.url.searchParams.get('q');
      if (q === 'rfc822msgid:tx-follow-1@domain.com') {
        return json(200, { messages: [{ id: 'msg-found', threadId: 'ignored-list-thread' }], resultSizeEstimate: 1 });
      }
      return json(200, { resultSizeEstimate: 0 });
    }
    if (call.url.pathname === '/gmail/v1/users/me/messages/msg-found') {
      return json(200, { id: 'msg-found', threadId: 'thread-found' });
    }
    return undefined;
  });
  const gmail = provider({ storage, config, google });

  const found = await gmail.findSent({ rfcMessageId: '<tx-follow-1@domain.com>' });
  assert.deepEqual(found, { found: true, messageId: 'msg-found', threadId: 'thread-found' });
  const [search, get] = google.gmailCalls();
  assert.equal(search.method, 'GET');
  assert.equal(search.url.searchParams.get('includeSpamTrash'), 'false');
  assert.equal(search.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(get.url.searchParams.get('format'), 'minimal');

  assert.deepEqual(await gmail.findSent({ rfcMessageId: '<tx-missing@domain.com>' }), { found: false });

  const failing = fakeGoogle(() => json(500, { error: { message: 'Backend Error' } }));
  await assert.rejects(provider({ storage, config, google: failing }).findSent({
    rfcMessageId: '<tx-follow-1@domain.com>' }), (error) => {
    assert.equal(error.code, 'gmail_find_failed');
    assert.equal(error.message, 'gmail_find_failed');
    return true;
  });
  await assert.rejects(gmail.findSent({ rfcMessageId: 'tx\r\nBcc: x' }), { code: 'invalid_message' });
});

test('readMessageId reads the sent message Message-ID header through format=metadata', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = fakeGoogle((call) => {
    if (call.url.pathname === '/gmail/v1/users/me/messages/msg-sent') {
      return json(200, { id: 'msg-sent', threadId: 'thread-1', payload: { headers: [
        { name: 'Message-Id', value: '<CAGmail-real-1@mail.gmail.com>' }] } });
    }
    if (call.url.pathname === '/gmail/v1/users/me/messages/msg-no-header') {
      return json(200, { id: 'msg-no-header', threadId: 'thread-1', payload: { headers: [] } });
    }
    if (call.url.pathname === '/gmail/v1/users/me/messages/msg-broken') return json(500, {});
    return undefined;
  });
  const gmail = provider({ storage, config, google });
  assert.equal(await gmail.readMessageId({ messageId: 'msg-sent' }), '<CAGmail-real-1@mail.gmail.com>');
  const [read] = google.gmailCalls();
  assert.equal(read.method, 'GET');
  assert.equal(read.url.searchParams.get('format'), 'metadata');
  assert.deepEqual(read.url.searchParams.getAll('metadataHeaders'), ['Message-ID']);
  for (const messageId of ['msg-no-header', 'msg-broken']) {
    await assert.rejects(gmail.readMessageId({ messageId }), (error) => {
      assert.equal(error.code, 'gmail_message_read_failed');
      assertNoSecrets(error.message);
      return true;
    }, messageId);
  }
  await assert.rejects(gmail.readMessageId({ messageId: '../x' }), { code: 'invalid_message' });
});

function gmailMessage(id, threadId, headers, extra = {}) {
  return {
    id, threadId, historyId: '205', internalDate: String(Date.parse('2026-11-03T14:30:00.000Z')),
    labelIds: ['INBOX'],
    payload: { mimeType: 'text/plain', headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
    ...extra,
  };
}

test('listThreadChanges reads history filtered to threads with metadata headers, body prefix on request', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const longBody = `${'a'.repeat(4090)}stop and more`;
  const google = fakeGoogle((call) => {
    const { pathname, searchParams } = call.url;
    if (pathname === '/gmail/v1/users/me/history') {
      if (!searchParams.get('pageToken')) {
        return json(200, { historyId: '210', nextPageToken: 'page-2', history: [
          { id: '201', messagesAdded: [{ message: { id: 'm-reply', threadId: 'thread-a' } }] },
          { id: '202', messagesAdded: [{ message: { id: 'm-other', threadId: 'thread-unrelated' } }] },
        ] });
      }
      return json(200, { historyId: '212', history: [
        { id: '203', messagesAdded: [{ message: { id: 'm-reply', threadId: 'thread-a' } }] },
        { id: '204', messagesAdded: [{ message: { id: 'm-gone', threadId: 'thread-b' } }] },
      ] });
    }
    if (pathname === '/gmail/v1/users/me/messages/m-reply') {
      if (searchParams.get('format') === 'full') {
        return json(200, gmailMessage('m-reply', 'thread-a', {}, { payload: { mimeType: 'multipart/alternative',
          // Only the full message carries every header, Exchange's AutoResponse family included.
          headers: [{ name: 'X-MS-Exchange-Organization-AutoResponseSuppress', value: 'All' }], parts: [
            { mimeType: 'text/html', body: { data: Buffer.from('<p>html</p>').toString('base64url') } },
            { mimeType: 'text/plain', body: { data: Buffer.from(longBody).toString('base64url') } },
          ] } }));
      }
      return json(200, gmailMessage('m-reply', 'thread-a', {
        from: 'Broker Bob <bob@brokerage.com>', 'Message-ID': '<reply-1@brokerage.com>',
        'In-Reply-To': '<tx-initial-1@domain.com>', References: '<tx-initial-1@domain.com>',
        'Content-Type': 'text/plain; charset=UTF-8', Precedence: 'bulk',
      }));
    }
    if (pathname === '/gmail/v1/users/me/messages/m-gone') return json(404, { error: { code: 404 } });
    return undefined;
  });
  const gmail = provider({ storage, config, google });

  const result = await gmail.listThreadChanges({ checkpoint: '200', threadIds: ['thread-a', 'thread-b'] });
  assert.deepEqual(result, {
    checkpointExpired: false,
    nextCheckpoint: '212',
    messages: [{
      id: 'm-reply', threadId: 'thread-a', historyId: '205', internalDate: '2026-11-03T14:30:00.000Z',
      labelIds: ['INBOX'],
      headers: {
        from: 'Broker Bob <bob@brokerage.com>', messageId: '<reply-1@brokerage.com>',
        inReplyTo: '<tx-initial-1@domain.com>', references: '<tx-initial-1@domain.com>',
        autoSubmitted: null, xAutoreply: null, xAutorespond: null, precedence: 'bulk',
        contentType: 'text/plain; charset=UTF-8', subject: null, xAutoResponseSuppress: null,
        xMsExchangeInboxRulesLoop: null, xMsExchangeAutoResponse: null,
      },
    }],
  });
  const calls = google.gmailCalls();
  const historyCall = calls[0];
  assert.equal(historyCall.url.searchParams.get('startHistoryId'), '200');
  assert.equal(historyCall.url.searchParams.get('historyTypes'), 'messageAdded');
  const metadataCall = calls.find((call) => call.url.pathname.endsWith('/m-reply'));
  assert.equal(metadataCall.url.searchParams.get('format'), 'metadata');
  assert.deepEqual(metadataCall.url.searchParams.getAll('metadataHeaders'), METADATA_HEADERS);
  assert.equal(calls.some((call) => call.url.searchParams.get('format') === 'full'), false);
  assert.equal(calls.some((call) => call.url.pathname.endsWith('/m-other')), false);

  const withBody = await gmail.listThreadChanges({ checkpoint: '200', threadIds: ['thread-a'], withBodyPrefix: true });
  assert.equal(withBody.messages.length, 1);
  assert.equal(withBody.messages[0].bodyPrefix, longBody.slice(0, 4096));
  assert.equal(withBody.messages[0].bodyPrefix.length, 4096);
  assert.equal(withBody.messages[0].headers.messageId, '<reply-1@brokerage.com>');
  assert.equal(withBody.messages[0].headers.xMsExchangeAutoResponse, 'All');
});

test('history 404 sets checkpointExpired', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = fakeGoogle((call) => {
    const { pathname, searchParams } = call.url;
    if (pathname === '/gmail/v1/users/me/history') return json(404, { error: { code: 404, message: 'Not Found' } });
    if (pathname === '/gmail/v1/users/me/profile') return json(200, { emailAddress: 'owner@domain.com', historyId: '900' });
    if (pathname === '/gmail/v1/users/me/threads/thread-a') {
      assert.equal(searchParams.get('format'), 'metadata');
      assert.deepEqual(searchParams.getAll('metadataHeaders'), METADATA_HEADERS);
      return json(200, { id: 'thread-a', messages: [
        gmailMessage('m-ours', 'thread-a', { From: 'owner@domain.com', 'Message-ID': '<tx-initial-1@domain.com>' }),
        gmailMessage('m-reply', 'thread-a', { From: 'bob@brokerage.com', 'Message-ID': '<reply-1@brokerage.com>' }),
      ] });
    }
    if (pathname === '/gmail/v1/users/me/threads/thread-gone') return json(404, { error: { code: 404 } });
    return undefined;
  });

  const result = await provider({ storage, config, google }).listThreadChanges({
    checkpoint: '1', threadIds: ['thread-a', 'thread-gone'] });
  assert.equal(result.checkpointExpired, true);
  assert.equal(result.nextCheckpoint, '900');
  assert.deepEqual(result.messages.map((message) => [message.id, message.headers.messageId]),
    [['m-ours', '<tx-initial-1@domain.com>'], ['m-reply', '<reply-1@brokerage.com>']]);
  const paths = google.gmailCalls().map((call) => call.url.pathname);
  assert.ok(paths.indexOf('/gmail/v1/users/me/profile') < paths.indexOf('/gmail/v1/users/me/threads/thread-a'),
    'the new checkpoint is read before the threads so nothing is missed');

  const broken = fakeGoogle(() => json(500, { error: { message: 'Backend Error' } }));
  await assert.rejects(provider({ storage, config, google: broken }).listThreadChanges({
    checkpoint: '1', threadIds: ['thread-a'] }), { message: 'gmail_history_failed' });
});

test('invalid_grant makes readiness report gmail_token_invalid and send returns not-attempted without calling messages.send', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config, { tokenOkAt: '2026-11-03T14:59:00.000Z' });
  const google = fakeGoogle((call) => (call.url.pathname.endsWith('/messages/send')
    ? json(200, { id: 'never', threadId: 'never' }) : undefined), { refresh: 'invalid_grant' });
  const gmail = provider({ storage, config, google });

  const result = await gmail.send(followUp);
  assert.deepEqual(result, { outcome: 'not-attempted', messageId: null, threadId: null,
    rfcMessageId: '<tx-follow-1@domain.com>', code: 'gmail_token_invalid' });
  assert.equal(google.gmailCalls().length, 0, 'messages.send was never called');
  assert.equal((await storage.getGmailConnection()).last_error_code, 'gmail_token_invalid');

  const readiness = await gmail.readiness();
  assert.deepEqual(readiness, { ready: false, reasons: ['gmail_token_invalid'] });
  assertNoSecrets(readiness);
  assertNoSecrets(result);
  assert.equal(google.gmailCalls().length, 0);
});

test('send is not-attempted when the token refresh fails or Gmail is not connected', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  const route = (call) => (call.url.pathname.endsWith('/messages/send') ? json(200, { id: 'x', threadId: 'y' }) : undefined);

  const notConnected = fakeGoogle(route);
  assert.deepEqual(await provider({ storage, config, google: notConnected }).send(followUp), {
    outcome: 'not-attempted', messageId: null, threadId: null, rfcMessageId: '<tx-follow-1@domain.com>',
    code: 'gmail_not_connected' });
  assert.equal(notConnected.calls.length, 0);

  await connect(storage, config);
  for (const refresh of ['network', '503']) {
    const google = fakeGoogle(route, { refresh });
    const result = await provider({ storage, config, google }).send(followUp);
    assert.deepEqual([result.outcome, result.code], ['not-attempted', 'gmail_token_refresh_failed'], refresh);
    assert.equal(google.gmailCalls().length, 0);
  }

  const unconfigured = makeConfig({ senderAddress: '' });
  const google = fakeGoogle(route);
  const result = await provider({ storage, config: unconfigured, google }).send(followUp);
  assert.deepEqual([result.outcome, result.code], ['not-attempted', 'gmail_not_connected']);
  assert.equal(google.calls.length, 0);
});

test('readiness reports connection, address and token reasons', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  const google = fakeGoogle();
  const gmail = provider({ storage, config, google });
  assert.deepEqual(await gmail.readiness(), { ready: false, reasons: ['gmail_not_connected'] });

  await connect(storage, config, { emailAddress: 'OWNER@domain.com', tokenOkAt: '2026-11-03T14:50:00.000Z' });
  assert.deepEqual(await gmail.readiness(), { ready: true, reasons: [] }, 'address match ignores case');
  assert.equal(google.calls.length, 0, 'a token check within 15 minutes is reused');

  await storage.recordGmailTokenCheck({ ok: true, now: '2026-11-03T14:40:00.000Z' });
  assert.deepEqual(await gmail.readiness(), { ready: true, reasons: [] });
  assert.equal(google.calls.length, 1, 'an older check refreshes now');
  assert.equal((await storage.getGmailConnection()).last_token_ok_at, at);

  await storage.recordGmailTokenCheck({ ok: true, now: '2026-11-03T14:00:00.000Z' });
  const failing = provider({ storage, config, google: fakeGoogle(undefined, { refresh: 'network' }) });
  assert.deepEqual(await failing.readiness(), { ready: false, reasons: ['gmail_token_refresh_failed'] });

  await connect(storage, config, { emailAddress: 'someone-else@domain.com', tokenOkAt: at });
  assert.deepEqual(await gmail.readiness(), { ready: false, reasons: ['gmail_address_mismatch'] });
});

test('subject and display names with non-ASCII are RFC 2047 encoded; CR, LF, <, > in names or subject cannot add a header', async (t) => {
  const subject = 'Café Größe — 東京 Holdings, Inc.\r\nBcc: evil@attacker.com';
  const message = buildRfc5322Message({
    from: { name: 'Matt "The Owner" Uckele', address: 'owner@domain.com' },
    to: { name: 'José <evil@attacker.com>\r\nBcc: evil@attacker.com', address: 'jose@brokerage.com' },
    subject,
    text: 'Body\nwith a line',
    messageId: '<tx-1@domain.com>',
    date: new Date(at),
  });
  const lines = headerLines(message);
  assert.deepEqual(lines.map((line) => line.split(':')[0]),
    ['From', 'To', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding']);
  assert.equal(lines.some((line) => /^bcc:/i.test(line)), false);
  for (const line of message.slice(0, message.indexOf('\r\n\r\n')).split('\r\n')) {
    assert.ok(line.length <= 78, `header line folded: ${line}`);
    assert.match(line, /^[\x20-\x7e]*$/, 'header lines are printable ASCII');
  }

  const [encodedSubject] = header(message, 'Subject');
  assert.match(encodedSubject, /^=\?UTF-8\?B\?/);
  assert.equal(decodeEncodedWords(encodedSubject), 'Café Größe — 東京 Holdings, Inc. Bcc: evil@attacker.com');
  assert.deepEqual(header(message, 'From'), ['"Matt The Owner Uckele" <owner@domain.com>']);
  const [to] = header(message, 'To');
  assert.match(to, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=( =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=)* <jose@brokerage\.com>$/);
  assert.equal(decodeEncodedWords(to.replace(/ <jose@brokerage\.com>$/, '')),
    'José evil@attacker.com Bcc: evil@attacker.com');

  const ascii = buildRfc5322Message({ from: 'owner@domain.com', to: 'bob@brokerage.com',
    subject: 'Acme <Widgets>\u0000\u001b\nX-Injected: yes', text: 'Hi', messageId: '<tx-2@domain.com>' });
  assert.deepEqual(header(ascii, 'Subject'), ['Acme <Widgets> X-Injected: yes']);
  assert.deepEqual(header(ascii, 'X-Injected'), []);

  const base = { from: 'owner@domain.com', to: 'bob@brokerage.com', subject: 'S', text: 'T',
    messageId: '<tx-3@domain.com>' };
  for (const bad of [
    { to: 'bob@brokerage.com\r\nBcc: evil@attacker.com' },
    { to: { name: 'Bob', address: 'bob@brokerage.com>' } },
    { from: '<owner@domain.com>' },
    { messageId: '<tx-3@domain.com>\r\nBcc: evil@attacker.com' },
    { inReplyTo: '<a@b.com> <c@d.com>' },
    { references: ['<a@b.com>', 'x\r\nBcc: evil@attacker.com'] },
    { text: '' },
  ]) {
    assert.throws(() => buildRfc5322Message({ ...base, ...bad }), { code: 'invalid_message' }, JSON.stringify(bad));
  }

  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = fakeGoogle((call) => (call.url.pathname.endsWith('/messages/send')
    ? json(200, { id: 'm', threadId: 't' }) : undefined));
  const gmail = provider({ storage, config, google });
  const injected = await gmail.send({ ...followUp, to: 'bob@brokerage.com\r\nBcc: evil@attacker.com' });
  assert.deepEqual([injected.outcome, injected.code], ['definitive-failure', 'invalid_message']);
  const badTransmission = await gmail.send({ ...followUp, transmissionId: 'tx>\r\nBcc: x' });
  assert.deepEqual([badTransmission.outcome, badTransmission.code, badTransmission.rfcMessageId],
    ['definitive-failure', 'invalid_message', null]);
  const badThread = await gmail.send({ ...followUp, threadId: 'thread\r\n' });
  assert.deepEqual([badThread.outcome, badThread.code], ['definitive-failure', 'invalid_message']);
  assert.equal(google.calls.length, 0, 'nothing reaches Google for an invalid message');

  const sent = await gmail.send({ ...followUp, subject, to: { name: 'José', address: 'jose@brokerage.com' } });
  assert.equal(sent.outcome, 'accepted');
  const raw = decodeRaw(JSON.parse(google.gmailCalls()[0].body).raw);
  assert.equal(decodeEncodedWords(header(raw, 'Subject')[0]),
    'Café Größe — 東京 Holdings, Inc. Bcc: evil@attacker.com');
  assert.deepEqual(header(raw, 'Bcc'), []);
});

test('readSignature reads the configured send-as address with the access the app already has', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig({ senderAddress: 'Owner+Deals@Domain.com' });
  await connect(storage, config, { emailAddress: 'owner+deals@domain.com' });
  const signature = '<div dir="ltr"><b>Pat Example</b></div>';
  const google = fakeGoogle((call) => (call.url.pathname.includes('/settings/sendAs/')
    ? json(200, { sendAsEmail: 'owner+deals@domain.com', displayName: 'Pat', signature, isPrimary: true })
    : undefined));
  const result = await provider({ storage, config, google }).readSignature();
  assert.deepEqual(result, { ok: true, sendAsEmail: 'owner+deals@domain.com', html: signature });
  const [call] = google.gmailCalls();
  assert.equal(call.method, 'GET');
  assert.equal(String(call.url), `${API}/settings/sendAs/Owner%2BDeals%40Domain.com`);
  assert.equal(call.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.ok(call.signal, 'the request has a timeout');
});

test('readSignature: a missing signature is an empty one', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = fakeGoogle(() => json(200, { sendAsEmail: 'owner@domain.com', isPrimary: true }));
  assert.deepEqual(await provider({ storage, config, google }).readSignature(),
    { ok: true, sendAsEmail: 'owner@domain.com', html: '' });
});

test('readSignature maps failures to codes without throwing or leaking secrets', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  const cases = [
    [() => json(401, { error: { code: 401, message: `bad ${ACCESS_TOKEN}` } }), 'gmail_token_invalid'],
    [() => json(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }), 'gmail_access_denied'],
    [() => json(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }), 'gmail_403_user_rate_limit_exceeded'],
    [() => json(403, { error: { errors: [{ reason: 'forbidden' }] } }), 'gmail_403'],
    [() => json(404, { error: { code: 404 } }), 'gmail_send_as_not_found'],
    [() => json(500, { error: { code: 500 } }), 'gmail_500'],
    [() => json(503, {}), 'gmail_503'],
    [() => json(200, { sendAsEmail: 'owner@domain.com', signature: 42 }), 'gmail_response_invalid'],
    [() => json(200, { sendAsEmail: 'someone-else@domain.com', signature: '' }), 'gmail_send_as_mismatch'],
    [() => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; }, 'gmail_timeout'],
    [() => { throw new TypeError('fetch failed'); }, 'gmail_network_error'],
  ];
  assert.deepEqual(await provider({ storage, config, google: fakeGoogle() }).readSignature(),
    { ok: false, code: 'gmail_not_connected' });
  await connect(storage, config);
  for (const [route, code] of cases) {
    const result = await provider({ storage, config, google: fakeGoogle(route) }).readSignature();
    assert.deepEqual(result, { ok: false, code }, code);
    assertNoSecrets(result);
  }
  const refreshFails = await provider({ storage, config, google: fakeGoogle(undefined, { refresh: 'network' }) })
    .readSignature();
  assert.deepEqual(refreshFails, { ok: false, code: 'gmail_token_refresh_failed' });
  const revoked = fakeGoogle(undefined, { refresh: 'invalid_grant' });
  assert.deepEqual(await provider({ storage, config, google: revoked }).readSignature(),
    { ok: false, code: 'gmail_token_invalid' });
  assert.equal(revoked.gmailCalls().length, 0);
  assert.deepEqual(await provider({ storage, config: makeConfig({ senderAddress: '' }), google: fakeGoogle() })
    .readSignature(), { ok: false, code: 'gmail_not_connected' });
});

/** Gmail with `mailbox` ids behind messages.list; `messages` by id for metadata and full reads. */
function mailboxOf(messages, pages) {
  return fakeGoogle((call) => {
    const { pathname, searchParams } = call.url;
    if (pathname === '/gmail/v1/users/me/messages') {
      const page = Number(searchParams.get('pageToken') ?? 0);
      const ids = pages ? pages[page] : Object.keys(messages);
      return json(200, { messages: ids.map((id) => ({ id, threadId: `thread-${id}` })),
        ...(pages && page + 1 < pages.length ? { nextPageToken: String(page + 1) } : {}) });
    }
    const id = pathname.split('/').at(-1);
    const message = messages[id];
    if (!message) return json(404, { error: { code: 404 } });
    const { text = 'Hello.', headers, ...extra } = message;
    return searchParams.get('format') === 'full'
      ? json(200, gmailMessage(id, `thread-${id}`, {}, { payload: { mimeType: 'text/plain', headers: [],
        body: { data: Buffer.from(text).toString('base64url') } } }))
      : json(200, gmailMessage(id, `thread-${id}`, headers, extra));
  });
}

const fullReads = (google) => google.gmailCalls().filter((call) => call.url.searchParams.get('format') === 'full')
  .map((call) => call.url.pathname.split('/').at(-1));
const millis = (iso) => String(Date.parse(iso));

test('listMessagesFrom asks Gmail only for the given senders, each from its own start, and reads nothing else', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const after = '2026-11-03T14:00:00.000Z';
  const google = mailboxOf({
    'm-new': { headers: { From: 'Bob <Bob@Brokerage.com>', 'Message-ID': '<new@brokerage.com>' },
      text: 'It is under LOI.', internalDate: millis('2026-11-03T14:00:00.000Z') },
    // Gmail's from: search is looser than an exact address.
    'm-near': { headers: { From: 'Bob <bob@brokerage.com.example>' } },
    'm-early': { headers: { From: 'bob@brokerage.com' }, internalDate: millis('2026-11-03T13:59:59.000Z') },
    'm-draft': { headers: { From: 'bob@brokerage.com' }, labelIds: ['DRAFT'] },
    'm-recorded': { headers: { From: 'bob@brokerage.com' } },
    'm-list': { headers: { From: 'bob@brokerage.com', 'List-Unsubscribe': '<mailto:out@brokerage.com>' } },
  });
  const gmail = provider({ storage, config, google });
  const asked = [];
  const { messages, failed } = await gmail.listMessagesFrom({ withBodyPrefix: true,
    senders: [{ address: ' Bob@Brokerage.com ', after }, { address: 'ann@other.com', after: '2026-11-03T14:30:00.000Z' }],
    recordedIds: async (ids) => { asked.push(ids); return new Set(['m-recorded']); } });

  // One search per broker, bounded by that broker's own start.
  const lists = google.gmailCalls().filter((call) => call.url.pathname === '/gmail/v1/users/me/messages');
  assert.deepEqual(lists.map((call) => call.url.searchParams.get('q')), [
    `from:(bob@brokerage.com) after:${Date.parse(after) / 1000 - 1}`,
    `from:(ann@other.com) after:${Date.parse('2026-11-03T14:30:00.000Z') / 1000 - 1}`]);
  // Archived, filtered and deleted mail counts too: the broker did write.
  assert.deepEqual(lists.map((call) => call.url.searchParams.get('includeSpamTrash')), ['true', 'true']);
  assert.deepEqual(asked, [['m-new', 'm-near', 'm-early', 'm-draft', 'm-recorded', 'm-list']]);
  assert.deepEqual(failed, []);
  assert.deepEqual(messages.map((message) => [message.id, message.listMail, message.bodyPrefix]),
    [['m-new', false, 'It is under LOI.'], ['m-list', true, null]]);
  assert.equal(messages[0].headers.from, 'Bob <Bob@Brokerage.com>');
  assert.equal(messages[0].internalDate, '2026-11-03T14:00:00.000Z');
  // The only body ever read is the broker's own new message.
  assert.deepEqual(fullReads(google), ['m-new']);
  assert.equal(google.gmailCalls().some((call) => call.url.pathname.endsWith('/m-recorded')), false);
  assert.deepEqual((await gmail.listMessagesFrom({ senders: [{ address: 'bob@brokerage.com', after }] }))
    .messages.map((message) => Object.hasOwn(message, 'bodyPrefix')), [false, false, false]);
  assertNoSecrets(messages);
});

test('listMessagesFrom asks for every form of a broker\'s address and keeps mail from any +tag of it', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = mailboxOf({
    'm-plain': { headers: { From: 'bob@brokerage.com' }, internalDate: millis(at) },
    'm-tagged': { headers: { From: 'Bob <Bob+Deals@Brokerage.com>' }, internalDate: millis(at) },
    'm-other-tag': { headers: { From: 'bob+news@brokerage.com' }, internalDate: millis(at) },
    'm-bobby': { headers: { From: 'bobby@brokerage.com' }, internalDate: millis(at) },
  });
  const { messages } = await provider({ storage, config, google }).listMessagesFrom({
    senders: [{ address: 'Bob+Deals@brokerage.com', after: at, variants: ['Bob+Deals@brokerage.com'] }] });
  assert.deepEqual(google.gmailCalls().filter((call) => call.url.searchParams.get('q'))
    .map((call) => call.url.searchParams.get('q')),
  [`from:(bob@brokerage.com OR bob+deals@brokerage.com) after:${Date.parse(at) / 1000 - 1}`]);
  assert.deepEqual(messages.map((message) => message.id), ['m-plain', 'm-tagged', 'm-other-tag']);
});

test('listMessagesFrom asks for a Gmail broker with and without a dot, at both Gmail domains', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = mailboxOf({
    'm-dotted': { headers: { From: 'B.ob@googlemail.com' }, internalDate: millis(at) },
    'm-other': { headers: { From: 'bobb@gmail.com' }, internalDate: millis(at) },
  });
  const { messages } = await provider({ storage, config, google }).listMessagesFrom({
    senders: [{ address: 'bob@gmail.com', after: at, variants: ['bob+x@gmail.com'] }] });
  assert.deepEqual(google.gmailCalls().filter((call) => call.url.searchParams.get('q'))
    .map((call) => call.url.searchParams.get('q')),
  ['from:(bob@gmail.com OR bob@googlemail.com OR b.ob@gmail.com OR b.ob@googlemail.com OR bo.b@gmail.com'
    + ` OR bo.b@googlemail.com OR bob+x@gmail.com) after:${Date.parse(at) / 1000 - 1}`]);
  assert.deepEqual(messages.map((message) => message.id), ['m-dotted']);
});

test('listMessagesFrom never asks for the owner\'s own mail, nor for an address it cannot search safely', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const google = mailboxOf({ 'm-1': { headers: { From: 'bob@brokerage.com' }, internalDate: millis(at) } });
  const gmail = provider({ storage, config, google });
  assert.deepEqual(await gmail.listMessagesFrom({ senders: [] }), { messages: [], failed: [] });
  assert.deepEqual(await gmail.listMessagesFrom({ senders: [{ address: 'Owner@domain.com', after: at }] }),
    { messages: [], failed: [] });
  assert.equal(google.calls.length, 0);
  // An address that could change the search, or no date bound, is never guessed at: that broker
  // alone is reported unchecked, and the others are still searched.
  const result = await gmail.listMessagesFrom({ senders: [{ address: 'a@b.com) OR (subject:x', after: at },
    { address: '{x@b.com', after: at }, { address: '-x@b.com', after: at }, { address: 'ann@b.com', after: null },
    { address: 'bob@brokerage.com', after: at }] });
  assert.deepEqual(result.failed, ['-x@b.com', 'a@b.com) or (subject:x', 'ann@b.com', '{x@b.com']);
  assert.deepEqual(result.messages.map((message) => message.id), ['m-1']);
  assert.deepEqual(google.gmailCalls().filter((call) => call.url.searchParams.get('q'))
    .map((call) => call.url.searchParams.get('q')), [`from:(bob@brokerage.com) after:${Date.parse(at) / 1000 - 1}`]);
});

test('listMessagesFrom follows pages, and a broker whose list does not end is reported unchecked alone', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const senders = Array.from({ length: 3 }, (_, index) => ({ address: `b${index}@x.com`,
    after: new Date(Date.parse(at) - index * 60_000).toISOString() }));
  const paged = mailboxOf({ 'm-1': { headers: { From: 'b0@x.com' }, internalDate: millis(at) },
    'm-2': { headers: { From: 'b1@x.com' }, internalDate: millis(at) } }, [['m-1'], ['m-2', 'm-1']]);
  const { messages } = await provider({ storage, config, google: paged }).listMessagesFrom({ senders });
  // Each search returned both messages here; a message is returned once.
  assert.deepEqual(messages.map((message) => message.id), ['m-1', 'm-2']);

  const endless = fakeGoogle((call) => {
    if (!call.url.pathname.endsWith('/messages')) {
      return json(200, gmailMessage('m-1', 'thread-1', { From: 'b1@x.com' }, { internalDate: millis(at) }));
    }
    return call.url.searchParams.get('q').startsWith('from:(b0@x.com)')
      ? json(200, { messages: [], nextPageToken: 'more' }) : json(200, { messages: [{ id: 'm-1' }] });
  });
  const result = await provider({ storage, config, google: endless }).listMessagesFrom({ senders });
  assert.deepEqual([result.failed, result.messages.map((message) => message.id)], [['b0@x.com'], ['m-1']]);
  assert.equal(endless.gmailCalls().filter((call) => call.url.searchParams.get('q')?.startsWith('from:(b0@x.com)'))
    .length, 10);
});

test('listMessagesFrom reports a broker unchecked when Gmail cannot search or read their mail, and throws only for the connection', async (t) => {
  const storage = openStorage(t);
  const config = makeConfig();
  await connect(storage, config);
  const senders = [{ address: 'bob@brokerage.com', after: '2026-11-03T14:00:00.000Z' }];
  for (const route of [
    () => json(503, { error: { code: 503 } }),
    () => { throw new TypeError('fetch failed'); },
    () => json(200, { messages: [{ id: '../x' }] }),
    (call) => (call.url.pathname.endsWith('/messages') ? json(200, { messages: [{ id: 'm-1' }] })
      : json(500, {})),
  ]) {
    const gmail = provider({ storage, config, google: fakeGoogle(route) });
    assert.deepEqual(await gmail.listMessagesFrom({ senders }), { messages: [], failed: ['bob@brokerage.com'] });
  }
  const revoked = provider({ storage, config, google: fakeGoogle(() => undefined, { refresh: 'invalid_grant' }) });
  await assert.rejects(revoked.listMessagesFrom({ senders }), (error) => {
    assert.equal(error.code, 'gmail_token_invalid');
    assertNoSecrets(error.message);
    return true;
  });
});
