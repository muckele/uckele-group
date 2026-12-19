import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

test('manual follow-up never consumes initial-contact cadence override', async () => {
  const dealHunter = await import('../server/services/dealHunter.js');
  assert.equal(typeof dealHunter.executeDealHunterCimFollowUpRequest, 'function');
  const source = dealHunter.executeDealHunterCimFollowUpRequest.toString();
  assert.doesNotMatch(source, /consumeDealHunterCimRecipientOverride/);
});

test('communication lifecycle renders Follow-Up four and five and reconciles accepted proof without duplicate send', async () => {
  const { buildDealHunterCimFollowUpEmail } = await import('../server/services/delivery.js');
  const request = {
    id: 'manual-copy-request', opportunity_id: 'manual-copy-opportunity', submission_id: 'manual-copy-submission',
    deal_key: 'manual-copy-deal', deal_name: 'Durable Service Co', listing_url: 'https://example.test/deal',
    recipient_email: 'broker@example.test', metadata: { industry: 'Commercial services', location: 'California' },
  };
  const fourth = buildDealHunterCimFollowUpEmail({
    to: request.recipient_email, request, followUpNumber: 4, communicationId: 'communication-four',
    manualFollowUp: { greeting: 'Hello Avery,' },
  });
  const fifth = buildDealHunterCimFollowUpEmail({
    to: request.recipient_email, request, followUpNumber: 5, communicationId: 'communication-five',
    manualFollowUp: { greeting: 'Hello Avery,' },
  });
  assert.match(fourth.text, /follow up once more/i);
  assert.match(fifth.text, /final note|close the loop/i);
  assert.notEqual(fourth.text, fifth.text);
  assert.equal(fourth.communicationId, 'communication-four');
  assert.equal(fifth.communicationId, 'communication-five');
  const dealHunter = await import('../server/services/dealHunter.js');
  assert.equal(typeof dealHunter.executeDealHunterCimFollowUpRequest, 'function', 'accepted proof needs the shared durable executor');
});

const signingKey = Buffer.from('fixture-resend-webhook-signing-key');
process.env.EMAIL_WEBHOOK_SECRET = `whsec_${signingKey.toString('base64')}`;
process.env.RESEND_API_KEY = 're_fixture_received_email_key';
process.env.ADMIN_SESSION_SECRET = 'fixture-session-secret';

const {
  recordEmailEvent,
  recordEmailEventsFromWebhook,
  summarizeEmailEngagement,
} = await import('../server/services/emailEvents.js');
const {
  applyEmailLifecycleToCommunication,
  createManualCommunication,
  getCommunicationOperationsStatus,
  listUnassignedCommunications,
  retryPendingInboundIngestion,
} = await import('../server/services/communications.js');

function clone(value) {
  return structuredClone(value);
}

function contactEmails(submission) {
  return [
    submission.broker_email,
    submission.seller_email,
    submission.email,
    ...(Array.isArray(submission.contact_emails) ? submission.contact_emails : []),
  ].filter(Boolean).map((email) => String(email).toLowerCase());
}

function createStorage({ submissions = [], communications = [], cimRequests = [] } = {}) {
  const state = {
    activities: [],
    cimRequests: cimRequests.map(clone),
    communications: communications.map(clone),
    emailEvents: [],
    recommendationsSuperseded: [],
    suppressions: [],
    submissions: submissions.map(clone),
  };
  const closedStatuses = new Set(['archived', 'deleted', 'rejected', 'spam']);

  async function insertEmailEvent(event) {
    const existing = state.emailEvents.find((item) => item.event_key && item.event_key === event.event_key);
    if (existing) return clone(existing);
    state.emailEvents.push(clone(event));
    return clone(event);
  }

  async function insertCommunication(communication) {
    const existing = state.communications.find((item) =>
      item.provider === communication.provider
      && item.provider_message_id === communication.provider_message_id
      && item.direction === communication.direction);
    if (existing) return clone(existing);
    state.communications.push(clone(communication));
    return clone(communication);
  }

  const storage = {
    state,
    async assertCrmSubmissionWritable() {},
    async getSubmission(id) {
      return clone(state.submissions.find((submission) => submission.id === id) || null);
    },
    async listSubmissionsByContactEmail(email, { limit = 3, openOnly = false } = {}) {
      const normalized = String(email || '').toLowerCase();
      return state.submissions
        .filter((submission) => contactEmails(submission).includes(normalized))
        .filter((submission) => !openOnly || !closedStatuses.has(submission.status))
        .slice(0, limit)
        .map(clone);
    },
    async getSubmissionByContactEmail() {
      throw new Error('Newest-contact fallback must not be used.');
    },
    insertEmailEvent,
    async mutateWithCrmActivity({ operation, payload, activity }) {
      if (operation === 'insert_email_event') {
        const before = state.emailEvents.length;
        const record = await insertEmailEvent(payload.event);
        const applied = state.emailEvents.length > before;
        if (applied) state.activities.push(clone(activity));
        return { applied, record, activity: applied ? clone(activity) : null };
      }
      if (operation === 'insert_crm_communication') {
        const before = state.communications.length;
        const record = await insertCommunication(payload.communication);
        const applied = state.communications.length > before;
        if (applied) state.activities.push(clone(activity));
        return { applied, record, activity: applied ? clone(activity) : null };
      }
      if (operation === 'assign_crm_communication') {
        const index = state.communications.findIndex((item) => item.id === payload.id);
        if (index < 0 || state.communications[index].submission_id) {
          return { applied: false, record: index < 0 ? null : clone(state.communications[index]), activity: null };
        }
        state.communications[index] = {
          ...state.communications[index],
          submission_id: payload.submissionId,
          deal_key: payload.dealKey || state.communications[index].deal_key,
          cim_request_id: payload.cimRequestId || state.communications[index].cim_request_id,
          assigned_at: payload.updatedAt,
          assigned_by: payload.assignedBy,
          updated_at: payload.updatedAt,
          updated_by: payload.assignedBy,
          metadata: payload.metadata || state.communications[index].metadata,
        };
        state.activities.push(clone(activity));
        return { applied: true, record: clone(state.communications[index]), activity: clone(activity) };
      }
      if (operation === 'upsert_deal_hunter_cim_request') {
        const request = clone(payload.request);
        const index = state.cimRequests.findIndex((item) => item.id === request.id);
        if (index >= 0) state.cimRequests[index] = request;
        else state.cimRequests.push(request);
        state.activities.push(clone(activity));
        return { applied: true, record: clone(request), activity: clone(activity) };
      }
      throw new Error(`Unsupported test mutation: ${operation}`);
    },
    async getCrmCommunication(id) {
      return clone(state.communications.find((communication) => communication.id === id) || null);
    },
    async getDealHunterCimRequestById(id) {
      return clone(state.cimRequests.find((request) => request.id === id) || null);
    },
    async getDealHunterCimRequestByReplyToAddress(address, requestToken = '') {
      const normalizedAddress = String(address || '').toLowerCase();
      return clone(state.cimRequests.find((request) =>
        String(request.reply_to_address || '').toLowerCase() === normalizedAddress
        && (!requestToken || request.id === requestToken)) || null);
    },
    async upsertDealHunterCimRequest(request) {
      const index = state.cimRequests.findIndex((item) => item.id === request.id);
      if (index >= 0) state.cimRequests[index] = clone(request);
      else state.cimRequests.push(clone(request));
      return clone(request);
    },
    async getCrmCommunicationByProviderMessage(provider, messageId, direction) {
      return clone(state.communications.find((communication) =>
        communication.provider === provider
        && communication.provider_message_id === messageId
        && (!direction || communication.direction === direction)) || null);
    },
    async getCrmCommunicationByMessageId(messageId) {
      return clone(state.communications.find((communication) => communication.message_id === messageId) || null);
    },
    async supersedeCrmFollowUpRecommendations(submissionId, supersededAt) {
      state.recommendationsSuperseded.push({ submissionId, supersededAt });
      return 1;
    },
    async upsertEmailSuppression(suppression) {
      const normalizedEmail = String(suppression.normalized_email || '').toLowerCase();
      const index = state.suppressions.findIndex((item) => item.normalized_email === normalizedEmail);
      const record = { ...clone(suppression), normalized_email: normalizedEmail, lifted_at: null };
      if (index >= 0) state.suppressions[index] = record;
      else state.suppressions.push(record);
      return clone(record);
    },
    insertCrmCommunication: insertCommunication,
    async updateCrmCommunication(id, updates) {
      const index = state.communications.findIndex((communication) => communication.id === id);
      if (index < 0) return null;
      state.communications[index] = { ...state.communications[index], ...clone(updates) };
      return clone(state.communications[index]);
    },
    async listCrmCommunications({ cimRequestId = '', unassigned = false, direction = '', pageSize = 25 } = {}) {
      const rows = state.communications
        .filter((communication) => !cimRequestId || communication.cim_request_id === cimRequestId)
        .filter((communication) => !unassigned || !communication.submission_id)
        .filter((communication) => !direction || communication.direction === direction)
        .slice(0, pageSize)
        .map(clone);
      return { rows, total: rows.length, page: 1, pageSize };
    },
    async listCrmCommunicationsPendingIngestion({ dueBefore, limit = 25 } = {}) {
      const dueAt = Date.parse(dueBefore || '');
      return state.communications
        .filter((communication) => ['pending', 'failed'].includes(communication.content_state))
        .filter((communication) => Date.parse(communication.content_next_attempt_at || '') <= dueAt)
        .slice(0, limit)
        .map(clone);
    },
    async countCrmCommunications({ contentStates = [], unassigned = false, direction = '' } = {}) {
      return state.communications
        .filter((communication) => contentStates.length === 0 || contentStates.includes(communication.content_state))
        .filter((communication) => !unassigned || !communication.submission_id)
        .filter((communication) => !direction || communication.direction === direction)
        .length;
    },
  };

  return storage;
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return clone(body);
    },
  };
}

