// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import OpportunityDrawer from '../src/components/admin/OpportunityDrawer.jsx';

function detailFixture(overrides = {}) {
  return {
    opportunity: {
      opportunityId: 'opp-1',
      name: 'Evergreen Fire Protection',
      fitScore: 86,
      scoreStatus: 'high-fit',
      confidence: 'high',
      completenessScore: 88,
      missingEvidenceCount: 2,
      contradictionCount: 1,
      shouldRemove: false,
      highFit: true,
      geography: { city: 'Sacramento', state: 'CA', label: 'Sacramento, CA' },
      industry: 'Fire protection services',
      financials: { annualProfit: 425000, annualRevenue: 2200000, askingPrice: null, profitMultiple: 4.24 },
      topStrength: 'Recurring inspections support durable demand.',
      topConcern: 'Customer concentration needs validation.',
      workflow: { crmStatus: 'active', cimStatus: 'not-requested' },
      observationFreshness: '2026-08-29T17:00:00.000Z',
      operatorPriority: 'high',
      operatorNote: 'Confirm inspection contract retention.',
      reviewed: true,
      reviewedAt: '2026-08-29T18:00:00.000Z',
      reviewedBy: 'admin@example.com',
      changedSinceReview: false,
      dismissed: false,
      dismissedReason: '',
      scoredAt: '2026-08-29T16:00:00.000Z',
      rulesVersion: 'deal-hunter-fit-v2',
      factEditRevision: { campaignAuthorityRevision: 7, primarySubmissionId: null, submissionFactSnapshot: null },
    },
    effectiveFacts: {
      broker_name: { value: 'Alex Broker', provenance: 'operator', verified: true, actor: 'admin@example.com', note: 'Confirmed by phone.' },
      seller_name: { value: 'Jamie Seller', provenance: 'crm', verified: false, actor: null, note: null },
      management_structure: { value: 'General manager runs daily operations', provenance: 'structured-source', verified: false, actor: null, note: null },
      reason_for_sale: { value: 'Retirement', provenance: 'structured-source', verified: false, actor: null, note: null },
    },
    operatorFacts: [{ id: 'fact-1', field: 'broker_name', value: 'Alex Broker', verified: true, actor: 'admin@example.com', note: 'Confirmed by phone.', updatedAt: '2026-08-29T18:00:00.000Z' }],
    sourceObservations: [
      {
        sourceId: 'sheet', sourceName: 'Deal Hunter Google Sheet', sourceRecordId: 'row-9', observedAt: '2026-08-28T17:00:00.000Z',
        values: { annual_profit: '425000', listing_id: 'sheet-9', listing_url: 'https://broker.example/evergreen' },
        conflicts: [{ field: 'annual_profit', observations: [
          { sourceName: 'Deal Hunter Google Sheet', value: '425000' },
          { sourceName: 'Deal OS', value: '390000' },
        ] }],
      },
      {
        sourceId: 'deal-os', sourceName: 'Deal OS', sourceRecordId: 'listing-42', observedAt: '2026-08-29T17:00:00.000Z',
        values: { annual_profit: '390000', listing_id: 'listing-42' }, conflicts: [],
      },
    ],
    missingCriticalFields: ['broker_email', 'asking_price'],
    listingUrls: ['https://broker.example/evergreen', 'javascript:alert(1)', 'https://user:secret@private.example/listing'],
    score: {
      fitScore: 86,
      scoreStatus: 'high-fit',
      confidence: 'high',
      completenessScore: 88,
      dimensions: [{
        id: 'financial-fit', label: 'Financial fit', contribution: 34,
        evidence: [{
          ruleId: 'profit.in-band', ruleLabel: 'Profit inside target band', evidenceClass: 'observed',
          field: 'annualProfit', value: '425000', observedValue: '$425,000 reported', terms: ['recurring', 'inspection'],
          sourceId: 'sheet', sourceName: 'Deal Hunter Google Sheet', sourceRecordId: 'row-9',
          listingUrl: 'https://broker.example/evergreen', observedAt: '2026-08-28T17:00:00.000Z',
        }],
      }],
      unattributedEvidence: [{
        ruleId: 'market.fragmented', ruleLabel: 'Fragmented market signal', evidenceClass: 'inferred',
        field: 'industry', value: 'fire protection', observedValue: 'regional operators', terms: ['fragmented'],
        sourceId: 'deal-os', sourceName: 'Deal OS', sourceRecordId: 'listing-42', observedAt: '2026-08-29T17:00:00.000Z',
      }],
      gates: [{ ruleId: 'owner.transition', reason: 'Confirm transition support', value: 1 }],
      appliedCaps: [{ ruleId: 'customer.concentration', reason: 'Concentration is unverified', cap: 90 }],
      confidenceReasons: ['Core financial fields are present.'], missingEvidence: ['customerConcentration'],
      summary: { strengths: ['Profit is in range.'], concerns: ['Customer concentration is unknown.'] },
    },
    brokerMaterials: {
      existingRequest: null,
      pursued: true,
      preparationBlockers: [],
      sendBlockers: [],
      warnings: [],
      recipientOptions: [{ recipientContactRef: 'contact-ref-1', email: 'alex@example.com', displayName: 'Alex Broker', provenance: 'structured_source', provenanceLabel: 'Deal Hunter Google Sheet · row-9', primary: true }],
    },
    cimSummary: {
      requests: [{ id: 'cim-1', status: 'draft', updatedAt: '2026-08-28T18:00:00.000Z' }],
      communications: [{ id: 'communication-1', direction: 'inbound', channel: 'email', kind: 'broker-reply', occurredAt: '2026-08-29T18:00:00.000Z', cimRequestId: 'cim-1' }],
    },
    crmSummary: {
      submission: { id: 'crm-1', status: 'review', company: 'Evergreen Fire Protection', sellerName: 'Jamie Seller', sellerEmail: 'jamie@example.com', brokerName: 'Alex Broker', brokerEmail: 'alex@example.com', updatedAt: '2026-08-29T18:00:00.000Z' },
      communications: [
        { id: 'communication-1', direction: 'inbound', channel: 'email', kind: 'broker-reply', occurredAt: '2026-08-29T18:00:00.000Z', cimRequestId: 'cim-1' },
        { id: 'communication-2', direction: 'outbound', channel: 'phone', kind: 'seller-call', occurredAt: '2026-08-28T18:00:00.000Z', cimRequestId: '' },
      ],
      factObservations: [{ field: 'seller_name', value: 'Jamie Seller from CRM', provenance: 'crm' }],
      conflicts: [{ field: 'broker_name', winningProvenance: 'operator', crmValue: 'Alexander Broker' }],
    },
    history: {
      activities: [{ id: 'activity-1', eventType: 'deal-hunter-triage-decision', summary: 'Priority high; marked reviewed', createdAt: '2026-08-29T18:00:00.000Z', actor: 'admin@example.com' }],
      dispositions: [{ id: 'disposition-1', disposition: 'dismissed', reason: 'valuation', note: 'Previously passed.', dismissedAt: '2026-08-27T18:00:00.000Z', dismissedBy: 'reviewer@example.com' }],
      operatorFacts: [{ id: 'fact-1', field: 'broker_name', value: 'Alex Broker', verified: true, actor: 'admin@example.com', note: 'Confirmed by phone.', updatedAt: '2026-08-29T18:00:00.000Z' }],
      operatorState: { priority: 'high', note: 'Confirm inspection contract retention.', reviewed: true, reviewedAt: '2026-08-29T18:00:00.000Z', reviewedBy: 'admin@example.com' },
    },
    ...overrides,
  };
}

