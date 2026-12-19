// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HelmetProvider } from 'react-helmet-async';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import AcquisitionInbox from '../src/components/admin/AcquisitionInbox.jsx';
import DashboardPage from '../src/pages/DashboardPage.jsx';

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

function deferred() {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
}

function activateWithKeyboard(control, key = 'Enter') {
  control.focus();
  const keyDown = createEvent.keyDown(control, { key, code: key === ' ' ? 'Space' : key });
  fireEvent(control, keyDown);
  const keyUp = createEvent.keyUp(control, { key, code: key === ' ' ? 'Space' : key });
  fireEvent(control, keyUp);
  if (!keyDown.defaultPrevented && control instanceof HTMLButtonElement && (key === 'Enter' || key === ' ')) {
    fireEvent.click(control, { detail: 0 });
  }
}

function typeWithKeyboard(control, text) {
  control.focus();
  for (const key of text) {
    fireEvent.keyDown(control, { key });
    fireEvent.input(control, { target: { value: `${control.value}${key}` } });
    fireEvent.keyUp(control, { key });
  }
}

function selectWithKeyboard(control, value) {
  control.focus();
  fireEvent.keyDown(control, { key: 'ArrowDown', code: 'ArrowDown' });
  fireEvent.input(control, { target: { value } });
  fireEvent.change(control, { target: { value } });
  fireEvent.keyUp(control, { key: 'ArrowDown', code: 'ArrowDown' });
}

function expectMobileReachable(control, container) {
  expect(control).toBeVisible();
  expect(control).not.toHaveAttribute('hidden');
  expect(control).not.toHaveAttribute('aria-hidden', 'true');
  for (let node = control; node && node !== document.body; node = node.parentElement) {
    const className = typeof node.className === 'string' ? node.className : '';
    expect(node).not.toHaveAttribute('hidden');
    expect(node).not.toHaveAttribute('aria-hidden', 'true');
    expect(className).not.toMatch(/(?:^|\s)(?:hidden|max-sm:hidden)(?:\s|$)/);
  }
  expect(container.contains(control)).toBe(true);
}

function detailResponse(row = queueRow()) {
  return {
    opportunity: row, effectiveFacts: {}, operatorFacts: [], sourceObservations: [],
    missingCriticalFields: [], listingUrls: [],
    score: { dimensions: [], summary: {}, confidenceReasons: [], gates: [], appliedCaps: [], missingEvidence: [], unattributedEvidence: [] },
    brokerMaterials: {
      existingRequest: null, pursued: true, preparationBlockers: [], sendBlockers: [], warnings: [],
      recipientOptions: [{ recipientContactRef: 'contact-ref-1', email: 'jane@example.test', displayName: 'Jane Broker', provenance: 'structured_source', provenanceLabel: 'Deal Hunter Sheet · row-42', primary: true }],
    },
    cimSummary: { requests: [], communications: [] },
    crmSummary: { submission: null, communications: [], factObservations: [], conflicts: [] },
    history: { activities: [], dispositions: [], operatorFacts: [], operatorState: {} },
  };
}

function preparedBrokerMaterials(overrides = {}) {
  return {
    success: true,
    previewOnly: false,
    preparationToken: 'signed.preparation',
    proposalDigest: 'a'.repeat(64),
    preparedAt: '2026-09-01T17:00:00.000Z',
    expiresAt: '2099-09-01T17:15:00.000Z',
    review: {
      opportunity: { canonicalOpportunityId: 'opp-1', displayName: 'Evergreen Fire Protection', sourceLabel: 'Deal Hunter Sheet', pursued: true, current: true, score: 68, automatedScoreThreshold: 75, annualProfit: null },
      recipient: { contactRef: 'contact-ref-1', displayName: 'Jane Broker', email: 'jane@example.test', provenance: 'structured_source' },
      sender: { displayName: 'Mathew Uckele', email: 'buyer@example.test', replyTo: 'reply@example.test' },
      message: { requestType: 'cim_request', channel: 'email', greeting: 'Hi Jane,', subject: 'CIM / NDA request for Evergreen Fire Protection', body: 'Hi Jane,\n\nPlease share the CIM.\n\nThank you,\nMathew', templateVersion: 'deal-hunter-cim-manual-stage1-v1' },
    },
    recipientOptions: [{ recipientContactRef: 'contact-ref-1', email: 'jane@example.test', displayName: 'Jane Broker', provenance: 'structured_source', provenanceLabel: 'Deal Hunter Sheet · row-42', primary: true }],
    warnings: [{ code: 'below_automated_cim_score_threshold', message: 'Automated eligibility remains stricter.' }],
    sendBlockers: [],
    ...overrides,
  };
}

function manualFollowUps(overrides = {}) {
  return {
    enrolled: true,
    policyVersion: 'deal-hunter-manual-follow-up-v1',
    maximumFollowUps: 5,
    followUpCount: 0,
    currentFollowUpNumber: 1,
    nextFollowUpAt: '2026-09-03T16:00:00.000Z',
    state: 'due',
    terminalReason: '',
    retryEligible: false,
    preparationBlockers: [],
    sendBlockers: [],
    ...overrides,
  };
}

function detailWithFollowUps(projection = manualFollowUps()) {
  const detail = detailResponse();
  detail.brokerMaterials.existingRequest = {
    id: 'request-1', status: 'sent', requestState: 'provider_accepted', deliveryState: 'accepted', followUpState: 'scheduled',
    recipient: { email: 'jane@example.test', displayName: 'Jane Broker' }, subject: 'Approved initial subject',
    providerAcceptedAt: '2026-09-01T16:01:00.000Z', requestedAt: '2026-09-01T16:00:00.000Z',
    updatedAt: '2026-09-01T16:01:00.000Z', followUps: projection,
  };
  return detail;
}

function preparedFollowUp(overrides = {}) {
  return {
    success: true,
    previewOnly: false,
    preparationToken: 'signed.follow-up',
    proposalDigest: 'b'.repeat(64),
    preparedAt: '2026-09-03T16:01:00.000Z',
    expiresAt: '2099-09-03T16:16:00.000Z',
    followUps: manualFollowUps(),
    sendBlockers: [],
    review: {
      mode: 'first-attempt', followUpNumber: 1, dueAt: '2026-09-03T16:00:00.000Z',
      initialRequestedAt: '2026-09-01T16:00:00.000Z', previousAcceptedAt: '2026-09-01T16:01:00.000Z',
      recipient: { displayName: 'Jane Broker', email: 'jane@example.test' },
      sender: { displayName: 'Mathew Uckele', email: 'mathew@example.test', replyTo: 'request@example.test' },
      message: {
        greeting: 'Hello Jane,', greetingEditable: true,
        subject: 'Following up on Evergreen Fire Protection',
        body: 'Hello Jane,\n\nFollowing up on Evergreen Fire Protection.\n\nThank you,\nMathew',
        html: '<p>Hello Jane,</p>', templateVersion: 'deal-hunter-cim-follow-up-1-v1',
      },
      communication: { id: 'follow-up-communication-1', providerIdempotencyKey: 'follow-up-1' },
    },
    ...overrides,
  };
}

function queueResponse(overrides = {}) {
  return {
    success: true,
    ok: true,
    view: 'needs-review',
    sort: 'acquisition-priority',
    direction: 'desc',
    rows: [],
    total: 0,
    page: 1,
    pageSize: 25,
    totalPages: 1,
    summary: {
      needsReview: 4,
      highPriority: 2,
      watchlist: 3,
      lowConfidence: 1,
      currentOpportunities: 12,
    },
    views: ['needs-review', 'high-priority', 'watchlist', 'low-confidence', 'dismissed', 'all'],
    priorities: ['urgent', 'high', 'normal', 'watch'],
    dailyDigest: digestProjection(),
    ...overrides,
  };
}

function digestProjection(overrides = {}) {
  return {
    businessDate: '2026-09-05',
    generatedAt: '2026-09-05T15:00:00.000Z',
    status: 'ready',
    notificationType: 'normal-digest',
    sourceAuthority: { requiredHealthy: true, blockingIssues: [], optionalWarnings: [] },
    summary: { needsReview: 4, highPriority: 2, watchlist: 3, lowConfidence: 1, currentOpportunities: 12 },
    topOpportunities: [],
    job: { status: 'completed', attemptCount: 1, completedAt: '2026-09-05T15:02:00.000Z', notificationType: 'normal-digest' },
    actionsAllowed: true,
    links: { inbox: '/admin/deal-hunter', operations: '/admin/deal-hunter?view=operations' },
    ...overrides,
  };
}

function queueRow(overrides = {}) {
  return {
    opportunityId: 'opp-1',
    dealKey: 'deal-1',
    name: 'Evergreen Fire Protection',
    state: 'CA',
    listingUrl: 'https://broker.example/evergreen',
    fitScore: 86,
    scoreStatus: 'high-fit',
    confidence: 'high',
    completenessScore: 88,
    missingEvidenceCount: 1,
    contradictionCount: 0,
    shouldRemove: false,
    highFit: true,
    geography: { city: 'Sacramento', state: 'CA', label: 'Sacramento, CA' },
    industry: 'Fire protection services',
    financials: { annualProfit: 425000, annualRevenue: 2200000, askingPrice: 1800000, profitMultiple: 4.24 },
    topStrength: 'Recurring inspections support durable demand.',
    topConcern: 'Customer concentration is not provided.',
    workflow: { crmStatus: 'active', cimStatus: 'not-requested' },
    observationFreshness: '2026-08-29T17:00:00.000Z',
    operatorPriority: 'normal',
    reviewed: false,
    reviewedAt: '',
    reviewedBy: '',
    changedSinceReview: false,
    dismissed: false,
    dismissedReason: '',
    scoredAt: '2026-08-29T17:00:00.000Z',
    scoreFingerprint: 'fingerprint-1',
    rulesVersion: 'deal-hunter-fit-v2',
    factEditRevision: { campaignAuthorityRevision: 7, primarySubmissionId: null, submissionFactSnapshot: null },
    freshness: { discoveryRevision: 0, materialRevision: 0 },
    ...overrides,
  };
}

function cimReleaseResponse(overrides = {}) {
  return {
    projectedAt: '2026-10-01T15:05:00.000Z',
    opportunity: { id: 'opp-1', name: 'Evergreen Fire Protection', state: 'active' },
    status: { code: 'awaiting_live_authorization', reason: '', actionRequired: true },
    enrollment: { state: 'campaign-created', reasonCode: '' },
    campaign: { id: 'campaign-p8a', generation: 1, state: 'initial-pending', reasonCode: '',
      rowVersion: 4, terminalRevision: 0, policyVersion: 'deal-hunter-cim-autopilot-v1',
      templateVersion: 'template-v1', localExpiryAt: '2026-10-22T17:00:00.000Z' },
    recipientAuthority: { address: 'broker@example.test', authorityId: 'recipient-authority',
      fingerprint: '2'.repeat(64), permissionVersion: 'activation-p8a',
      permissionDigest: '3'.repeat(64), permissionRevision: 7, permissionScope: 'cohort-p8a' },
    timezoneAuthority: { state: 'verified', ianaTimezone: 'America/Los_Angeles', revision: 3,
      selectedRevision: 3, current: true },
    initialTouch: { id: 'touch-p8a', state: 'prepared', dueAt: '2026-10-01T16:00:00.000Z',
      dueLocal: '2026-10-01T09:00:00-07:00', rowVersion: 2 },
    transmission: { id: 'transmission-p8a', state: 'prepared',
      releaseState: 'awaiting-live-authorization', rowVersion: 2, preparationGeneration: 1,
      payloadVersion: 'payload-v1', payloadDigest: '4'.repeat(64), memberDigest: '5'.repeat(64),
      addressing: { from: 'buyer@example.test', to: ['broker@example.test'], cc: [], bcc: [],
        replyTo: 'reply@example.test' },
      copy: { subject: 'Persisted CIM subject', text: 'Exact persisted body.',
        html: '<p>Exact persisted body.</p>' },
      membership: [{ opportunityId: 'opp-1', campaignId: 'campaign-p8a', touchId: 'touch-p8a' }],
      providerOutcome: null },
    activation: { id: 'activation-p8a', capability: 'fl04b-enrollment', mode: 'canary',
      status: 'current', expiresAt: '2026-10-02T15:00:00.000Z', matchesCampaign: true },
    pause: { paused: true, source: 'operations-control' },
    actions: { canStop: true, campaignId: 'campaign-p8a', expectedRowVersion: 4,
      expectedTerminalRevision: 0 },
    ...overrides,
  };
}

function expectOwnerCommand(action, fields = {}) {
  return expect.objectContaining({ action, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, ...fields });
}

function renderInbox(props = {}) {
  return render(
    <MemoryRouter>
      <AcquisitionInbox initialView="needs-review" {...props} />
    </MemoryRouter>,
  );
}

function renderDashboard(path = '/admin/deal-hunter') {
  vi.stubGlobal('React', React);
  return render(
    <HelmetProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<DashboardPage />} path="/admin/:section" />
        </Routes>
      </MemoryRouter>
    </HelmetProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Fresh-first Acquisition Inbox', () => {
  test('Inbox earnings labels state supported and unverified metric, period, and currency', async () => {
    const unsupported = queueRow({ opportunityId: 'unknown-earnings', name: 'Unknown earnings' });
    const supported = queueRow({ opportunityId: 'supported-sde', name: 'Supported SDE',
      financials: { annualProfit: 425000, annualProfitEvidence: {
        metric: 'sde', period: 'annual', currency: 'USD' } } });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ view: 'inbox',
      areas: [{ id: 'action-preview', rows: [], total: 0, counts: {} },
        { id: 'new-important', rows: [unsupported, supported], total: 2, counts: {} }],
      rows: [unsupported, supported] }))));
    renderInbox({ initialView: 'inbox' });
    const region = await screen.findByRole('region', { name: 'New & Important' });
    expect(within(region).getByText(/Earnings metric unverified.*period unverified/)).toBeVisible();
    expect(within(region).getByText(/SDE.*annual/)).toBeVisible();
  });

  test('All active exposes exploration sorts and preserves sort when returning from detail', async () => {
    const row = queueRow({ opportunityId: 'sort-row', name: 'Sort row' });
    const requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const address = new URL(String(url), 'https://example.test');
      if (address.pathname.endsWith('/triage/sort-row')) return jsonResponse({ success: true, ...detailResponse(row) });
      requests.push(address);
      const area = address.searchParams.get('area');
      return jsonResponse(queueResponse({ view: 'inbox',
        areas: area === 'inbox' ? [{ id: 'action-preview', rows: [], total: 0, counts: {} },
          { id: 'new-important', rows: [], total: 0, counts: {} }]
          : [{ id: area, rows: [row], total: 1, counts: {} }], rows: [row] }));
    }));
    renderInbox({ initialView: 'inbox' });
    const nav = await screen.findByRole('navigation', { name: 'Fresh Inbox areas' });
    fireEvent.click(within(nav).getByRole('button', { name: 'All active' }));
    const sort = await screen.findByRole('combobox', { name: 'Explore opportunities' });
    fireEvent.change(sort, { target: { value: 'newest-discovery' } });
    await waitFor(() => expect(requests.at(-1).searchParams.get('sort')).toBe('newest-discovery'));
    const region = await screen.findByRole('region', { name: 'All active' });
    fireEvent.click(within(region).getByRole('button', { name: 'Open Sort row' }));
    expect(await screen.findByRole('dialog', { name: /Sort row/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    expect(sort).toHaveValue('newest-discovery');
  });
  test.each(['newest-discovery', 'highest-fit'])(
    '%s focus probe keeps the selected sort on first and continuation pages', async (selectedSort) => {
      const requests = [];
      const row = queueRow({ opportunityId: 'focus-row', name: 'Focus row' });
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        const address = new URL(String(url), 'https://example.test');
        requests.push(address);
        const area = address.searchParams.get('area');
        const sort = address.searchParams.get('sort');
        const cursor = address.searchParams.get('cursor');
        if (area === 'all-active' && sort !== selectedSort && requests.some((request) =>
          request.searchParams.get('sort') === selectedSort)) {
          return jsonResponse({ success: false }, { ok: false, status: 409 });
        }
        return jsonResponse(queueResponse({ view: 'inbox', areas: area === 'all-active'
          ? [{ id: area, rows: [row], total: 2, revision: 'same', counts: {},
            nextCursor: cursor ? null : 'sort-bound-cursor' }]
          : [{ id: 'action-preview', rows: [], total: 0, revision: 'action', counts: {} },
            { id: 'new-important', rows: [], total: 0, revision: 'discovery', counts: {} }] }));
      }));
      renderInbox({ initialView: 'inbox' });
      const nav = await screen.findByRole('navigation', { name: 'Fresh Inbox areas' });
      fireEvent.click(within(nav).getByRole('button', { name: 'All active' }));
      const sort = await screen.findByRole('combobox', { name: 'Explore opportunities' });
      fireEvent.change(sort, { target: { value: selectedSort } });
      await waitFor(() => expect(requests.at(-1).searchParams.get('sort')).toBe(selectedSort));
      const region = await screen.findByRole('region', { name: 'All active' });
      let beforeFocus = requests.length;
      fireEvent.focus(window);
      await waitFor(() => expect(requests.length).toBeGreaterThan(beforeFocus));
      expect(requests.at(-1).searchParams.get('sort')).toBe(selectedSort);
      expect(screen.queryByText(/New Inbox results are available/)).not.toBeInTheDocument();
      fireEvent.click(within(region).getByRole('button', { name: 'Next page' }));
      await waitFor(() => expect(requests.at(-1).searchParams.get('cursor')).toBe('sort-bound-cursor'));
      beforeFocus = requests.length;
      fireEvent.focus(window);
      await waitFor(() => expect(requests.length).toBeGreaterThan(beforeFocus));
      expect(requests.at(-1).searchParams.get('sort')).toBe(selectedSort);
      expect(requests.at(-1).searchParams.get('cursor')).toBe('sort-bound-cursor');
      expect(screen.queryByText(/New Inbox results are available/)).not.toBeInTheDocument();
    },
  );
  test('due overflow and one dual-qualified canonical record stay visible in both contexts', async () => {
    const dual = queueRow({ opportunityId: 'dual', name: 'Fresh due opportunity',
      operatorPriority: 'urgent', freshness: { discoveryState: 'known_prospective',
        firstAcceptedAt: '2026-09-23T12:00:00.000Z', discoveryRevision: 1,
        materialRevision: 0, newToUs: true, dueAction: true, ownerPriority: true,
        crmLinked: false } });
    const dueRows = [dual, ...Array.from({ length: 4 }, (_, index) => queueRow({
      opportunityId: `due-${index}`, name: `Due opportunity ${index}`,
      freshness: { discoveryState: 'untracked_legacy', discoveryRevision: 0,
        materialRevision: 0, dueAction: true, crmLinked: true } }))];
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const area = new URL(String(url), 'https://example.test').searchParams.get('area');
      const areas = area === 'due-actions'
        ? [{ id: 'due-actions', rows: dueRows, total: 5, counts: {}, nextCursor: null }]
        : [{ id: 'action-preview', rows: dueRows.slice(0, 3), total: 3,
          counts: { due: 5, overdue: 5, ownerPriority: 1, urgent: 1 } },
        { id: 'new-important', rows: [dual], total: 1, counts: {} }];
      return jsonResponse(queueResponse({ view: 'inbox', areas,
        rows: [...new Map(areas.flatMap((item) => item.rows).map((row) => [row.opportunityId, row])).values()] }));
    }));
    renderInbox({ initialView: 'inbox' });
    const action = await screen.findByRole('region', { name: 'Needs Your Action' });
    const discovery = screen.getByRole('region', { name: 'New & Important' });
    expect(within(action).getByText('Fresh due opportunity')).toBeVisible();
    expect(within(action).getByRole('button', { name: 'Opportunity details for Fresh due opportunity' })).toBeVisible();
    expect(within(action).getByRole('link', { name: 'Open original listing for Fresh due opportunity' }))
      .toHaveAttribute('href', 'https://broker.example/evergreen');
    expect(within(discovery).getByRole('button', { name: 'Open Fresh due opportunity' })).toBeVisible();
    expect(within(discovery).getByText(/1 opportunity/)).toBeVisible();
    expect(within(action).getByRole('button', { name: 'View all due (5)' })).toBeVisible();
    fireEvent.click(within(action).getByRole('button', { name: 'View all due (5)' }));
    const allDue = await screen.findByRole('region', { name: 'Due actions' });
    expect(within(allDue).getAllByRole('listitem')).toHaveLength(5);
  });

  test('default separates compact owner work from fresh unlinked discovery and retains full priority access', async () => {
    const fresh = queueRow({ opportunityId: 'fresh-unlinked', name: 'Fresh worthwhile unlinked',
      freshness: { discoveryState: 'known_prospective', firstAcceptedAt: '2026-09-23T12:00:00.000Z',
        discoveryRevision: 1, materialRevision: 0, newToUs: true, ageUnknown: true,
        crmLinked: false } });
    const priorities = Array.from({ length: 15 }, (_, index) => queueRow({
      opportunityId: `old-${index}`, name: `Old priority ${index}`, operatorPriority: 'high',
      freshness: { discoveryState: 'untracked_legacy', discoveryRevision: 0,
        materialRevision: 0, crmLinked: true } }));
    const fetchMock = vi.fn(async (url) => {
      const request = new URL(String(url), 'https://example.test');
      if (request.pathname.endsWith('/triage/fresh-unlinked')) return jsonResponse({ success: true, ...detailResponse(fresh) });
      const area = request.searchParams.get('area');
      const cursor = request.searchParams.get('cursor');
      const areas = area === 'owner-priorities' ? [{ id: area, rows: cursor ? priorities.slice(10) : priorities.slice(0, 10),
        total: 15, nextCursor: cursor ? null : 'synthetic-cursor', counts: {}, revision: 'r' }]
        : [{ id: 'action-preview', rows: priorities.slice(0, 3), total: 3,
          counts: { due: 0, overdue: 0, ownerPriority: 15, urgent: 0 }, revision: 'a' },
        { id: 'new-important', rows: [fresh], total: 1, counts: {}, revision: 'n' }];
      return jsonResponse(queueResponse({ view: 'inbox', areas,
        rows: [...new Map(areas.flatMap((item) => item.rows).map((row) => [row.opportunityId, row])).values()] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderInbox({ initialView: 'inbox' });
    const action = await screen.findByRole('region', { name: 'Needs Your Action' });
    const discovery = screen.getByRole('region', { name: 'New & Important' });
    expect(within(action).getAllByRole('listitem')).toHaveLength(3);
    expect(within(discovery).getByRole('button', { name: 'Open Fresh worthwhile unlinked' })).toBeVisible();
    expect(within(discovery).getByText(/CRM handoff prerequisite/)).toBeVisible();
    expect(within(action).getByRole('button', { name: 'View all priorities (15)' })).toBeVisible();
    fireEvent.click(within(action).getByRole('button', { name: 'View all priorities (15)' }));
    const all = await screen.findByRole('region', { name: 'Owner priorities' });
    expect(within(all).getAllByRole('listitem')).toHaveLength(10);
    fireEvent.click(within(all).getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Owner priorities' })).getAllByRole('listitem')).toHaveLength(5));
    fireEvent.click(within(screen.getByRole('region', { name: 'Owner priorities' })).getByRole('button', { name: 'Back to Inbox' }));
    const again = await screen.findByRole('region', { name: 'New & Important' });
    fireEvent.click(within(again).getByRole('button', { name: 'Open Fresh worthwhile unlinked' }));
    expect(await screen.findByRole('dialog', { name: /Fresh worthwhile unlinked/ })).toBeVisible();
    expect(screen.getByText(/this opportunity is not linked to a CRM record/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    expect(within(screen.getByRole('region', { name: 'New & Important' })).getByRole('button', { name: 'Open Fresh worthwhile unlinked' })).toHaveFocus();
  });

  test('Updated, Research, and All active remain reachable with retained material and acceptance evidence', async () => {
    const changed = queueRow({ opportunityId: 'changed', name: 'Changed opportunity',
      observationFreshness: '2026-09-20T12:00:00.000Z',
      freshness: { discoveryState: 'known_prospective', updatedSinceReview: true,
        materialField: 'asking_price', materialBeforeValue: 100, materialAfterValue: 120,
        materialCurrency: 'USD', latestAcceptedObservationAt: '2026-09-23T12:00:00.000Z' } });
    const detail = detailResponse({ ...changed, freshness: { ...changed.freshness,
      materialRevision: 1, reviewedMaterialRevision: 0,
      materialChange: { field: 'asking_price', beforeValue: 100, afterValue: 120,
        currency: 'USD', source: 'Synthetic Sheet' } } });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const address = new URL(String(url), 'https://example.test');
      if (address.pathname.endsWith('/triage/changed')) return jsonResponse({ success: true, ...detail });
      const area = address.searchParams.get('area');
      const areas = area === 'inbox' ? [
        { id: 'action-preview', rows: [], total: 0, counts: { due: 0, overdue: 0,
          ownerPriority: 0, urgent: 0 }, revision: 'a' },
        { id: 'new-important', rows: [], total: 0, counts: {}, revision: 'n' },
      ] : [{ id: area, rows: [changed], total: 1, counts: {}, revision: area }];
      return jsonResponse(queueResponse({ view: 'inbox', areas, rows: [changed] }));
    }));
    renderInbox({ initialView: 'inbox' });
    const nav = await screen.findByRole('navigation', { name: 'Fresh Inbox areas' });
    for (const [button, region] of [['Updated since review', 'Updated since review'],
      ['Research', 'Research'], ['All active', 'All active']]) {
      fireEvent.click(within(nav).getByRole('button', { name: button }));
      expect(await screen.findByRole('region', { name: region })).toBeVisible();
    }
    fireEvent.click(within(nav).getByRole('button', { name: 'Updated since review' }));
    const updated = await screen.findByRole('region', { name: 'Updated since review' });
    expect(within(updated).getByText(/Asking Price changed since review: 100 → 120 USD/)).toBeVisible();
    expect(within(updated).getByText(/Latest accepted by UG/)).toBeVisible();
    fireEvent.click(within(updated).getByRole('button', { name: 'Open Changed opportunity' }));
    const drawer = await screen.findByRole('dialog', { name: /Changed opportunity/ });
    expect(within(drawer).getByText(/Asking Price changed from 100 to 120 USD/)).toBeVisible();
    expect(within(drawer).getByText(/Latest accepted by UG/)).toBeVisible();
  });

  test('count-only action overflow announces new results on return', async () => {
    let focusRead = false;
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ view: 'inbox',
      areas: [{ id: 'action-preview', rows: [], total: 0, revision: 'same',
        counts: { due: focusRead ? 5 : 4, overdue: 0, ownerPriority: 0, urgent: 0 } },
      { id: 'new-important', rows: [], total: 0, revision: 'same-discovery', counts: {} }] }))));
    renderInbox({ initialView: 'inbox' });
    await screen.findByRole('region', { name: 'Needs Your Action' });
    focusRead = true;
    fireEvent.focus(window);
    expect(await screen.findByText(/New Inbox results are available/)).toBeVisible();
  });

  test.each([false, true])('stale Pass review reloads current revisions and retains the draft (detail retry: %s)', async (detailFailsOnce) => {
    let queueGets = 0;
    let detailGets = 0;
    const writes = [];
    const revisedRow = (revision) => queueRow({ freshness: {
      discoveryState: 'known_prospective', discoveryRevision: revision,
      materialRevision: revision - 1, reviewedDiscoveryRevision: 0,
      reviewedMaterialRevision: 0, newToUs: true, crmLinked: true,
    } });
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/action')) {
        writes.push(JSON.parse(options.body));
        return writes.length === 1
          ? jsonResponse({ success: false, code: 'stale_freshness_review', error: 'Stale review' }, { ok: false, status: 409 })
          : jsonResponse({ success: true, action: 'pass', opportunity: { ...revisedRow(2), dismissed: true } });
      }
      if (url.endsWith('/triage/opp-1')) {
        detailGets += 1;
        if (detailFailsOnce && detailGets === 2) return jsonResponse({ error: 'Detail temporarily unavailable' }, { ok: false, status: 503 });
        return jsonResponse({ success: true, ...detailResponse(revisedRow(detailGets === 1 ? 1 : 2)) });
      }
      queueGets += 1;
      return jsonResponse(queueResponse({ view: 'inbox', rows: [revisedRow(queueGets === 1 ? 1 : 2)],
        areas: [{ id: 'action-preview', rows: [revisedRow(queueGets === 1 ? 1 : 2)], total: 1,
          counts: { due: 0, overdue: 0, ownerPriority: 1, urgent: 0 }, revision: `action-${queueGets}` },
        { id: 'new-important', rows: [revisedRow(queueGets === 1 ? 1 : 2)], total: 1,
          counts: {}, revision: `new-${queueGets}` }] }));
    }));
    renderInbox({ initialView: 'inbox' });
    const discovery = await screen.findByRole('region', { name: 'New & Important' });
    fireEvent.click(within(discovery).getByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const form = within(drawer).getByRole('form', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(form).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    fireEvent.change(within(form).getByLabelText('Pass note (optional)'), { target: { value: 'Keep this note.' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm Pass' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual(expectOwnerCommand('pass', { reason: 'valuation', note: 'Keep this note.',
      expectedDiscoveryRevision: 1, expectedMaterialRevision: 0 }));
    await waitFor(() => expect(queueGets).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(detailGets).toBeGreaterThanOrEqual(2));
    expect(within(form).getByLabelText('Pass reason')).toHaveValue('valuation');
    expect(within(form).getByLabelText('Pass note (optional)')).toHaveValue('Keep this note.');
    if (detailFailsOnce) {
      expect(await within(drawer).findByText('Detail temporarily unavailable')).toBeVisible();
      expect(within(form).getByRole('button', { name: 'Confirm Pass' })).toBeDisabled();
      expect(within(drawer).getByRole('button', { name: 'Watch Evergreen Fire Protection' })).toBeDisabled();
      expect(within(drawer).getByRole('button', { name: 'Close opportunity detail' })).toBeEnabled();
      expect(within(form).getByRole('button', { name: 'Cancel' })).toBeEnabled();
      expect(within(drawer).getByText(/Current evidence could not be fully reloaded/)).toBeVisible();
      fireEvent.click(within(drawer).getByRole('button', { name: 'Retry opportunity detail' }));
      await waitFor(() => expect(detailGets).toBe(3));
    } else {
      expect(await within(drawer).findByText(/Current evidence and revisions have been reloaded/)).toBeVisible();
    }
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Confirm Pass' })).toBeEnabled());
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm Pass' }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toEqual(expectOwnerCommand('pass', { reason: 'valuation', note: 'Keep this note.',
      expectedDiscoveryRevision: 2, expectedMaterialRevision: 1 }));
  });

  test('queue Pass retains its shown revision pair after a stale reload removes its row', async () => {
    let queueGets = 0;
    const writes = [];
    const row = queueRow({ freshness: { discoveryState: 'known_prospective',
      discoveryRevision: 3, materialRevision: 2, newToUs: true, crmLinked: true } });
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      if (String(input).endsWith('/action')) {
        writes.push(JSON.parse(options.body));
        return jsonResponse({ success: false, code: 'stale_freshness_review', error: 'Stale review' }, { ok: false, status: 409 });
      }
      queueGets += 1;
      const rows = queueGets === 1 ? [row] : [];
      return jsonResponse(queueResponse({ view: 'inbox', rows,
        areas: [{ id: 'action-preview', rows, total: rows.length,
          counts: { due: 0, overdue: 0, ownerPriority: rows.length, urgent: 0 }, revision: `a-${queueGets}` },
        { id: 'new-important', rows, total: rows.length, counts: {}, revision: `n-${queueGets}` }] }));
    }));
    renderInbox({ initialView: 'inbox' });
    const discovery = await screen.findByRole('region', { name: 'New & Important' });
    fireEvent.click(within(discovery).getByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const passDialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(passDialog).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    fireEvent.click(within(passDialog).getByRole('button', { name: 'Confirm Pass' }));
    await waitFor(() => expect(queueGets).toBe(2));
    expect(within(passDialog).getByLabelText('Pass reason')).toHaveValue('valuation');
    fireEvent.click(within(passDialog).getByRole('button', { name: 'Confirm Pass' }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes.map((write) => [write.expectedDiscoveryRevision, write.expectedMaterialRevision]))
      .toEqual([[3, 2], [3, 2]]);
  });
});