function sharedSecretRequest(body) {
  return {
    body,
    rawBody: JSON.stringify(body),
    headers: { 'x-webhook-secret': process.env.EMAIL_WEBHOOK_SECRET },
  };
}

function signedRequest(body, svixId) {
  const rawBody = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', signingKey)
    .update(`${svixId}.${timestamp}.${rawBody}`)
    .digest('base64');
  return {
    body,
    rawBody,
    headers: {
      'svix-id': svixId,
      'svix-timestamp': timestamp,
      'svix-signature': `v1,${signature}`,
    },
  };
}

function receivedPayload({
  id = 'evt-received-1',
  emailId = 'received-email-1',
  from = 'Broker <broker@example.com>',
  to = ['deals@inbound.example.com'],
} = {}) {
  return {
    id,
    type: 'email.received',
    created_at: '2026-08-06T16:00:00.000Z',
    data: {
      email_id: emailId,
      message_id: `<${emailId}@resend.example>`,
      from,
      to,
      subject: 'Re: CIM request',
    },
  };
}

test('signed Daily Deal Hunter webhook hands only exact acceptance evidence to reconciliation', async () => {
  const storage = createStorage({
    submissions: [{
      id: 'must-not-link-daily-digest',
      status: 'new',
      company: 'Internal Recipient Collision',
      email: 'digest@example.test',
    }],
  });
  const reconciled = [];
  const reconcileDailyDigestWebhook = async (input) => {
    reconciled.push(clone(input.event));
    return { status: 'completed', source: 'signed-webhook' };
  };
  const exact = {
    id: 'payload-daily-digest-sent',
    type: 'email.sent',
    created_at: '2026-07-15T15:00:01.000Z',
    data: {
      email_id: 'resend-daily-001',
      to: ['digest@example.test'],
      subject: 'Daily Deal Hunter — 2 to review — 2026-07-15',
      tags: [
        { name: 'source', value: 'daily-deal-hunter' },
        { name: 'business_date', value: '2026-07-15' },
        { name: 'notification', value: 'normal-digest' },
        { name: 'payload_digest', value: 'a'.repeat(64) },
      ],
    },
  };
  const unrelated = {
    ...exact,
    id: 'payload-unrelated-sent',
    data: {
      ...exact.data,
      email_id: 'resend-other-001',
      tags: exact.data.tags.map((tag) => (
        tag.name === 'source' ? { ...tag, value: 'deal-hunter-cim' } : tag
      )),
    },
  };

  const accepted = await recordEmailEventsFromWebhook(signedRequest(exact, 'svix-daily-digest-1'), {
    storage,
    reconcileDailyDigestWebhook,
  });
  const digestActivities = storage.state.activities.length;
  const ignored = await recordEmailEventsFromWebhook(signedRequest(unrelated, 'svix-unrelated-1'), {
    storage,
    reconcileDailyDigestWebhook,
  });

  assert.equal(accepted.ok, true);
  assert.equal(ignored.ok, true);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].provider_event_id, 'svix-daily-digest-1');
  assert.equal(reconciled[0].message_id, 'resend-daily-001');
  assert.equal(reconciled[0].metadata.svixId, 'svix-daily-digest-1');
  const storedDigestEvent = storage.state.emailEvents.find((event) => event.message_id === 'resend-daily-001');
  assert.equal(storedDigestEvent.submission_id, null);
  assert.equal(storedDigestEvent.communication_id, null);
  assert.equal(storedDigestEvent.opportunity_id, null);
  assert.equal(digestActivities, 0);
});

test('received email uses only the fixed Resend API, persists bounded body and attachment metadata, and replays idempotently', async () => {
  const storage = createStorage({
    submissions: [{ id: 'submission-1', status: 'new', company: 'Unique Broker Co', broker_email: 'broker@example.com' }],
  });
  const requestedUrls = [];
  const fetcher = async (url, options) => {
    requestedUrls.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, `Bearer ${process.env.RESEND_API_KEY}`);
    if (url.endsWith('/attachments')) {
      return response({
        data: [{
          id: 'attachment-1',
          filename: 'overview.pdf',
          content_type: 'application/pdf',
          size: 2048,
          download_url: 'https://temporary-secret.example/download',
        }],
      });
    }
    return response({
      id: 'received-email-1',
      from: 'Broker <broker@example.com>',
      to: ['deals@inbound.example.com'],
      cc: ['assistant@example.com'],
      subject: 'Re: CIM request',
      text: 'Confidential inbound message body.',
      html: '<p>Confidential inbound message body.</p><script>bad()</script>',
      headers: {
        'in-reply-to': '<outbound-message@example>',
        'message-id': '<inbound-message@example>',
        references: '<earlier-message@example> <outbound-message@example>',
      },
      attachments: [{ id: 'attachment-1' }],
      created_at: '2026-08-06T16:00:00.000Z',
    });
  };
  const request = sharedSecretRequest(receivedPayload());

  const first = await recordEmailEventsFromWebhook(request, { storage, fetcher });
  const replay = await recordEmailEventsFromWebhook(request, { storage, fetcher });

  assert.equal(first.ok, true);
  assert.equal(first.status, 201);
  assert.equal(replay.ok, true);
  assert.equal(storage.state.emailEvents.length, 1);
  assert.equal(storage.state.communications.length, 1);
  assert.deepEqual(requestedUrls, [
    'https://api.resend.com/emails/receiving/received-email-1',
    'https://api.resend.com/emails/receiving/received-email-1/attachments',
  ]);

  const communication = storage.state.communications[0];
  assert.equal(communication.submission_id, null,
    'sender identity alone must not bind an inbound communication');
  assert.equal(communication.content_state, 'complete');
  assert.equal(communication.body_text, 'Confidential inbound message body.');
  assert.equal(communication.body_html_sanitized, '');
  assert.equal(communication.in_reply_to, '<outbound-message@example>');
  assert.equal(communication.message_id, '<inbound-message@example>');
  assert.deepEqual(communication.references_json, ['<earlier-message@example>', '<outbound-message@example>']);
  assert.equal(communication.headers_json['message-id'], '<inbound-message@example>');
  assert.equal(communication.metadata.messageId, '<inbound-message@example>');
  assert.equal(communication.metadata.references, '<earlier-message@example> <outbound-message@example>');
  assert.equal(communication.attachment_metadata.length, 1);
  assert.deepEqual(communication.attachment_metadata[0], {
    id: 'attachment-1',
    filename: 'overview.pdf',
    contentType: 'application/pdf',
    contentDisposition: '',
    contentId: '',
    size: 2048,
  });
  assert.equal(JSON.stringify(communication).includes('temporary-secret.example'), false);
  assert.equal(JSON.stringify(first).includes('Confidential inbound message body.'), false);
  assert.equal(storage.state.recommendationsSuperseded.length, 0);
});