function brokerPreparation() {
  return {
    success: true,
    previewOnly: false,
    preparationToken: 'signed.preparation',
    proposalDigest: 'a'.repeat(64),
    preparedAt: '2026-09-01T17:00:00.000Z',
    expiresAt: '2099-09-01T17:15:00.000Z',
    review: {
      opportunity: { canonicalOpportunityId: 'opp-1', displayName: 'Evergreen Fire Protection', sourceLabel: 'Deal Hunter Sheet', pursued: true, current: true },
      recipient: { contactRef: 'contact-ref-1', displayName: 'Jane Broker', email: 'jane@example.test', provenance: 'structured_source' },
      sender: { displayName: 'Mathew Uckele', email: 'buyer@example.test' },
      message: { greeting: 'Hi Jane,', subject: 'CIM request', body: 'Hi Jane,\n\nPlease share the CIM.' },
    },
    recipientOptions: [
      { recipientContactRef: 'contact-ref-1', email: 'jane@example.test', displayName: 'Jane Broker', provenanceLabel: 'Deal Hunter Sheet' },
      { recipientContactRef: 'contact-ref-2', email: 'alex@example.test', displayName: 'Alex Broker', provenanceLabel: 'Current CRM broker' },
    ],
    warnings: [],
    sendBlockers: [],
  };
}