describe('Acquisition Inbox dashboard entry', () => {
  test('opens Inbox by default and keeps legacy operations separately reachable', async () => {
    const fetchMock = vi.fn(async (input, options = {}) => {
      const url = String(input);
      const method = String(options.method || 'GET').toUpperCase();
      if (url === '/api/admin/session') {
        return jsonResponse({
          authenticated: true,
          username: 'admin@example.com',
          role: 'admin',
          authMode: 'hybrid',
          magicLinkEnabled: true,
          passwordEnabled: true,
          viewerAccessEnabled: true,
        });
      }
      if (url.startsWith('/api/admin/deal-hunter/triage?')) return jsonResponse(queueResponse());
      if (method === 'GET' && url === '/api/admin/onboarding') {
        return jsonResponse({ success: true, progress: [] });
      }
      return jsonResponse({ success: false, error: `Unexpected request: ${url}` }, { ok: false, status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderDashboard();

    expect(await screen.findByRole('heading', { name: 'Acquisition Inbox' })).toBeVisible();
    expect(within(screen.getByRole('navigation', { name: 'Deal Hunter views' })).getByRole('link', { name: 'Operations' }))
      .toHaveAttribute('href', '/admin/deal-hunter?view=operations');
    expect(within(screen.getByRole('navigation', { name: 'Deal Hunter views' })).getAllByRole('link').map((link) => link.textContent))
      .toEqual(['Inbox', 'Pursued deals', 'Operations']);
    expect(await screen.findByText('4')).toBeVisible();
    expect(screen.getAllByText('Needs Review').length).toBeGreaterThan(0);

    await waitFor(() => {
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain('/api/admin/onboarding');
    });
    const requestedUrls = fetchMock.mock.calls.map(([url]) => String(url));
    const requestSignatures = fetchMock.mock.calls.map(([url, options = {}]) => (
      `${String(options.method || 'GET').toUpperCase()} ${String(url)}`
    ));
    expect(requestedUrls).toHaveLength(3);
    expect(requestedUrls).toEqual(expect.arrayContaining([
      '/api/admin/session',
      expect.stringMatching(/^\/api\/admin\/deal-hunter\/triage\?/),
      '/api/admin/onboarding',
    ]));
    expect(requestSignatures).toEqual(expect.arrayContaining([
      'GET /api/admin/session',
      expect.stringMatching(/^GET \/api\/admin\/deal-hunter\/triage\?/),
      'GET /api/admin/onboarding',
    ]));
    expect(requestSignatures.some((signature) => /^(POST|PUT|PATCH|DELETE) /.test(signature))).toBe(false);
    expect(requestedUrls.some((url) => /\/review|\/backfill-review|\/send|\/cim-|\/deal-os-import/.test(url))).toBe(false);
  });

  test('?view=pursued opens the Pursued deals tab, and Operations links to it', async () => {
    const fetchMock = vi.fn(async (input) => {
      const url = String(input);
      if (url === '/api/admin/session') {
        return jsonResponse({ authenticated: true, username: 'admin@example.com', role: 'admin', authMode: 'hybrid',
          magicLinkEnabled: true, passwordEnabled: true, viewerAccessEnabled: true });
      }
      if (url.startsWith('/api/admin/deal-hunter/pursuing')) {
        return jsonResponse({ success: true, asOf: '2026-11-04T12:00:00.000Z',
          counts: { needsAction: 0, byStage: { 'cim-requested': 0 } }, rows: [], truncated: false });
      }
      if (url === '/api/admin/onboarding') return jsonResponse({ success: true, progress: [] });
      return jsonResponse({ success: false, error: `Unexpected request: ${url}` }, { ok: false, status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderDashboard('/admin/deal-hunter?view=pursued');

    expect(await screen.findByRole('heading', { name: 'Pursued deals' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Acquisition Inbox' })).not.toBeInTheDocument();
    expect(await screen.findByText('No pursued deals yet. Deals you Pursue — or that are pursued automatically at 90+ — show up here.')).toBeVisible();
  });
});

describe('Acquisition Inbox queue', () => {
  test('Acquisition Inbox keeps filters before the morning briefing', async () => {
    const first = queueRow({ opportunityId: 'server-first', name: 'Server-ranked first', fitScore: 61, operatorPriority: 'urgent' });
    const second = queueRow({ opportunityId: 'server-second', name: 'Server-ranked second', fitScore: 99 });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({
      rows: [first, second], total: 2,
      dailyDigest: digestProjection({
        summary: { needsReview: 7, highPriority: 3, watchlist: 2, lowConfidence: 1, currentOpportunities: 12 },
        topOpportunities: [first, second].map(({ opportunityId, name, state, fitScore, scoreStatus, confidence, operatorPriority, reviewed, changedSinceReview, topStrength, topConcern, workflow, observationFreshness }) => ({ opportunityId, name, state, fitScore, scoreStatus, confidence, operatorPriority, reviewed, changedSinceReview, topStrength, topConcern, workflow, observationFreshness })),
      }),
    }))));

    const { container } = renderInbox();
    const briefing = await screen.findByRole('region', { name: 'Morning briefing' });
    const filter = screen.getByRole('searchbox', { name: 'Search opportunities' });

    expect(filter.compareDocumentPosition(briefing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(briefing).getByRole('heading', { name: 'Morning briefing' })).toBeVisible();
    for (const [label, value] of [['Needs Review', '7'], ['High Priority', '3'], ['Watchlist', '2'], ['Low Confidence', '1'], ['Current Opportunities', '12']]) {
      expect(within(briefing).getByText(label)).toBeVisible();
      expect(within(briefing).getByText(value)).toBeVisible();
    }
    const topItems = within(briefing).getAllByRole('listitem').map((item) => item.textContent);
    expect(topItems[0]).toContain('Server-ranked first');
    expect(topItems[1]).toContain('Server-ranked second');
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth || container.scrollWidth);
  });

  test('morning briefing surfaces an evidence-aware actionable current-score shortlist', async () => {
    const lead = queueRow({
      missingEvidenceCount: 3,
      contradictionCount: 2,
      freshness: { discoveryRevision: 4, materialRevision: 7 },
    });
    const briefingLead = { ...lead };
    delete briefingLead.listingUrl;
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/action')) {
        writes.push(JSON.parse(options.body));
        return jsonResponse({ success: true, action: 'watch' });
      }
      if (url.endsWith('/triage/opp-1')) return jsonResponse({ success: true, ...detailResponse(lead) });
      return jsonResponse(queueResponse({
        rows: [lead], total: 1,
        dailyDigest: digestProjection({ topOpportunities: [briefingLead] }),
      }));
    }));

    renderInbox();
    const briefing = await screen.findByRole('region', { name: 'Morning briefing' });
    expect(within(briefing).getByRole('heading', { name: 'Current priority shortlist' })).toBeVisible();
    expect(within(briefing).getByText('Priority #1')).toBeVisible();
    expect(within(briefing).getByText((_, element) => element?.tagName === 'P'
      && element.textContent.includes('Why it fits: Recurring inspections'))).toBeVisible();
    expect(within(briefing).getByText((_, element) => element?.tagName === 'P'
      && element.textContent.includes('Check before pursuit: Customer concentration'))).toBeVisible();
    expect(within(briefing).getByText('3 missing evidence items')).toBeVisible();
    expect(within(briefing).getByText('2 source conflicts')).toBeVisible();
    expect(within(briefing).getByRole('button', { name: 'Open shortlist lead Evergreen Fire Protection' })).toBeEnabled();
    expect(within(briefing).getByRole('button', { name: 'Opportunity details for Evergreen Fire Protection' })).toBeEnabled();
    expect(within(briefing).queryByRole('link', { name: 'Open original listing for Evergreen Fire Protection' }))
      .not.toBeInTheDocument();
    for (const action of ['Request SIM', 'Watch', 'Pass']) {
      expect(within(briefing).getByRole('button', { name: `${action} shortlist lead Evergreen Fire Protection` })).toBeEnabled();
    }

    fireEvent.click(within(briefing).getByRole('button', { name: 'Opportunity details for Evergreen Fire Protection' }));
    expect(await screen.findByRole('dialog', { name: /Evergreen Fire Protection/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    fireEvent.click(within(briefing).getByRole('button', { name: 'Pass shortlist lead Evergreen Fire Protection' }));
    expect(await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' })).toBeVisible();
    expect(writes).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    fireEvent.click(within(briefing).getByRole('button', { name: 'Watch shortlist lead Evergreen Fire Protection' }));
    const currentDetail = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    expect(writes).toHaveLength(0);
    fireEvent.click(within(currentDetail).getByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    await waitFor(() => expect(writes).toEqual([expectOwnerCommand('watch', {
      expectedDiscoveryRevision: 4,
      expectedMaterialRevision: 7,
    })]));
  });

  test('shortlist Pass requires visible current detail before submitting its revisions', async () => {
    let queueReads = 0;
    const writes = [];
    const shortlistLead = () => {
      const row = queueRow();
      delete row.freshness;
      return row;
    };
    const visibleQueueRow = (discoveryRevision, materialRevision) => queueRow({
      freshness: { discoveryRevision, materialRevision },
    });
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/action')) {
        writes.push(JSON.parse(options.body));
        return jsonResponse({ success: true, action: 'pass' });
      }
      if (url.endsWith('/triage/opp-1')) {
        return jsonResponse({ success: true, ...detailResponse(queueRow({
          freshness: { discoveryRevision: 4, materialRevision: 7 },
        })) });
      }
      queueReads += 1;
      const lead = shortlistLead();
      const queueItem = queueReads === 1 ? visibleQueueRow(1, 0) : visibleQueueRow(2, 1);
      return jsonResponse(queueResponse({
        rows: [queueItem], total: 1,
        dailyDigest: digestProjection({ topOpportunities: [lead] }),
      }));
    }));

    renderInbox();
    const briefing = await screen.findByRole('region', { name: 'Morning briefing' });
    fireEvent.click(within(briefing).getByRole('button', { name: 'Pass shortlist lead Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    expect(writes).toHaveLength(0);
    fireEvent.click(within(drawer).getByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const form = within(drawer).getByRole('form', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(form).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm Pass' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual(expectOwnerCommand('pass', {
      reason: 'valuation', note: '', expectedDiscoveryRevision: 4, expectedMaterialRevision: 7,
    }));
  });

  test('Acquisition Inbox renders one bounded optional Deal OS warning and usable primary summary', async () => {
    const row = queueRow();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({
      rows: [row], total: 1,
      dailyDigest: digestProjection({
        status: 'optional-warning',
        sourceAuthority: {
          requiredHealthy: true,
          blockingIssues: [],
          optionalWarnings: [{ sourceId: 'deal-os-export', sourceName: 'SMB Deal OS export', classification: 'optional-source-unavailable', title: 'Optional Deal OS context is unavailable', message: 'Optional Deal OS context is currently unavailable.', checkedAt: '2026-09-05T15:00:00.000Z' }],
        },
        topOpportunities: [row],
      }),
    }))));

    renderInbox();
    const briefing = await screen.findByRole('region', { name: 'Morning briefing' });
    expect(within(briefing).getAllByRole('status')).toHaveLength(1);
    expect(within(briefing).getByText(/Optional Deal OS context is unavailable/)).toBeVisible();
    expect(within(briefing).getByText('4')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeEnabled();
  });

  test('Acquisition Inbox renders prominent required-source action and hides trusted recommendations', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({
      rows: [queueRow()], total: 1,
      dailyDigest: digestProjection({
        status: 'action-required', notificationType: 'required-source-alert', summary: null, topOpportunities: [], actionsAllowed: false,
        sourceAuthority: { requiredHealthy: false, optionalWarnings: [], blockingIssues: [{ sourceId: 'sheet-0', sourceName: 'SMB Deal Hunter Google Sheet', classification: 'unavailable', title: 'Required source is unavailable', message: 'Required source data is currently unavailable.', checkedAt: '2026-09-05T15:00:00.000Z' }] },
      }),
    }))));

    renderInbox();
    const briefing = await screen.findByRole('region', { name: 'Morning briefing' });
    expect(within(briefing).getByText('ACTION REQUIRED')).toBeVisible();
    expect(within(briefing).getByText(/Required source data is currently unavailable/)).toBeVisible();
    expect(within(briefing).queryByText('Current Opportunities')).not.toBeInTheDocument();
    expect(within(briefing).queryByText('Evergreen Fire Protection')).not.toBeInTheDocument();
  });

  test('required-source state labels persisted rows last-known and disables decision controls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({
      rows: [queueRow()], total: 1,
      dailyDigest: digestProjection({ status: 'action-required', notificationType: 'required-source-alert', summary: null, topOpportunities: [], actionsAllowed: false, sourceAuthority: { requiredHealthy: false, optionalWarnings: [], blockingIssues: [{ sourceId: 'sheet-0', sourceName: 'Required Google Sheet', classification: 'unavailable', title: 'Required source is unavailable', message: 'Required source data is currently unavailable.', checkedAt: '' }] } }),
    }))));

    renderInbox();
    expect(await screen.findByText(/last known/i)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' })).toBeDisabled();
  });

  test('viewer sees briefing but no mutation or send control', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }))));
    renderInbox({ readOnly: true });

    expect(await screen.findByRole('region', { name: 'Morning briefing' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Request SIM|Pursue|Watch|Pass|Run Daily Digest|Send Daily Digest|Retry Daily Digest/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Read-only access/)).toBeVisible();
  });

  test('briefing error fails closed and links to Operations', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: false, error: 'Unable to load Acquisition Inbox.' }, { ok: false, status: 503 })));
    renderInbox();

    const briefing = await screen.findByRole('region', { name: 'Morning briefing' });
    expect(within(briefing).getByText('ACTION REQUIRED')).toBeVisible();
    expect(within(briefing).getByText(/briefing is unavailable/i)).toBeVisible();
    expect(within(briefing).getByRole('link', { name: 'Open Operations' })).toHaveAttribute('href', '/admin/deal-hunter?view=operations');
  });

  test('briefing announces asynchronous source status accessibly without stealing focus', async () => {
    const response = deferred();
    vi.stubGlobal('fetch', vi.fn(async () => response.promise));
    renderInbox();
    const search = screen.getByRole('searchbox', { name: 'Search opportunities' });
    search.focus();
    response.resolve(jsonResponse(queueResponse({
      dailyDigest: digestProjection({
        status: 'optional-warning',
        sourceAuthority: { requiredHealthy: true, blockingIssues: [], optionalWarnings: [{ sourceId: 'deal-os-export', sourceName: 'SMB Deal OS export', classification: 'optional-source-unavailable', title: 'Optional Deal OS context is unavailable', message: 'Optional Deal OS context is currently unavailable.', checkedAt: '' }] },
      }),
    })));

    expect(await screen.findByRole('status', { name: /Optional source status/i })).toBeVisible();
    expect(search).toHaveFocus();
  });

  test('renders the acquisition summary and scan-ready opportunity fields', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ rows: [
      queueRow(),
      queueRow({
        opportunityId: 'opp-2', dealKey: 'deal-2', name: 'Passed Plumbing', reviewed: true,
        fitScore: 63, confidence: 'medium', operatorPriority: 'normal', scoreStatus: 'watchlist', dismissed: true,
        dismissedReason: 'valuation', dismissedNote: 'Price exceeds the approved range.',
        dismissedAt: '2026-08-28T18:00:00.000Z', observationFreshness: '2026-08-28T17:00:00.000Z',
        geography: { city: 'Pasadena', state: 'CA', label: 'Pasadena, CA' }, industry: 'Plumbing services',
        financials: { annualProfit: 200000, annualRevenue: 1000000, askingPrice: 900000, profitMultiple: 4.5 },
        topStrength: 'Stable service demand.', topConcern: 'Margins need review.',
      }),
    ], total: 2 }))));

    renderInbox();

    expect(await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ })).toBeVisible();
    expect(screen.getByRole('tab', { name: /Needs Review/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/Sacramento, CA/)).toBeVisible();
    expect(screen.getByText(/Fire protection services/)).toBeVisible();
    expect(screen.getByText(/425,000 currency unverified/)).toBeVisible();
    expect(screen.getByText('$2,200,000')).toBeVisible();
    expect(screen.getByText('$1,800,000')).toBeVisible();
    expect(screen.getByText('4.24×')).toBeVisible();
    expect(screen.getByText('86')).toBeVisible();
    expect(screen.getByText(/high confidence/i)).toBeVisible();
    expect(screen.getByText(/Recurring inspections/)).toBeVisible();
    expect(screen.getByText(/Customer concentration/)).toBeVisible();
    expect(screen.getAllByText(/CRM: Active/)).toHaveLength(2);
    expect(screen.getAllByText(/CIM: Not Requested/i)).toHaveLength(2);
    expect(screen.getByText('Review: Needs Review')).toBeVisible();
    expect(screen.getAllByText('Operator: Normal')).toHaveLength(2);
    expect(screen.getByText('Machine: High Fit')).toBeVisible();
    expect(screen.getByText('Machine: Watchlist')).toBeVisible();
    expect(screen.getByText('Observed Aug 29, 2026')).toBeVisible();
    expect(screen.getByText('Review: Reviewed')).toBeVisible();
    expect(screen.getByText('Passed: Valuation')).toBeVisible();
    expect(screen.getByText('Decision note: Price exceeds the approved range.')).toBeVisible();
    expect(screen.getByText('Passed Aug 28, 2026')).toBeVisible();
    const passedRow = screen.getByRole('button', { name: 'Open Passed Plumbing' }).closest('li');
    expect(within(passedRow).queryByRole('button', { name: 'Request SIM Passed Plumbing' })).not.toBeInTheDocument();
    expect(within(passedRow).queryByRole('button', { name: 'Watch Passed Plumbing' })).not.toBeInTheDocument();
    expect(within(passedRow).queryByRole('button', { name: 'Pass Passed Plumbing' })).not.toBeInTheDocument();
  });

  test('describes only supported search fields and labels scored-at as newest score', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse())));
    renderInbox();
    await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search opportunities' })).toBeVisible());
    expect(screen.getByRole('searchbox', { name: 'Search opportunities' })).toHaveAttribute('placeholder', 'Business or deal key');
    expect(screen.getByRole('option', { name: 'Newest score' })).toHaveValue('scored-at');
    expect(screen.queryByRole('option', { name: 'Newest observation' })).not.toBeInTheDocument();
  });

  test('describes the durable decision fields searched by the Passed archive', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse())));
    renderInbox();
    fireEvent.click(await screen.findByRole('tab', { name: 'Passed' }));
    expect(screen.getByRole('searchbox', { name: 'Search opportunities' }))
      .toHaveAttribute('placeholder', 'Business, deal key, reason, or note');
  });

  test('keeps the current queue loading while a stale request resolves and finalizes', async () => {
    const first = deferred();
    const second = deferred();
    let queueReads = 0;
    vi.stubGlobal('fetch', vi.fn((input) => {
      if (!String(input).startsWith('/api/admin/deal-hunter/triage?')) throw new Error(`Unexpected request: ${input}`);
      queueReads += 1;
      return queueReads === 1 ? first.promise : second.promise;
    }));

    renderInbox();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search opportunities' }), { target: { value: 'current' } });
    await waitFor(() => expect(queueReads).toBe(2));

    await act(async () => first.resolve(jsonResponse(queueResponse({
      rows: [queueRow({ opportunityId: 'opp-stale', name: 'Stale Controls Co' })],
      total: 1,
      summary: { ...queueResponse().summary, needsReview: 99 },
      dailyDigest: digestProjection({ summary: { ...digestProjection().summary, needsReview: 99 } }),
    }))));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open Stale Controls Co' })).not.toBeInTheDocument());
    expect(screen.getByText('Loading current opportunities…')).toBeVisible();

    await act(async () => second.resolve(jsonResponse(queueResponse({
      rows: [queueRow({ opportunityId: 'opp-current', name: 'Current Controls Co' })],
      total: 1,
      summary: { ...queueResponse().summary, needsReview: 7 },
      dailyDigest: digestProjection({ summary: { ...digestProjection().summary, needsReview: 7 } }),
    }))));
    expect(await screen.findByRole('button', { name: 'Open Current Controls Co' })).toBeVisible();
    expect(screen.getByText('7')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open Current Controls Co' })).toBeVisible();
    expect(screen.queryByText('99')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading current opportunities…')).not.toBeInTheDocument();
  });

  test('refreshes a completed action with the latest visible search and filter controls', async () => {
    const action = deferred();
    const visibleQuery = deferred();
    const queueUrls = [];
    let actionResolved = false;
    vi.stubGlobal('fetch', vi.fn((input) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/action')) return action.promise;
      if (!url.startsWith('/api/admin/deal-hunter/triage?')) throw new Error(`Unexpected request: ${url}`);
      queueUrls.push(url);
      if (queueUrls.length === 1) return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
      if (!actionResolved) return visibleQuery.promise;
      const params = new URL(url, 'https://admin.example').searchParams;
      const matchesVisibleControls = params.get('search') === 'fire' && params.get('confidence') === 'low';
      return Promise.resolve(jsonResponse(queueResponse({
        rows: [queueRow({
          opportunityId: matchesVisibleControls ? 'opp-latest' : 'opp-stale',
          name: matchesVisibleControls ? 'Latest Visible Query' : 'Stale Old Query',
        })],
        total: 1,
      })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search opportunities' }), { target: { value: 'fire' } });
    fireEvent.change(screen.getByLabelText('Confidence'), { target: { value: 'low' } });
    await waitFor(() => expect(queueUrls.some((url) => url.includes('search=fire') && url.includes('confidence=low'))).toBe(true));

    actionResolved = true;
    await act(async () => action.resolve(jsonResponse({ success: true, action: 'watch' })));

    expect(await screen.findByRole('button', { name: 'Open Latest Visible Query' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Open Stale Old Query' })).not.toBeInTheDocument();
    const refreshParams = new URL(queueUrls.at(-1), 'https://admin.example').searchParams;
    expect(refreshParams.get('search')).toBe('fire');
    expect(refreshParams.get('confidence')).toBe('low');
  });

  test('sends search, filters, sorting, and pagination to the paginated queue boundary', async () => {
    const requested = [];
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      requested.push(String(input));
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 51, totalPages: 3 }));
    }));

    renderInbox();
    await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ });

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search opportunities' }), { target: { value: 'fire' } });
    fireEvent.change(screen.getByLabelText('Confidence'), { target: { value: 'high' } });
    fireEvent.change(screen.getByLabelText('Operator priority'), { target: { value: 'watch' } });
    fireEvent.change(screen.getByLabelText('Sort opportunities'), { target: { value: 'fit-score' } });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));

    await waitFor(() => {
      expect(requested.some((url) => url.includes('search=fire'))).toBe(true);
      expect(requested.some((url) => url.includes('confidence=high'))).toBe(true);
      expect(requested.some((url) => url.includes('priority=watch'))).toBe(true);
      expect(requested.some((url) => url.includes('sort=fit-score'))).toBe(true);
      expect(requested.some((url) => url.includes('page=2'))).toBe(true);
    });
    expect(requested[0]).toContain('view=needs-review');
    expect(requested[0]).toContain('sort=acquisition-priority');
  });

  test('records Pursue and Watch only through the bounded action route', async () => {
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        writes.push({ url, method: options.method, body: JSON.parse(options.body) });
        return jsonResponse({ success: true, action: JSON.parse(options.body).action });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ });
    fireEvent.click(screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    await waitFor(() => expect(writes).toHaveLength(2));

    expect(writes.map(({ body }) => body.action)).toEqual(['pursue', 'watch']);
    for (const { url, method, body } of writes) {
      expect(url).toBe('/api/admin/deal-hunter/triage/opp-1/action');
      expect(method).toBe('POST');
      expect(body).toEqual(expect.objectContaining({ expectedDiscoveryRevision: 0,
        expectedMaterialRevision: 0, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }));
    }
    expect(writes.some(({ url }) => /send|cim|backfill|refresh|import/.test(url))).toBe(false);
  });

  test('Request SIM sends the score the owner was shown; on a re-scored deal it says so and shows the new score', async () => {
    const held = { state: 'active-follow-up', reasonCode: '', hold: ['review-out-of-date'] };
    const refusal = 'This deal was re-scored since you opened it. Reload and look again.';
    const writes = [];
    // Every press finds the deal re-scored once more.
    const stored = () => queueRow({ campaign: held, scoreFingerprint: `fingerprint-${writes.length}` });
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        writes.push(JSON.parse(options.body));
        return jsonResponse({ success: false, code: 'score_changed', error: refusal }, { ok: false, status: 409 });
      }
      if (url.endsWith('/triage/opp-1')) return jsonResponse({ success: true, ...detailResponse(stored()) });
      return jsonResponse(queueResponse({ rows: [stored()], total: 1 }));
    }));

    renderInbox();
    const press = async (scope, total) => {
      const button = scope.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      await waitFor(() => expect(writes).toHaveLength(total));
      expect(await scope.findByText(refusal)).toBeVisible();
    };
    await screen.findByRole('button', { name: 'Request SIM Evergreen Fire Protection' });
    await press(screen, 1);
    await press(screen, 2);
    fireEvent.click(screen.getByRole('button', { name: /Open Evergreen Fire Protection/ }));
    const drawer = within(await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' }));
    await drawer.findByRole('button', { name: 'Request SIM Evergreen Fire Protection' });
    await press(drawer, 3);
    await press(drawer, 4);
    expect(writes.map(({ scoreFingerprint }) => scoreFingerprint))
      .toEqual(['fingerprint-0', 'fingerprint-1', 'fingerprint-2', 'fingerprint-3']);
    expect(new Set(writes.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(4);

    await waitFor(() => expect(drawer.getByRole('button', { name: 'Watch Evergreen Fire Protection' })).toBeEnabled());
    fireEvent.click(drawer.getByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    await waitFor(() => expect(writes).toHaveLength(5));
    expect(writes[4].scoreFingerprint).toBeUndefined();
  });

  test('a row whose listing has a campaign shows it and offers no Request SIM', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ rows: [
      queueRow({ campaign: { state: 'stopped', reasonCode: 'campaign_stopped' } }),
      queueRow({ opportunityId: 'opp-2', name: 'Fresh Plumbing', campaign: null }),
    ], total: 2 }))));

    renderInbox();
    await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ });
    expect(screen.queryByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' })).toBeVisible();
    expect(screen.getByText(/CIM: Campaign Stopped/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Request SIM Fresh Plumbing' })).toBeVisible();
  });

  test.each([
    [undefined, 'CIM: Campaign Active Follow Up', 0],
    [['review-out-of-date'], 'CIM: Campaign On Hold', 1],
    [['review-out-of-date', 'priority-not-high'], 'CIM: Campaign On Hold', 0],
    [['listing-changed'], 'CIM: Campaign On Hold', 0],
    [['unreadable'], 'CIM: Campaign Not Checked', 0],
  ])('a row whose campaign has hold %j says what the deal\'s card says, with its button', async (hold, label, buttons) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ rows: [
      queueRow({ reviewed: true, changedSinceReview: true, campaign: { state: 'active-follow-up', reasonCode: '', ...(hold ? { hold } : {}) } }),
    ] }))));

    renderInbox();
    expect(await screen.findByText(label)).toBeVisible();
    expect(screen.queryAllByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toHaveLength(buttons);
  });

  test('an action response updates an inbox row\'s campaign without dropping its other fields', async () => {
    const row = queueRow({ industry: 'Fire protection' });
    let queueGets = 0;
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      if (String(input).endsWith('/action')) {
        return jsonResponse({ success: true, action: 'pursue',
          opportunity: queueRow({ industry: '', campaign: { state: 'stopped', reasonCode: 'campaign_stopped' } }) });
      }
      queueGets += 1;
      // The reload after the action fails, so the swapped row is what stays on screen.
      if (queueGets > 1) return jsonResponse({ success: false, error: 'stale' }, { ok: false, status: 409 });
      return jsonResponse(queueResponse({ view: 'inbox', rows: [row],
        areas: [{ id: 'action-preview', rows: [], total: 0, counts: {} },
          { id: 'new-important', rows: [row], total: 1, counts: {} }] }));
    }));

    renderInbox({ initialView: 'inbox' });
    const region = await screen.findByRole('region', { name: 'New & Important' });
    expect(within(region).getByText(/Fire protection/)).toBeVisible();
    fireEvent.click(within(region).getByRole('button', { name: 'Request SIM Evergreen Fire Protection' }));
    await waitFor(() => expect(within(region).queryByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeNull());
    expect(within(region).getByText(/Fire protection/)).toBeVisible();
  });

  test('says why a Request SIM click started nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      if (String(input).endsWith('/action')) {
        return jsonResponse({ success: true, action: 'pursue',
          notice: { code: 'campaign_finished', message: "This listing's email campaign has already ended." },
          opportunity: queueRow({ campaign: { state: 'stopped', reasonCode: 'campaign_stopped' } }) });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ });
    fireEvent.click(screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' }));
    expect(await screen.findByText("This listing's email campaign has already ended.")).toBeVisible();
    // The notice belongs to that click; opening a listing clears it.
    fireEvent.click(screen.getByRole('button', { name: /Open Evergreen Fire Protection/ }));
    await waitFor(() => expect(screen.queryByText("This listing's email campaign has already ended.")).toBeNull());
  });

  test.each([
    [{ hold: ['listing-changed'], approved: false },
      "Its emails stay on hold. The listing changed after this campaign started. The deal's card says what you can do."],
    [{ hold: ['listing-changed'], approved: true },
      "You approved this deal as it reads now, but its emails stay on hold. The listing changed after this campaign started. The deal's card says what you can do."],
    [{ hold: ['address-unsearchable'], approved: false },
      "Its emails stay on hold. The app can't check this broker's mail. The deal's card says what you can do."],
    [{ hold: ['unreadable'], approved: true },
      "You approved this deal as it reads now. This campaign can't be checked right now. Nothing is sent without that check."],
    [{ hold: ['unreadable'], approved: false },
      "This campaign can't be checked right now. Nothing is sent without that check."],
  ])('a Request SIM that leaves the campaign held (%j) names the reason the card shows', async (held, text) => {
    vi.stubGlobal('fetch', vi.fn(async (input) => (String(input).endsWith('/action')
      ? jsonResponse({ success: true, action: 'pursue', notice: { code: 'campaign_on_hold', ...held },
        opportunity: queueRow({ campaign: { state: 'active-follow-up', reasonCode: '', hold: held.hold } }) })
      : jsonResponse(queueResponse({ rows: [queueRow({ campaign: { state: 'active-follow-up', reasonCode: '',
        hold: ['review-out-of-date'] } })], total: 1 })))));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Request SIM Evergreen Fire Protection' }));
    expect(await screen.findByText(text)).toBeVisible();
  });

  test('loads the separate canary release report and stops only through its revision-bound route', async () => {
    const writes = [];
    const detail = { ...detailResponse(), pursueCimReleaseAvailable: true };
    const active = cimReleaseResponse();
    const stopped = cimReleaseResponse({
      status: { code: 'campaign_stopped', reason: 'campaign_stopped', actionRequired: false },
      campaign: { ...active.campaign, state: 'stopped', reasonCode: 'campaign_stopped',
        rowVersion: 5, terminalRevision: 1 },
      initialTouch: { ...active.initialTouch, state: 'cancelled-before-provider' },
      actions: { canStop: false },
    });
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/cim-release/stop')) {
        writes.push({ url, method: options.method, body: JSON.parse(options.body) });
        return jsonResponse({ success: true, ok: true, report: stopped });
      }
      if (url.endsWith('/triage/opp-1/cim-release')) return jsonResponse(active);
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detail);
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const card = await screen.findByRole('region', { name: 'Pursue CIM canary' });
    expect(within(card).getByText('Persisted CIM subject')).toBeVisible();
    fireEvent.click(within(card).getByRole('button', { name: 'Stop CIM campaign' }));
    await waitFor(() => expect(within(card).getByText('Campaign Stopped')).toBeVisible());
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({
      url: '/api/admin/deal-hunter/triage/opp-1/cim-release/stop',
      method: 'POST',
      body: expect.objectContaining({ campaignId: 'campaign-p8a', expectedRowVersion: 4,
        expectedTerminalRevision: 0, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }),
    });
    expect(within(card).queryByRole('button', { name: 'Stop CIM campaign' })).not.toBeInTheDocument();
    expect(writes.some(({ url }) => /send|retry|authorize|resume/.test(url))).toBe(false);
  });

  test('keeps the durable canary stop available when queue source actions are blocked', async () => {
    const writes = [];
    const detail = { ...detailResponse(), pursueCimReleaseAvailable: true };
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/cim-release/stop')) {
        writes.push(JSON.parse(options.body));
        const active = cimReleaseResponse();
        return jsonResponse({ success: true, ok: true, report: cimReleaseResponse({
          status: { code: 'campaign_stopped', reason: 'campaign_stopped', actionRequired: false },
          campaign: { ...active.campaign, state: 'stopped', reasonCode: 'campaign_stopped' },
          actions: { canStop: false },
        }) });
      }
      if (url.endsWith('/triage/opp-1/cim-release')) return jsonResponse(cimReleaseResponse());
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detail);
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1,
        dailyDigest: digestProjection({ status: 'action-required', actionsAllowed: false,
          sourceAuthority: { requiredHealthy: false, blockingIssues: [{ sourceId: 'sheet' }],
            optionalWarnings: [] } }) }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const card = await screen.findByRole('region', { name: 'Pursue CIM canary' });
    fireEvent.click(within(card).getByRole('button', { name: 'Stop CIM campaign' }));
    await waitFor(() => expect(writes).toHaveLength(1));
  });

  test('offers ambiguous Pursue recipients and retries with a new immutable choice', async () => {
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse());
      if (url.endsWith('/action')) {
        const body = JSON.parse(options.body);
        writes.push(body);
        return jsonResponse({ success: true, action: 'pursue',
          enrollment: { state: body.recipientContactRef ? 'waiting-on-eligibility' : 'action-required' },
          recipientOptions: body.recipientContactRef ? [] : [
            { recipientContactRef: 'opaque-a', displayName: 'Jane Broker', provenanceLabel: 'Sheet row A' },
            { recipientContactRef: 'opaque-b', displayName: 'Alex Broker', provenanceLabel: 'Sheet row B' },
          ] });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));
    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Request SIM Evergreen Fire Protection' }));
    const choice = await screen.findByLabelText('Choose Pursue recipient');
    fireEvent.click(within(choice).getByRole('button', { name: /Alex Broker/ }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[0]).toEqual(expectOwnerCommand('pursue'));
    expect(writes[1]).toEqual(expectOwnerCommand('pursue', { recipientContactRef: 'opaque-b' }));
    expect(writes[1].idempotencyKey).not.toBe(writes[0].idempotencyKey);
    await waitFor(() => expect(screen.queryByLabelText('Choose Pursue recipient')).not.toBeInTheDocument());
  });

  test('collects a bounded Pass reason and optional note in-app, submits them, then closes the passed drawer', async () => {
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse());
      if (url.endsWith('/action')) {
        writes.push({ url, body: JSON.parse(options.body) });
        return jsonResponse({ success: true, action: 'pass', disposition: { disposition: 'dismissed' } });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' })).getByRole('button', { name: 'Pass Evergreen Fire Protection' }));

    const passForm = screen.getByRole('form', { name: 'Pass Evergreen Fire Protection' });
    const reason = within(passForm).getByLabelText('Pass reason');
    const note = within(passForm).getByLabelText('Pass note (optional)');
    expect(reason).toBeRequired();
    expect(reason).toHaveAttribute('maxlength', '80');
    expect(note).toHaveAttribute('maxlength', '2000');
    fireEvent.change(reason, { target: { value: 'valuation' } });
    fireEvent.change(note, { target: { value: 'Price exceeds our return threshold.' } });
    fireEvent.click(within(passForm).getByRole('button', { name: 'Confirm Pass' }));

    await waitFor(() => expect(writes).toEqual([{
      url: '/api/admin/deal-hunter/triage/opp-1/action',
      body: expectOwnerCommand('pass', { reason: 'valuation', note: 'Price exceeds our return threshold.' }),
    }]));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Evergreen Fire Protection' })).not.toBeInTheDocument());
  });

  test('cancels a queue-row Pass without issuing an action request', async () => {
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) writes.push(JSON.parse(options.body));
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const passDialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(passDialog).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    fireEvent.click(within(passDialog).getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog', { name: 'Pass Evergreen Fire Protection' })).not.toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  test('closes an open queue Pass when refreshed server authority revokes actions', async () => {
    const authorityLoss = deferred();
    const writes = [];
    let queueReads = 0;
    vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        writes.push(JSON.parse(options.body));
        return Promise.resolve(jsonResponse({ success: true, action: 'pass' }));
      }
      queueReads += 1;
      if (queueReads === 1) return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
      return authorityLoss.promise;
    }));

    renderInbox();
    const pass = await screen.findByRole('button', { name: 'Pass Evergreen Fire Protection' });
    pass.focus();
    fireEvent.click(pass);
    expect(screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' })).toBeVisible();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search opportunities' }), { target: { value: 'evergreen' } });
    await waitFor(() => expect(queueReads).toBe(2));
    await act(async () => authorityLoss.resolve(jsonResponse(queueResponse({
      rows: [queueRow()],
      total: 1,
      dailyDigest: digestProjection({
        status: 'action-required',
        actionsAllowed: false,
        sourceAuthority: {
          requiredHealthy: false,
          blockingIssues: [{ title: 'Required Sheet unavailable', message: 'Current required-source authority is unavailable.' }],
          optionalWarnings: [],
        },
      }),
    }))));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pass Evergreen Fire Protection' })).not.toBeInTheDocument());
    expect(screen.getByRole('searchbox', { name: 'Search opportunities' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' })).toBeDisabled();
    expect(writes).toEqual([]);
  });

  test('submits queue-row Pass once when the optional note is omitted and submit repeats', async () => {
    const action = deferred();
    const writes = [];
    vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        writes.push({ url, body: JSON.parse(options.body) });
        return action.promise;
      }
      return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const passForm = screen.getByRole('form', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(passForm).getByLabelText('Pass reason'), { target: { value: 'not strategic' } });
    fireEvent.submit(passForm);
    fireEvent.submit(passForm);

    await waitFor(() => expect(writes).toEqual([{
      url: '/api/admin/deal-hunter/triage/opp-1/action',
      body: expectOwnerCommand('pass', { reason: 'not strategic', note: '' }),
    }]));
    await act(async () => action.resolve(jsonResponse({ success: true, action: 'pass', disposition: { disposition: 'dismissed' } })));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pass Evergreen Fire Protection' })).not.toBeInTheDocument());
  });

  test('keeps the authoritative Passed state visible when the post-success queue refresh fails', async () => {
    // Break caught: a successful Pass followed by a failed queue reload leaves
    // the stale actionable row mounted even though the server has durably
    // dismissed it.
    let queueReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        return jsonResponse({
          success: true,
          action: 'pass',
          disposition: { disposition: 'dismissed', reason: 'valuation' },
          opportunity: queueRow({ reviewed: true, dismissed: true, dismissedReason: 'valuation' }),
        });
      }
      queueReads += 1;
      return queueReads === 1
        ? jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }))
        : jsonResponse({ success: false, error: 'Authoritative queue refresh is unavailable.' }, { ok: false, status: 503 });
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const form = screen.getByRole('form', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(form).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm Pass' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pass Evergreen Fire Protection' })).not.toBeInTheDocument());
    expect(await screen.findByText('Passed: Valuation')).toBeVisible();
    for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection']) {
      expect(screen.queryByRole('button', { name: action })).not.toBeInTheDocument();
    }
    expect(screen.getByRole('alert')).toHaveTextContent('Authoritative queue refresh is unavailable.');
  });

  test('retains the authoritative Watch result when both post-success queue and detail refreshes fail', async () => {
    // Break caught: post-success refresh failures replace the successful
    // server result with stale queue controls and an empty detail drawer.
    let queueReads = 0;
    let detailReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        return jsonResponse({ success: true, action: 'watch', opportunity: queueRow({ reviewed: true, operatorPriority: 'watch' }) });
      }
      if (url.endsWith('/triage/opp-1')) {
        detailReads += 1;
        return detailReads === 1
          ? jsonResponse(detailResponse())
          : jsonResponse({ error: 'Authoritative detail refresh is unavailable.' }, { ok: false, status: 503 });
      }
      queueReads += 1;
      return queueReads === 1
        ? jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }))
        : jsonResponse({ success: false, error: 'Authoritative queue refresh is unavailable.' }, { ok: false, status: 503 });
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Watch Evergreen Fire Protection' }));

    expect(await within(drawer).findByText('Reviewed · Current')).toBeVisible();
    expect(within(drawer).getAllByText('Operator state')[0].parentElement).toHaveTextContent('Watch');
    expect(within(drawer).getByRole('alert')).toHaveTextContent('Authoritative detail refresh is unavailable.');
    expect(screen.getByText('Review: Reviewed')).toBeVisible();
    expect(screen.getAllByText('Operator: Watch')).toHaveLength(1);
  });

  test('keeps a persisted queue usable with a degraded cached-source warning and makes no prohibited read-flow request', async () => {
    const requests = [];
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/action')) {
        writes.push(JSON.parse(options.body));
        return jsonResponse({ success: true, action: 'watch' });
      }
      return jsonResponse(queueResponse({
        rows: [queueRow()], total: 1,
        dailyDigest: digestProjection({
          status: 'optional-warning',
          sourceAuthority: { requiredHealthy: true, blockingIssues: [], optionalWarnings: [{ sourceId: 'deal-os-export', sourceName: 'SMB Deal OS export', classification: 'optional-source-unavailable', title: 'Optional Deal OS context is unavailable', message: 'Optional Deal OS context is currently unavailable.', checkedAt: '' }] },
          topOpportunities: [queueRow()],
        }),
      }));
    }));

    renderInbox();

    expect(await screen.findByRole('status', { name: /Optional source status/i })).toHaveTextContent(/Optional Deal OS context is unavailable/i);
    expect(screen.getByRole('button', { name: 'Open Evergreen Fire Protection' })).toBeEnabled();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search opportunities' }), { target: { value: 'evergreen' } });
    fireEvent.click(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    await waitFor(() => expect(writes).toEqual([expectOwnerCommand('watch')]));
    expect(requests.every((url) => url.startsWith('/api/admin/deal-hunter/triage'))).toBe(true);
    expect(requests.some((url) => /\/refresh|\/backfill|\/import|\/send|\/stage.?2|\/outreach|\/cim-/i.test(url))).toBe(false);
  });

  test('keeps queue context in place when detail fails and retries the selected canonical opportunity only', async () => {
    const reads = [];
    let detailAttempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      reads.push(url);
      if (url.endsWith('/triage/opp-1')) {
        detailAttempts += 1;
        return detailAttempts === 1
          ? jsonResponse({ error: 'Detail service is temporarily unavailable.' }, { ok: false, status: 503 })
          : jsonResponse(detailResponse());
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const dialog = await screen.findByRole('dialog', { name: 'Opportunity detail' });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Detail service is temporarily unavailable.');
    expect(screen.getByRole('button', { name: 'Open Evergreen Fire Protection' })).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry opportunity detail' }));
    expect(await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' })).toBeVisible();
    expect(reads.filter((url) => url.endsWith('/triage/opp-1'))).toHaveLength(2);
    expect(reads.some((url) => /\/refresh|\/backfill|\/import|\/send|stage.?2|\/outreach|\/cim-/i.test(url))).toBe(false);
  });

  test('keeps queue Pass input and durable queue content visible after a failed write, then releases the lock for one retry', async () => {
    const first = deferred();
    const second = deferred();
    const writes = [];
    const reads = [];
    vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        writes.push(JSON.parse(options.body));
        return writes.length === 1 ? first.promise : second.promise;
      }
      reads.push(url);
      return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    const queuePass = await screen.findByRole('button', { name: 'Pass Evergreen Fire Protection' });
    expect(screen.getByText('Review: Needs Review')).toBeVisible();
    expect(screen.getAllByText('Operator: Normal')).toHaveLength(1);
    expect(screen.queryByText(/^Passed:/)).not.toBeInTheDocument();
    for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection']) {
      expect(screen.getByRole('button', { name: action })).toBeEnabled();
    }
    fireEvent.click(queuePass);
    const dialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(dialog).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    fireEvent.change(within(dialog).getByLabelText('Pass note (optional)'), { target: { value: 'Retain the existing record.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm Pass' }));
    expect(writes).toHaveLength(1);
    expect(reads).toHaveLength(1);
    await act(async () => first.resolve(jsonResponse({ success: false, error: 'Pass could not be saved.' }, { ok: false, status: 409 })));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Pass could not be saved.');
    expect(within(dialog).getByLabelText('Pass reason')).toHaveValue('valuation');
    expect(within(dialog).getByLabelText('Pass note (optional)')).toHaveValue('Retain the existing record.');
    expect(screen.getByRole('button', { name: 'Open Evergreen Fire Protection' })).toBeVisible();
    expect(screen.getByText('Review: Needs Review')).toBeVisible();
    expect(screen.getAllByText('Operator: Normal')).toHaveLength(1);
    expect(screen.queryByText(/^Passed:/)).not.toBeInTheDocument();
    for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection']) {
      expect(screen.getByRole('button', { name: action })).toBeEnabled();
    }
    expect(reads).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm Pass' }));
    expect(writes).toHaveLength(2);
  });

  test('keeps drawer Pass open with its durable content and draft after a deferred write failure, then permits one retry', async () => {
    const first = deferred();
    const second = deferred();
    const writes = [];
    const reads = [];
    const persistedDetail = detailResponse(queueRow());
    persistedDetail.effectiveFacts = { seller_name: { value: 'Existing durable seller', provenance: 'operator', note: '' } };
    vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) { writes.push(JSON.parse(options.body)); return writes.length === 1 ? first.promise : second.promise; }
      reads.push(url);
      return Promise.resolve(url.endsWith('/triage/opp-1') ? jsonResponse(persistedDetail) : jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    expect(within(drawer).getByText('Needs Review · Current')).toBeVisible();
    expect(within(drawer).getByText('Priority: Normal')).toBeVisible();
    expect(within(drawer).queryByText(/^Passed:/)).not.toBeInTheDocument();
    for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection']) {
      expect(within(drawer).getByRole('button', { name: action })).toBeEnabled();
    }
    fireEvent.click(within(drawer).getByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const passForm = within(drawer).getByRole('form', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(passForm).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    fireEvent.click(within(passForm).getByRole('button', { name: 'Confirm Pass' }));
    expect(writes).toEqual([expectOwnerCommand('pass', { reason: 'valuation', note: '' })]);
    expect(reads).toHaveLength(2);
    await act(async () => first.resolve(jsonResponse({ success: false, error: 'Drawer pass failed.' }, { ok: false, status: 409 })));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Drawer pass failed.');
    expect(within(passForm).getByLabelText('Pass reason')).toHaveValue('valuation');
    expect(within(drawer).getByText('Existing durable seller')).toBeVisible();
    expect(within(drawer).getByText('Needs Review · Current')).toBeVisible();
    expect(within(drawer).getByText('Priority: Normal')).toBeVisible();
    expect(within(drawer).queryByText(/^Passed:/)).not.toBeInTheDocument();
    for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection']) {
      expect(within(drawer).getByRole('button', { name: action })).toBeEnabled();
    }
    expect(reads).toHaveLength(2);
    fireEvent.click(within(passForm).getByRole('button', { name: 'Confirm Pass' }));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
  });

  test('refreshes authority after a stale verified-fact save while preserving the draft for one retry', async () => {
    const first = deferred();
    const second = deferred();
    const writes = [];
    const reads = [];
    const persistedDetail = detailResponse(queueRow({ factEditRevision: {
      campaignAuthorityRevision: 7, primarySubmissionId: null, submissionFactSnapshot: null,
    } }));
    persistedDetail.effectiveFacts = { seller_name: { value: 'Existing durable seller', provenance: 'operator', note: '' } };
    vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.includes('/facts/seller_name')) { writes.push(JSON.parse(options.body)); return writes.length === 1 ? first.promise : second.promise; }
      reads.push(url);
      if (url.endsWith('/triage/opp-1')) {
        const detail = reads.filter((read) => read.endsWith('/triage/opp-1')).length === 1
          ? persistedDetail
          : { ...persistedDetail,
            opportunity: { ...persistedDetail.opportunity, factEditRevision: {
              campaignAuthorityRevision: 8, primarySubmissionId: null, submissionFactSnapshot: null,
            } },
            effectiveFacts: { seller_name: { value: 'Newer durable seller', provenance: 'operator', note: '' } } };
        return Promise.resolve(jsonResponse(detail));
      }
      return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: 'Updated seller' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Save verified fact' }));
    expect(writes).toEqual([{ value: 'Updated seller', note: '', verified: true,
      idempotencyKey: expect.any(String),
      expectedRevision: { campaignAuthorityRevision: 7, primarySubmissionId: null, submissionFactSnapshot: null } }]);
    expect(reads).toHaveLength(2);
    await act(async () => first.resolve(jsonResponse({ success: false, code: 'fact_edit_conflict', error: 'The opportunity changed since this edit was opened.' }, { ok: false, status: 409 })));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('The opportunity changed since this edit was opened.');
    expect(within(drawer).getByLabelText('Verified fact value')).toHaveValue('Updated seller');
    expect(await within(drawer).findByText('Newer durable seller')).toBeVisible();
    expect(reads).toHaveLength(3);
    fireEvent.click(within(drawer).getByRole('button', { name: 'Save verified fact' }));
    expect(writes[1]).toEqual({ value: 'Updated seller', note: '', verified: true,
      idempotencyKey: expect.any(String),
      expectedRevision: { campaignAuthorityRevision: 8, primarySubmissionId: null, submissionFactSnapshot: null } });
    expect(writes[1].idempotencyKey).not.toBe(writes[0].idempotencyKey);
  });

  test('announces a failed row Watch in queue context without a success refresh and permits one retry', async () => {
    const first = deferred();
    const second = deferred();
    const writes = [];
    const reads = [];
    vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) { writes.push(JSON.parse(options.body)); return writes.length === 1 ? first.promise : second.promise; }
      reads.push(url);
      return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    const watch = await screen.findByRole('button', { name: 'Watch Evergreen Fire Protection' });
    expect(screen.getByText('Review: Needs Review')).toBeVisible();
    expect(screen.getAllByText('Operator: Normal')).toHaveLength(1);
    expect(screen.queryByText(/^Passed:/)).not.toBeInTheDocument();
    for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection']) {
      expect(screen.getByRole('button', { name: action })).toBeEnabled();
    }
    fireEvent.click(watch);
    expect(writes).toEqual([expectOwnerCommand('watch')]);
    await act(async () => first.resolve(jsonResponse({ success: false, error: 'Watch could not be saved.' }, { ok: false, status: 409 })));
    expect(await screen.findByRole('alert')).toHaveTextContent('Watch could not be saved.');
    expect(reads).toHaveLength(1);
    expect(screen.getByText('Review: Needs Review')).toBeVisible();
    expect(screen.getAllByText('Operator: Normal')).toHaveLength(1);
    expect(screen.queryByText(/^Passed:/)).not.toBeInTheDocument();
    for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection']) {
      expect(screen.getByRole('button', { name: action })).toBeEnabled();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
  });

  test('traps keyboard focus in drawer and queue Pass dialogs, closes by Escape or controls, and restores each triggering control', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse());
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    const open = await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' });
    open.focus();
    fireEvent.click(open);
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    expect(drawer).toHaveAttribute('aria-modal', 'true');
    const firstDrawerControl = within(drawer).getByRole('button', { name: 'Close opportunity detail' });
    const lastDrawerControl = within(drawer).getByLabelText('Verification note');
    await waitFor(() => expect(document.activeElement).toBe(firstDrawerControl));
    lastDrawerControl.focus();
    fireEvent.keyDown(lastDrawerControl, { key: 'Tab', code: 'Tab' });
    expect(document.activeElement).toBe(firstDrawerControl);
    fireEvent.keyDown(firstDrawerControl, { key: 'Tab', code: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastDrawerControl);
    open.focus();
    fireEvent.keyDown(open, { key: 'Tab', code: 'Tab' });
    expect(document.activeElement).toBe(firstDrawerControl);
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close opportunity detail' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Evergreen Fire Protection' })).not.toBeInTheDocument());
    expect(document.activeElement).toBe(open);

    fireEvent.click(open);
    const escapeDrawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    within(escapeDrawer).getByRole('button', { name: 'Close opportunity detail' }).focus();
    fireEvent.keyDown(document.activeElement, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Evergreen Fire Protection' })).not.toBeInTheDocument());
    expect(document.activeElement).toBe(open);

    const pass = screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' });
    pass.focus();
    fireEvent.click(pass);
    const queueDialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
    expect(queueDialog).toHaveAttribute('aria-modal', 'true');
    expect(document.activeElement).toBe(within(queueDialog).getByLabelText('Pass reason'));
    fireEvent.keyDown(document.activeElement, { key: 'Tab', code: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(within(queueDialog).getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document.activeElement, { key: 'Tab', code: 'Tab' });
    expect(document.activeElement).toBe(within(queueDialog).getByLabelText('Pass reason'));
    pass.focus();
    fireEvent.keyDown(pass, { key: 'Tab', code: 'Tab' });
    expect(document.activeElement).toBe(within(queueDialog).getByLabelText('Pass reason'));
    fireEvent.click(within(queueDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pass Evergreen Fire Protection' })).not.toBeInTheDocument());
    expect(document.activeElement).toBe(pass);

    fireEvent.click(pass);
    const escapeQueueDialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
    within(escapeQueueDialog).getByLabelText('Pass reason').focus();
    fireEvent.keyDown(document.activeElement, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pass Evergreen Fire Protection' })).not.toBeInTheDocument());
    expect(document.activeElement).toBe(pass);
  });

  test('immediately redirects background focus before it can activate queue controls behind either modal', async () => {
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/action')) writes.push(JSON.parse(options.body));
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse());
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    const open = await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' });
    const watch = screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' });
    fireEvent.click(open);
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    const drawerClose = within(drawer).getByRole('button', { name: 'Close opportunity detail' });
    watch.focus();
    expect(document.activeElement).toBe(drawerClose);
    activateWithKeyboard(document.activeElement, 'Enter');
    expect(writes).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Evergreen Fire Protection' })).not.toBeInTheDocument());

    const pass = screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.click(pass);
    const passDialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
    const passReason = within(passDialog).getByLabelText('Pass reason');
    watch.focus();
    expect(document.activeElement).toBe(passReason);
    activateWithKeyboard(document.activeElement, ' ');
    expect(writes).toHaveLength(0);
    expect(passDialog).toBeVisible();
  });

  test('uses the connected triggering control only and falls back to Inbox search after filters remove it', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse());
      const params = new URL(url, 'https://admin.example').searchParams;
      return jsonResponse(queueResponse({ rows: params.get('search') ? [] : [queueRow()], total: params.get('search') ? 0 : 1 }));
    }));

    renderInbox();
    const open = await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' });
    fireEvent.click(open);
    await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search opportunities' }), { target: { value: 'no-match' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open Evergreen Fire Protection' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search opportunities' }));
  });

  test('confines every Inbox and read-only-detail transition to the exact GET queue/detail allowlist', async () => {
    const calls = [];
    let detailAttempts = 0;
    const fetchMock = vi.fn(async (input, options = {}) => {
      const url = String(input);
      calls.push({ method: options.method || 'GET', path: new URL(url, 'https://admin.example').pathname });
      if (url.endsWith('/triage/opp-1')) {
        detailAttempts += 1;
        return detailAttempts === 1
          ? jsonResponse({ error: 'Temporary detail failure.' }, { ok: false, status: 503 })
          : jsonResponse(detailResponse());
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 51, totalPages: 3 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = renderInbox();
    await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' });
    fireEvent.click(screen.getByRole('tab', { name: 'Watchlist' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search opportunities' }), { target: { value: 'fire' } });
    fireEvent.change(screen.getByLabelText('Confidence'), { target: { value: 'high' } });
    fireEvent.change(screen.getByLabelText('Operator priority'), { target: { value: 'watch' } });
    fireEvent.change(screen.getByLabelText('Sort opportunities'), { target: { value: 'fit-score' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(calls.filter(({ path }) => path === '/api/admin/deal-hunter/triage').length).toBeGreaterThan(1));
    fireEvent.click(screen.getByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const failedDrawer = await screen.findByRole('dialog', { name: 'Opportunity detail' });
    fireEvent.click(within(failedDrawer).getByRole('button', { name: 'Retry opportunity detail' }));
    await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    first.unmount();

    renderInbox({ readOnly: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    expect(calls).not.toHaveLength(0);
    expect(calls.every(({ method }) => method === 'GET')).toBe(true);
    expect(calls.every(({ path }) => path === '/api/admin/deal-hunter/triage' || path === '/api/admin/deal-hunter/triage/opp-1')).toBe(true);
    expect(calls.filter(({ path }) => path === '/api/admin/deal-hunter/triage/opp-1')).toHaveLength(3);
  });

  test('keeps all primary mobile controls visible and keyboard-operable at a small viewport', async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    const detail = detailResponse();
    let detailAttempts = 0;
    const writes = [];
    const queueRequests = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) {
        detailAttempts += 1;
        return detailAttempts === 1 ? jsonResponse({ error: 'Retry on mobile.' }, { ok: false, status: 503 }) : jsonResponse(detail);
      }
      if (url.endsWith('/action') || url.includes('/facts/')) {
        writes.push({ url, body: JSON.parse(options.body) });
        return jsonResponse({ success: true, action: JSON.parse(options.body).action });
      }
      queueRequests.push(url);
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 51, totalPages: 3 }));
    }));

    try {
      renderInbox();
      await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' });
      const tablist = screen.getByRole('tablist', { name: 'Opportunity queues' });
      expect(tablist).toHaveClass('overflow-x-auto');
      const queueControls = [
        ...within(tablist).getAllByRole('tab'),
        screen.getByRole('button', { name: 'Open Evergreen Fire Protection' }),
        screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' }),
        screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' }),
        screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' }),
        screen.getByRole('button', { name: 'Previous page' }),
        screen.getByRole('button', { name: 'Next page' }),
        screen.getByRole('searchbox', { name: 'Search opportunities' }),
        screen.getByRole('combobox', { name: 'Confidence' }),
        screen.getByRole('combobox', { name: 'Operator priority' }),
        screen.getByRole('combobox', { name: 'Sort opportunities' }),
      ];
      expect(within(tablist).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Fresh-first Inbox', 'Needs Review', 'High Priority', 'Watchlist', 'Low Confidence', 'Passed', 'All Current']);
      for (const control of queueControls) {
        expectMobileReachable(control, tablist.closest('section'));
      }
      expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
      for (const tab of within(tablist).getAllByRole('tab')) {
        activateWithKeyboard(tab, ' ');
        await waitFor(() => expect(tab).toHaveAttribute('aria-selected', 'true'));
      }
      const search = screen.getByRole('searchbox', { name: 'Search opportunities' });
      typeWithKeyboard(search, 'fire');
      await waitFor(() => expect(queueRequests.some((url) => new URL(url, 'https://admin.example').searchParams.get('search') === 'fire')).toBe(true));
      const confidence = screen.getByRole('combobox', { name: 'Confidence' });
      selectWithKeyboard(confidence, 'high');
      await waitFor(() => expect(confidence).toHaveValue('high'));
      const priority = screen.getByRole('combobox', { name: 'Operator priority' });
      selectWithKeyboard(priority, 'watch');
      await waitFor(() => expect(priority).toHaveValue('watch'));
      const sort = screen.getByRole('combobox', { name: 'Sort opportunities' });
      selectWithKeyboard(sort, 'fit-score');
      await waitFor(() => expect(sort).toHaveValue('fit-score'));
      activateWithKeyboard(screen.getByRole('button', { name: 'Next page' }), 'Enter');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Previous page' })).toBeEnabled());
      activateWithKeyboard(screen.getByRole('button', { name: 'Previous page' }), ' ');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled());

      for (const action of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection']) {
        const button = screen.getByRole('button', { name: action });
        activateWithKeyboard(button, 'Enter');
        await waitFor(() => expect(writes).toHaveLength(action.startsWith('Watch') ? 2 : 1));
      }
      const pass = screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' });
      activateWithKeyboard(pass, ' ');
      let passDialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
      for (const control of [within(passDialog).getByLabelText('Pass reason'), within(passDialog).getByLabelText('Pass note (optional)'), within(passDialog).getByRole('button', { name: 'Confirm Pass' }), within(passDialog).getByRole('button', { name: 'Cancel' })]) expectMobileReachable(control, passDialog);
      activateWithKeyboard(within(passDialog).getByRole('button', { name: 'Cancel' }), 'Enter');
      activateWithKeyboard(pass, 'Enter');
      passDialog = screen.getByRole('dialog', { name: 'Pass Evergreen Fire Protection' });
      typeWithKeyboard(within(passDialog).getByLabelText('Pass reason'), 'mobile review');
      activateWithKeyboard(within(passDialog).getByRole('button', { name: 'Confirm Pass' }), ' ');
      await waitFor(() => expect(writes).toHaveLength(3));

      activateWithKeyboard(screen.getByRole('button', { name: 'Open Evergreen Fire Protection' }), 'Enter');
      const retryDrawer = await screen.findByRole('dialog', { name: 'Opportunity detail' });
      const retry = within(retryDrawer).getByRole('button', { name: 'Retry opportunity detail' });
      expectMobileReachable(retry, retryDrawer);
      activateWithKeyboard(retry, ' ');
      let drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
      for (const control of ['Request SIM Evergreen Fire Protection', 'Watch Evergreen Fire Protection', 'Pass Evergreen Fire Protection', 'Save verified fact', 'Close opportunity detail']) {
        expectMobileReachable(within(drawer).getByRole('button', { name: control }), drawer);
      }
      expect(drawer).toHaveClass('h-full');
      expect(drawer).toHaveClass('overflow-y-auto');
      expect(drawer).not.toHaveClass('hidden');
      expect(drawer).not.toHaveClass('overflow-hidden');
      const factValue = within(drawer).getByRole('textbox', { name: 'Verified fact value' });
      expectMobileReachable(factValue, drawer);
      typeWithKeyboard(factValue, 'Mobile verified seller');
      activateWithKeyboard(within(drawer).getByRole('button', { name: 'Save verified fact' }), 'Enter');
      await waitFor(() => expect(writes).toHaveLength(4));
      drawer = screen.getByRole('dialog', { name: 'Evergreen Fire Protection' });
      activateWithKeyboard(within(drawer).getByRole('button', { name: 'Request SIM Evergreen Fire Protection' }), 'Enter');
      await waitFor(() => expect(writes).toHaveLength(5));
      drawer = screen.getByRole('dialog', { name: 'Evergreen Fire Protection' });
      activateWithKeyboard(within(drawer).getByRole('button', { name: 'Watch Evergreen Fire Protection' }), ' ');
      await waitFor(() => expect(writes).toHaveLength(6));
      drawer = screen.getByRole('dialog', { name: 'Evergreen Fire Protection' });
      activateWithKeyboard(within(drawer).getByRole('button', { name: 'Pass Evergreen Fire Protection' }), 'Enter');
      const drawerPassForm = within(drawer).getByRole('form', { name: 'Pass Evergreen Fire Protection' });
      typeWithKeyboard(within(drawerPassForm).getByLabelText('Pass reason'), 'mobile drawer pass');
      activateWithKeyboard(within(drawerPassForm).getByRole('button', { name: 'Confirm Pass' }), ' ');
      await waitFor(() => expect(writes).toHaveLength(7));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Evergreen Fire Protection' })).not.toBeInTheDocument());
      activateWithKeyboard(screen.getByRole('button', { name: 'Open Evergreen Fire Protection' }), ' ');
      drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
      activateWithKeyboard(within(drawer).getByRole('button', { name: 'Close opportunity detail' }), ' ');
      expect(writes.map(({ body }) => body.action || body.value)).toEqual(['pursue', 'watch', 'pass', 'Mobile verified seller', 'pursue', 'watch', 'pass']);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  test('refuses Escape and explicit drawer Close synchronously while a Pass write is unresolved', async () => {
    const action = deferred();
    let close;
    vi.stubGlobal('fetch', vi.fn((input) => {
      const url = String(input);
      if (url.endsWith('/action')) {
        fireEvent.click(close);
        return action.promise;
      }
      return Promise.resolve(url.endsWith('/triage/opp-1') ? jsonResponse(detailResponse()) : jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Pass Evergreen Fire Protection' }));
    const form = within(drawer).getByRole('form', { name: 'Pass Evergreen Fire Protection' });
    fireEvent.change(within(form).getByLabelText('Pass reason'), { target: { value: 'valuation' } });
    close = within(drawer).getByRole('button', { name: 'Close opportunity detail' });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm Pass' }));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' })).toBeVisible();
    fireEvent.keyDown(close, { key: 'Escape' });
    fireEvent.click(close);
    expect(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' })).toBeVisible();
    await act(async () => action.resolve(jsonResponse({ success: false, error: 'Pass failed.' }, { ok: false, status: 409 })));
  });

  test('refuses Escape and explicit drawer Close synchronously while a verified-fact write is unresolved', async () => {
    const save = deferred();
    let close;
    vi.stubGlobal('fetch', vi.fn((input) => {
      const url = String(input);
      if (url.includes('/facts/seller_name')) {
        fireEvent.click(close);
        return save.promise;
      }
      return Promise.resolve(url.endsWith('/triage/opp-1') ? jsonResponse(detailResponse()) : jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: 'Updated seller' } });
    close = within(drawer).getByRole('button', { name: 'Close opportunity detail' });
    const saveButton = within(drawer).getByRole('button', { name: 'Save verified fact' });
    fireEvent.click(saveButton);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' })).toBeVisible();
    fireEvent.keyDown(close, { key: 'Escape' });
    fireEvent.click(close);
    expect(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' })).toBeVisible();
    await act(async () => save.resolve(jsonResponse({ success: false, error: 'Fact failed.' }, { ok: false, status: 409 })));
  });

  test('keeps loaded detail identity aligned with drawer actions when detail reads resolve in reverse order', async () => {
    const detailA = deferred();
    const detailB = deferred();
    const writes = [];
    const rows = [queueRow({ opportunityId: 'opp-a', name: 'Opportunity A' }), queueRow({ opportunityId: 'opp-b', name: 'Opportunity B' })];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-a')) return detailA.promise;
      if (url.endsWith('/triage/opp-b')) return detailB.promise;
      if (url.endsWith('/action')) {
        writes.push({ type: 'action', url });
        return jsonResponse({ success: true, action: JSON.parse(options.body).action });
      }
      if (url === '/api/admin/deal-hunter/opportunities/opp-b/facts/broker_name') {
        writes.push({ type: 'fact', url });
        return jsonResponse({ success: true, fact: { field: 'broker_name', value: 'Broker B', verified: true } });
      }
      return jsonResponse(queueResponse({ rows, total: 2 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Opportunity A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Opportunity B' }));

    await act(async () => detailB.resolve(jsonResponse(detailResponse(rows[1]))));
    expect(await screen.findByRole('dialog', { name: 'Opportunity B' })).toBeVisible();
    await act(async () => detailA.resolve(jsonResponse(detailResponse(rows[0]))));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Opportunity A' })).not.toBeInTheDocument());

    fireEvent.click(within(screen.getByRole('dialog', { name: 'Opportunity B' })).getByRole('button', { name: 'Watch Opportunity B' }));
    await waitFor(() => expect(writes).toEqual([{ type: 'action', url: '/api/admin/deal-hunter/triage/opp-b/action' }]));
    fireEvent.change(screen.getByLabelText('Verified fact field'), { target: { value: 'broker_name' } });
    fireEvent.change(screen.getByLabelText('Verified fact value'), { target: { value: 'Broker B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save verified fact' }));
    await waitFor(() => expect(writes).toEqual([
      { type: 'action', url: '/api/admin/deal-hunter/triage/opp-b/action' },
      { type: 'fact', url: '/api/admin/deal-hunter/opportunities/opp-b/facts/broker_name' },
    ]));
    expect(writes.some(({ url }) => url.includes('opp-a'))).toBe(false);
  });

  test('refreshes Pursue and Watch detail only while the same loaded opportunity remains selected', async () => {
    let detailLoads = 0;
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        return jsonResponse(detailResponse(queueRow({ operatorPriority: detailLoads > 1 ? 'watch' : 'normal', reviewed: detailLoads > 1 })));
      }
      if (url.endsWith('/action')) {
        writes.push(JSON.parse(options.body));
        return jsonResponse({ success: true, action: 'watch' });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' })).getByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    await waitFor(() => expect(detailLoads).toBe(2));
    expect(writes).toEqual([expectOwnerCommand('watch')]);
    expect(within(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' })).getAllByText('Watch')).toHaveLength(2);
  });

  test('does not refresh the old or newly selected detail when selection changes during an action', async () => {
    const action = deferred();
    const detailLoads = { 'opp-a': 0, 'opp-b': 0 };
    const rows = [queueRow({ opportunityId: 'opp-a', name: 'Opportunity A' }), queueRow({ opportunityId: 'opp-b', name: 'Opportunity B' })];
    vi.stubGlobal('fetch', vi.fn((input) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-a/action')) return action.promise;
      if (url.endsWith('/triage/opp-a')) {
        detailLoads['opp-a'] += 1;
        return Promise.resolve(jsonResponse(detailResponse(rows[0])));
      }
      if (url.endsWith('/triage/opp-b')) {
        detailLoads['opp-b'] += 1;
        return Promise.resolve(jsonResponse(detailResponse(rows[1])));
      }
      return Promise.resolve(jsonResponse(queueResponse({ rows, total: 2 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Opportunity A' }));
    const drawerA = await screen.findByRole('dialog', { name: 'Opportunity A' });
    fireEvent.click(within(drawerA).getByRole('button', { name: 'Watch Opportunity A' }));
    fireEvent.click(within(drawerA).getByRole('button', { name: 'Close opportunity detail' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Opportunity B' }));
    expect(await screen.findByRole('dialog', { name: 'Opportunity B' })).toBeVisible();

    await act(async () => action.resolve(jsonResponse({ success: true, action: 'watch' })));
    await waitFor(() => expect(detailLoads).toEqual({ 'opp-a': 1, 'opp-b': 1 }));
    expect(screen.getByRole('dialog', { name: 'Opportunity B' })).toBeVisible();
  });

  test('keeps the queue mounted when an opportunity detail opens and hides writes for viewers', async () => {
    const fetchMock = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) {
        return jsonResponse({
          opportunity: queueRow(), effectiveFacts: {}, operatorFacts: [], sourceObservations: [],
          missingCriticalFields: [], listingUrls: [], score: { dimensions: [], summary: {} },
          cimSummary: { requests: [], communications: [] }, crmSummary: { submission: null, communications: [], factObservations: [], conflicts: [] },
          history: { activities: [], dispositions: [], operatorFacts: [], operatorState: {} },
        });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderInbox({ readOnly: true });
    const openDetails = await screen.findByRole('button', { name: 'Opportunity details for Evergreen Fire Protection' });
    const originalListing = screen.getByRole('link', { name: 'Open original listing for Evergreen Fire Protection' });
    expect(originalListing).toHaveAttribute('href', 'https://broker.example/evergreen');
    expect(originalListing).toHaveAttribute('target', '_blank');
    expect(originalListing).toHaveAttribute('rel', expect.stringContaining('noopener'));
    fireEvent.click(openDetails);

    expect(await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' })).toBeVisible();
    expect(screen.getByRole('button', { name: /Open Evergreen Fire Protection/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save verified fact/ })).not.toBeInTheDocument();
  });

  test('keeps opportunity details reachable while hiding unsafe original listing URLs', async () => {
    const unsafe = queueRow({ listingUrl: 'javascript:alert(1)' });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ rows: [unsafe], total: 1 }))));

    renderInbox({ readOnly: true });

    expect(await screen.findByRole('button', { name: 'Opportunity details for Evergreen Fire Protection' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Open original listing for Evergreen Fire Protection' })).not.toBeInTheDocument();
  });

  test('saves a verified operator fact through the bounded fact route and refreshes detail', async () => {
    const writes = [];
    let detailLoads = 0;
    const detail = {
      opportunity: queueRow(), effectiveFacts: {}, operatorFacts: [], sourceObservations: [],
      missingCriticalFields: ['broker_name'], listingUrls: [],
      score: { dimensions: [], summary: {}, confidenceReasons: [], gates: [], appliedCaps: [] },
      cimSummary: { requests: [], communications: [] }, crmSummary: { submission: null, communications: [], factObservations: [], conflicts: [] },
      history: { activities: [], dispositions: [], operatorFacts: [], operatorState: {} },
    };
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        return jsonResponse(detail);
      }
      if (url === '/api/admin/deal-hunter/opportunities/opp-1/facts/broker_name') {
        writes.push({ method: options.method, body: JSON.parse(options.body) });
        return jsonResponse({ success: true, fact: { field: 'broker_name', value: 'Alex Broker', verified: true } });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ }));
    await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.change(screen.getByLabelText('Verified fact field'), { target: { value: 'broker_name' } });
    fireEvent.change(screen.getByLabelText('Verified fact value'), { target: { value: 'Alex Broker' } });
    fireEvent.change(screen.getByLabelText('Verification note'), { target: { value: 'Confirmed with seller.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save verified fact' }));

    await waitFor(() => expect(writes).toEqual([{
      method: 'PUT',
      body: { value: 'Alex Broker', note: 'Confirmed with seller.', verified: true,
        idempotencyKey: expect.any(String),
        expectedRevision: { campaignAuthorityRevision: 7, primarySubmissionId: null, submissionFactSnapshot: null } },
    }]));
    await waitFor(() => expect(detailLoads).toBe(2));
  });

  test('reuses one verified-fact idempotency key across a confirmed repeat click', async () => {
    const writes = [];
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        return jsonResponse(detailResponse(queueRow({ factEditRevision: {
          campaignAuthorityRevision: detailLoads === 1 ? 7 : 8,
          primarySubmissionId: null,
          submissionFactSnapshot: null,
        } })));
      }
      if (url === '/api/admin/deal-hunter/opportunities/opp-1/facts/seller_name') {
        writes.push(JSON.parse(options.body));
        return jsonResponse({ success: true, fact: { id: 'fact-1', field: 'seller_name', value: 'Same save' } });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: 'Same save' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Save verified fact' }));
    await waitFor(() => expect(detailLoads).toBe(2));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Save verified fact' }));
    await waitFor(() => expect(writes).toHaveLength(2));

    expect(writes[0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(writes[1].idempotencyKey).toBe(writes[0].idempotencyKey);
    expect(writes.map(({ expectedRevision }) => expectedRevision.campaignAuthorityRevision)).toEqual([7, 8]);
  });

  test('retains a verified-fact key across transport retry and rotates it when the logical draft changes', async () => {
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse(queueRow()));
      if (url === '/api/admin/deal-hunter/opportunities/opp-1/facts/seller_name') {
        writes.push(JSON.parse(options.body));
        if (writes.length < 3) throw new Error('Synthetic transport failure.');
        return jsonResponse({ success: true,
          fact: { id: 'fact-transport-retry', field: 'seller_name', value: 'Changed draft' } });
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: /Open Evergreen Fire Protection/ }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    const valueInput = within(drawer).getByLabelText('Verified fact value');
    const saveButton = within(drawer).getByRole('button', { name: 'Save verified fact' });
    fireEvent.change(valueInput, { target: { value: 'Transport retry' } });
    fireEvent.click(saveButton);
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Synthetic transport failure.');
    await waitFor(() => expect(saveButton).toBeEnabled());

    fireEvent.click(saveButton);
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1].idempotencyKey).toBe(writes[0].idempotencyKey);
    await waitFor(() => expect(saveButton).toBeEnabled());

    fireEvent.change(valueInput, { target: { value: 'Changed draft' } });
    fireEvent.click(saveButton);
    await waitFor(() => expect(writes).toHaveLength(3));
    expect(writes[2].idempotencyKey).not.toBe(writes[0].idempotencyKey);
  });
});

describe('Acquisition Inbox Broker Materials authority', () => {
  test('requires explicit authoritative recipient selection before creating a complete preparation', async () => {
    const writes = [];
    let prepareAttempts = 0;
    const recipientOptions = [
      { recipientContactRef: 'ref-1', email: 'jane@example.test', displayName: 'Jane Broker', provenance: 'structured_source', provenanceLabel: 'Deal Hunter Sheet · row-42', primary: false },
      { recipientContactRef: 'ref-2', email: 'alex@example.test', displayName: 'Alex Broker', provenance: 'crm', provenanceLabel: 'Current CRM broker', primary: false },
    ];
    const selectedPreparation = preparedBrokerMaterials({
      review: {
        ...preparedBrokerMaterials().review,
        recipient: { contactRef: 'ref-2', displayName: 'Alex Broker', email: 'alex@example.test', provenance: 'crm' },
        message: { ...preparedBrokerMaterials().review.message, greeting: 'Hi Alex,', body: 'Hi Alex,\n\nPlease share the CIM.\n\nThank you,\nMathew' },
      },
      recipientOptions,
    });
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/broker-materials/prepare')) {
        prepareAttempts += 1;
        writes.push(JSON.parse(options.body));
        return prepareAttempts === 1
          ? jsonResponse({
            success: false,
            code: 'recipient_selection_required',
            error: 'Select one authoritative broker recipient before preparing the request.',
            recipientOptions,
            warnings: [],
            sendBlockers: [],
          }, { ok: false, status: 409 })
          : jsonResponse(selectedPreparation);
      }
      if (url.endsWith('/triage/opp-1')) {
        const detail = detailResponse();
        detail.brokerMaterials.recipientOptions = recipientOptions;
        return jsonResponse(detail);
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request Broker Materials' }));

    const selector = await screen.findByLabelText('Authoritative broker recipient');
    expect(selector).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Approve & Send' })).not.toBeInTheDocument();
    fireEvent.change(selector, { target: { value: 'ref-2' } });

    expect(await screen.findByDisplayValue('Hi Alex,')).toBeVisible();
    expect(screen.getByLabelText('Complete message body')).toHaveValue('Hi Alex,\n\nPlease share the CIM.\n\nThank you,\nMathew');
    expect(writes).toEqual([{}, { recipientContactRef: 'ref-2' }]);
    expect(JSON.stringify(writes)).not.toContain('alex@example.test');
  });

  test('prepares the canonical selected opportunity with only contactRef/greeting and stores the complete returned proposal', async () => {
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-1/broker-materials/prepare')) {
        writes.push({ url, body: JSON.parse(options.body) });
        return jsonResponse(preparedBrokerMaterials());
      }
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse());
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    const drawer = await screen.findByRole('dialog', { name: 'Evergreen Fire Protection' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Request Broker Materials' }));

    expect(await within(drawer).findByDisplayValue('CIM / NDA request for Evergreen Fire Protection')).toBeVisible();
    expect(within(drawer).getByDisplayValue(/Please share the CIM/)).toBeVisible();
    expect(writes).toEqual([{ url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/prepare', body: {} }]);

    fireEvent.change(within(drawer).getByLabelText('Greeting'), { target: { value: 'Hello Jane,' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Update Preview' }));
    await waitFor(() => expect(writes.at(-1)).toEqual({
      url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/prepare',
      body: { recipientContactRef: 'contact-ref-1', greeting: 'Hello Jane,' },
    }));
  });

  test('approves with only token/digest, locks duplicate activation, consumes durable authority, and reloads detail', async () => {
    const approval = deferred();
    const writes = [];
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/broker-materials/prepare')) return Promise.resolve(jsonResponse(preparedBrokerMaterials()));
      if (url.endsWith('/broker-materials/approve')) {
        writes.push({ url, body: JSON.parse(options.body) });
        return approval.promise;
      }
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        const detail = detailResponse();
        if (detailLoads > 1) detail.brokerMaterials.existingRequest = {
          id: 'request-1', status: 'sent', requestState: 'provider_accepted', deliveryState: 'accepted', followUpState: 'not-scheduled',
          recipient: { email: 'jane@example.test', displayName: 'Jane Broker' }, providerAcceptedAt: '2026-09-01T17:01:00.000Z', updatedAt: '2026-09-01T17:01:00.000Z',
        };
        return Promise.resolve(jsonResponse(detail));
      }
      return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request Broker Materials' }));
    const approve = await screen.findByRole('button', { name: 'Approve & Send' });
    fireEvent.click(approve);
    fireEvent.click(approve);
    fireEvent.keyDown(approve, { key: 'Enter', code: 'Enter' });
    expect(writes).toEqual([{
      url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/approve',
      body: { preparationToken: 'signed.preparation', approvedProposalDigest: 'a'.repeat(64) },
    }]);
    expect(approve).toBeDisabled();

    await act(async () => approval.resolve(jsonResponse({
      success: true, canonicalOpportunityId: 'opp-1', durableResult: { cimRequest: { id: 'request-1', status: 'sent' } },
    })));
    expect(await screen.findByText('Sent')).toBeVisible();
    expect(detailLoads).toBe(2);
    expect(screen.queryByRole('button', { name: 'Approve & Send' })).not.toBeInTheDocument();
  });

  test('non-approval authoritative refresh consumes retained preparation when an existing request appears', async () => {
    const approvalWrites = [];
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/broker-materials/prepare')) return jsonResponse(preparedBrokerMaterials());
      if (url.endsWith('/broker-materials/approve')) {
        approvalWrites.push(JSON.parse(options.body));
        return jsonResponse({ success: false, error: 'Old approval must not be reachable.' }, { ok: false, status: 409 });
      }
      if (url === '/api/admin/deal-hunter/opportunities/opp-1/facts/broker_name') {
        return jsonResponse({ success: true, fact: { field: 'broker_name', value: 'Alex Broker', verified: true } });
      }
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        const detail = detailResponse();
        if (detailLoads > 1) detail.brokerMaterials.existingRequest = {
          id: 'request-concurrent', status: 'sent', requestState: 'provider_accepted', deliveryState: 'accepted', followUpState: 'not-scheduled',
          recipient: { email: 'jane@example.test', displayName: 'Jane Broker' }, providerAcceptedAt: '2026-09-01T17:01:00.000Z', updatedAt: '2026-09-01T17:01:00.000Z',
          canRetry: false, canCorrectRecipient: false, retryRoute: '', correctionRoute: '',
        };
        return jsonResponse(detail);
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request Broker Materials' }));
    expect(await screen.findByRole('button', { name: 'Approve & Send' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Verified fact field'), { target: { value: 'broker_name' } });
    fireEvent.change(screen.getByLabelText('Verified fact value'), { target: { value: 'Alex Broker' } });
    const disclosure = screen.getByRole('button', { name: 'Broker Materials review' });
    disclosure.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Save verified fact' }));

    expect(await screen.findByText('Sent')).toBeVisible();
    expect(disclosure).toHaveFocus();
    expect(screen.queryByText('Prepared')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve & Send' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Regenerate Request' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request Broker Materials' })).not.toBeInTheDocument();
    expect(approvalWrites).toEqual([]);
  });

  test.each([
    ['durable owner', jsonResponse({ success: true, canonicalOpportunityId: 'opp-1', durableResult: { cimRequest: { id: 'request-1', status: 'sent' } } })],
    ['preparation stale', jsonResponse({ success: false, code: 'preparation_stale', error: 'Prepare again.' }, { ok: false, status: 409 })],
    ['send blocker', jsonResponse({ success: false, code: 'cim_outreach_paused', error: 'Sending paused.', sendBlockers: [{ code: 'cim_outreach_paused', message: 'Sending paused.' }] }, { ok: false, status: 409 })],
    ['definite pre-claim error', jsonResponse({ success: false, code: 'provider_not_ready', error: 'Provider not ready.' }, { ok: false, status: 409 })],
  ])('reloads authoritative detail after the %s approval response', async (_name, approvalResponse) => {
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/broker-materials/prepare')) return jsonResponse(preparedBrokerMaterials());
      if (url.endsWith('/broker-materials/approve')) return approvalResponse;
      if (url.endsWith('/triage/opp-1')) { detailLoads += 1; return jsonResponse(detailResponse()); }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));
    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request Broker Materials' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve & Send' }));
    await waitFor(() => expect(detailLoads).toBe(2));
  });

  test('unknown approval outcome enters Checking, never retries approval, and Check Again performs GET detail only', async () => {
    const calls = [];
    let detailLoads = 0;
    let failDetail = false;
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      calls.push({ url, method: options.method || 'GET' });
      if (url.endsWith('/broker-materials/prepare')) return jsonResponse(preparedBrokerMaterials());
      if (url.endsWith('/broker-materials/approve')) throw new TypeError('Network connection lost');
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        if (failDetail) throw new TypeError('Detail unavailable');
        if (detailLoads > 1) { failDetail = true; throw new TypeError('Detail unavailable'); }
        return jsonResponse(detailResponse());
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request Broker Materials' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve & Send' }));
    expect(await screen.findByText('Checking')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve & Send' })).not.toBeInTheDocument();
    const approveCount = calls.filter(({ url }) => url.endsWith('/broker-materials/approve')).length;
    fireEvent.click(await screen.findByRole('button', { name: 'Check Again' }));
    await waitFor(() => expect(detailLoads).toBe(3));
    expect(calls.filter(({ url }) => url.endsWith('/broker-materials/approve'))).toHaveLength(approveCount);
    expect(calls.at(-1)).toEqual({ url: '/api/admin/deal-hunter/triage/opp-1', method: 'GET' });
  });

  test('unknown follow-up approval outcome reconciles through status POST before read-only detail refresh', async () => {
    const calls = [];
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      calls.push({ url, method: options.method || 'GET', body: options.body });
      if (url.endsWith('/follow-ups/request-1/prepare')) return jsonResponse(preparedFollowUp());
      if (url.endsWith('/follow-ups/request-1/approve')) throw new TypeError('Network connection lost');
      if (url.endsWith('/follow-ups/request-1/status')) {
        return jsonResponse({ success: true, requestId: 'request-1', followUps: manualFollowUps({ state: 'ambiguous' }) });
      }
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        return jsonResponse(detailWithFollowUps(manualFollowUps({ state: detailLoads === 1 ? 'due' : 'ambiguous' })));
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review Follow-Up' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve & Send Follow-Up' }));

    await waitFor(() => expect(detailLoads).toBe(2));
    expect(calls.filter(({ url }) => url.endsWith('/follow-ups/request-1/approve'))).toHaveLength(1);
    const recovery = calls.filter(({ url }) => url.endsWith('/follow-ups/request-1/status') || url.endsWith('/triage/opp-1')).slice(-2);
    expect(recovery).toEqual([
      expect.objectContaining({ url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/status', method: 'POST', body: '{}' }),
      expect.objectContaining({ url: '/api/admin/deal-hunter/triage/opp-1', method: 'GET' }),
    ]);
  });

  test('ambiguous follow-up Check Again reconciles through status POST before read-only detail refresh', async () => {
    const calls = [];
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      calls.push({ url, method: options.method || 'GET', body: options.body });
      if (url.endsWith('/follow-ups/request-1/status')) {
        return jsonResponse({ success: true, requestId: 'request-1', followUps: manualFollowUps({ state: 'scheduled' }) });
      }
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        return jsonResponse(detailWithFollowUps(manualFollowUps({ state: detailLoads === 1 ? 'ambiguous' : 'scheduled' })));
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check Again' }));

    expect(await screen.findByText('Scheduled')).toBeVisible();
    const recovery = calls.filter(({ url }) => url.endsWith('/follow-ups/request-1/status') || url.endsWith('/triage/opp-1')).slice(-2);
    expect(recovery).toEqual([
      expect.objectContaining({ url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/status', method: 'POST', body: '{}' }),
      expect.objectContaining({ url: '/api/admin/deal-hunter/triage/opp-1', method: 'GET' }),
    ]);
  });

  test('Stop transport failure never claims permanent Stop when authoritative refresh remains scheduled', async () => {
    const reconciliation = deferred();
    const calls = [];
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      const method = options.method || 'GET';
      calls.push({ url, method });
      if (url.endsWith('/follow-ups/request-1/stop')) throw new TypeError('Network connection lost');
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        if (detailLoads === 1) return jsonResponse(detailWithFollowUps(manualFollowUps({ state: 'scheduled' })));
        return reconciliation.promise;
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop Follow-Up Sequence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Permanently Stop' }));

    expect(await screen.findByText('Stop outcome is unknown.')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Checking Stop status.');
    expect(screen.queryByText(/Future follow-ups are permanently stopped/i)).not.toBeInTheDocument();

    await act(async () => reconciliation.resolve(jsonResponse(detailWithFollowUps(manualFollowUps({ state: 'scheduled' })))));
    await waitFor(() => expect(screen.queryByText('Stop outcome is unknown.')).not.toBeInTheDocument());
    expect(screen.getByText('Scheduled')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Stop Follow-Up Sequence' })).toBeEnabled();
    expect(screen.queryByText(/Future follow-ups are permanently stopped/i)).not.toBeInTheDocument();
    expect(calls.filter(({ url }) => url.endsWith('/follow-ups/request-1/stop'))).toHaveLength(1);
    expect(calls.filter(({ url }) => url.endsWith('/triage/opp-1'))).toHaveLength(2);
    expect(calls.filter(({ url }) => url.endsWith('/follow-ups/request-1/approve'))).toHaveLength(0);
  });

  test('explicit server outcome_unresolved Stop retains permanent-future-stop wording', async () => {
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/follow-ups/request-1/stop')) {
        return jsonResponse({
          success: false,
          code: 'outcome_unresolved',
          error: 'Future follow-ups are permanently stopped, but the provider-authorized current touch may still complete. Check status.',
          followUps: manualFollowUps({ state: 'stopped', currentFollowUpNumber: null, nextFollowUpAt: '' }),
        }, { ok: false, status: 503 });
      }
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        const projection = detailLoads === 1
          ? manualFollowUps({ state: 'due' })
          : manualFollowUps({ state: 'stopped', currentFollowUpNumber: null, nextFollowUpAt: '' });
        return jsonResponse(detailWithFollowUps(projection));
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop Follow-Up Sequence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Permanently Stop' }));

    expect(await screen.findByText('Future follow-ups are stopped.')).toBeVisible();
    expect(screen.getByText('The current follow-up outcome is still being checked.')).toBeVisible();
    expect(screen.getByText('Stopped')).toBeVisible();
    expect(screen.queryByText('Stop outcome is unknown.')).not.toBeInTheDocument();
  });

  test('Acquisition Inbox refreshes Phase 3 detail without background focus theft', async () => {
    const phase3Writes = [];
    let projection = manualFollowUps({
      enrolled: false, state: 'not-enrolled', currentFollowUpNumber: 1, nextFollowUpAt: '',
      startEligible: true, startBlockers: [],
    });
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.endsWith('/follow-ups/request-1/start')) {
        phase3Writes.push({ url, body: JSON.parse(options.body) });
        projection = manualFollowUps({ state: 'scheduled' });
        return jsonResponse({ success: true, requestId: 'request-1', followUps: projection });
      }
      if (url.endsWith('/follow-ups/request-1/prepare')) {
        const body = JSON.parse(options.body);
        phase3Writes.push({ url, body });
        const greeting = body.greeting || 'Hello Jane,';
        const prepared = preparedFollowUp();
        return jsonResponse({
          ...prepared,
          review: { ...prepared.review, message: { ...prepared.review.message, greeting, body: `${greeting}\n\nFollowing up on Evergreen Fire Protection.` } },
        });
      }
      if (url.endsWith('/follow-ups/request-1/approve')) {
        phase3Writes.push({ url, body: JSON.parse(options.body) });
        const sendBlockers = [{ code: 'cim_outreach_paused', message: 'Deal Hunter CIM outreach is globally paused.' }];
        projection = manualFollowUps({ sendBlockers });
        return jsonResponse({ success: false, code: 'send_blocked', error: sendBlockers[0].message, sendBlockers, followUps: projection }, { ok: false, status: 409 });
      }
      if (url.endsWith('/follow-ups/request-1/stop')) {
        phase3Writes.push({ url, body: JSON.parse(options.body) });
        projection = manualFollowUps({ state: 'stopped', currentFollowUpNumber: null, nextFollowUpAt: '' });
        return jsonResponse({ success: true, requestId: 'request-1', followUps: projection });
      }
      if (url === '/api/admin/deal-hunter/opportunities/opp-1/facts/broker_name') {
        return jsonResponse({ success: true, fact: { field: 'broker_name', value: 'Jane Broker', verified: true } });
      }
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailWithFollowUps(projection));
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start Follow-Up Sequence' }));
    expect(await screen.findByText('Scheduled')).toBeVisible();

    projection = manualFollowUps({ state: 'due' });
    fireEvent.change(screen.getByLabelText('Verified fact field'), { target: { value: 'broker_name' } });
    fireEvent.change(screen.getByLabelText('Verified fact value'), { target: { value: 'Jane Broker' } });
    const save = screen.getByRole('button', { name: 'Save verified fact' });
    save.focus();
    fireEvent.click(save);
    expect(await screen.findByText('Due')).toBeVisible();
    expect(save).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Review Follow-Up' }));
    expect(await screen.findByRole('heading', { name: 'Review Follow-Up 1 of 5' })).toBeVisible();
    fireEvent.change(screen.getByLabelText('Follow-up greeting'), { target: { value: 'Hi Jane,' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Preview' }));
    await waitFor(() => expect(screen.getByLabelText('Follow-up greeting')).toHaveValue('Hi Jane,'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Send Follow-Up' }));
    expect(await screen.findByText('Deal Hunter CIM outreach is globally paused.')).toBeVisible();
    expect(screen.getByLabelText('Complete follow-up body')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve & Send Follow-Up' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Stop Follow-Up Sequence' }));
    fireEvent.change(screen.getByLabelText('Stop reason (optional)'), { target: { value: 'Broker asked us to stop.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Permanently Stop' }));
    expect(await screen.findByText('Stopped')).toBeVisible();

    expect(phase3Writes).toEqual([
      { url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/start', body: {} },
      { url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/prepare', body: {} },
      { url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/prepare', body: { greeting: 'Hi Jane,' } },
      {
        url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/approve',
        body: { preparationToken: 'signed.follow-up', approvedProposalDigest: 'b'.repeat(64) },
      },
      { url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/stop', body: { reason: 'Broker asked us to stop.' } },
    ]);
  });

  test('ignores late prepare and approve responses after selecting a different canonical opportunity', async () => {
    const latePrepare = deferred();
    const lateApprove = deferred();
    const rows = [queueRow({ opportunityId: 'opp-a', name: 'Opportunity A' }), queueRow({ opportunityId: 'opp-b', name: 'Opportunity B' })];
    let prepareMode = 'late';
    vi.stubGlobal('fetch', vi.fn((input) => {
      const url = String(input);
      if (url.endsWith('/triage/opp-a/broker-materials/prepare')) return prepareMode === 'late' ? latePrepare.promise : Promise.resolve(jsonResponse(preparedBrokerMaterials({ review: { ...preparedBrokerMaterials().review, opportunity: { ...preparedBrokerMaterials().review.opportunity, canonicalOpportunityId: 'opp-a', displayName: 'Opportunity A' } } })));
      if (url.endsWith('/triage/opp-a/broker-materials/approve')) return lateApprove.promise;
      if (url.endsWith('/triage/opp-a')) return Promise.resolve(jsonResponse(detailResponse(rows[0])));
      if (url.endsWith('/triage/opp-b')) return Promise.resolve(jsonResponse(detailResponse(rows[1])));
      return Promise.resolve(jsonResponse(queueResponse({ rows, total: 2 })));
    }));

    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Opportunity A' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request Broker Materials' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Opportunity B' }));
    expect(await screen.findByRole('dialog', { name: 'Opportunity B' })).toBeVisible();
    await act(async () => latePrepare.resolve(jsonResponse(preparedBrokerMaterials())));
    expect(screen.queryByDisplayValue('CIM / NDA request for Evergreen Fire Protection')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    prepareMode = 'ready';
    fireEvent.click(screen.getByRole('button', { name: 'Open Opportunity A' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request Broker Materials' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve & Send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close opportunity detail' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Opportunity B' }));
    await act(async () => lateApprove.resolve(jsonResponse({ success: true, canonicalOpportunityId: 'opp-a', durableResult: { cimRequest: { id: 'late-a', status: 'sent' } } })));
    expect(screen.getByRole('dialog', { name: 'Opportunity B' })).toBeVisible();
    expect(screen.queryByText('Sent')).not.toBeInTheDocument();
  });

  test('viewer can inspect preview authority but can never approve or invoke mutation controls', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/broker-materials/prepare')) return jsonResponse(preparedBrokerMaterials({ previewOnly: true, preparationToken: undefined, proposalDigest: undefined }));
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailResponse());
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));
    renderInbox({ readOnly: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Broker Materials' }));
    expect(await screen.findByLabelText('Complete message body')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve & Send' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save verified fact|Correct Recipient|Retry/i })).not.toBeInTheDocument();
  });

  test('viewer never receives preparation token digest greeting editor approve retry stop or start controls', async () => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined });
      if (url.endsWith('/follow-ups/request-1/prepare')) {
        return jsonResponse(preparedFollowUp({ previewOnly: true, preparationToken: undefined, proposalDigest: undefined }));
      }
      if (url.endsWith('/triage/opp-1')) return jsonResponse(detailWithFollowUps(manualFollowUps({ state: 'due' })));
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox({ readOnly: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Follow-Up' }));
    expect(await screen.findByLabelText('Complete follow-up body')).toBeVisible();
    expect(screen.queryByLabelText('Follow-up greeting')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve|Review Retry|Stop Follow-Up|Start Follow-Up/i })).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('signed.follow-up');
    expect(document.body).not.toHaveTextContent('bbbbbbbb');
    expect(calls.filter(({ method }) => method === 'POST')).toEqual([{
      url: '/api/admin/deal-hunter/triage/opp-1/broker-materials/follow-ups/request-1/prepare', method: 'POST', body: {},
    }]);
  });

  test('viewer ambiguous status refresh remains a read-only detail GET', async () => {
    const calls = [];
    let detailLoads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
      const url = String(input);
      calls.push({ url, method: options.method || 'GET' });
      if (url.endsWith('/triage/opp-1')) {
        detailLoads += 1;
        return jsonResponse(detailWithFollowUps(manualFollowUps({ state: detailLoads === 1 ? 'ambiguous' : 'scheduled' })));
      }
      return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
    }));

    renderInbox({ readOnly: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check Again' }));

    expect(await screen.findByText('Scheduled')).toBeVisible();
    expect(calls.filter(({ method }) => method === 'POST')).toEqual([]);
    expect(calls.filter(({ url }) => url.endsWith('/triage/opp-1'))).toHaveLength(2);
  });
});


test('unlinked Restore uses exact reviewed Pass authority and reloads the drawer without CRM creation', async () => {
  const writes = [];
  let restored = false;
  const row = queueRow({ dismissed: true, dismissedReason: 'Owner Pass' });
  const authority = { expectedCampaignAuthorityRevision: 7, passId: '11111111-1111-4111-8111-111111111111', passUpdatedAt: '2026-10-19T00:00:00Z' };
  vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
    const url = String(input);
    if (options.method === 'POST') { writes.push({ url, body: JSON.parse(options.body) }); restored = true; return jsonResponse({ success: true }); }
    if (url.endsWith('/triage/opp-1')) return jsonResponse({ ...detailResponse({ ...row, dismissed: !restored }), ...(!restored ? { restoreAuthority: authority } : {}) });
    return jsonResponse(queueResponse({ rows: [{ ...row, dismissed: !restored }] }));
  }));
  renderInbox({ initialView: 'dismissed' });
  fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Restore opportunity' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore opportunity' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Restore opportunity' })).toBeNull());
  expect(writes).toEqual([{ url: '/api/admin/deal-hunter/triage/opp-1/restore', body: authority }]);
});


test('financial save announces pending state and saved success only after acknowledgement and detail refresh', async () => {
  const save = deferred(); const refresh = deferred(); let reads = 0; let persisted = false;
  const original = detailResponse();
  const saved = { ...original, opportunity: { ...original.opportunity,
    financials: { annualRevenue: 5000000 }, financialCorrectionFields: ['annual_revenue'] },
    effectiveFacts: { annual_revenue: { value: JSON.stringify({ version: 1, amount: '5000000.00', currency: 'USD', metric: 'revenue', period: 'annual', evidenceSource: 'P&L' }), provenance: 'operator', verified: false } } };
  vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
    const url = String(input);
    if (options.method === 'PUT') return save.promise;
    if (url.endsWith('/triage/opp-1')) { reads += 1; return reads === 1 ? Promise.resolve(jsonResponse(original)) : reads === 2 ? refresh.promise : Promise.resolve(jsonResponse(persisted ? saved : original)); }
    return Promise.resolve(jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
  }));
  renderInbox();
  fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
  const drawer = await screen.findByRole('dialog');
  fireEvent.change(within(drawer).getByLabelText('Verified fact field'), { target: { value: 'annual_revenue' } });
  fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: '5000000' } });
  fireEvent.change(within(drawer).getByLabelText('Financial currency'), { target: { value: 'USD' } });
  fireEvent.change(within(drawer).getByLabelText('Financial period'), { target: { value: 'annual' } });
  fireEvent.change(within(drawer).getByLabelText('Financial evidence source'), { target: { value: 'P&L' } });
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save financial fact' }));
  expect(within(drawer).getByRole('button', { name: 'Saving financial fact…' })).toBeDisabled();
  expect(within(drawer).getByLabelText('Verified fact value')).toBeDisabled();
  expect(within(drawer).queryByText('Revenue saved.')).not.toBeInTheDocument();
  await act(async () => save.resolve(jsonResponse({ success: true })));
  expect(within(drawer).queryByText('Revenue saved.')).not.toBeInTheDocument();
  persisted = true; await act(async () => refresh.resolve(jsonResponse(saved)));
  const message = await within(drawer).findByText('Revenue saved.');
  expect(message.closest('[role="status"]')).toHaveAttribute('aria-live', 'polite');
  expect(message.closest('form')).toContainElement(within(drawer).getByRole('button', { name: 'Save financial fact' }));
  expect(within(drawer).getByText('$5,000,000', { exact: true })).toBeVisible();
  fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: '5100000' } });
  expect(within(drawer).queryByText('Revenue saved.')).not.toBeInTheDocument();
  fireEvent.click(within(drawer).getByRole('button', { name: 'Close opportunity detail' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open Evergreen Fire Protection' }));
  expect(await screen.findByText('$5,000,000', { exact: true })).toBeVisible();
});

test.each([
  ['HTTP error', () => jsonResponse({ success: false, error: 'Financial save rejected.' }, { ok: false, status: 409 })],
  ['unsuccessful 200', () => jsonResponse({ success: false, error: 'Financial save rejected.' })],
  ['transport error', () => Promise.reject(new Error('Financial save rejected.'))],
])('failed fact save keeps the draft and shows an error by the action without false success: %s', async (_name, failedResponse) => {
  const save = deferred();
  vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
    if (options.method === 'PUT') return save.promise;
    return Promise.resolve(String(input).endsWith('/triage/opp-1') ? jsonResponse(detailResponse()) : jsonResponse(queueResponse({ rows: [queueRow()], total: 1 })));
  }));
  renderInbox(); fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
  const drawer = await screen.findByRole('dialog');
  fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: 'Retain this draft' } });
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save verified fact' }));
  await act(async () => save.resolve(failedResponse()));
  const error = await within(drawer).findByRole('alert');
  expect(error).toHaveTextContent('Financial save rejected.');
  expect(error.closest('form')).toContainElement(within(drawer).getByRole('button', { name: 'Save verified fact' }));
  expect(within(drawer).getByLabelText('Verified fact value')).toHaveValue('Retain this draft');
  expect(within(drawer).queryByText(/saved\./i)).not.toBeInTheDocument();
  fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: 'Retry draft' } });
  expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument();
});

test('a server-confirmed save with failed detail refresh explicitly distinguishes saved data from stale display', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
    if (options.method === 'PUT') return jsonResponse({ success: true });
    if (String(input).endsWith('/triage/opp-1')) { reads += 1; return reads === 1 ? jsonResponse(detailResponse()) : jsonResponse({ error: 'Detail refresh unavailable.' }, { ok: false, status: 503 }); }
    return jsonResponse(queueResponse({ rows: [queueRow()], total: 1 }));
  }));
  renderInbox(); fireEvent.click(await screen.findByRole('button', { name: 'Open Evergreen Fire Protection' }));
  const drawer = await screen.findByRole('dialog');
  fireEvent.change(within(drawer).getByLabelText('Verified fact value'), { target: { value: 'Persisted seller' } });
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save verified fact' }));
  expect(await within(drawer).findByText(/Seller name saved\. Reload to view the saved value/)).toBeVisible();
  expect(within(drawer).getByRole('alert')).toHaveTextContent('Detail refresh unavailable.');
});

describe('Criteria-grouped Acquisition Inbox', () => {
  const mustHaves = (overrides = {}) => [
    { id: 'profit', outcome: 'pass', observed: 420000, limit: { min: 300000, max: 750000 } },
    { id: 'multiple', outcome: 'pass', observed: 3.2, limit: { max: 4 } },
    { id: 'price', outcome: 'pass', observed: 1344000, limit: { max: 2000000 } },
    { id: 'revenue', outcome: 'pass', observed: 1800000, limit: { min: 1000000, max: 5000000 } },
    { id: 'age', outcome: 'pass', observed: 12, limit: { min: 5 } },
    { id: 'geography', outcome: 'pass', observed: 'Phoenix, AZ | AZ', targetStates: ['AZ', 'CA', 'NV'] },
    { id: 'industry', outcome: 'pass', observed: 'Desert HVAC' },
    { id: 'gates', outcome: 'pass', observed: 0 },
  ].map((entry) => ({ ...entry, ...(overrides[entry.id] || {}) }));
  const criteriaRow = (overrides = {}) => queueRow({
    industry: 'HVAC', criteriaCurrent: true, autoPursueBlocker: '',
    criteriaGroup: 'review',
    criteriaResult: { mustHaves: mustHaves(), failed: [], unknown: [] },
    ...overrides,
  });
  const autoRow = criteriaRow({ opportunityId: 'auto-1', name: 'Auto Air', criteriaGroup: 'auto' });
  const reviewRow = criteriaRow({
    opportunityId: 'review-1', name: 'Review Air', criteriaGroup: 'auto', autoPursueBlocker: 'generic_mailbox',
  });
  const needsInfoRow = criteriaRow({
    opportunityId: 'info-1', name: 'Info Air', criteriaGroup: 'needs-info',
    criteriaResult: { mustHaves: mustHaves({ profit: { outcome: 'unknown', observed: null } }), failed: [], unknown: ['profit'] },
  });
  const nearMissRow = criteriaRow({
    opportunityId: 'near-1', name: 'Near Air', criteriaGroup: 'near-miss',
    criteriaResult: { mustHaves: mustHaves({ multiple: { outcome: 'fail', observed: 5.1 } }), failed: ['multiple'], unknown: [] },
  });
  const areas = () => [
    { id: 'action-preview', rows: [], total: 0, counts: {} },
    { id: 'auto-pursue', rows: [autoRow], total: 1, counts: {} },
    { id: 'your-review', rows: [reviewRow], total: 1, counts: {} },
    { id: 'needs-info', rows: [needsInfoRow], total: 1, counts: {} },
    { id: 'near-miss', rows: [nearMissRow], total: 1, counts: {} },
  ];
  const allRows = () => [autoRow, reviewRow, needsInfoRow, nearMissRow];
  const autoStatus = (overrides = {}) => ({
    success: true, mode: 'canary', dailyCap: 1, todayCommands: 1, warmup: { ready: true }, latestRun: null, ...overrides,
  });
  function stubCriteriaFetch({ status = autoStatus(), writes = [], digest = digestProjection() } = {}) {
    const fetchMock = vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (url.includes('/auto-pursue')) {
        return status ? jsonResponse(status) : jsonResponse({ error: 'nope' }, { ok: false, status: 503 });
      }
      if (url.endsWith('/triage/near-1')) return jsonResponse({ success: true, ...detailResponse(nearMissRow) });
      if (url.endsWith('/triage/review-1')) return jsonResponse({ success: true, ...detailResponse(reviewRow) });
      if (url.endsWith('/action')) {
        writes.push({ url, body: JSON.parse(options.body) });
        return jsonResponse({ success: true, action: 'pursue' });
      }
      return jsonResponse(queueResponse({ view: 'inbox', areas: areas(), rows: allRows(), dailyDigest: digest }));
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  test('renders the criteria areas in order with Request SIM', async () => {
    stubCriteriaFetch();
    renderInbox({ initialView: 'inbox' });
    await screen.findByRole('region', { name: 'Pursuing automatically' });
    const headings = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
    expect(headings.slice(0, 5)).toEqual(['Needs Your Action', 'Pursuing automatically', 'Your review', 'Needs info', 'Near misses']);
    expect(screen.queryByRole('region', { name: 'New & Important' })).not.toBeInTheDocument();
    const review = screen.getByRole('region', { name: 'Your review' });
    expect(within(review).getByRole('button', { name: 'Request SIM Review Air' })).toBeEnabled();
    expect(within(review).getByRole('button', { name: 'Watch Review Air' })).toBeEnabled();
    expect(within(review).getByRole('button', { name: 'Pass Review Air' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Pursue / })).not.toBeInTheDocument();
  });

  test('collapses near misses until toggled', async () => {
    stubCriteriaFetch();
    renderInbox({ initialView: 'inbox' });
    const region = await screen.findByRole('region', { name: 'Near misses' });
    expect(within(region).queryByRole('button', { name: 'Open Near Air' })).not.toBeInTheDocument();
    const toggle = within(region).getByRole('button', { name: 'Show near misses (1)' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(within(region).getByRole('button', { name: 'Open Near Air' })).toBeVisible();
    expect(within(region).getByRole('button', { name: 'Hide near misses' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(within(region).getByRole('button', { name: 'Hide near misses' }));
    expect(within(region).queryByRole('button', { name: 'Open Near Air' })).not.toBeInTheDocument();
  });

  test('shows the criteria line and the not-automatic reason', async () => {
    stubCriteriaFetch();
    renderInbox({ initialView: 'inbox' });
    const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
    expect(within(auto).getByText('Profit $420K ✓ · 3.2× ✓ · AZ ✓ · HVAC ✓')).toBeVisible();
    expect(within(auto).queryByText(/Not automatic/)).not.toBeInTheDocument();
    const review = screen.getByRole('region', { name: 'Your review' });
    expect(within(review).getByText('Not automatic: only a generic mailbox')).toBeVisible();
    expect(within(screen.getByRole('region', { name: 'Needs info' })).getByText('Profit not disclosed · 3.2× ✓ · AZ ✓ · HVAC ✓')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Show near misses (1)' }));
    expect(within(screen.getByRole('region', { name: 'Near misses' })).getByText('Profit $420K ✓ · Multiple 5.1× (max 4×) · AZ ✓ · HVAC ✓')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/generic_mailbox|criteria_out_of_date/);
  });

  test.each([
    ['recipient_not_single', 'no single verified broker'],
    ['prior_outreach', 'this broker or deal was contacted before'],
    ['identity_unresolved', 'identity needs review'],
    ['suppressed', 'the broker opted out or bounced'],
    ['criteria_out_of_date', 'criteria out of date'],
    ['criteria_stale', 'facts changed since scoring'],
    ['owner_decision_exists', 'you already decided on this deal'],
    ['crm_stage_advanced', 'its CRM record is already past SIM requested'],
    ['authority_unavailable', 'broker details could not be checked'],
    ['some_future_code', 'not eligible right now'],
  ])('maps blocker %s without leaking the raw code', async (code, reason) => {
    const row = criteriaRow({ opportunityId: 'blocked', name: 'Blocked Air', criteriaGroup: 'auto', autoPursueBlocker: code });
    vi.stubGlobal('fetch', vi.fn(async (input) => (String(input).includes('/auto-pursue')
      ? jsonResponse({ error: 'x' }, { ok: false, status: 503 })
      : jsonResponse(queueResponse({ view: 'inbox', rows: [row], areas: [{ id: 'your-review', rows: [row], total: 1, counts: {} }] })))));
    renderInbox({ initialView: 'inbox' });
    const review = await screen.findByRole('region', { name: 'Your review' });
    expect(within(review).getByText(`Not automatic: ${reason}`)).toBeVisible();
    expect(review.textContent).not.toContain(code);
  });

  test('omits the criteria line when there is no criteria result', async () => {
    const row = criteriaRow({ opportunityId: 'plain', name: 'Plain Air', criteriaResult: null });
    stubCriteriaFetch();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ view: 'inbox', rows: [row],
      areas: [{ id: 'your-review', rows: [row], total: 1, counts: {} }] }))));
    renderInbox({ initialView: 'inbox' });
    const review = await screen.findByRole('region', { name: 'Your review' });
    expect(within(review).getByText('Plain Air')).toBeVisible();
    expect(review.textContent).not.toMatch(/✓|not disclosed/);
  });

  test('confirms before requesting on a near miss', async () => {
    const writes = [];
    stubCriteriaFetch({ writes });
    renderInbox({ initialView: 'inbox' });
    fireEvent.click(await screen.findByRole('button', { name: 'Show near misses (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Request SIM Near Air' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('This deal misses the multiple limit. Request the SIM anyway?')).toBeVisible();
    expect(writes).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(writes).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Request SIM Near Air' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Request SIM' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].url).toContain('/triage/near-1/action');
    expect(writes[0].body).toEqual(expect.objectContaining({ action: 'pursue', scoreFingerprint: 'fingerprint-1' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  test('a non-near-miss Request SIM records without a confirm', async () => {
    const writes = [];
    stubCriteriaFetch({ writes });
    renderInbox({ initialView: 'inbox' });
    fireEvent.click(await screen.findByRole('button', { name: 'Request SIM Review Air' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(writes[0].body.action).toBe('pursue');
  });

  test.each([
    ['multiple', { outcome: 'fail', observed: 3.9, limit: { max: 3.5 } }, 'Profit $420K ✓ · Multiple 3.9× (max 3.5×) · AZ ✓ · HVAC ✓'],
    ['profit', { outcome: 'fail', observed: 250000, limit: { min: 275000, max: 600000 } }, 'Profit $250K (min $275K) · 3.2× ✓ · AZ ✓ · HVAC ✓'],
    ['profit', { outcome: 'fail', observed: 900000, limit: { min: 275000, max: 600000 } }, 'Profit $900K (max $600K) · 3.2× ✓ · AZ ✓ · HVAC ✓'],
    ['geography', { outcome: 'fail', observed: 'Austin | TX', targetStates: ['AZ', 'CA'] }, 'Profit $420K ✓ · 3.2× ✓ · Location TX (target: AZ, CA) · HVAC ✓'],
    ['profit', { outcome: 'fail', observed: 1300000, limit: { min: 350000, max: 1250000 } }, 'Profit $1.3M (max $1.25M) · 3.2× ✓ · AZ ✓ · HVAC ✓'],
    ['price', { outcome: 'fail', observed: 2250000, limit: { max: 2000000 } }, 'Profit $420K ✓ · 3.2× ✓ · Price $2.25M (max $2M) · AZ ✓ · HVAC ✓'],
    ['price', { outcome: 'fail', observed: 2001000, limit: { max: 2000000 } }, 'Profit $420K ✓ · 3.2× ✓ · Price $2.001M (max $2M) · AZ ✓ · HVAC ✓'],
    ['revenue', { outcome: 'fail', observed: 700000, limit: { min: 1000000, max: 5000000 } }, 'Profit $420K ✓ · 3.2× ✓ · Revenue $700K (min $1M) · AZ ✓ · HVAC ✓'],
    ['revenue', { outcome: 'unknown', observed: null, limit: { min: 1000000, max: 5000000 } }, 'Profit $420K ✓ · 3.2× ✓ · Revenue not disclosed · AZ ✓ · HVAC ✓'],
    ['age', { outcome: 'fail', observed: 2, limit: { min: 5 } }, 'Profit $420K ✓ · 3.2× ✓ · 2 years in business (min 5) · AZ ✓ · HVAC ✓'],
    ['age', { outcome: 'fail', observed: null, limit: { min: 5 } }, 'Profit $420K ✓ · 3.2× ✓ · Under 5 years in business · AZ ✓ · HVAC ✓'],
    ['geography', { outcome: 'pass', observed: 'Austin | TX', ownerDecides: true }, 'Profit $420K ✓ · 3.2× ✓ · TX (outside your target states) · HVAC ✓'],
    ['price', { outcome: 'pass', observed: 1500000, ownerDecides: true, note: 'Asking price lists two amounts' }, 'Profit $420K ✓ · 3.2× ✓ · Asking price lists two amounts · AZ ✓ · HVAC ✓'],
    ['price', { outcome: 'unknown', observed: null, ownerDecides: true, note: 'Asking price lists two amounts', limit: { max: 2000000 } }, 'Profit $420K ✓ · 3.2× ✓ · Asking price lists two amounts · AZ ✓ · HVAC ✓'],
    ['profit', { outcome: 'pass', observed: 420000, ownerDecides: true, note: 'Sources disagree on annual profit' }, 'Sources disagree on annual profit · 3.2× ✓ · AZ ✓ · HVAC ✓'],
    ['price', { outcome: 'fail', observed: 2400000, ownerDecides: true, note: 'Asking price lists two amounts', limit: { max: 2000000 } }, 'Profit $420K ✓ · 3.2× ✓ · Price $2.4M (max $2M) · Asking price lists two amounts · AZ ✓ · HVAC ✓'],
  ])('renders the %s rule from the limits the server sent', async (id, entry, text) => {
    const row = criteriaRow({ opportunityId: 'rule', name: 'Rule Air', criteriaGroup: 'review',
      criteriaResult: { mustHaves: mustHaves({ [id]: entry }), failed: [id], unknown: [] } });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ view: 'inbox', rows: [row],
      areas: [{ id: 'your-review', rows: [row], total: 1, counts: {} }] }))));
    renderInbox({ initialView: 'inbox' });
    expect(await within(await screen.findByRole('region', { name: 'Your review' })).findByText(text)).toBeVisible();
  });

  test('older rows without limits render the failed value without a parenthetical', async () => {
    const bare = (entry) => { const { limit: _limit, targetStates: _targetStates, ...rest } = entry; return rest; };
    const row = criteriaRow({ opportunityId: 'old', name: 'Old Air', criteriaGroup: 'review',
      criteriaResult: { mustHaves: mustHaves({ multiple: { outcome: 'fail', observed: 5.1 } }).map(bare), failed: ['multiple'], unknown: [] } });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(queueResponse({ view: 'inbox', rows: [row],
      areas: [{ id: 'your-review', rows: [row], total: 1, counts: {} }] }))));
    renderInbox({ initialView: 'inbox' });
    const review = await screen.findByRole('region', { name: 'Your review' });
    expect(within(review).getByText('Profit $420K ✓ · Multiple 5.1× · AZ ✓ · HVAC ✓')).toBeVisible();
    expect(review.textContent).not.toMatch(/\((min|max|target)/);
  });

  test('a near miss opened in the drawer asks before Request SIM', async () => {
    const writes = [];
    stubCriteriaFetch({ writes });
    renderInbox({ initialView: 'inbox' });
    fireEvent.click(await screen.findByRole('button', { name: 'Show near misses (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Near Air' }));
    const drawer = await screen.findByRole('dialog', { name: /Near Air/ });
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Request SIM Near Air' }));
    const confirm = within(drawer).getByRole('group', { name: 'Confirm Request SIM' });
    expect(within(confirm).getByText('This deal misses the multiple limit. Request the SIM anyway?')).toBeVisible();
    expect(writes).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(within(drawer).queryByRole('group', { name: 'Confirm Request SIM' })).not.toBeInTheDocument();
    expect(writes).toHaveLength(0);

    fireEvent.click(within(drawer).getByRole('button', { name: 'Request SIM Near Air' }));
    fireEvent.click(within(within(drawer).getByRole('group', { name: 'Confirm Request SIM' })).getByRole('button', { name: 'Request SIM' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].url).toContain('/triage/near-1/action');
    expect(writes[0].body).toEqual(expect.objectContaining({ action: 'pursue' }));
  });

  test('a non-near-miss opened in the drawer requests without a confirm', async () => {
    const writes = [];
    stubCriteriaFetch({ writes });
    renderInbox({ initialView: 'inbox' });
    fireEvent.click(await screen.findByRole('button', { name: 'Open Review Air' }));
    const drawer = await screen.findByRole('dialog', { name: /Review Air/ });
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Request SIM Review Air' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(within(drawer).queryByRole('group', { name: 'Confirm Request SIM' })).not.toBeInTheDocument();
  });

  test('shows the mode badge and today count', async () => {
    stubCriteriaFetch({ status: autoStatus({ mode: 'canary', dailyCap: 1, todayCommands: 1 }) });
    renderInbox({ initialView: 'inbox' });
    const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
    expect(await within(auto).findByText('Test')).toBeVisible();
    expect(within(auto).getByText('1 of 1 today')).toBeVisible();
  });

  test.each([
    ['off', 'Off — would Pursue', false], ['shadow', 'Shadow', false], ['active', 'On', true],
  ])('mode %s reads %s', async (mode, label, counted) => {
    stubCriteriaFetch({ status: autoStatus({ mode, dailyCap: 3, todayCommands: 2 }) });
    renderInbox({ initialView: 'inbox' });
    const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
    expect(await within(auto).findByText(label)).toBeVisible();
    if (counted) expect(within(auto).getByText('2 of 3 today')).toBeVisible();
    else expect(within(auto).queryByText(/of 3 today/)).not.toBeInTheDocument();
  });

  test('renders the group without a badge when the status request fails', async () => {
    stubCriteriaFetch({ status: null });
    renderInbox({ initialView: 'inbox' });
    const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
    await waitFor(() => expect(globalThis.fetch.mock.calls.some(([url]) => String(url).includes('/auto-pursue'))).toBe(true));
    expect(within(auto).getByText('Auto Air')).toBeVisible();
    expect(within(auto).queryByText(/today|Shadow|Test|^On$|would Pursue/)).not.toBeInTheDocument();
  });

  test('read-only users see no action buttons', async () => {
    stubCriteriaFetch();
    renderInbox({ initialView: 'inbox', readOnly: true });
    await screen.findByRole('region', { name: 'Your review' });
    expect(screen.queryByRole('button', { name: /^(Request SIM|Pursue|Watch|Pass) / })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show near misses (1)' }));
    expect(screen.getByRole('button', { name: 'Open Near Air' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Request SIM/ })).not.toBeInTheDocument();
  });

  describe('stopping automatic SIM requests', () => {
    const todayPursued = [
      { opportunityId: 'pursued-1', name: 'Pursued Air' },
      { opportunityId: 'pursued-2', name: 'Pursued Heat' },
    ];
    const stopReport = { opportunity: { id: 'pursued-1' },
      actions: { canStop: true, campaignId: 'campaign-1', expectedRowVersion: 4, expectedTerminalRevision: 0 } };
    function stubStopFetch({ writes = [], statuses = [], report = stopReport, stopResult } = {}) {
      return stubCriteriaFetchWith(async (url, options) => {
        if (url.includes('/auto-pursue')) {
          statuses.push(url);
          return jsonResponse(autoStatus({ todayPursued }));
        }
        if (url.endsWith('/triage/pursued-1/cim-release')) return jsonResponse(report);
        if (url.endsWith('/triage/pursued-1/cim-release/stop')) {
          writes.push({ url, method: options.method, body: JSON.parse(options.body) });
          return stopResult || jsonResponse({ success: true, ok: true, report: { actions: { canStop: false } } });
        }
        return null;
      });
    }
    function stubCriteriaFetchWith(handler) {
      const fallback = stubCriteriaFetch();
      const fetchMock = vi.fn(async (input, options = {}) => {
        const handled = await handler(String(input), options);
        return handled || fallback(input, options);
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    test("Pursuing automatically header lists today's automatic SIM requests with Stop buttons", async () => {
      stubStopFetch();
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      const list = await within(auto).findByRole('list', { name: 'SIM requested automatically today' });
      expect(within(list).getByText('Pursued Air')).toBeVisible();
      expect(within(list).getByText('Pursued Heat')).toBeVisible();
      expect(within(list).getByRole('button', { name: 'Stop SIM request to Pursued Air' })).toBeEnabled();
      expect(within(list).getAllByRole('button')).toHaveLength(2);
      expect(within(list).getAllByText('Stop SIM request')).toHaveLength(2);
      expect(within(list).getByRole('button', { name: 'Stop SIM request to Pursued Heat' })).toBeEnabled();
    });

    test('Stop SIM request confirms then POSTs to cim-release/stop', async () => {
      const writes = [];
      const statuses = [];
      stubStopFetch({ writes, statuses });
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Stop SIM request to Pursued Air' }));
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(confirm).toHaveBeenCalledWith('Stop the SIM request to Pursued Air? No more emails will be sent.');
      expect(writes[0]).toEqual({
        url: '/api/admin/deal-hunter/triage/pursued-1/cim-release/stop',
        method: 'POST',
        body: expect.objectContaining({ campaignId: 'campaign-1', expectedRowVersion: 4,
          expectedTerminalRevision: 0, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }),
      });
      await waitFor(() => expect(statuses.length).toBeGreaterThan(1));
      expect(await within(auto).findByText('Stopped')).toBeVisible();
    });

    test('declining the confirmation sends nothing', async () => {
      const writes = [];
      const fetchMock = stubStopFetch({ writes });
      vi.spyOn(window, 'confirm').mockReturnValue(false);
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Stop SIM request to Pursued Air' }));
      expect(window.confirm).toHaveBeenCalledTimes(1);
      expect(writes).toHaveLength(0);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/cim-release'))).toBe(false);
    });

    test('says so when the campaign can no longer be stopped', async () => {
      const writes = [];
      stubStopFetch({ writes, report: { opportunity: { id: 'pursued-1' },
        campaign: { id: 'campaign-1', state: 'completed', generation: 1 }, actions: { canStop: false } } });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Stop SIM request to Pursued Air' }));
      expect(await within(auto).findByRole('alert')).toHaveTextContent('Pursued Air can no longer be stopped');
      expect(writes).toHaveLength(0);
    });

    test('says no email is scheduled yet when the release has no campaign', async () => {
      const writes = [];
      stubStopFetch({ writes, report: { opportunity: { id: 'pursued-1' }, campaign: null,
        enrollment: { state: 'waiting' }, actions: { canStop: false } } });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Stop SIM request to Pursued Air' }));
      expect(await within(auto).findByRole('alert')).toHaveTextContent(
        'No email is scheduled yet for Pursued Air; open the deal to review it.');
      expect(within(auto).getByRole('alert')).not.toHaveTextContent('can no longer be stopped');
      expect(writes).toHaveLength(0);
    });

    test('refuses to stop without revision-bound authority', async () => {
      const writes = [];
      stubStopFetch({ writes, report: { opportunity: { id: 'pursued-1' },
        actions: { canStop: true, campaignId: 'campaign-1', expectedRowVersion: 4 } } });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Stop SIM request to Pursued Air' }));
      expect(await within(auto).findByRole('alert')).toHaveTextContent('Unable to stop the Pursue CIM campaign.');
      expect(writes).toHaveLength(0);
    });

    test('does not treat a stop response without a report as success', async () => {
      stubStopFetch({ stopResult: jsonResponse({ success: true, ok: true }) });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Stop SIM request to Pursued Air' }));
      expect(await within(auto).findByRole('alert')).toHaveTextContent('Unable to stop the Pursue CIM campaign.');
      expect(within(auto).queryByText('Stopped')).not.toBeInTheDocument();
    });

    test('shows the server error when the stop is rejected', async () => {
      stubStopFetch({ stopResult: jsonResponse({ success: false, error: 'Campaign authority changed before the stop was saved.' },
        { ok: false, status: 409 }) });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Stop SIM request to Pursued Air' }));
      expect(await within(auto).findByRole('alert')).toHaveTextContent('Campaign authority changed before the stop was saved.');
      expect(within(auto).getByRole('button', { name: 'Stop SIM request to Pursued Air' })).toBeEnabled();
    });

    test('Stop buttons are hidden for viewers', async () => {
      stubStopFetch();
      renderInbox({ initialView: 'inbox', readOnly: true });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      await waitFor(() => expect(globalThis.fetch.mock.calls.some(([url]) => String(url).includes('/auto-pursue'))).toBe(true));
      expect(await within(auto).findByText('Pursued Air')).toBeVisible();
      expect(within(auto).queryByRole('button', { name: /^Stop SIM request/ })).not.toBeInTheDocument();
    });
  });

  describe('Automatic Pursue mode control', () => {
    const runAt = '2026-11-09T15:31:00.000Z';
    const offRun = (overrides = {}) => ({
      id: 'run-1', runKey: 'auto-pursue:2026-11-09:off:0', businessDate: '2026-11-09', mode: 'off',
      status: 'completed', commands: 0, reason: null, createdAt: runAt, completedAt: runAt,
      items: [
        { opportunityId: 'a', outcome: 'would-pursue', reason: 'mode_off' },
        { opportunityId: 'b', outcome: 'would-pursue', reason: 'mode_off' },
        { opportunityId: 'c', outcome: 'blocked', reason: 'recipient_not_single' },
        { opportunityId: 'd', outcome: 'blocked', reason: 'generic_mailbox' },
        { opportunityId: 'e', outcome: 'blocked', reason: 'recipient_not_single' },
        { opportunityId: 'f', outcome: 'skipped', reason: 'blocked_earlier_today' },
      ],
      ...overrides,
    });
    const warmup = (overrides = {}) => ({ totalDecisions: 7, autoDecisions: 3, autoUnchangedRate: 1, ready: false, ...overrides });
    function stubModeFetch({ status = autoStatus({ mode: 'off', dailyCap: 0, todayCommands: 0, warmup: warmup() }),
      statusAfter = null, writes = [], statusCalls = [], modeResult } = {}) {
      const fallback = stubCriteriaFetch();
      const fetchMock = vi.fn(async (input, options = {}) => {
        const url = String(input);
        if (url.endsWith('/auto-pursue/mode')) {
          writes.push({ url, method: options.method, body: JSON.parse(options.body) });
          return modeResult || jsonResponse({ success: true, ok: true, activation: { mode: JSON.parse(options.body).mode } });
        }
        if (url.endsWith('/auto-pursue')) {
          statusCalls.push(url);
          return jsonResponse(writes.length && statusAfter ? statusAfter : status);
        }
        return fallback(input, options);
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    test('summarizes the last automatic check in plain words', async () => {
      stubModeFetch({ status: autoStatus({ mode: 'off', dailyCap: 0, todayCommands: 0, warmup: warmup(), latestRun: offRun() }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Last check Nov 9, 7:31 AM PT: would Pursue 2, not automatic 3, held back 1.')).toBeVisible();
      const reasons = within(auto).getByRole('list', { name: 'Why deals were not automatic' });
      expect(within(reasons).getAllByRole('listitem').map((item) => item.textContent))
        .toEqual(['no single verified broker: 2', 'blocked earlier today: 1', 'only a generic mailbox: 1']);
      expect(auto.textContent).not.toMatch(/recipient_not_single|generic_mailbox|blocked_earlier_today|mode_off/);
    });

    test('counts requests, not would-Pursue, for a mode that records them', async () => {
      const run = offRun({ mode: 'canary', items: [{ opportunityId: 'a', outcome: 'pursued', enrollmentState: 'campaign-created' }] });
      stubModeFetch({ status: autoStatus({ warmup: warmup({ ready: true }), latestRun: run }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Last check Nov 9, 7:31 AM PT: requested 1, not automatic 0.')).toBeVisible();
      expect(within(auto).queryByRole('list', { name: 'Why deals were not automatic' })).not.toBeInTheDocument();
    });

    test.each([
      [null, 'No automatic check has run yet. Checks run after the weekday 7:30 AM PT Sheet sync.'],
      [{ mode: 'shadow', reason: 'fingerprints_unavailable', items: [] }, 'Last check Nov 9, 7:31 AM PT could not confirm deals against a fresh Sheet refresh, so no deals were checked.'],
      [{ status: 'failed', reason: 'inbox_unavailable', items: [] }, 'Last check Nov 9, 7:31 AM PT did not finish. The next weekday check will try again.'],
    ])('explains a missing or incomplete check (%#)', async (overrides, text) => {
      stubModeFetch({ status: autoStatus({ mode: 'off', warmup: warmup(), latestRun: overrides ? offRun(overrides) : null }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText(text)).toBeVisible();
    });

    test('shows warm-up progress toward Test and On', async () => {
      stubModeFetch();
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Warm-up before Test or On: 7 of 25 decisions · 3 of 10 top-match decisions · 100% matched (95% needed).')).toBeVisible();
    });

    test('leaves out the match rate until there is a top-match decision, and says when warm-up is done', async () => {
      stubModeFetch({ status: autoStatus({ mode: 'off', warmup: warmup({ totalDecisions: 2, autoDecisions: 0, autoUnchangedRate: 0 }) }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Warm-up before Test or On: 2 of 25 decisions · 0 of 10 top-match decisions.')).toBeVisible();
      cleanup();
      stubModeFetch({ status: autoStatus({ mode: 'shadow', warmup: warmup({ totalDecisions: 30, autoDecisions: 12, autoUnchangedRate: 1, ready: true }) }) });
      renderInbox({ initialView: 'inbox' });
      const again = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(again).findByText('Warm-up complete.')).toBeVisible();
    });

    test('switches to Shadow only after the exact typed confirmation', async () => {
      const writes = [];
      const statusCalls = [];
      stubModeFetch({ writes, statusCalls, statusAfter: autoStatus({ mode: 'shadow', dailyCap: 0, todayCommands: 0, warmup: warmup() }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(within(auto).queryByRole('button', { name: /Test|On$/ })).not.toBeInTheDocument();
      fireEvent.click(await within(auto).findByRole('button', { name: 'Switch to Shadow' }));
      const panel = within(auto).getByRole('group', { name: 'Confirm Shadow mode' });
      expect(panel).toHaveTextContent('never records a Pursue or sends email');
      const confirm = within(panel).getByRole('button', { name: 'Confirm Shadow' });
      expect(confirm).toBeDisabled();
      const phrase = within(panel).getByRole('textbox', { name: 'Type ACTIVATE AUTO PURSUE SHADOW to confirm' });
      fireEvent.change(phrase, { target: { value: 'activate auto pursue shadow' } });
      expect(confirm).toBeDisabled();
      fireEvent.change(phrase, { target: { value: 'ACTIVATE AUTO PURSUE SHADOW' } });
      fireEvent.change(within(panel).getByRole('textbox', { name: 'Reason (optional)' }), { target: { value: 'Rehearse before canary' } });
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);
      await waitFor(() => expect(within(auto).queryByRole('group', { name: 'Confirm Shadow mode' })).not.toBeInTheDocument());
      expect(writes).toEqual([{ url: '/api/admin/deal-hunter/auto-pursue/mode', method: 'POST',
        body: { mode: 'shadow', confirmation: 'ACTIVATE AUTO PURSUE SHADOW', reason: 'Rehearse before canary' } }]);
      expect(await within(auto).findByText('Shadow')).toBeVisible();
      expect(statusCalls.length).toBeGreaterThanOrEqual(2);
      expect(within(auto).getByRole('button', { name: 'Turn off Automatic Pursue' })).toBeEnabled();
    });

    test('turns off with its own confirmation phrase', async () => {
      const writes = [];
      stubModeFetch({ writes, status: autoStatus({ mode: 'shadow', dailyCap: 0, todayCommands: 0, warmup: warmup() }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Turn off Automatic Pursue' }));
      const panel = within(auto).getByRole('group', { name: 'Confirm Off mode' });
      fireEvent.change(within(panel).getByRole('textbox', { name: 'Type SET AUTO PURSUE OFF to confirm' }), { target: { value: 'SET AUTO PURSUE OFF' } });
      fireEvent.click(within(panel).getByRole('button', { name: 'Confirm Off' }));
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0].body).toEqual({ mode: 'off', confirmation: 'SET AUTO PURSUE OFF', reason: '' });
    });

    test('offers Turn off from Test or On, set elsewhere', async () => {
      stubModeFetch({ status: autoStatus({ mode: 'active', dailyCap: 3, todayCommands: 0, warmup: warmup({ ready: true }) }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByRole('button', { name: 'Turn off Automatic Pursue' })).toBeEnabled();
      expect(within(auto).queryByRole('button', { name: 'Switch to Shadow' })).not.toBeInTheDocument();
    });

    test('keeps the panel open and shows the server error when the change is refused', async () => {
      stubModeFetch({ modeResult: jsonResponse({ success: false, error: 'Type ACTIVATE AUTO PURSUE SHADOW to confirm.' }, { ok: false, status: 400 }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Switch to Shadow' }));
      const panel = within(auto).getByRole('group', { name: 'Confirm Shadow mode' });
      fireEvent.change(within(panel).getByRole('textbox', { name: 'Type ACTIVATE AUTO PURSUE SHADOW to confirm' }), { target: { value: 'ACTIVATE AUTO PURSUE SHADOW' } });
      fireEvent.click(within(panel).getByRole('button', { name: 'Confirm Shadow' }));
      expect(await within(panel).findByRole('alert')).toHaveTextContent('Type ACTIVATE AUTO PURSUE SHADOW to confirm.');
      expect(within(panel).getByRole('button', { name: 'Confirm Shadow' })).toBeEnabled();
    });

    test('Cancel closes the panel without a write', async () => {
      const writes = [];
      stubModeFetch({ writes });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Switch to Shadow' }));
      fireEvent.click(within(auto).getByRole('button', { name: 'Cancel' }));
      expect(within(auto).queryByRole('group', { name: 'Confirm Shadow mode' })).not.toBeInTheDocument();
      expect(writes).toEqual([]);
    });


    test('says a check is running, and flags one that never finished', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-09T15:40:00.000Z'));
      try {
        stubModeFetch({ status: autoStatus({ mode: 'shadow', warmup: warmup(),
          latestRun: offRun({ mode: 'shadow', status: 'running', completedAt: null, items: [] }) }) });
        renderInbox({ initialView: 'inbox' });
        const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
        expect(await within(auto).findByText('A check is running now (started Nov 9, 7:31 AM PT).')).toBeVisible();
        expect(auto.textContent).not.toMatch(/would Pursue 0/);
        cleanup();
        vi.setSystemTime(new Date('2026-11-09T17:00:00.000Z'));
        stubModeFetch({ status: autoStatus({ mode: 'shadow', warmup: warmup(),
          latestRun: offRun({ mode: 'shadow', status: 'running', completedAt: null, items: [] }) }) });
        renderInbox({ initialView: 'inbox' });
        const again = await screen.findByRole('region', { name: 'Pursuing automatically' });
        expect(await within(again).findByText('A check started Nov 9, 7:31 AM PT and did not record a result. The next weekday check will try again.')).toBeVisible();
      } finally {
        vi.useRealTimers();
      }
    });

    test.each([
      ['warmup_not_ready', 'warm-up is not complete'],
      ['daily_cap_reached', 'the daily limit was reached'],
    ])('shows held-back deals and why a %s run stopped early', async (code, phrase) => {
      const run = offRun({ mode: 'canary', reason: code, items: [
        { opportunityId: 'a', outcome: 'skipped', reason: code },
        { opportunityId: 'b', outcome: 'skipped', reason: code },
        { opportunityId: 'c', outcome: 'blocked', reason: 'generic_mailbox' },
      ] });
      stubModeFetch({ status: autoStatus({ warmup: warmup(), latestRun: run }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Last check Nov 9, 7:31 AM PT: requested 0, not automatic 1, held back 2.')).toBeVisible();
      expect(within(auto).getByText(`Stopped early: ${phrase}.`)).toBeVisible();
      expect(within(within(auto).getByRole('list', { name: 'Why deals were not automatic' })).getByText(`${phrase}: 2`)).toBeVisible();
      expect(auto.textContent).not.toContain(code);
    });

    test('never rounds the warm-up match rate up to the bar', async () => {
      stubModeFetch({ status: autoStatus({ mode: 'off', warmup: warmup({ totalDecisions: 25, autoDecisions: 19, autoUnchangedRate: 18 / 19 }) }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Warm-up before Test or On: 25 of 25 decisions · 19 of 10 top-match decisions · 94% matched (95% needed).')).toBeVisible();
    });

    test('words lapsed warm-up differently once Test or On is set', async () => {
      stubModeFetch({ status: autoStatus({ mode: 'canary', warmup: warmup() }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Warm-up no longer met: 7 of 25 decisions · 3 of 10 top-match decisions · 100% matched (95% needed).')).toBeVisible();
    });

    test('a double click sends one mode change', async () => {
      const writes = [];
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      stubModeFetch({ writes, modeResult: gate.then(() => jsonResponse({ success: true, ok: true })) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Switch to Shadow' }));
      const panel = within(auto).getByRole('group', { name: 'Confirm Shadow mode' });
      fireEvent.change(within(panel).getByRole('textbox', { name: 'Type ACTIVATE AUTO PURSUE SHADOW to confirm' }), { target: { value: 'ACTIVATE AUTO PURSUE SHADOW' } });
      const confirm = within(panel).getByRole('button', { name: 'Confirm Shadow' });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await waitFor(() => expect(writes).toHaveLength(1));
      await act(async () => { release(); await gate; });
      await waitFor(() => expect(within(auto).queryByRole('group', { name: 'Confirm Shadow mode' })).not.toBeInTheDocument());
      expect(writes).toHaveLength(1);
    });

    test('turning off from On sends mode off', async () => {
      const writes = [];
      stubModeFetch({ writes, status: autoStatus({ mode: 'active', dailyCap: 3, todayCommands: 1, warmup: warmup({ ready: true }) }) });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Turn off Automatic Pursue' }));
      const panel = within(auto).getByRole('group', { name: 'Confirm Off mode' });
      fireEvent.change(within(panel).getByRole('textbox', { name: 'Type SET AUTO PURSUE OFF to confirm' }), { target: { value: 'SET AUTO PURSUE OFF' } });
      fireEvent.click(within(panel).getByRole('button', { name: 'Confirm Off' }));
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0].body.mode).toBe('off');
    });

    test('moves focus into the panel and back to the button on Cancel', async () => {
      stubModeFetch();
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      fireEvent.click(await within(auto).findByRole('button', { name: 'Switch to Shadow' }));
      expect(within(auto).getByRole('textbox', { name: 'Type ACTIVATE AUTO PURSUE SHADOW to confirm' })).toHaveFocus();
      fireEvent.click(within(auto).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(within(auto).getByRole('button', { name: 'Switch to Shadow' })).toHaveFocus());
    });

    test('viewers see the summary but no mode buttons', async () => {
      stubModeFetch({ status: autoStatus({ mode: 'off', warmup: warmup(), latestRun: offRun() }) });
      renderInbox({ initialView: 'inbox', readOnly: true });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      expect(await within(auto).findByText('Last check Nov 9, 7:31 AM PT: would Pursue 2, not automatic 3, held back 1.')).toBeVisible();
      expect(within(auto).queryByRole('button', { name: 'Switch to Shadow' })).not.toBeInTheDocument();
      expect(within(auto).queryByRole('button', { name: 'Turn off Automatic Pursue' })).not.toBeInTheDocument();
    });

    test('shows no control when the status cannot be read', async () => {
      stubCriteriaFetch({ status: null });
      renderInbox({ initialView: 'inbox' });
      const auto = await screen.findByRole('region', { name: 'Pursuing automatically' });
      await waitFor(() => expect(globalThis.fetch.mock.calls.some(([url]) => String(url).includes('/auto-pursue'))).toBe(true));
      const statusCall = globalThis.fetch.mock.results.find((_, index) => String(globalThis.fetch.mock.calls[index][0]).includes('/auto-pursue'));
      await act(async () => { const response = await statusCall.value; await response.json(); await Promise.resolve(); });
      expect(within(auto).queryByRole('button', { name: 'Switch to Shadow' })).not.toBeInTheDocument();
      expect(within(auto).queryByText(/Last check|No automatic check/)).not.toBeInTheDocument();
    });
  });
});

describe('Broker replies in Needs Your Action', () => {
  const PURSUING = '/api/admin/deal-hunter/pursuing';
  const GMAIL = 'https://mail.google.com/mail/?authuser=owner%40example.com#all/thread-1';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const pursuedRow = (overrides = {}) => ({
    opportunityId: 'pursued-1', name: 'Acme Plumbing', crmSubmissionId: 'crm-1',
    stage: 'cim-requested', stageLabel: 'SIM requested', stageSince: '2026-11-02T15:00:00.000Z', stageSource: 'evidence',
    lastReplyAt: '2026-11-03T15:00:00.000Z',
    needsAction: { reason: 'reply', at: '2026-11-03T15:00:00.000Z', replyId: 'reply-1', classification: 'reply' },
    simDocuments: [], latestEventId: 'evt-1', release: { status: null, canStop: false, campaign: null },
    passedInDealHunter: false, opportunityActive: true, gmailThreadUrl: GMAIL,
    ...overrides,
  });
  const bounceRow = (overrides = {}) => pursuedRow({
    opportunityId: 'bounced-1', name: 'Bounced Heating',
    needsAction: { reason: 'bounce', at: '2026-11-03T15:00:00.000Z', replyId: 'bounce-1', classification: 'bounce' },
    ...overrides,
  });
  const pursuingPage = (rows) => ({ success: true, counts: { needsAction: rows.length, byStage: {} }, rows, truncated: false });
  const emptyAction = () => queueResponse({ view: 'inbox', areas: [{ id: 'action-preview', rows: [], total: 0, counts: {} }], rows: [] });

  function stubInboxWithPursuing({ pursuing, writes = {}, queue = emptyAction() }) {
    const fetchMock = vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (options.method === 'POST' && url.startsWith(PURSUING)) {
        const handler = writes[url.slice(PURSUING.length)];
        return handler ? handler(typeof options.body === 'string' ? JSON.parse(options.body) : options.body) : jsonResponse({ success: false, error: 'Unexpected' }, { ok: false, status: 404 });
      }
      if (url.startsWith(PURSUING)) return typeof pursuing === 'function' ? pursuing(url) : pursuing;
      if (url.includes('/auto-pursue')) return jsonResponse({ error: 'nope' }, { ok: false, status: 503 });
      return jsonResponse(queue);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  const postsTo = (fetchMock, suffix) => fetchMock.mock.calls.filter(([url, options]) => options?.method === 'POST' && String(url).endsWith(suffix));

  test('Needs Your Action lists a Gmail reply with Open in Gmail and the reply-type control', async () => {
    const fetchMock = stubInboxWithPursuing({ pursuing: jsonResponse(pursuingPage([pursuedRow()])) });
    renderInbox({ initialView: 'inbox' });

    const block = await screen.findByRole('list', { name: 'Broker replies' });
    const region = screen.getByRole('region', { name: 'Needs Your Action' });
    expect(region).toContainElement(block);
    expect(within(region).getByText('Broker replies')).toBeVisible();
    expect(within(block).getByText('Acme Plumbing')).toBeVisible();
    expect(within(block).getByText(/^Replied Nov 3, 2026$/)).toBeVisible();
    const gmail = within(block).getByRole('link', { name: 'Open in Gmail' });
    expect(gmail).toHaveAttribute('href', GMAIL);
    expect(gmail).toHaveAttribute('target', '_blank');
    expect(gmail).toHaveAttribute('rel', 'noopener noreferrer');
    const group = within(block).getByRole('group', { name: 'Reply type for Acme Plumbing' });
    for (const label of ['NDA requested', 'SIM received', 'Not available', 'Question', 'Other']) {
      expect(within(group).getByRole('button', { name: label })).toBeVisible();
    }
    expect(within(region).getByRole('link', { name: 'All pursued deals →' })).toHaveAttribute('href', '/admin/deal-hunter?view=pursued');
    expect(fetchMock.mock.calls.some(([url]) => String(url) === `${PURSUING}?stage=needs-action`)).toBe(true);
  });

  test('one click records the reply type and the row stays until the next refresh', async () => {
    const after = pursuedRow({ stage: 'nda-sent', stageLabel: 'NDA', latestEventId: 'evt-2', needsAction: null });
    const fetchMock = stubInboxWithPursuing({
      pursuing: jsonResponse(pursuingPage([pursuedRow()])),
      writes: { '/pursued-1/reply-type': () => jsonResponse({ success: true, row: after }) },
    });
    renderInbox({ initialView: 'inbox' });

    const block = await screen.findByRole('list', { name: 'Broker replies' });
    fireEvent.click(within(block).getByRole('button', { name: 'NDA requested' }));
    expect(await within(block).findByText(/^Recorded: NDA requested\./)).toBeVisible();
    expect(JSON.parse(postsTo(fetchMock, '/reply-type')[0][1].body)).toEqual({
      replyType: 'nda-requested', expectedLatestEventId: 'evt-1', acknowledgedReplyId: 'reply-1',
      idempotencyKey: expect.stringMatching(UUID),
    });
    expect(within(block).getByText('Acme Plumbing')).toBeVisible();
  });

  describe('SIM received opens the upload panel', () => {
    const simReceivedRow = () => pursuedRow({ stage: 'cim-received', stageLabel: 'SIM received', latestEventId: 'evt-2', needsAction: null });
    const pdf = (name = 'sim.pdf') => new File(['%PDF-1.4'], name, { type: 'application/pdf' });

    test('recording SIM received opens the upload panel with the input focused; Upload later closes it', async () => {
      stubInboxWithPursuing({
        pursuing: jsonResponse(pursuingPage([pursuedRow()])),
        writes: { '/pursued-1/reply-type': () => jsonResponse({ success: true, row: simReceivedRow() }) },
      });
      renderInbox({ initialView: 'inbox' });

      const block = await screen.findByRole('list', { name: 'Broker replies' });
      fireEvent.click(within(block).getByRole('button', { name: 'SIM received' }));
      const input = await within(block).findByLabelText('SIM file for Acme Plumbing');
      await waitFor(() => expect(input).toHaveFocus());
      expect(within(block).getByText(/^Recorded: SIM received\./)).toBeVisible();
      expect(within(block).queryByRole('link', { name: /Upload the SIM/ })).not.toBeInTheDocument();

      fireEvent.click(within(block).getByRole('button', { name: 'Upload later' }));
      expect(within(block).queryByLabelText('SIM file for Acme Plumbing')).not.toBeInTheDocument();
    });

    test('an upload from the block posts to the SIM route like the tab and shows the upload-OK copy', async () => {
      const uploaded = { ...simReceivedRow(), simDocuments: [{ id: 'doc-1', name: 'sim.pdf', sizeBytes: 8, uploadedAt: '2026-11-04T12:00:00.000Z' }] };
      const fetchMock = stubInboxWithPursuing({
        pursuing: jsonResponse(pursuingPage([pursuedRow()])),
        writes: {
          '/pursued-1/reply-type': () => jsonResponse({ success: true, row: simReceivedRow() }),
          '/pursued-1/sim': () => jsonResponse({ success: true, row: uploaded, stoppedFollowUps: false }),
        },
      });
      renderInbox({ initialView: 'inbox' });

      const block = await screen.findByRole('list', { name: 'Broker replies' });
      fireEvent.click(within(block).getByRole('button', { name: 'SIM received' }));
      const file = pdf();
      fireEvent.change(await within(block).findByLabelText('SIM file for Acme Plumbing'), { target: { files: [file] } });

      expect(await within(block).findByText('SIM uploaded.')).toBeVisible();
      const [url, options] = postsTo(fetchMock, '/sim')[0];
      expect(url).toBe(`${PURSUING}/pursued-1/sim`);
      expect(options.body).toBe(file);
      expect(options.headers).toEqual({
        'Content-Type': 'application/pdf', 'X-File-Name': 'sim.pdf', 'X-Idempotency-Key': expect.stringMatching(UUID),
      });
      expect(within(block).queryByLabelText('SIM file for Acme Plumbing')).not.toBeInTheDocument();
    });

    test('a refused upload shows the spec copy and keeps the panel open', async () => {
      stubInboxWithPursuing({
        pursuing: jsonResponse(pursuingPage([pursuedRow()])),
        writes: {
          '/pursued-1/reply-type': () => jsonResponse({ success: true, row: simReceivedRow() }),
          '/pursued-1/sim': () => jsonResponse({ success: false, code: 'file_too_large', error: 'server words' }, { ok: false, status: 413 }),
        },
      });
      renderInbox({ initialView: 'inbox' });
      const block = await screen.findByRole('list', { name: 'Broker replies' });
      fireEvent.click(within(block).getByRole('button', { name: 'SIM received' }));
      fireEvent.change(await within(block).findByLabelText('SIM file for Acme Plumbing'), { target: { files: [pdf()] } });
      expect(await within(block).findByText('This file is larger than 25 MB.')).toBeVisible();
      expect(within(block).getByLabelText('SIM file for Acme Plumbing')).toBeVisible();
    });

    test('a viewer sees no upload control', async () => {
      stubInboxWithPursuing({ pursuing: jsonResponse(pursuingPage([pursuedRow({ gmailThreadUrl: null })])) });
      renderInbox({ initialView: 'inbox', readOnly: true });
      const block = await screen.findByRole('list', { name: 'Broker replies' });
      expect(within(block).queryByLabelText('SIM file for Acme Plumbing')).not.toBeInTheDocument();
      expect(within(block).queryByRole('button', { name: /Upload/ })).not.toBeInTheDocument();
    });
  });

  test('a bounce shows Bounced {date} and Mark handled', async () => {
    const fetchMock = stubInboxWithPursuing({
      pursuing: jsonResponse(pursuingPage([bounceRow()])),
      writes: { '/bounced-1/acknowledge': () => jsonResponse({ success: true, row: bounceRow({ needsAction: null, latestEventId: 'evt-2' }) }) },
    });
    renderInbox({ initialView: 'inbox' });

    const block = await screen.findByRole('list', { name: 'Broker replies' });
    expect(within(block).getByText('Bounced Nov 3, 2026')).toBeVisible();
    expect(within(block).getByRole('link', { name: 'Open in Gmail' })).toBeVisible();
    expect(within(block).queryByRole('group', { name: /Reply type for/ })).not.toBeInTheDocument();
    fireEvent.click(within(block).getByRole('button', { name: 'Mark handled' }));
    await waitFor(() => expect(postsTo(fetchMock, '/acknowledge')).toHaveLength(1));
    expect(JSON.parse(postsTo(fetchMock, '/acknowledge')[0][1].body)).toEqual({
      acknowledgedReplyId: 'bounce-1', idempotencyKey: expect.stringMatching(UUID),
    });
    await waitFor(() => expect(screen.queryByText('Bounced Heating')).not.toBeInTheDocument());
    expect(screen.queryByRole('list', { name: 'Broker replies' })).not.toBeInTheDocument();
  });

  test('a delisted pursued deal still appears in Broker replies', async () => {
    stubInboxWithPursuing({
      pursuing: jsonResponse(pursuingPage([pursuedRow({ opportunityActive: false, passedInDealHunter: true })])),
    });
    renderInbox({ initialView: 'inbox' });
    const block = await screen.findByRole('list', { name: 'Broker replies' });
    expect(within(block).getByText('Acme Plumbing')).toBeVisible();
    expect(within(block).getByRole('group', { name: 'Reply type for Acme Plumbing' })).toBeVisible();
  });

  test('the empty-area text is hidden while Broker replies has items', async () => {
    stubInboxWithPursuing({ pursuing: jsonResponse(pursuingPage([pursuedRow()])) });
    renderInbox({ initialView: 'inbox' });
    const region = await screen.findByRole('region', { name: 'Needs Your Action' });
    await within(region).findByRole('list', { name: 'Broker replies' });
    expect(within(region).queryByText('No opportunities in this area.')).not.toBeInTheDocument();
  });

  test('rows without needsAction are ignored and the empty-area text stays', async () => {
    stubInboxWithPursuing({ pursuing: jsonResponse(pursuingPage([pursuedRow({ needsAction: null })])) });
    renderInbox({ initialView: 'inbox' });
    const region = await screen.findByRole('region', { name: 'Needs Your Action' });
    await waitFor(() => expect(globalThis.fetch.mock.calls.some(([url]) => String(url).startsWith(PURSUING))).toBe(true));
    expect(within(region).getByText('No opportunities in this area.')).toBeVisible();
    expect(within(region).queryByText('Broker replies')).not.toBeInTheDocument();
  });

  test('a failed pursuing read leaves the inbox unchanged', async () => {
    stubInboxWithPursuing({ pursuing: jsonResponse({ success: false, error: 'boom' }, { ok: false, status: 500 }) });
    renderInbox({ initialView: 'inbox' });
    const region = await screen.findByRole('region', { name: 'Needs Your Action' });
    await waitFor(() => expect(globalThis.fetch.mock.calls.some(([url]) => String(url).startsWith(PURSUING))).toBe(true));
    expect(within(region).getByText('No opportunities in this area.')).toBeVisible();
    expect(within(region).queryByText('Broker replies')).not.toBeInTheDocument();
    expect(within(region).queryByRole('link', { name: 'All pursued deals →' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('a viewer sees replies without write controls or Gmail links', async () => {
    const viewerRow = pursuedRow({ gmailThreadUrl: null, needsAction: { reason: 'reply', at: '2026-11-03T15:00:00.000Z', classification: 'reply' } });
    stubInboxWithPursuing({ pursuing: jsonResponse(pursuingPage([viewerRow, bounceRow({ gmailThreadUrl: null,
      needsAction: { reason: 'bounce', at: '2026-11-03T15:00:00.000Z', classification: 'bounce' } })])) });
    renderInbox({ initialView: 'inbox', readOnly: true });

    const block = await screen.findByRole('list', { name: 'Broker replies' });
    expect(within(block).getByText('Acme Plumbing')).toBeVisible();
    expect(within(block).getByText('Replied Nov 3, 2026')).toBeVisible();
    expect(within(block).getByText('Bounced Nov 3, 2026')).toBeVisible();
    expect(within(block).queryByRole('link', { name: 'Open in Gmail' })).not.toBeInTheDocument();
    expect(within(block).queryByText('Gmail thread not available yet.')).not.toBeInTheDocument();
    expect(within(block).queryByRole('group', { name: /Reply type for/ })).not.toBeInTheDocument();
    expect(within(block).queryByRole('button')).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Needs Your Action' })).getByRole('link', { name: 'All pursued deals →' })).toBeVisible();
  });

  test('an admin row without a Gmail link says so', async () => {
    stubInboxWithPursuing({ pursuing: jsonResponse(pursuingPage([pursuedRow({ gmailThreadUrl: null })])) });
    renderInbox({ initialView: 'inbox' });
    const block = await screen.findByRole('list', { name: 'Broker replies' });
    expect(within(block).getByText('Gmail thread not available yet.')).toBeVisible();
  });

  test('a stop-word reply is listed without extra copy', async () => {
    stubInboxWithPursuing({ pursuing: jsonResponse(pursuingPage([pursuedRow({
      needsAction: { reason: 'reply', at: '2026-11-03T15:00:00.000Z', replyId: 'reply-1', classification: 'stop' } })])) });
    renderInbox({ initialView: 'inbox' });
    const block = await screen.findByRole('list', { name: 'Broker replies' });
    expect(within(block).getByText('Acme Plumbing')).toBeVisible();
    expect(within(block).queryByText('They asked not to be emailed again.')).not.toBeInTheDocument();
  });
});