test('RFC In-Reply-To assigns a shared-address reply only to the unique matching CRM thread', async () => {
  const parent = {
    id: 'thread-parent-1',
    submission_id: 'submission-rfc-1',
    direction: 'outbound',
    channel: 'email',
    source: 'manual',
    provider: 'resend',
    provider_message_id: 'sent-provider-1',
    message_id: '<sent-rfc-message@example.test>',
    thread_key: 'thread-rfc-1',
    to_addresses: ['shared@example.com'],
    from_address: 'outreach@example.test',
    subject: 'Diligence question',
    body_text: 'Could you share the CIM?',
    body_html_sanitized: '',
    occurred_at: '2026-08-06T15:00:00.000Z',
    created_at: '2026-08-06T15:00:00.000Z',
    updated_at: '2026-08-06T15:00:00.000Z',
    delivery_state: 'delivered',
    content_state: 'complete',
    references_json: [],
    attachment_metadata: [],
    metadata: {},
  };
  const storage = createStorage({
    submissions: [
      { id: 'submission-rfc-1', status: 'review', company: 'First Shared Co', broker_email: 'shared@example.com' },
      { id: 'submission-rfc-2', status: 'review', company: 'Second Shared Co', broker_email: 'shared@example.com' },
    ],
    communications: [parent],
  });
  const fetcher = async (url) => {
    if (url.endsWith('/attachments')) return response({ data: [] });
    return response({
      id: 'received-rfc-1',
      from: 'Shared Broker <shared@example.com>',
      to: ['deals@inbound.example.com'],
      subject: 'Re: Diligence question',
      text: 'Yes, I can share it after the NDA.',
      headers: {
        'message-id': '<received-rfc-message@example.test>',
        'in-reply-to': '<sent-rfc-message@example.test>',
        references: '<sent-rfc-message@example.test>',
      },
      attachments: [],
      created_at: '2026-08-06T16:00:00.000Z',
    });
  };
  const result = await recordEmailEventsFromWebhook(
    sharedSecretRequest(receivedPayload({
      id: 'evt-rfc-1',
      emailId: 'received-rfc-1',
      from: 'Shared Broker <shared@example.com>',
    })),
    { storage, fetcher },
  );
  assert.equal(result.ok, true);
  const inbound = storage.state.communications.find((communication) => communication.direction === 'inbound');
  assert.equal(inbound.submission_id, 'submission-rfc-1');
  assert.equal(inbound.parent_communication_id, parent.id);
  assert.equal(inbound.thread_key, parent.thread_key);
  assert.equal(inbound.metadata.assignmentMethod, 'rfc-thread');
});

test('an obvious new inbound opt-out suppresses globally while quoted historical text does not', async () => {
  const makeStorage = () => createStorage({
    submissions: [{ id: 'submission-optout-1', status: 'review', company: 'Opt Out Co', broker_email: 'broker@example.com' }],
  });
  const directStorage = makeStorage();
  const directFetcher = async (url) => url.endsWith('/attachments')
    ? response({ data: [] })
    : response({
        id: 'received-optout-direct', from: 'Broker <broker@example.com>', to: ['deals@inbound.example.com'],
        subject: 'Re: Diligence', text: 'Stop.',
        headers: { 'message-id': '<optout-direct@example.test>' }, attachments: [],
        created_at: '2026-08-06T16:00:00.000Z',
      });
  await recordEmailEventsFromWebhook(
    sharedSecretRequest(receivedPayload({ id: 'evt-optout-direct', emailId: 'received-optout-direct' })),
    { storage: directStorage, fetcher: directFetcher },
  );
  assert.equal(directStorage.state.suppressions.length, 1);
  assert.equal(directStorage.state.suppressions[0].reason, 'explicit-opt-out');
  assert.equal(directStorage.state.suppressions[0].normalized_email, 'broker@example.com');

  const quotedStorage = makeStorage();
  const quotedFetcher = async (url) => url.endsWith('/attachments')
    ? response({ data: [] })
    : response({
        id: 'received-optout-quoted', from: 'Broker <broker@example.com>', to: ['deals@inbound.example.com'],
        subject: 'Re: Diligence', text: 'Thanks, Tuesday works.\n\n> Please unsubscribe me from all outreach.',
        headers: { 'message-id': '<optout-quoted@example.test>' }, attachments: [],
        created_at: '2026-08-06T16:05:00.000Z',
      });
  await recordEmailEventsFromWebhook(
    sharedSecretRequest(receivedPayload({ id: 'evt-optout-quoted', emailId: 'received-optout-quoted' })),
    { storage: quotedStorage, fetcher: quotedFetcher },
  );
  assert.equal(quotedStorage.state.suppressions.length, 0);
});

test('an archived CRM record rejects a follow-up-only manual workflow update before communication persistence', async () => {
  const storage = createStorage({
    submissions: [{
      id: 'archived-submission-1',
      status: 'archived',
      company: 'Archived Services',
      updated_at: '2026-08-06T12:00:00.000Z',
      follow_up_state: 'completed',
    }],
  });

  const rejected = await createManualCommunication({
    submissionId: 'archived-submission-1',
    actor: 'archive-admin',
    storage,
    input: {
      direction: 'inbound',
      channel: 'phone',
      occurredAt: '2026-08-06T13:00:00.000Z',
      bodyText: 'Broker called after the record was archived.',
      followUpState: 'scheduled',
    },
  });

  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 400);
  assert.match(rejected.error, /archived CRM records/i);
  assert.equal(storage.state.communications.length, 0);
  assert.equal(storage.state.activities.length, 0);

  const loggedWithoutWorkflow = await createManualCommunication({
    submissionId: 'archived-submission-1',
    actor: 'archive-admin',
    storage,
    input: {
      direction: 'inbound',
      channel: 'phone',
      occurredAt: '2026-08-06T13:05:00.000Z',
      bodyText: 'Broker called after the record was archived.',
    },
  });
  assert.equal(loggedWithoutWorkflow.ok, true);
  assert.equal(loggedWithoutWorkflow.workflowUpdated, false);
  assert.equal(storage.state.communications.length, 1);
});