function cimReleaseFixture(overrides = {}) {
  return {
    projectedAt: '2026-10-01T15:05:00.000Z',
    opportunity: { id: 'opp-1', name: 'Evergreen Fire Protection', state: 'active' },
    status: { code: 'awaiting_live_authorization', reason: '', actionRequired: true },
    enrollment: { state: 'campaign-created', reasonCode: '', createdAt: '2026-10-01T15:00:00.000Z' },
    campaign: { id: 'campaign-p8a', generation: 1, state: 'initial-pending', reasonCode: '',
      rowVersion: 4, terminalRevision: 0, policyVersion: 'deal-hunter-cim-autopilot-v1',
      templateVersion: 'template-v1', localExpiryAt: '' },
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
      addressing: { from: 'buyer@example.test', to: ['broker@example.test'],
        cc: ['observer@example.test'], bcc: ['audit@example.test'],
        replyTo: 'reply@example.test' },
      copy: { subject: 'Persisted CIM subject', text: 'Exact persisted body.',
        html: '<p>Exact persisted body.</p>' },
      membership: [{ opportunityId: 'opp-1', campaignId: 'campaign-p8a', touchId: 'touch-p8a' }],
      createdAt: '2026-10-01T15:01:00.000Z', updatedAt: '2026-10-01T15:01:00.000Z',
      providerOutcome: null },
    activation: { id: 'activation-p8a', capability: 'fl04b-enrollment', mode: 'canary',
      status: 'current', expiresAt: '2026-10-02T15:00:00.000Z', matchesCampaign: true },
    liveAuthorization: { id: 'live-authorization-p8a', capability: 'fl04b-initial',
      writerPath: 'pursue-cim-autopilot-initial', status: 'current',
      issuedAt: '2026-10-01T15:02:00.000Z', expiresAt: '2026-10-01T15:17:00.000Z',
      consumedAt: '', withdrawnAt: '' },
    pause: { paused: true, source: 'operations-control', updatedAt: '2026-10-01T15:04:00.000Z' },
    actions: { canStop: true, campaignId: 'campaign-p8a', expectedRowVersion: 4,
      expectedTerminalRevision: 0 },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Opportunity drawer', () => {
  test('links a current CRM record to its existing conversation and documents without inventing a link for an unlinked opportunity', () => {
    const linked = detailFixture();
    render(<OpportunityDrawer detail={linked} onClose={vi.fn()} />);
    expect(screen.getByRole('link', { name: 'Open linked CRM record' }))
      .toHaveAttribute('href', '/admin/crm/crm-1');

    cleanup();
    render(<OpportunityDrawer detail={detailFixture({ crmSummary: { submission: null, communications: [], factObservations: [], conflicts: [] } })} onClose={vi.fn()} />);
    expect(screen.queryByRole('link', { name: 'Open linked CRM record' })).not.toBeInTheDocument();
  });

  test('consolidates the record into the exact acquisition sections with safe provenance-aware content', () => {
    render(<OpportunityDrawer detail={detailFixture()} onClose={vi.fn()} />);

    const dialog = screen.getByRole('dialog', { name: 'Evergreen Fire Protection' });
    for (const section of ['Overview', 'Business & Financials', 'Broker & Seller', 'Score & Evidence', 'Sources', 'CRM/CIM', 'Notes & History']) {
      expect(within(dialog).getByRole('heading', { name: section })).toBeVisible();
    }
    expect(within(dialog).getByText('Alex Broker')).toBeVisible();
    expect(within(dialog).getByText(/Operator verified/)).toBeVisible();
    expect(within(dialog).getAllByText('CRM').length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText('Structured source')).toHaveLength(2);
    expect(within(dialog).getByText(/Deal Hunter Google Sheet reported 425000/)).toBeVisible();
    expect(within(dialog).getByText(/Deal OS reported 390000/)).toBeVisible();
    expect(within(dialog).getByText(/Profit inside target band/)).toBeVisible();
    expect(within(dialog).getByText('Financial fit')).toBeVisible();
    expect(within(dialog).getByText('+34')).toBeVisible();
    expect(within(dialog).getByText(/Scored Aug 29, 2026/)).toBeVisible();
    expect(within(dialog).getByText(/deal-hunter-fit-v2/)).toBeVisible();
    expect(within(dialog).getByText(/Class: Observed · Field: Annual Profit · Value: 425000/)).toBeVisible();
    expect(within(dialog).getByText('Source: Deal Hunter Google Sheet')).toBeVisible();
    expect(within(dialog).getByRole('link', { name: /Open evidence listing/ })).toHaveAttribute('href', 'https://broker.example/evergreen');
    expect(within(dialog).getByText(/Gates: Confirm transition support/)).toBeVisible();
    expect(within(dialog).getByText(/Caps: Concentration is unverified/)).toBeVisible();
    expect(within(dialog).getByText(/Confidence: Core financial fields are present/)).toBeVisible();
    expect(within(dialog).getByText('88%')).toBeVisible();
    expect(within(dialog).getByText('Reviewed · Current')).toBeVisible();
    expect(within(dialog).getByText(/CRM: Active · CIM: Not Requested/)).toBeVisible();
    expect(within(dialog).getByRole('region', { name: 'Pursue next action' })).toHaveTextContent('Review the bounded campaign authorization');
    expect(within(dialog).getByRole('region', { name: 'Pursue next action' })).toHaveTextContent('Approve the verified recipient and campaign policy once');
    expect(within(dialog).getByRole('region', { name: 'Pursue next action' })).toHaveTextContent('does not send or create work');
    expect(within(dialog).getAllByText(/Observed Aug 29, 2026/)).toHaveLength(3);
    expect(within(dialog).getByText(/2 missing evidence · 1 contradiction/)).toBeVisible();
    expect(within(dialog).getByText('Profit is in range.')).toBeVisible();
    expect(within(dialog).getByText('Customer concentration is unknown.')).toBeVisible();
    expect(within(dialog).getByText(/Missing evidence: Customer Concentration/)).toBeVisible();
    expect(within(dialog).getByText(/Fragmented market signal/)).toBeVisible();
    expect(within(dialog).getByText(/Observed value: regional operators/)).toBeVisible();
    expect(within(dialog).getByText(/Terms: fragmented/)).toBeVisible();
    expect(within(dialog).getByText(/Source record: listing-42/)).toBeVisible();
    expect(within(dialog).getByText('sheet-9')).toBeVisible();
    expect(within(dialog).getByText('General manager runs daily operations')).toBeVisible();
    expect(within(dialog).getByText('Retirement')).toBeVisible();
    expect(within(dialog).getByText(/Conflict: Annual Profit/)).toBeVisible();
    expect(within(dialog).getByText(/CRM fact · Seller Name · Jamie Seller from CRM/)).toBeVisible();
    expect(within(dialog).getByText(/CRM conflict · Broker Name · Alexander Broker · Operator wins/)).toBeVisible();
    expect(within(dialog).getAllByText(/Inbound · Email · Broker Reply · Aug 29, 2026/)).toHaveLength(2);
    expect(within(dialog).getByText(/Outbound · Phone · Seller Call · Aug 28, 2026/)).toBeVisible();
    expect(within(dialog).getByText(/Review state · Reviewed by admin@example.com on Aug 29, 2026/)).toBeVisible();
    expect(within(dialog).getByText(/Note: Confirm inspection contract retention/)).toBeVisible();
    expect(within(dialog).getByText(/Operator fact · Broker Name · Alex Broker · Verified/)).toBeVisible();
    expect(within(dialog).getByText(/admin@example.com · Aug 29, 2026 · Confirmed by phone/)).toBeVisible();
    expect(within(dialog).getByText(/Event: Deal Hunter Triage Decision/)).toBeVisible();
    expect(within(dialog).getByText(/Passed: Valuation · Previously passed. · reviewer@example.com · Aug 27, 2026/)).toBeVisible();
    expect(within(dialog).getByText(/Priority high; marked reviewed/)).toBeVisible();
    expect(within(dialog).getByText(/draft/i)).toBeVisible();

    const missing = within(dialog).getByRole('region', { name: 'Missing Information' });
    expect(within(missing).getByText('Broker email')).toBeVisible();
    expect(within(missing).getByText('Asking price')).toBeVisible();
    expect(within(missing).getAllByText('Not provided')).toHaveLength(2);
    expect(within(dialog).queryByText('Years established')).not.toBeInTheDocument();

    const links = within(dialog).getAllByRole('link', { name: /View Original Listing/ });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://broker.example/evergreen');
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(within(dialog).queryByRole('button', { name: /send|stage 2|refresh score|backfill|import/i })).not.toBeInTheDocument();
  });

  test('keeps all acquisition section headings while omitting empty low-value score and source rows', () => {
    const sparse = detailFixture();
    sparse.opportunity = {
      ...sparse.opportunity,
      completenessScore: 0,
      missingEvidenceCount: 0,
      contradictionCount: 0,
      topStrength: '',
      topConcern: '',
    };
    sparse.score = {
      ...sparse.score,
      summary: { strengths: [], concerns: [] },
      dimensions: [],
      unattributedEvidence: [],
      gates: [],
      appliedCaps: [],
      confidenceReasons: [],
      missingEvidence: [],
    };
    sparse.sourceObservations = [{
      sourceId: 'sparse',
      sourceName: 'Sparse Source',
      sourceRecordId: 'sparse-1',
      observedAt: '',
      values: { empty_value: '', null_value: null, missing_value: undefined, zero_count: 0, false_flag: false },
      conflicts: [],
    }];

    render(<OpportunityDrawer detail={sparse} onClose={vi.fn()} />);

    const dialog = screen.getByRole('dialog', { name: 'Evergreen Fire Protection' });
    for (const section of ['Overview', 'Business & Financials', 'Broker & Seller', 'Score & Evidence', 'Sources', 'CRM/CIM', 'Notes & History']) {
      expect(within(dialog).getByRole('heading', { name: section })).toBeVisible();
    }
    expect(within(dialog).queryByRole('heading', { name: 'Strengths' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('heading', { name: 'Concerns' })).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Empty Value')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Null Value')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Missing Value')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Zero Count')).toBeVisible();
    expect(within(dialog).getByText('False Flag')).toBeVisible();
    const sparseSource = within(dialog).getByRole('heading', { name: 'Sparse Source' }).parentElement.parentElement;
    expect(within(sparseSource).getByText('0')).toBeVisible();
    expect(within(sparseSource).getByText('false')).toBeVisible();
    expect(within(dialog).getByText('0%')).toBeVisible();
    expect(within(dialog).getByText(/0 missing evidence · 0 contradictions/)).toBeVisible();
  });

  test.each([
    [{ metric: 'sde', period: 'annual', currency: 'USD' }, 'SDE · annual', '$425,000'],
    [{ metric: 'ebitda', period: 'trailing-twelve-months', currency: 'USD' }, 'EBITDA · trailing twelve months', '$425,000'],
    [{ metric: 'gross-profit', period: 'annual', currency: 'USD' }, 'Earnings metric unverified · annual', '$425,000'],
    [undefined, 'Earnings metric unverified · period unverified', '425,000 currency unverified'],
  ])('labels detail earnings only from accepted metric, period, and currency evidence',
    (annualProfitEvidence, expectedLabel, expectedAmount) => {
      const detail = detailFixture();
      detail.opportunity.financials = {
        ...detail.opportunity.financials,
        ...(annualProfitEvidence ? { annualProfitEvidence } : {}),
      };

      render(<OpportunityDrawer detail={detail} onClose={vi.fn()} />);

      const financials = screen.getByRole('heading', { name: 'Business & Financials' }).parentElement;
      expect(within(financials).getByText(expectedLabel)).toBeVisible();
      expect(within(financials).getByText(expectedAmount)).toBeVisible();
      expect(within(financials).queryByText('SDE / profit')).not.toBeInTheDocument();
    });

  test('adds or edits one verified operator fact without exposing machine-owned fields', () => {
    const onSaveFact = vi.fn();
    render(<OpportunityDrawer detail={detailFixture()} onClose={vi.fn()} onSaveFact={onSaveFact} />);

    fireEvent.change(screen.getByLabelText('Verified fact field'), { target: { value: 'broker_name' } });
    fireEvent.change(screen.getByLabelText('Verified fact value'), { target: { value: 'Alexandra Broker' } });
    fireEvent.change(screen.getByLabelText('Verification note'), { target: { value: 'Confirmed on today’s call.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save verified fact' }));

    expect(onSaveFact).toHaveBeenCalledWith({ field: 'broker_name', value: 'Alexandra Broker', note: 'Confirmed on today’s call.', verified: true,
      expectedRevision: { campaignAuthorityRevision: 7, primarySubmissionId: null, submissionFactSnapshot: null } });
    expect(screen.queryByRole('option', { name: /fit score|confidence|canonical identity/i })).not.toBeInTheDocument();
  });

  test('keeps primary decisions accessible in the full-height responsive detail', () => {
    const onAction = vi.fn();
    render(<OpportunityDrawer detail={detailFixture()} onAction={onAction} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' }));

    expect(onAction.mock.calls.map(([action]) => action)).toEqual(['pursue', 'watch']);
    expect(screen.getByRole('form', { name: 'Pass Evergreen Fire Protection' })).toBeVisible();
    expect(screen.getByRole('dialog')).toHaveClass('h-full');
  });

  test('historical archive read-only view exposes retained evidence and no mutation controls despite supplied callbacks', () => {
    const mutation = vi.fn();
    const detail = detailFixture({ archivedReadOnly: true });
    detail.opportunity.dismissed = true;
    render(<OpportunityDrawer cimRelease={cimReleaseFixture()} cimReleaseReadOnly detail={detail}
      onAction={mutation} onSaveFact={mutation} onBrokerMaterialsPrepare={mutation}
      onBrokerMaterialsApprove={mutation} onBrokerMaterialsCheckStatus={mutation}
      onCimReleaseStop={mutation} onFollowUpApprove={mutation} onFollowUpPrepare={mutation}
      onFollowUpStart={mutation} onFollowUpStop={mutation} onFollowUpCheckStatus={mutation}
      onClose={vi.fn()} readOnly />);
    expect(screen.getByRole('status')).toHaveTextContent('Historical archive view. This retained score is not current');
    expect(screen.getByText('Previously passed.', { exact: false })).toBeVisible();
    expect(screen.getByText('Persisted CIM subject')).toBeVisible();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    // Historical evidence still permits navigation/copy; no mutation entry is present.
    expect(screen.queryByRole('button', { name: /^(Request SIM |Pursue |Watch |Pass |Save verified fact|Mark reviewed|Prepare |Approve |Start |Stop )/ })).toBeNull();
    expect(mutation).not.toHaveBeenCalled();
  });

  test('hides Request SIM while a campaign owns the listing, and leaves the other decisions', () => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture()} detail={detailFixture()} onAction={vi.fn()}
      onCimReleaseStop={vi.fn()} onClose={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Pass Evergreen Fire Protection' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Stop CIM campaign' })).toBeVisible();
  });

  test.each([
    ['no release has loaded', null],
    ['no campaign exists yet', { campaign: null, actions: { canStop: false } }],
    ['recovery needs another request', { campaign: null, actions: { canStop: false },
      enrollment: { state: 'action-required', reasonCode: 'timezone-missing' } }],
  ])('keeps Request SIM when %s', (_name, overrides) => {
    render(<OpportunityDrawer cimRelease={overrides ? cimReleaseFixture(overrides) : null} detail={detailFixture()}
      onAction={vi.fn()} onClose={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeVisible();
  });

  test.each([
    ['stopped', 'campaign_stopped'], ['expired', 'campaign_window_elapsed'],
    ['responded', 'reply_received'], ['materials-received', 'materials_received'],
  ])('hides Request SIM once the campaign is %s, since a click would start nothing', (state, reasonCode) => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({
      campaign: { ...cimReleaseFixture().campaign, state, reasonCode }, actions: { canStop: false },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Watch Evergreen Fire Protection' })).toBeVisible();
  });

  test('says once why a campaign is on hold, also when the score changed since the review', () => {
    const base = detailFixture();
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({ hold: ['listing-changed'] })} detail={{ ...base,
      opportunity: { ...base.opportunity, reviewed: true, changedSinceReview: true } }}
      onAction={vi.fn()} onCimReleaseStop={vi.fn()} onClose={vi.fn()} />);

    expect(screen.getAllByText(/on hold|changed after|changed since/i).map((node) => node.textContent)
      .filter((text) => /changed (?:after|since)/.test(text))).toEqual(['The listing changed after this campaign started']);
    expect(screen.queryByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeNull();
  });

  test('hides Request SIM from the detail summary while the release report is still loading', () => {
    const base = detailFixture();
    const detail = { ...base, opportunity: { ...base.opportunity,
      campaign: { state: 'stopped', reasonCode: 'campaign_stopped' } } };
    render(<OpportunityDrawer cimRelease={null} cimReleaseLoading detail={detail} onAction={vi.fn()} onClose={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Request SIM Evergreen Fire Protection' })).toBeNull();
    expect(screen.getByText(/CIM: Campaign Stopped/)).toBeVisible();
  });

  test('shows why a Request SIM click started nothing', () => {
    render(<OpportunityDrawer actionNotice="This listing's email campaign has already ended." cimRelease={null}
      detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    expect(screen.getAllByRole('status').some((node) =>
      node.textContent === "This listing's email campaign has already ended.")).toBe(true);
  });

  test.each([
    ['before any email went out', 'campaign_stopped', 'cancelled-before-provider', 'Stopped before any email went out'],
    ['after the first email', 'watch-selected', 'accepted', 'Stopped after the first email'],
    ['with the first email unconfirmed', 'pass-selected', 'provider-pending', 'Stopped before the first email was confirmed'],
    ['when the owner replied in Gmail', 'owner_replied', 'accepted', 'You replied in the Gmail thread'],
    ['when the broker emailed the owner', 'broker_replied_elsewhere', 'accepted', 'This broker emailed you, so emails stopped'],
    ['when the address is suppressed', 'recipient_suppressed', 'accepted', 'The broker address is suppressed'],
    ['for unsafe delivery', 'unsafe_delivery', 'accepted', 'Delivery to this address was unsafe'],
    ['because materials arrived', 'materials_received', 'scheduled', 'Materials arrived before the first email'],
    ['because the deal moved on', 'advanced_beyond_broker_outreach', 'scheduled', 'The deal moved past broker outreach'],
  ])('explains a campaign stopped %s', (_name, reasonCode, touchState, title) => {
    // Watch and Pass leave the release status at their own decision code, not campaign_stopped.
    const code = { 'watch-selected': 'watch_selected', 'pass-selected': 'pass_selected' }[reasonCode]
      || 'campaign_stopped';
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({
      status: { code, reason: reasonCode === 'watch-selected' ? 'watch' : reasonCode, actionRequired: false },
      campaign: { ...cimReleaseFixture().campaign, state: 'stopped', reasonCode },
      initialTouch: { ...cimReleaseFixture().initialTouch, state: touchState },
      actions: { canStop: false },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    expect(within(screen.getByRole('region', { name: 'Pursue next action' })).getByText(title)).toBeVisible();
  });

  test.each([
    ['who has already emailed the owner', 'broker_already_replied', 'This broker has already emailed you'],
    ['whose address the inbox check cannot search', 'broker_address_unsearchable',
      "The app can't check this broker's mail"],
  ])('says why no campaign was started for a broker %s', (_name, reasonCode, title) => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({
      status: { code: 'action_required', reason: reasonCode, actionRequired: true },
      enrollment: { state: 'action-required', reasonCode, createdAt: '2026-10-01T15:00:00.000Z' },
      campaign: null, initialTouch: null, transmission: null, actions: { canStop: false },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    const region = within(screen.getByRole('region', { name: 'Pursue next action' }));
    expect(region.getByText(title)).toBeVisible();
    expect(region.getByText(/Write to them yourself/)).toBeVisible();
  });

  test.each([
    [1, 'active-follow-up', "1 automatic reply arrived, like an out-of-office. It doesn't stop this campaign, so emails continue."],
    [3, 'initial-pending', "3 automatic replies arrived, like an out-of-office. They don't stop this campaign, so emails continue."],
  ])('says that %i automatic replies arrived and emails continue', (automaticReplies, state, note) => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({ automaticReplies,
      campaign: { ...cimReleaseFixture().campaign, state }, pause: { paused: false },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    expect(within(screen.getByRole('region', { name: 'Pursue next action' })).getByText(note)).toBeVisible();
  });

  test.each([
    ['none arrived', { automaticReplies: 0 }],
    ['the campaign has ended', { automaticReplies: 2, status: { code: 'campaign_stopped' },
      campaign: { ...cimReleaseFixture().campaign, state: 'stopped', reasonCode: 'campaign_stopped' } }],
    ['the campaign window is over', { automaticReplies: 2, status: { code: 'expired' } }],
    ['the app never emails this broker', { automaticReplies: 2, recipientAuthority: { searchable: false } }],
  ])('says nothing about automatic replies when %s', (_name, overrides) => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({ pause: { paused: false }, ...overrides })}
      detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    expect(screen.queryByText(/automatic repl/)).not.toBeInTheDocument();
  });

  test.each([
    [['review-out-of-date'], 'The deal changed since you last reviewed it',
      'To send again, check the deal and press Request SIM again.'],
    [['priority-not-high'], "The deal's priority is no longer high",
      'To send again, open Operations, find the deal in Opportunity triage and set its priority to high.'],
    [['review-out-of-date', 'priority-not-high'], "The deal changed, and its priority is no longer high",
      'To send again, open Operations, find the deal in Opportunity triage, press Mark reviewed and set its priority to high.'],
    [['listing-changed'], 'The listing changed after this campaign started',
      "This campaign can't start again. Press Stop CIM campaign, then write to the broker yourself if you're still interested."],
    [['passed'], 'You passed on this deal', 'Press Stop CIM campaign to end the campaign.'],
    [['contact-rule-off'], 'The contact rule is off',
      'To send again, open Operations and turn on the contact rule under Email sending.'],
    [['contact-rule-off', 'review-out-of-date', 'priority-not-high'],
      'The contact rule is off, the deal changed, and its priority is no longer high',
      'To send again, open Operations, turn on the contact rule under Email sending, find the deal in Opportunity triage, press Mark reviewed and set its priority to high.'],
    [['contact-logged'], 'A call or message is logged for this deal',
      "The app doesn't email a broker about a deal once someone has been in touch about it. Press Stop CIM campaign, then write to the broker yourself if you're still interested."],
    [['materials-in'], 'This deal already has materials, or is past asking for them',
      'Press Stop CIM campaign to end the campaign.'],
    [['address-suppressed'], "The broker's address can't be emailed",
      'An email to it bounced, or they asked not to be emailed. Press Stop CIM campaign, then reach the broker another way.'],
    [['timezone-changed'], "The deal's time zone changed after this campaign started",
      "This campaign can't start again. Press Stop CIM campaign, then write to the broker yourself if you're still interested."],
    [['marked-for-removal'], 'The deal scores too low, or is marked for removal',
      "The app doesn't email about these deals, and Mark reviewed doesn't change that. Press Stop CIM campaign, then write to the broker yourself if you're still interested."],
    [['broker-changed'], "The broker's contact details changed after this campaign started",
      "The app won't email the old contact or the new one for this campaign. Press Stop CIM campaign, then write to the broker yourself."],
    [['older-request'], 'This deal already has an older CIM request',
      "The app doesn't ask twice for the same deal. Press Stop CIM campaign, then follow up on that request yourself."],
    [['identity-unclear'], "The app can't tell which deal this listing belongs to",
      'It may be the same business as another deal. Press Stop CIM campaign, then write to the broker yourself.'],
    [['other'], "The app can't send this right now",
      "A check it makes before every email doesn't pass. It tries again in every run, but this may not clear. Press Stop CIM campaign to end the campaign, or write to the broker yourself."],
    [['a-reason-this-page-does-not-know'], "The app can't send this right now",
      "A check it makes before every email doesn't pass. It tries again in every run, but this may not clear. Press Stop CIM campaign to end the campaign, or write to the broker yourself."],
  ])('shows a campaign held for %j as on hold, not active, with what the owner can do', (hold, title, action) => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({ hold, automaticReplies: 1, pause: { paused: false },
      status: { code: 'provider_accepted', reason: '', actionRequired: false },
      campaign: { ...cimReleaseFixture().campaign, state: 'active-follow-up' },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    const region = within(screen.getByRole('region', { name: 'Pursue next action' }));
    expect(region.getByText('Campaign on hold')).toBeVisible();
    expect(region.getByText(title)).toBeVisible();
    expect(region.getByText(`Nothing is being sent to the broker. ${action}`)).toBeVisible();
    expect(region.queryByText(/emails continue/)).not.toBeInTheDocument();
    // The button is there exactly when the card says to press it.
    expect(screen.queryAllByRole('button', { name: 'Request SIM Evergreen Fire Protection' }))
      .toHaveLength(action.includes('press Request SIM again') ? 1 : 0);
    expect(screen.getByText(/CIM: Campaign On Hold/)).toBeVisible();
    const card = within(screen.getByRole('region', { name: 'Pursue CIM canary' }));
    expect(card.getAllByText('On Hold')).toHaveLength(2);
    expect(card.queryByText(/Active Follow Up|Provider Accepted/)).not.toBeInTheDocument();
  });

  test("says a campaign whose hold can't be read can't be checked, not that it runs", () => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({ hold: ['unreadable'], automaticReplies: 1,
      pause: { paused: false }, status: { code: 'provider_accepted', reason: '', actionRequired: false },
      campaign: { ...cimReleaseFixture().campaign, state: 'active-follow-up' },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    const region = within(screen.getByRole('region', { name: 'Pursue next action' }));
    expect(region.getByText("This campaign can't be checked right now")).toBeVisible();
    expect(region.getByText("The app couldn't read whether its next email can go out. Open this deal again in a few minutes. Nothing is sent without that check.")).toBeVisible();
    expect(region.queryByText(/emails continue|Nothing is being sent/)).not.toBeInTheDocument();
    expect(screen.getByText(/CIM: Campaign Not Checked/)).toBeVisible();
    const card = within(screen.getByRole('region', { name: 'Pursue CIM canary' }));
    expect(card.getAllByText('Not Checked')).toHaveLength(2);
    expect(card.queryByText(/Active Follow Up|Provider Accepted|On Hold/)).not.toBeInTheDocument();
  });

  test.each([
    ['an older request is still open', {}, { existingRequest: { id: 'r1', status: 'sent', deliveryState: 'delivered' } }],
    ['the deal was passed', { opportunity: { dismissed: true } }, {}],
  ])('shows why a campaign is on hold even when %s', (_name, detail, brokerMaterials) => {
    const base = detailFixture();
    render(<OpportunityDrawer brokerMaterialsState={{ data: brokerMaterials }}
      cimRelease={cimReleaseFixture({ hold: ['older-request'], campaign: { ...cimReleaseFixture().campaign, state: 'active-follow-up' } })}
      detail={{ ...base, opportunity: { ...base.opportunity, ...detail.opportunity }, brokerMaterials: { ...base.brokerMaterials, ...brokerMaterials } }}
      onAction={vi.fn()} onClose={vi.fn()} />);

    const region = within(screen.getByRole('region', { name: 'Pursue next action' }));
    expect(region.getByText('This deal already has an older CIM request')).toBeVisible();
  });

  test('says since when an email has been due that keeps not going out', () => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({ hold: [], lateSince: '2030-01-09T16:00:00.000Z',
      status: { code: 'provider_accepted', reason: '', actionRequired: false },
      campaign: { ...cimReleaseFixture().campaign, state: 'active-follow-up' },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    const region = within(screen.getByRole('region', { name: 'Pursue next action' }));
    expect(region.getByText('The next email is late')).toBeVisible();
    expect(region.getByText(/^It was due Jan 9, 2030.* and hasn't gone out yet\. The app keeps trying\. Operations, Email sending shows what its last runs did\.$/)).toBeVisible();
  });

  test('does not say emails continue while all sending is paused', () => {
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({ automaticReplies: 2 })}
      detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    expect(screen.getByText("2 automatic replies arrived, like an out-of-office. They don't stop this campaign."))
      .toBeVisible();
  });

  test('says a running campaign waits because the app can\'t check its broker\'s mail', () => {
    const fixture = cimReleaseFixture();
    render(<OpportunityDrawer cimRelease={cimReleaseFixture({
      recipientAuthority: { ...fixture.recipientAuthority, address: '-jordan@example.test', searchable: false },
    })} detail={detailFixture()} onAction={vi.fn()} onClose={vi.fn()} />);

    const region = within(screen.getByRole('region', { name: 'Pursue next action' }));
    expect(region.getByText("The app can't check this broker's mail")).toBeVisible();
    expect(region.getByText(/Write to them yourself/)).toBeVisible();
  });

  test('closes an open near-miss confirmation if a campaign turns out to own the listing', () => {
    const base = detailFixture();
    const detail = { ...base, opportunity: { ...base.opportunity, criteriaGroup: 'near-miss' } };
    const { rerender } = render(<OpportunityDrawer cimRelease={null} detail={detail} onAction={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Request SIM Evergreen Fire Protection' }));
    expect(screen.getByRole('group', { name: 'Confirm Request SIM' })).toBeVisible();

    rerender(<OpportunityDrawer cimRelease={cimReleaseFixture()} detail={detail} onAction={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByRole('group', { name: 'Confirm Request SIM' })).toBeNull();

    rerender(<OpportunityDrawer cimRelease={cimReleaseFixture({ actions: { canStop: false } })} detail={detail}
      onAction={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByRole('group', { name: 'Confirm Request SIM' })).toBeNull();
  });

  test('names the pause Gmail sending obeys, and says when its setting cannot be read', () => {
    const { rerender } = render(<OpportunityDrawer cimRelease={cimReleaseFixture({
      pause: { paused: false, source: '', updatedAt: '' },
    })} detail={detailFixture()} onClose={vi.fn()} />);
    expect(screen.getByText('Gmail sending pause').nextElementSibling).toHaveTextContent(/^Not paused$/);

    rerender(<OpportunityDrawer cimRelease={cimReleaseFixture({
      pause: { paused: true, source: 'settings-unavailable', updatedAt: '' },
    })} detail={detailFixture()} onClose={vi.fn()} />);
    expect(screen.getByText('Gmail sending pause').nextElementSibling).toHaveTextContent('Paused · Settings Unavailable');
  });

  test('shows the campaign in the Workflow box instead of the older request status', () => {
    const { rerender } = render(<OpportunityDrawer cimRelease={cimReleaseFixture()} detail={detailFixture()} onClose={vi.fn()} />);
    expect(screen.getByText(/CIM: Campaign Initial Pending/)).toBeVisible();

    rerender(<OpportunityDrawer cimRelease={cimReleaseFixture({
      campaign: { ...cimReleaseFixture().campaign, state: 'stopped' }, actions: { canStop: false },
    })} detail={detailFixture()} onClose={vi.fn()} />);
    expect(screen.getByText(/CIM: Campaign Stopped/)).toBeVisible();

    rerender(<OpportunityDrawer cimRelease={cimReleaseFixture({
      status: { code: 'expired', reason: '', actionRequired: false },
      campaign: { ...cimReleaseFixture().campaign, state: 'active-follow-up' }, actions: { canStop: false },
    })} detail={detailFixture()} onClose={vi.fn()} />);
    expect(screen.getByText(/CIM: Campaign Expired/)).toBeVisible();

    rerender(<OpportunityDrawer cimRelease={null} detail={detailFixture()} onClose={vi.fn()} />);
    expect(screen.queryByText(/CIM: Campaign/)).toBeNull();
  });

  test('renders only persisted canary release evidence and one explicit stop control', () => {
    const onCimReleaseStop = vi.fn();
    render(<OpportunityDrawer cimRelease={cimReleaseFixture()} detail={detailFixture()}
      onCimReleaseStop={onCimReleaseStop} onClose={vi.fn()} />);

    const card = screen.getByRole('region', { name: 'Pursue CIM canary' });
    expect(within(card).getAllByText('Awaiting Live Authorization')).toHaveLength(2);
    expect(within(card).getByText('Persisted CIM subject')).toBeVisible();
    expect(within(card).getByText('Exact persisted body.')).toBeVisible();
    expect(within(card).getByText(/buyer@example\.test → broker@example\.test/)).toBeVisible();
    expect(within(card).getByText(/CC observer@example\.test/)).toBeVisible();
    expect(within(card).getByText(/BCC audit@example\.test/)).toBeVisible();
    expect(within(card).getByText(/opp-1 · campaign-p8a · touch-p8a/)).toBeVisible();
    expect(within(card).getByText(/America\/Los_Angeles/)).toBeVisible();
    expect(within(card).getByText(/Payload 444444444444/)).toBeVisible();
    expect(within(card).getByText(/Current · expires 2026-10-01T15:17:00.000Z/)).toBeVisible();
    expect(within(card).getByText(/Campaign expiry is established after initial provider acceptance/)).toBeVisible();
    expect(screen.getByRole('region', { name: 'Pursue next action' }))
      .toHaveTextContent('Review the durable CIM campaign status');
    fireEvent.click(within(card).getByRole('button', { name: 'Stop CIM campaign' }));
    expect(onCimReleaseStop).toHaveBeenCalledWith(expect.objectContaining({
      campaignId: 'campaign-p8a', expectedRowVersion: 4, expectedTerminalRevision: 0,
    }));
    expect(within(card).queryByRole('button', { name: /retry|send again|regenerate|authorize|resume/i }))
      .not.toBeInTheDocument();
  });

  describe('timezone picker', () => {
    const timezoneNames = ['America/New_York', 'America/Chicago', 'America/Denver',
      'America/Phoenix', 'America/Los_Angeles'];
    // A missing timezone holds enrollment before any campaign exists.
    const releaseWith = (timezoneAuthority) => cimReleaseFixture({ timezoneAuthority, campaign: null,
      transmission: null, actions: { canStop: false },
      enrollment: { state: 'action-required', reasonCode: 'timezone_missing' } });
    const pickerGroup = () => screen.queryByRole('group', { name: 'Set timezone' });

    test('timezone picker is not offered once a campaign exists, since Request SIM is gone', () => {
      render(<OpportunityDrawer cimRelease={cimReleaseFixture({ timezoneAuthority: null })}
        detail={detailFixture()} onClose={vi.fn()} />);
      expect(pickerGroup()).toBeNull();
    });

    test('timezone picker shows only when timezone authority is missing or ambiguous', () => {
      for (const [timezoneAuthority, visible] of [
        [null, true],
        [{ state: 'missing', ianaTimezone: '', revision: 2, selectedRevision: null, current: false }, true],
        [{ state: 'ambiguous', ianaTimezone: '', revision: 2, selectedRevision: null, current: false }, true],
        [{ state: 'verified', ianaTimezone: 'America/Denver', revision: 3, selectedRevision: 3, current: true }, false],
        [{ state: 'derived', ianaTimezone: 'America/Phoenix', revision: 1, selectedRevision: 1, current: true }, false],
      ]) {
        render(<OpportunityDrawer cimRelease={releaseWith(timezoneAuthority)} detail={detailFixture()}
          onClose={vi.fn()} />);
        if (visible) {
          expect(pickerGroup()).toBeVisible();
          expect(screen.getByText('No sendable timezone is on record, so the first email cannot be scheduled. '
            + 'After you set one, click Request SIM again to schedule the email.')).toBeVisible();
          expect(within(pickerGroup()).getAllByRole('button').map((button) => button.textContent))
            .toEqual(timezoneNames);
        } else {
          expect(pickerGroup()).not.toBeInTheDocument();
        }
        cleanup();
      }
    });

    test('picker confirms then POSTs operator-verified body and reloads the release', async () => {
      const fetchMock = vi.fn(async () => ({ ok: true, status: 200,
        json: async () => ({ success: true, ok: true, status: 200 }) }));
      vi.stubGlobal('fetch', fetchMock);
      const onTimezoneSet = vi.fn();
      render(<OpportunityDrawer cimRelease={releaseWith({ state: 'ambiguous', ianaTimezone: '',
        revision: 4, selectedRevision: null, current: false })} detail={detailFixture()}
      onCimTimezoneSet={onTimezoneSet} onClose={vi.fn()} />);

      fireEvent.click(within(pickerGroup()).getByRole('button', { name: 'America/Phoenix' }));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.getByText("Use America/Phoenix for this deal's send times?")).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm timezone' }));

      await waitFor(() => expect(onTimezoneSet).toHaveBeenCalledTimes(1));
      expect(screen.getByText('Timezone saved. Click Request SIM again to schedule the email.'))
        .toHaveAttribute('role', 'status');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/api/admin/deal-hunter/triage/opp-1/timezone');
      expect(init.method).toBe('POST');
      expect(init.credentials).toBe('same-origin');
      const body = JSON.parse(init.body);
      expect(body).toEqual({ ianaTimezone: 'America/Phoenix', evidenceType: 'operator-verified',
        evidenceId: 'owner-drawer', expectedPriorRevision: 4, idempotencyKey: expect.any(String) });
      expect(body.idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      vi.unstubAllGlobals();
    });

    test('picker with no timezone row sends expectedPriorRevision 0 and cancel sends nothing', () => {
      const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }));
      vi.stubGlobal('fetch', fetchMock);
      render(<OpportunityDrawer cimRelease={releaseWith(null)} detail={detailFixture()}
        onClose={vi.fn()} />);
      fireEvent.click(within(pickerGroup()).getByRole('button', { name: 'America/Denver' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByText(/for this deal's send times\?/)).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    test('409 shows Timezone changed elsewhere — reload and try again.', async () => {
      const fetchMock = vi.fn(async () => ({ ok: false, status: 409,
        json: async () => ({ success: false, ok: false, status: 409,
          reasonCode: 'stale_timezone_revision', currentRevision: 5 }) }));
      vi.stubGlobal('fetch', fetchMock);
      const onTimezoneSet = vi.fn();
      render(<OpportunityDrawer cimRelease={releaseWith(null)} detail={detailFixture()}
        onCimTimezoneSet={onTimezoneSet} onClose={vi.fn()} />);
      fireEvent.click(within(pickerGroup()).getByRole('button', { name: 'America/Chicago' }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm timezone' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Timezone changed elsewhere — reload and try again.');
      expect(onTimezoneSet).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    test('picker hidden in read-only mode', () => {
      render(<OpportunityDrawer cimRelease={releaseWith(null)} cimReleaseReadOnly
        detail={detailFixture()} onClose={vi.fn()} readOnly />);
      expect(pickerGroup()).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'America/Phoenix' })).not.toBeInTheDocument();
    });
  });

  test('shows a durable provider outcome ahead of the earlier release state', () => {
    const release = cimReleaseFixture();
    release.status = { code: 'provider_accepted', reason: 'accepted', actionRequired: false };
    release.transmission = { ...release.transmission, state: 'accepted',
      releaseState: 'authorized', providerOutcome: { state: 'accepted', resultCode: 'accepted' } };
    render(<OpportunityDrawer cimRelease={release} detail={detailFixture()} onClose={vi.fn()} />);

    const card = screen.getByRole('region', { name: 'Pursue CIM canary' });
    expect(within(card).getByText('Provider Accepted')).toBeVisible();
    expect(within(card).getByText('Accepted', { exact: true })).toBeVisible();
    expect(within(card).queryByText('Authorized', { exact: true })).not.toBeInTheDocument();
  });

  test('suppresses legacy send controls while the durable canary report is loading', () => {
    render(<OpportunityDrawer cimReleaseLoading
      detail={detailFixture({ pursueCimReleaseAvailable: true })} onClose={vi.fn()} />);

    const card = screen.getByRole('region', { name: 'Pursue CIM canary' });
    expect(within(card).getByRole('status')).toHaveTextContent('Loading durable canary state');
    expect(screen.getByRole('region', { name: 'Pursue next action' }))
      .toHaveTextContent('Wait for durable CIM status');
    expect(screen.queryByRole('region', { name: 'Broker Materials' })).not.toBeInTheDocument();
  });

  test('places one Broker Materials card directly below decisions before strengths and keeps durable history in CRM/CIM', () => {
    const onBrokerMaterialsPrepare = vi.fn();
    render(<OpportunityDrawer detail={detailFixture()} onAction={vi.fn()} onBrokerMaterialsPrepare={onBrokerMaterialsPrepare} onClose={vi.fn()} />);

    const dialog = screen.getByRole('dialog', { name: 'Evergreen Fire Protection' });
    const pursue = within(dialog).getByRole('button', { name: 'Request SIM Evergreen Fire Protection' });
    const card = within(dialog).getByRole('region', { name: 'Broker Materials' });
    const strength = within(dialog).getByText('Recurring inspections support durable demand.');
    expect(pursue.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(strength) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Request Broker Materials' }));
    expect(onBrokerMaterialsPrepare).toHaveBeenCalledWith({});
    expect(within(card).queryByText(/CIM history|CRM communications|CIM communications/i)).not.toBeInTheDocument();
    const crmCim = within(dialog).getByRole('heading', { name: 'CRM/CIM' }).parentElement;
    expect(within(crmCim).getByText('CIM history')).toBeVisible();
    expect(within(crmCim).getByText('CRM communications')).toBeVisible();
    expect(within(crmCim).getByText('CIM communications')).toBeVisible();
  });

  test('surfaces bounded attachment status beside the existing CRM action', () => {
    const detail = detailFixture();
    detail.brokerMaterials.attachmentStatus = {
      inbound: { status: 'metadata_observed', count: 1, provenance: 'inbound_communication' },
      vault: { status: 'none', count: 0, provenance: 'secure_document' },
    };
    render(<OpportunityDrawer detail={detail} onClose={vi.fn()} />);

    const card = screen.getByRole('region', { name: 'Broker Materials' });
    expect(within(card).getByText('Attachment status: Metadata observed')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open linked CRM record' })).toHaveAttribute('href', '/admin/crm/crm-1');
  });

  test('keeps attachment status visible when a durable Pursue release owns the record', () => {
    const detail = detailFixture();
    detail.pursueCimReleaseAvailable = true;
    detail.brokerMaterials.attachmentStatus = {
      inbound: { status: 'pending', count: 2, provenance: 'inbound_communication' },
      vault: { status: 'none', count: 0, provenance: 'secure_document' },
    };
    render(<OpportunityDrawer detail={detail} onClose={vi.fn()} />);

    expect(screen.getByRole('region', { name: 'Attachment intake status' })).toBeVisible();
    expect(screen.getByText('Attachment status: Retrieval pending')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Pursue next action' }))
      .toHaveTextContent('Wait for attachment retrieval');
    expect(screen.queryByRole('region', { name: 'Broker Materials' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open linked CRM record' })).toHaveAttribute('href', '/admin/crm/crm-1');
  });

  test('does not steal focus when authoritative detail refreshes in the background', () => {
    const { rerender } = render(<OpportunityDrawer detail={detailFixture()} loading={false} onClose={vi.fn()} />);
    const disclosure = screen.getByRole('button', { name: 'Broker Materials review' });
    disclosure.focus();
    rerender(<OpportunityDrawer detail={detailFixture()} loading onClose={vi.fn()} />);
    expect(disclosure).toHaveFocus();
    rerender(<OpportunityDrawer detail={detailFixture()} loading={false} onClose={vi.fn()} />);
    expect(disclosure).toHaveFocus();
  });

  test('recovers keyboard focus after a pending decision disabled the focused control', () => {
    const onClose = vi.fn();
    const focusGuardRef = { current: true };
    const { rerender } = render(<OpportunityDrawer detail={detailFixture()} focusGuardRef={focusGuardRef} onClose={onClose} pending />);
    document.body.tabIndex = -1;
    document.body.focus();
    expect(document.body).toHaveFocus();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    rerender(<OpportunityDrawer detail={detailFixture()} focusGuardRef={focusGuardRef} onClose={onClose} pending={false} />);
    expect(screen.getByRole('button', { name: 'Close opportunity detail' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    document.body.removeAttribute('tabindex');
  });

  test('lets Escape close an active contact selector before a later Escape closes the drawer', () => {
    const onClose = vi.fn();
    render(<OpportunityDrawer brokerMaterialsState={{ preparation: brokerPreparation() }} detail={detailFixture()} onBrokerMaterialsPrepare={vi.fn()} onClose={onClose} />);
    const selector = screen.getByLabelText('Authoritative broker recipient');
    fireEvent.mouseDown(selector);
    fireEvent.keyDown(selector, { key: 'Escape', code: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(selector, { key: 'Escape', code: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('Opportunity Drawer preserves Escape order contact menu then review then drawer', () => {
    const onClose = vi.fn();
    const onFollowUpCloseReview = vi.fn();
    const { rerender } = render(<OpportunityDrawer brokerMaterialsState={{ preparation: brokerPreparation() }} detail={detailFixture()} onBrokerMaterialsPrepare={vi.fn()} onClose={onClose} />);
    const selector = screen.getByLabelText('Authoritative broker recipient');
    fireEvent.mouseDown(selector);
    fireEvent.keyDown(selector, { key: 'Escape', code: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    const followUpDetail = detailFixture();
    followUpDetail.brokerMaterials.existingRequest = {
      id: 'request-1', status: 'sent', requestState: 'provider_accepted', deliveryState: 'accepted',
      recipient: { email: 'jane@example.test', displayName: 'Jane Broker' },
      followUps: {
        enrolled: true, maximumFollowUps: 5, followUpCount: 0, currentFollowUpNumber: 1,
        nextFollowUpAt: '2026-09-03T16:00:00.000Z', state: 'due', terminalReason: '',
        retryEligible: false, preparationBlockers: [], sendBlockers: [],
      },
    };
    const followUpPreparation = {
      success: true, preparationToken: 'signed.follow-up', proposalDigest: 'b'.repeat(64),
      preparedAt: '2026-09-03T16:01:00.000Z', expiresAt: '2099-09-03T16:16:00.000Z', sendBlockers: [],
      review: {
        mode: 'first-attempt', followUpNumber: 1, dueAt: '2026-09-03T16:00:00.000Z',
        initialRequestedAt: '2026-09-01T16:00:00.000Z', previousAcceptedAt: '2026-09-01T16:01:00.000Z',
        recipient: { displayName: 'Jane Broker', email: 'jane@example.test' },
        sender: { displayName: 'Mathew Uckele', email: 'mathew@example.test' },
        message: { greeting: 'Hello Jane,', greetingEditable: true, subject: 'Follow-up', body: 'Exact body.' },
      },
    };
    rerender(<OpportunityDrawer detail={followUpDetail} followUpState={{ preparation: followUpPreparation }} onClose={onClose} onFollowUpCloseReview={onFollowUpCloseReview} />);
    const body = screen.getByLabelText('Complete follow-up body');
    body.focus();
    fireEvent.keyDown(body, { key: 'Escape', code: 'Escape' });
    expect(onFollowUpCloseReview).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Complete follow-up body')).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Evergreen Fire Protection' }), { key: 'Escape', code: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});


test('financial editing requires context, preserves decimals and does not assume verification or SDE', async () => {
  const onSaveFact = vi.fn().mockResolvedValue({ saved: true, refreshed: true });
  render(<OpportunityDrawer detail={detailFixture()} onClose={vi.fn()} onSaveFact={onSaveFact} />);
  fireEvent.change(screen.getByLabelText('Verified fact field'), { target: { value: 'annual_profit' } });
  expect(screen.getByLabelText('Financial metric')).toHaveValue('unknown');
  expect(screen.getByLabelText('Financial currency')).toHaveValue('unknown');
  expect(screen.getByLabelText('Financial fact verified')).not.toBeChecked();
  fireEvent.change(screen.getByLabelText('Verified fact value'), { target: { value: '-125.55' } });
  fireEvent.change(screen.getByLabelText('Financial currency'), { target: { value: 'CAD' } });
  fireEvent.change(screen.getByLabelText('Financial metric'), { target: { value: 'ebitda' } });
  fireEvent.change(screen.getByLabelText('Financial period'), { target: { value: 'annual' } });
  fireEvent.change(screen.getByLabelText('Financial evidence source'), { target: { value: 'Owner supplied 2025 accounts' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save financial fact' }));
  const saved = onSaveFact.mock.calls[0][0];
  expect(JSON.parse(saved.value)).toEqual({ version: 1, amount: '-125.55', currency: 'CAD', metric: 'ebitda', period: 'annual', evidenceSource: 'Owner supplied 2025 accounts' });
  expect(saved.verified).toBe(false);
  await screen.findByText('Earnings saved.');
  fireEvent.change(screen.getByLabelText('Verified fact value'), { target: { value: '1.234' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save financial fact' }));
  expect(screen.getByRole('alert')).toHaveTextContent('2 decimal places');
  expect(onSaveFact).toHaveBeenCalledTimes(1);
});


test('a current unlinked passed opportunity offers an explicit restore confirmation without outreach', () => {
  const original = detailFixture();
  const onRestore = vi.fn();
  render(<OpportunityDrawer detail={{ ...original, opportunity: { ...original.opportunity, dismissed: true }, crmSummary: { submission: null }, restoreAuthority: { passId: 'pass', passUpdatedAt: '2026-10-19T00:00:00Z', expectedCampaignAuthorityRevision: 7 } }} onClose={vi.fn()} onRestore={onRestore} />);
  fireEvent.click(screen.getByRole('button', { name: 'Restore opportunity' }));
  expect(onRestore).not.toHaveBeenCalled();
  expect(screen.getByText(/Outreach stays stopped/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore opportunity' }));
  expect(onRestore).toHaveBeenCalledTimes(1);
});

test('historical archived detail does not offer canonical restore', () => {
  const original = detailFixture();
  render(<OpportunityDrawer detail={{ ...original, archivedReadOnly: true, opportunity: { ...original.opportunity, dismissed: true }, crmSummary: { submission: null }, restoreAuthority: { passId: 'pass', passUpdatedAt: '2026-10-19T00:00:00Z', expectedCampaignAuthorityRevision: 7 } }} onClose={vi.fn()} onRestore={vi.fn()} readOnly />);
  expect(screen.queryByRole('button', { name: 'Restore opportunity' })).toBeNull();
});


test('financial values render once with readable context, source and explicit unverified provenance', () => {
  const detail = detailFixture();
  const typed = (amount, metric, period, evidenceSource) => JSON.stringify({ version: 1, amount, currency: 'USD', metric, period, evidenceSource });
  detail.effectiveFacts = { ...detail.effectiveFacts,
    annual_profit: { value: typed('250000.00', 'ebitda', 'annual', 'P&L'), provenance: 'operator', verified: false },
    annual_revenue: { value: typed('5000000.00', 'revenue', 'annual', 'P&L'), provenance: 'operator', verified: false },
    asking_price: { value: typed('2000000.00', 'asking-price', 'current', 'Listing'), provenance: 'operator', verified: false },
  };
  detail.opportunity = { ...detail.opportunity, financialCorrectionFields: ['annual_profit','annual_revenue','asking_price'],
    financials: { annualProfit: 250000, annualRevenue: 5000000, askingPrice: 2000000, profitMultiple: null } };
  render(<OpportunityDrawer detail={detail} onClose={vi.fn()} />);
  const financials = screen.getByRole('heading', { name: 'Business & Financials' }).closest('section');
  for (const amount of ['$250,000', '$5,000,000', '$2,000,000']) expect(within(financials).getAllByText(amount, { exact: true })).toHaveLength(1);
  expect(within(financials).getByText('USD · EBITDA · Annual')).toBeVisible();
  expect(within(financials).getByText('USD · Annual')).toBeVisible();
  expect(within(financials).getByText('USD · Current')).toBeVisible();
  expect(within(financials).getAllByText('Source: P&L')).toHaveLength(2);
  expect(within(financials).getByText('Source: Listing')).toBeVisible();
  expect(within(financials).getAllByText('Operator entered (unverified)')).toHaveLength(3);
  expect(within(financials).getByText(/saved machine score has not been recomputed/)).toBeVisible();
});


test('an unknown financial currency stays explicit without turning the amount into a wrapping badge', () => {
  const detail = detailFixture();
  detail.effectiveFacts.asking_price = { value: JSON.stringify({ version: 1, amount: '0.00', currency: 'unknown', metric: 'asking-price', period: 'current', evidenceSource: 'Synthetic listing' }), provenance: 'operator', verified: false };
  render(<OpportunityDrawer detail={detail} onClose={vi.fn()} />);
  const financials = screen.getByRole('heading', { name: 'Business & Financials' }).closest('section');
  expect(within(financials).getByText('0', { exact: true })).toBeVisible();
  expect(within(financials).getByText('Unknown currency · Current')).toBeVisible();
  expect(within(financials).getByText('Operator entered (unverified)')).toBeVisible();
});