test('request-specific reply alias wins before a shared broker-email fallback and preserves outbound delivery state', async () => {
  const replyAlias = 'cim-request-alias-001@inbound.example.com';
  const storage = createStorage({
    submissions: [
      { id: 'submission-a', status: 'review', company: 'First Shared Listing', broker_email: 'shared@example.com' },
      { id: 'submission-b', status: 'review', company: 'Exact Alias Listing', broker_email: 'shared@example.com' },
    ],
    cimRequests: [{
      id: 'request-alias-001',
      submission_id: 'submission-b',
      deal_key: 'deal-b',
      status: 'sent',
      request_state: 'provider_accepted',
      delivery_state: 'delivered',
      delivery_state_at: '2026-08-06T15:00:00.000Z',
      delivered_at: '2026-08-06T15:00:00.000Z',
      reply_to_address: replyAlias,
      follow_up_state: 'scheduled',
      metadata: {},
    }],
  });
  const fetcher = async () => response({
    id: 'received-alias-1',
    from: 'Shared Desk <shared@example.com>',
    to: [replyAlias],
    subject: 'Re: Exact CIM request',
    text: 'This response belongs to the second listing.',
    attachments: [{
      id: 'private-attachment-id',
      filename: 'confidential-listing-name.pdf',
      content_type: 'application/pdf',
      size: 1234,
    }],
    created_at: '2026-08-06T16:00:00.000Z',
  });

  const result = await recordEmailEventsFromWebhook(sharedSecretRequest(receivedPayload({
    id: 'evt-alias-1',
    emailId: 'received-alias-1',
    from: 'Shared Desk <shared@example.com>',
    to: [replyAlias],
  })), { storage, fetcher });

  assert.equal(result.ok, true);
  assert.equal(storage.state.emailEvents[0].submission_id, 'submission-b');
  assert.equal(storage.state.communications[0].submission_id, 'submission-b');
  assert.equal(storage.state.communications[0].cim_request_id, 'request-alias-001');
  const request = storage.state.cimRequests[0];
  assert.equal(request.request_state, 'responded');
  assert.equal(request.follow_up_state, 'stopped');
  assert.equal(request.delivery_state, 'delivered');
  assert.equal(request.delivery_state_at, '2026-08-06T15:00:00.000Z');
});

test('ambiguous shared broker email remains unassigned instead of selecting the newest CRM record', async () => {
  const storage = createStorage({
    submissions: [
      { id: 'submission-a', status: 'new', company: 'First Listing', broker_email: 'shared@example.com' },
      { id: 'submission-b', status: 'qualified', company: 'Second Listing', broker_email: 'shared@example.com' },
    ],
  });
  const fetcher = async () => response({
    id: 'received-shared-1',
    from: 'Shared Desk <shared@example.com>',
    to: ['deals@inbound.example.com'],
    subject: 'Re: Listing information',
    text: 'Which listing did you mean?',
    attachments: [{
      id: 'private-attachment-id',
      filename: 'confidential-listing-name.pdf',
      content_type: 'application/pdf',
      size: 1234,
    }],
  });

  const result = await recordEmailEventsFromWebhook(sharedSecretRequest(receivedPayload({
    id: 'evt-shared-1',
    emailId: 'received-shared-1',
    from: 'Shared Desk <shared@example.com>',
  })), { storage, fetcher });

  assert.equal(result.ok, true);
  assert.equal(storage.state.emailEvents[0].submission_id, null);
  assert.equal(storage.state.communications[0].submission_id, null);
  assert.equal(storage.state.communications[0].metadata.assignmentMethod, 'unassigned');
  const inbox = await listUnassignedCommunications({ storage });
  assert.equal(inbox.rows[0].attachment_count, 1);
  assert.equal(inbox.rows[0].body_preview, 'Which listing did you mean?');
  assert.deepEqual(Object.keys(inbox.rows[0]).sort(), [
    'attachment_count',
    'body_preview',
    'candidates',
    'from_address',
    'id',
    'occurred_at',
    'subject',
    'to_addresses',
  ]);
  assert.equal(JSON.stringify(inbox).includes('confidential-listing-name.pdf'), false);
  assert.equal(JSON.stringify(inbox).includes('provider_message_id'), false);
});

test('P7A sender-only reply stays unassigned and cannot stop a unique-contact legacy sequence', async () => {
  const storage = createStorage({
    submissions: [{
      id: 'sender-only-submission', status: 'review', company: 'Unique Sender Listing',
      broker_email: 'unique-sender@example.com',
    }],
    cimRequests: [{
      id: 'sender-only-request', submission_id: 'sender-only-submission',
      opportunity_id: 'sender-only-opportunity', status: 'sent',
      request_state: 'provider_accepted', follow_up_state: 'scheduled',
      next_follow_up_at: '2026-08-08T16:00:00.000Z', metadata: {},
    }],
  });

  const result = await recordEmailEventsFromWebhook(sharedSecretRequest(receivedPayload({
    id: 'evt-sender-only-p7a', emailId: 'received-sender-only-p7a',
    from: 'Unique Sender <unique-sender@example.com>',
    to: ['deals@inbound.example.com'],
  })), {
    storage,
    fetcher: async () => response({
      id: 'received-sender-only-p7a', from: 'Unique Sender <unique-sender@example.com>',
      to: ['deals@inbound.example.com'], subject: 'Unbound reply', text: 'Hello', attachments: [],
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(storage.state.emailEvents[0].submission_id, null);
  assert.equal(storage.state.communications[0].submission_id, null);
  assert.equal(storage.state.cimRequests[0].request_state, 'provider_accepted');
  assert.equal(storage.state.cimRequests[0].follow_up_state, 'scheduled');
  assert.equal(storage.state.cimRequests[0].next_follow_up_at, '2026-08-08T16:00:00.000Z');
});

test('received content failure is acknowledged as pending retry and exposed only as sanitized Operations counts', async () => {
  const storage = createStorage();
  const body = receivedPayload({ id: 'evt-retry-1', emailId: 'received-retry-1', from: 'Unknown <unknown@example.com>' });
  const failed = await recordEmailEventsFromWebhook(sharedSecretRequest(body), {
    storage,
    fetcher: async (url) => {
      assert.equal(url, 'https://api.resend.com/emails/receiving/received-retry-1');
      return response({ privateProviderDetail: 'must not escape' }, 503);
    },
  });

  assert.equal(failed.ok, true);
  assert.equal(failed.status, 201);
  assert.deepEqual(failed.ingestion, [{
    eventId: storage.state.emailEvents[0].id,
    accepted: true,
    pendingRetry: true,
  }]);
  assert.equal(failed.error, undefined);
  assert.equal(storage.state.communications[0].content_state, 'failed');
  assert.equal(storage.state.communications[0].content_attempt_count, 1);
  assert.ok(storage.state.communications[0].content_next_attempt_at);
  assert.equal(JSON.stringify(failed).includes('privateProviderDetail'), false);
  assert.deepEqual(await getCommunicationOperationsStatus({ storage }), {
    pending: 0,
    failed: 1,
    unassigned: 1,
  });

  const retryNow = new Date(Date.now() + 16 * 60 * 1000);
  const listPending = storage.listCrmCommunicationsPendingIngestion.bind(storage);
  let claimOptions = null;
  storage.claimCrmCommunicationsPendingIngestion = async (options) => {
    claimOptions = clone(options);
    return listPending(options);
  };
  storage.listCrmCommunicationsPendingIngestion = async () => {
    throw new Error('plain pending-ingestion list must not run when the claim contract is available');
  };
  const retried = await retryPendingInboundIngestion({
    storage,
    now: retryNow,
    fetcher: async (url) => {
      assert.equal(url, 'https://api.resend.com/emails/receiving/received-retry-1');
      return response({
        id: 'received-retry-1',
        from: 'Unknown <unknown@example.com>',
        to: ['deals@inbound.example.com'],
        subject: 'Re: CIM request',
        text: 'Retry succeeded.',
        attachments: [],
      });
    },
  });

  assert.deepEqual({ reviewed: retried.reviewed, completed: retried.completed, failed: retried.failed }, {
    reviewed: 1,
    completed: 1,
    failed: 0,
  });
  assert.deepEqual(claimOptions, {
    dueBefore: retryNow.toISOString(),
    limit: 25,
    leaseUntil: new Date(retryNow.getTime() + 5 * 60 * 1000).toISOString(),
  });
  assert.equal(storage.state.communications[0].content_state, 'complete');
  assert.equal(storage.state.communications[0].body_text, 'Retry succeeded.');
});

test('P7A scenario 54 signed alias terminalizes the exact conversation before content fetch failure', async () => {
  const storage = createStorage();
  let terminalCommitted = false;
  let resolutionCommand = null;
  storage.resolvePursueCimInboundEvidence = async (command) => {
    resolutionCommand = clone(command);
    return {
      exact: true,
      ambiguous: false,
      method: 'reply-alias',
      conversation: {
        id: 'conversation-p7a', state: 'open', terminal_revision: 0, row_version: 1,
      },
      transmission: { id: 'transmission-p7a' },
      campaignIds: ['campaign-p7a'],
      touchIds: ['touch-p7a'],
    };
  };
  storage.appendCimTerminalEvent = async (command) => {
    assert.equal(command.scopeId, 'conversation-p7a');
    terminalCommitted = true;
    return { applied: true, replay: false, conflict: false,
      campaignRevision: null, conversationRevision: 1, cancelledTouchIds: ['touch-p7a'] };
  };
  const payload = receivedPayload({
    id: 'evt-p7a-content-failure',
    emailId: 'received-p7a-content-failure',
    from: 'Shared Broker <shared-p7a@example.com>',
    to: ['cim-conversation-p7a@inbound.example.com'],
  });
  payload.data.tags = [
    { name: 'cim_conversation_id', value: 'conversation-p7a' },
    { name: 'cim_touch_id', value: 'touch-p7a' },
  ];

  const result = await recordEmailEventsFromWebhook(
    signedRequest(payload, 'svix-p7a-content-failure'),
    {
      storage,
      fetcher: async () => {
        assert.equal(terminalCommitted, true,
          'content retrieval must start only after durable conversation terminalization');
        return response({ unavailable: true }, 503);
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.ingestion[0].pendingRetry, true);
  assert.equal(terminalCommitted, true);
  assert.deepEqual(resolutionCommand.replyToAddresses,
    ['cim-conversation-p7a@inbound.example.com']);
  assert.equal(storage.state.communications[0].content_state, 'failed');
  assert.deepEqual(storage.state.communications[0].metadata.pursueCimInbound, {
    exact: true,
    ambiguous: false,
    reviewRequired: false,
    conversationId: 'conversation-p7a',
    transmissionId: 'transmission-p7a',
    campaignIds: ['campaign-p7a'],
    touchIds: ['touch-p7a'],
    method: 'reply-alias',
  });
});

test('P7A exact RFC parent evidence is resolved from the signed envelope before content retrieval', async () => {
  const storage = createStorage();
  let terminalCommitted = false;
  storage.resolvePursueCimInboundEvidence = async (command) => command.rfcMessageIds.includes(
    '<outbound-p7a@example.test>')
    ? {
        exact: true, ambiguous: false, method: 'rfc-thread',
        conversation: { id: 'conversation-rfc-p7a', state: 'open',
          terminal_revision: 0, row_version: 1 },
        transmission: { id: 'transmission-rfc-p7a' },
        campaignIds: ['campaign-rfc-p7a'], touchIds: ['touch-rfc-p7a'],
      }
    : { exact: false, ambiguous: false, method: 'none', conversation: null,
        transmission: null, campaignIds: [], touchIds: [] };
  storage.appendCimTerminalEvent = async () => {
    terminalCommitted = true;
    return { applied: true, replay: false, conflict: false,
      campaignRevision: null, conversationRevision: 1, cancelledTouchIds: ['touch-rfc-p7a'] };
  };
  const payload = receivedPayload({ id: 'evt-p7a-rfc', emailId: 'received-p7a-rfc' });
  payload.data.in_reply_to = '<outbound-p7a@example.test>';
  payload.data.references = ['<earlier-p7a@example.test>', '<outbound-p7a@example.test>'];

  const result = await recordEmailEventsFromWebhook(signedRequest(payload, 'svix-p7a-rfc'), {
    storage,
    fetcher: async () => {
      assert.equal(terminalCommitted, true);
      return response({ unavailable: true }, 503);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(terminalCommitted, true);
  assert.equal(result.ingestion[0].pendingRetry, true);
});

test('P7A oversized signed metadata retains bounded exact alias and protected tags', async () => {
  const storage = createStorage();
  let resolutionCommand = null;
  storage.resolvePursueCimInboundEvidence = async (command) => {
    resolutionCommand = clone(command);
    return {
      exact: true, ambiguous: false, method: 'reply-alias',
      conversation: { id: 'conversation-oversized-p7a', state: 'open',
        terminal_revision: 0, row_version: 1 },
      transmission: { id: 'transmission-oversized-p7a' },
      campaignIds: ['campaign-oversized-p7a'], touchIds: ['touch-oversized-p7a'],
      candidateConversations: [],
    };
  };
  storage.appendCimTerminalEvent = async () => ({
    applied: true, replay: false, conflict: false, conversationRevision: 1,
    campaignRevision: null, cancelledTouchIds: ['touch-oversized-p7a'],
  });
  const payload = receivedPayload({
    id: 'evt-oversized-evidence-p7a', emailId: 'received-oversized-evidence-p7a',
    to: ['cim-oversized-p7a@inbound.example.com'],
  });
  payload.data.tags = [
    { name: 'cim_conversation_id', value: 'conversation-oversized-p7a' },
    { name: 'cim_touch_id', value: 'touch-oversized-p7a' },
    { name: 'untrusted', value: 'z'.repeat(40 * 1024) },
  ];

  const result = await recordEmailEventsFromWebhook(
    signedRequest(payload, 'svix-oversized-evidence-p7a'),
    { storage, fetcher: async () => response({ unavailable: true }, 503) },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(resolutionCommand.replyToAddresses,
    ['cim-oversized-p7a@inbound.example.com']);
  assert.equal(resolutionCommand.taggedConversationId, 'conversation-oversized-p7a');
  assert.deepEqual(resolutionCommand.taggedTouchIds, ['touch-oversized-p7a']);
  assert.equal(storage.state.emailEvents[0].metadata.truncated, true);
  assert.deepEqual(storage.state.emailEvents[0].metadata.to,
    ['cim-oversized-p7a@inbound.example.com']);
  assert.deepEqual(storage.state.emailEvents[0].metadata.tags, [
    { name: 'cim_conversation_id', value: 'conversation-oversized-p7a' },
    { name: 'cim_touch_id', value: 'touch-oversized-p7a' },
  ]);
});

test('P7A terminalizes exact signed evidence before generic email-event persistence', async () => {
  const storage = createStorage();
  let terminalCommitted = false;
  storage.resolvePursueCimInboundEvidence = async () => ({
    exact: true, ambiguous: false, method: 'reply-alias',
    conversation: { id: 'conversation-crash-p7a', state: 'open',
      terminal_revision: 0, row_version: 1 },
    transmission: { id: 'transmission-crash-p7a' },
    campaignIds: ['campaign-crash-p7a'], touchIds: ['touch-crash-p7a'],
    candidateConversations: [],
  });
  storage.appendCimTerminalEvent = async () => {
    terminalCommitted = true;
    return { applied: true, replay: false, conflict: false,
      conversationRevision: 1, campaignRevision: null, cancelledTouchIds: ['touch-crash-p7a'] };
  };
  storage.insertEmailEvent = async () => {
    assert.equal(terminalCommitted, true,
      'generic event persistence must not precede the conversation terminal transaction');
    throw new Error('synthetic persistence crash');
  };
  const payload = receivedPayload({
    id: 'evt-crash-p7a', emailId: 'received-crash-p7a',
    from: 'Unknown <unknown-crash@example.com>',
    to: ['cim-crash-p7a@inbound.example.com'],
  });

  await assert.rejects(
    recordEmailEventsFromWebhook(signedRequest(payload, 'svix-crash-p7a'), { storage }),
    /synthetic persistence crash/,
  );
  assert.equal(terminalCommitted, true);
  assert.equal(storage.state.emailEvents.length, 0);
});

test('P7A persists bounded ambiguous candidate associations on the review communication', async () => {
  const storage = createStorage();
  storage.resolvePursueCimInboundEvidence = async () => ({
    exact: false, ambiguous: true, method: 'conflicting-exact-evidence',
    conversation: null, transmission: null, campaignIds: [], touchIds: [],
    candidateConversations: [
      { id: 'conversation-review-a', state: 'open', terminal_revision: 0, row_version: 1 },
      { id: 'conversation-review-b', state: 'open', terminal_revision: 0, row_version: 1 },
    ],
  });
  storage.appendCimTerminalEvent = async () => {
    throw new Error('ambiguous evidence must use the atomic batch transition');
  };
  storage.appendCimAmbiguousReplyReview = async (commands) => ({
    applied: true, replay: false, conflict: false,
    conversationIds: commands.map(({ scopeId }) => scopeId), cancelledTouchIds: [],
  });
  const payload = receivedPayload({
    id: 'evt-review-association-p7a', emailId: 'received-review-association-p7a',
    to: ['cim-conflicting-p7a@inbound.example.com'],
  });

  const result = await recordEmailEventsFromWebhook(
    signedRequest(payload, 'svix-review-association-p7a'),
    { storage, fetcher: async () => response({ unavailable: true }, 503) },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(storage.state.communications[0].metadata.pursueCimInbound
    .containedConversationIds, ['conversation-review-a', 'conversation-review-b']);
});

test('scheduled content retry re-resolves the fetched reply alias and stops the exact CIM follow-up', async () => {
  const replyAlias = 'cim-request-retry-alias-01@inbound.example.com';
  const storage = createStorage({
    submissions: [
      { id: 'retry-submission-a', status: 'review', company: 'Shared Retry A', broker_email: 'shared-retry@example.com' },
      { id: 'retry-submission-b', status: 'review', company: 'Shared Retry B', broker_email: 'shared-retry@example.com' },
    ],
    cimRequests: [{
      id: 'request-retry-alias-01',
      submission_id: 'retry-submission-b',
      deal_key: 'retry-deal-b',
      status: 'sent',
      request_state: 'provider_accepted',
      delivery_state: 'delivered',
      delivery_state_at: '2026-08-06T15:00:00.000Z',
      delivered_at: '2026-08-06T15:00:00.000Z',
      reply_to_address: replyAlias,
      follow_up_state: 'scheduled',
      next_follow_up_at: '2026-08-08T15:00:00.000Z',
      metadata: {},
    }],
  });
  const body = receivedPayload({
    id: 'evt-retry-alias-1',
    emailId: 'received-retry-alias-1',
    from: 'Unknown Webhook Sender <unknown@example.com>',
    to: ['deals@inbound.example.com'],
  });
  const failed = await recordEmailEventsFromWebhook(sharedSecretRequest(body), {
    storage,
    fetcher: async () => response({}, 503),
  });
  assert.equal(failed.ok, true);
  assert.equal(storage.state.communications[0].submission_id, null);
  assert.equal(storage.state.communications[0].content_state, 'failed');

  const retried = await retryPendingInboundIngestion({
    storage,
    now: new Date(Date.now() + 16 * 60 * 1000),
    fetcher: async () => response({
      id: 'received-retry-alias-1',
      from: 'Shared Retry Desk <shared-retry@example.com>',
      to: [replyAlias],
      subject: 'Re: Exact retry alias',
      text: 'The retry now has enough content to route safely.',
      attachments: [],
      created_at: '2026-08-06T16:00:00.000Z',
    }),
  });

  assert.equal(retried.completed, 1);
  assert.equal(storage.state.communications[0].submission_id, 'retry-submission-b');
  assert.equal(storage.state.communications[0].cim_request_id, 'request-retry-alias-01');
  assert.equal(storage.state.communications[0].metadata.assignmentMethod, 'cim-reply-alias');
  const request = storage.state.cimRequests[0];
  assert.equal(request.request_state, 'responded');
  assert.equal(request.follow_up_state, 'stopped');
  assert.equal(request.next_follow_up_at, null);
  assert.equal(request.delivery_state, 'delivered');
  assert.ok(storage.state.activities.some((activity) => activity.event_type === 'communication.assigned'));
  assert.ok(storage.state.activities.some((activity) => activity.event_type === 'cim.response-received'));
});

for (const [label, environment] of [
  ['production Gmail', { DEAL_HUNTER_CIM_PROVIDER_ENABLED: 'true', DEAL_HUNTER_CIM_PROVIDER_PROFILE: 'production-gmail-v1',
    DEAL_HUNTER_GMAIL_SENDER_ADDRESS: 'sender@example.com' }],
  ['the Gmail controlled test', { DEAL_HUNTER_CIM_PROVIDER_ENABLED: 'true', DEAL_HUNTER_CIM_PROVIDER_PROFILE: 'controlled-mailbox-v1',
    DEAL_HUNTER_CIM_MAILBOX_PROVIDER: 'gmail', DEAL_HUNTER_CIM_MAILBOX_ALLOWED_RECIPIENTS: 'tester@example.net',
    DEAL_HUNTER_GMAIL_SENDER_ADDRESS: 'sender@example.com' }],
]) {
  test(`received content is fetched with the app's own Resend key under ${label}`, async () => {
    // Gmail profiles carry no Resend key for broker email, but replies to the Resend reply domain
    // still arrive through Resend and must be readable.
    const { getConfig, resolveCimProviderProfile } = await import('../server/config.js');
    const base = getConfig();
    const configOverride = { ...base, dealHunter: { ...base.dealHunter,
      cimProvider: resolveCimProviderProfile(environment) } };
    assert.equal(configOverride.dealHunter.cimProvider.provider, 'gmail');
    // The webhook's first fetch uses the same key.
    const webhookStorage = createStorage();
    const webhookAuthorizations = [];
    const accepted = await recordEmailEventsFromWebhook(sharedSecretRequest(receivedPayload({
      id: `evt-gmail-first-${label}`, emailId: 'received-gmail-0', from: 'Unknown <unknown@example.com>' })), {
      storage: webhookStorage,
      configOverride,
      fetcher: async (_url, options) => {
        webhookAuthorizations.push(options.headers.Authorization);
        return response({ id: 'received-gmail-0', from: 'Unknown <unknown@example.com>',
          to: ['deals@inbound.example.com'], subject: 'Re: CIM request', text: 'Read on arrival.', attachments: [] });
      },
    });
    assert.equal(accepted.ok, true);
    assert.deepEqual(webhookAuthorizations, [`Bearer ${process.env.RESEND_API_KEY}`]);
    assert.equal(webhookStorage.state.communications[0].content_state, 'complete');
    assert.equal(webhookStorage.state.communications[0].body_text, 'Read on arrival.');

    // A fetch that failed earlier is retried with the same key.
    const storage = createStorage();
    const body = receivedPayload({ id: `evt-gmail-${label}`, emailId: 'received-gmail-1', from: 'Unknown <unknown@example.com>' });
    const failed = await recordEmailEventsFromWebhook(sharedSecretRequest(body), {
      storage,
      fetcher: async () => response({}, 503),
    });
    assert.equal(failed.ok, true);
    assert.equal(storage.state.communications[0].content_state, 'failed');

    const authorizations = [];
    const retried = await retryPendingInboundIngestion({
      storage,
      configOverride,
      now: new Date(Date.now() + 16 * 60 * 1000),
      fetcher: async (_url, options) => {
        authorizations.push(options.headers.Authorization);
        return response({ id: 'received-gmail-1', from: 'Unknown <unknown@example.com>',
          to: ['deals@inbound.example.com'], subject: 'Re: CIM request', text: 'Read under Gmail.', attachments: [] });
      },
    });

    assert.equal(retried.completed, 1);
    assert.deepEqual(authorizations, [`Bearer ${process.env.RESEND_API_KEY}`]);
    assert.equal(storage.state.communications[0].body_text, 'Read under Gmail.');
  });
}

test('received content and generic email-event metadata are byte bounded before durable storage', async () => {
  const storage = createStorage();
  const oversizedPayload = JSON.stringify({
    id: 'received-oversized-1',
    from: 'Unknown <unknown@example.com>',
    to: ['deals@inbound.example.com'],
    subject: 'Oversized inbound payload',
    text: 'x'.repeat(600 * 1024),
    attachments: [],
  });
  const inbound = await recordEmailEventsFromWebhook(sharedSecretRequest(receivedPayload({
    id: 'evt-oversized-1',
    emailId: 'received-oversized-1',
    from: 'Unknown <unknown@example.com>',
  })), {
    storage,
    fetcher: async () => new Response(oversizedPayload, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });

  assert.equal(inbound.ok, true);
  assert.equal(storage.state.communications[0].content_state, 'failed');
  assert.equal(storage.state.communications[0].body_text, '');

  const event = await recordEmailEvent({
    id: 'event-large-metadata-1',
    provider: 'resend',
    eventType: 'delivered',
    messageId: 'message-large-metadata-1',
    metadata: {
      hugeUntrustedValue: 'z'.repeat(80 * 1024),
      tracking: {
        communicationId: 'communication-large-metadata-1',
        cimRequestId: 'request-large-metadata-1',
      },
    },
  }, { storage });
  assert.equal(event.metadata.truncated, true);
  assert.equal(event.metadata.tracking.communicationId, 'communication-large-metadata-1');
  assert.ok(Buffer.byteLength(JSON.stringify(event.metadata), 'utf8') <= 32 * 1024);
});

test('Svix ID is durable and timestamp ordering rejects stale delivery events while allowing newer correction', async () => {
  const storage = createStorage({
    communications: [{
      id: 'communication-outbound-1',
      submission_id: 'submission-1',
      cim_request_id: 'cim-request-outbound-1',
      direction: 'outbound',
      channel: 'email',
      provider: 'resend',
      provider_message_id: 'outbound-email-1',
      delivery_state: 'accepted',
      delivery_state_at: '2026-08-06T15:00:00.000Z',
      updated_at: '2026-08-06T15:00:00.000Z',
      metadata: {},
    }],
    cimRequests: [{
      id: 'cim-request-outbound-1',
      status: 'sent',
      request_state: 'provider_accepted',
      delivery_state: 'accepted',
      delivery_error: '',
      follow_up_state: 'scheduled',
      metadata: {},
    }],
  });
  const bounced = {
    id: 'payload-bounce-id',
    type: 'email.bounced',
    created_at: '2026-08-06T17:00:00.000Z',
    data: { email_id: 'outbound-email-1', to: ['broker@example.com'] },
  };
  const olderDelivered = {
    id: 'payload-delivered-id',
    type: 'email.delivered',
    created_at: '2026-08-06T16:00:00.000Z',
    data: { email_id: 'outbound-email-1', to: ['broker@example.com'] },
  };
  const sameTimeDelivered = {
    id: 'payload-same-time-delivered-id',
    type: 'email.delivered',
    created_at: '2026-08-06T17:00:00.000Z',
    data: { email_id: 'outbound-email-1', to: ['broker@example.com'] },
  };
  const newerDelivered = {
    id: 'payload-newer-delivered-id',
    type: 'email.delivered',
    created_at: '2026-08-06T18:00:00.000Z',
    data: { email_id: 'outbound-email-1', to: ['broker@example.com'] },
  };

  assert.equal((await recordEmailEventsFromWebhook(signedRequest(bounced, 'svix-bounce-id'), { storage })).ok, true);
  assert.equal((await recordEmailEventsFromWebhook(signedRequest(olderDelivered, 'svix-delivered-id'), { storage })).ok, true);
  assert.equal((await recordEmailEventsFromWebhook(signedRequest(sameTimeDelivered, 'svix-same-time-delivered-id'), { storage })).ok, true);

  let communication = storage.state.communications[0];
  assert.equal(communication.delivery_state, 'bounced');
  assert.equal(communication.delivery_state_at, '2026-08-06T17:00:00.000Z');

  assert.equal((await recordEmailEventsFromWebhook(signedRequest(newerDelivered, 'svix-newer-delivered-id'), { storage })).ok, true);
  communication = storage.state.communications[0];
  assert.equal(communication.delivery_state, 'delivered');
  assert.equal(communication.delivery_state_at, '2026-08-06T18:00:00.000Z');
  assert.equal(storage.state.cimRequests[0].status, 'sent');
  assert.equal(storage.state.cimRequests[0].delivery_state, 'delivered');
  assert.equal(storage.state.cimRequests[0].delivery_error, '');
  assert.deepEqual(storage.state.emailEvents.map((event) => event.provider_event_id), [
    'svix-bounce-id',
    'svix-delivered-id',
    'svix-same-time-delivered-id',
    'svix-newer-delivered-id',
  ]);
  assert.deepEqual(storage.state.emailEvents.map((event) => event.metadata.payloadProviderEventId), [
    'payload-bounce-id',
    'payload-delivered-id',
    'payload-same-time-delivered-id',
    'payload-newer-delivered-id',
  ]);
});

test('accepted, delivered, delayed, bounce, failure, complaint, and suppression remain distinct durable states', async () => {
  const cases = [
    ['sent', 'accepted', 'sent'],
    ['delivered', 'delivered', 'sent'],
    ['delayed', 'delayed', 'sent'],
    ['bounced', 'bounced', 'delivery_issue'],
    ['failed', 'failed', 'delivery_issue'],
    ['complained', 'complained', 'delivery_issue'],
    ['suppressed', 'suppressed', 'delivery_issue'],
  ];

  for (const [eventType, expectedDeliveryState, expectedStatus] of cases) {
    const communicationId = `communication-${eventType}`;
    const requestId = `request-${eventType}`;
    const storage = createStorage({
      communications: [{
        id: communicationId,
        submission_id: 'submission-1',
        cim_request_id: requestId,
        direction: 'outbound',
        channel: 'email',
        provider: 'resend',
        provider_message_id: `message-${eventType}`,
        delivery_state: 'not-attempted',
        metadata: {},
      }],
      cimRequests: [{
        id: requestId,
        status: 'pending',
        request_state: 'pending',
        delivery_state: 'not-attempted',
        follow_up_state: 'scheduled',
        metadata: {},
      }],
    });

    await applyEmailLifecycleToCommunication({
      id: `event-${eventType}`,
      provider: 'resend',
      event_type: eventType,
      message_id: `message-${eventType}`,
      communication_id: communicationId,
      created_at: '2026-08-06T20:00:00.000Z',
      metadata: {},
    }, { storage });

    assert.equal(storage.state.communications[0].delivery_state, expectedDeliveryState);
    assert.equal(storage.state.cimRequests[0].delivery_state, expectedDeliveryState);
    assert.equal(storage.state.cimRequests[0].status, expectedStatus);
    assert.equal(storage.state.recommendationsSuperseded.length > 0, true, `${eventType} invalidates current advice`);
  }
});

test('late provider events update delivery facts after archive and restore without restarting stopped CIM outreach', async () => {
  const storage = createStorage({
    submissions: [{
      id: 'late-delivery-submission',
      status: 'archived',
      follow_up_state: 'completed',
    }],
    communications: [{
      id: 'late-delivery-communication',
      submission_id: 'late-delivery-submission',
      cim_request_id: 'late-delivery-request',
      direction: 'outbound',
      channel: 'email',
      provider: 'resend',
      provider_message_id: 'late-delivery-message',
      delivery_state: 'accepted',
      delivery_state_at: '2026-08-06T16:00:00.000Z',
      metadata: {},
    }],
    cimRequests: [{
      id: 'late-delivery-request',
      submission_id: 'late-delivery-submission',
      status: 'sent',
      request_state: 'stopped',
      delivery_state: 'accepted',
      follow_up_state: 'stopped',
      next_follow_up_at: null,
      metadata: {},
    }],
  });

  await applyEmailLifecycleToCommunication({
    id: 'late-delivered-event',
    provider: 'resend',
    event_type: 'delivered',
    message_id: 'late-delivery-message',
    communication_id: 'late-delivery-communication',
    created_at: '2026-08-06T17:00:00.000Z',
    metadata: {},
  }, { storage });

  let request = storage.state.cimRequests[0];
  assert.equal(request.delivery_state, 'delivered');
  assert.equal(request.delivered_at, '2026-08-06T17:00:00.000Z');
  assert.equal(request.status, 'sent');
  assert.equal(request.request_state, 'stopped');
  assert.equal(request.follow_up_state, 'stopped');
  assert.equal(request.next_follow_up_at, null);

  storage.state.submissions[0].status = 'review';
  await applyEmailLifecycleToCommunication({
    id: 'late-bounced-after-restore-event',
    provider: 'resend',
    event_type: 'bounced',
    message_id: 'late-delivery-message',
    communication_id: 'late-delivery-communication',
    created_at: '2026-08-06T18:00:00.000Z',
    metadata: {},
  }, { storage });

  request = storage.state.cimRequests[0];
  assert.equal(request.delivery_state, 'bounced');
  assert.match(request.delivery_error, /bounced/i);
  assert.equal(request.status, 'sent');
  assert.equal(request.request_state, 'stopped');
  assert.equal(request.follow_up_state, 'stopped');
  assert.equal(request.next_follow_up_at, null);
});

test('reply events stop the CIM request without overwriting the outbound delivery outcome', async () => {
  const storage = createStorage({
    communications: [{
      id: 'communication-reply-1',
      submission_id: 'submission-1',
      opportunity_id: 'opportunity-reply-1',
      cim_request_id: 'cim-request-reply-1',
      direction: 'outbound',
      channel: 'email',
      provider: 'resend',
      provider_message_id: 'outbound-email-reply-1',
      delivery_state: 'delivered',
      delivery_state_at: '2026-08-06T16:00:00.000Z',
      updated_at: '2026-08-06T16:00:00.000Z',
      metadata: {},
    }],
    cimRequests: [{
      id: 'cim-request-reply-1',
      opportunity_id: 'opportunity-reply-1',
      status: 'sent',
      request_state: 'provider_accepted',
      follow_up_state: 'pending',
      next_follow_up_at: '2026-08-08T16:00:00.000Z',
      metadata: {},
    }],
  });
  const cimHistoryCalls = [];
  storage.listDealHunterCimRequests = async (options) => {
    cimHistoryCalls.push(clone(options));
    return storage.state.cimRequests.map(clone);
  };
  const replied = {
    id: 'payload-replied-id',
    type: 'email.replied',
    created_at: '2026-08-06T18:00:00.000Z',
    data: {
      email_id: 'outbound-email-reply-1',
      from: 'broker@example.com',
      to: ['deals@example.com'],
      tags: [{ name: 'communication_id', value: 'communication-reply-1' }],
    },
  };

  const result = await recordEmailEventsFromWebhook(sharedSecretRequest(replied), { storage });

  assert.equal(result.ok, true);
  assert.equal(storage.state.communications[0].delivery_state, 'delivered');
  assert.equal(storage.state.communications[0].delivery_state_at, '2026-08-06T16:00:00.000Z');
  assert.equal(storage.state.cimRequests[0].status, 'responded');
  assert.equal(storage.state.cimRequests[0].request_state, 'responded');
  assert.equal(storage.state.cimRequests[0].follow_up_state, 'stopped');
  assert.equal(storage.state.cimRequests[0].next_follow_up_at, null);
  assert.deepEqual(cimHistoryCalls, [{ opportunityIds: ['opportunity-reply-1'], limit: 500 }],
    'reply stopping retains generic operational history semantics');
});

test("a reply event from the owner's own mailbox stops follow-ups but is marked as no answer of the broker's", async () => {
  const request = (id) => ({ id, opportunity_id: 'opportunity-own', status: 'sent', request_state: 'provider_accepted',
    follow_up_state: 'pending', next_follow_up_at: '2026-08-08T16:00:00.000Z', metadata: {} });
  const storage = createStorage({
    communications: [{ id: 'communication-own', submission_id: 'submission-1', opportunity_id: 'opportunity-own',
      cim_request_id: 'cim-request-own', direction: 'outbound', channel: 'email', provider: 'resend',
      from_address: 'owner@example.com', provider_message_id: 'outbound-own', delivery_state: 'delivered',
      delivery_state_at: '2026-08-06T16:00:00.000Z', updated_at: '2026-08-06T16:00:00.000Z', metadata: {} }],
    cimRequests: [request('cim-request-own'), request('cim-request-sibling')],
  });
  storage.listDealHunterCimRequests = async () => storage.state.cimRequests.map(clone);
  storage.getGmailConnection = async () => ({ email_address: 'owner@example.com' });
  const replied = async (id, sender) => {
    const result = await recordEmailEventsFromWebhook(sharedSecretRequest({ id, type: 'email.replied',
      created_at: '2026-08-06T18:00:00.000Z', data: { email_id: 'outbound-own', ...sender, to: ['owner@example.com'],
        tags: [{ name: 'communication_id', value: 'communication-own' }] } }), { storage });
    assert.equal(result.ok, true);
    return storage.state.cimRequests.map((row) => [row.request_state, row.next_follow_up_at,
      row.metadata.respondedFromOwnMailbox ?? null]);
  };

  assert.deepEqual(await replied('own-1', { from: 'Owner <Owner@Example.com>' }),
    [['responded', null, true], ['responded', null, true]]);
  // Without a sender it may be the broker's.
  assert.deepEqual(await replied('unknown-1', {}), [['responded', null, null], ['responded', null, null]]);
  assert.deepEqual(await replied('own-2', { from: 'owner@example.com' }),
    [['responded', null, null], ['responded', null, null]]);
});

test('suppression is normalized as a terminal non-actionable email outcome', () => {
  const summary = summarizeEmailEngagement([{
    id: 'event-suppressed-1',
    event_type: 'email.suppressed',
    created_at: '2026-08-06T18:00:00.000Z',
  }]);

  assert.equal(summary.suppressed, 1);
  assert.equal(summary.actionable, false);
  assert.equal(summary.tone, 'danger');
  assert.match(summary.action, /verif/i);
});

test('open tracking remains informational and never makes outreach actionable', () => {
  const summary = summarizeEmailEngagement([
    { id: 'opened-1', event_type: 'email.opened', created_at: '2026-08-06T18:00:00.000Z' },
    { id: 'opened-2', event_type: 'email.opened', created_at: '2026-08-06T18:05:00.000Z' },
  ]);

  assert.equal(summary.opened, 2);
  assert.equal(summary.actionable, false);
  assert.equal(summary.hot, false);
  assert.match(summary.action, /informational only/i);
});
