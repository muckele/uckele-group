import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FOLLOW_UP_AI_REASONING_EFFORTS,
  FOLLOW_UP_EVAL_VERSION,
} from './services/followUpAiPolicy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const isProduction = process.env.NODE_ENV === 'production';

function numberFromEnv(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function explicitNumberFromEnv(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  return Number(value);
}

function booleanFromEnv(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(normalized);
}

function listFromEnv(value) {
  return String(value || '')
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

// A Google Sheet page link, or '' when the setting is empty or is anything else.
export function googleSheetUrlFromEnv(value) {
  try {
    const url = new URL(String(value || '').trim());
    const isGoogleSheet = url.protocol === 'https:'
      && url.host === 'docs.google.com'
      && /^(?:\/a\/[^/]+)?\/spreadsheets\/(?:u\/\d+\/)?d\/[^/]+/.test(url.pathname)
      && !url.username
      && !url.password;
    return isGoogleSheet ? url.toString() : '';
  } catch {
    return '';
  }
}

function numberListFromEnv(value, fallback = []) {
  const values = listFromEnv(value)
    .map((item) => Number(item))
    .filter((item) => Number.isFinite(item) && item > 0);

  return values.length > 0 ? values : fallback;
}

export const CONTROLLED_CIM_MAILBOX_PROFILE = 'controlled-mailbox-v1';
export const CONTROLLED_CIM_LIMITED_SMOKE_PROFILE = 'controlled-mailbox-limited-smoke-v1';
export const PRODUCTION_CIM_PROVIDER_PROFILE = 'production-resend-v1';
// Pursue CIM email sent from the owner's own Gmail mailbox (spec 2026-11-03 §4.3).
export const PRODUCTION_GMAIL_CIM_PROVIDER_PROFILE = 'production-gmail-v1';
export const P10B_LIMITED_SMOKE_RECIPIENT = 'mathew@uckelegroup.com';
export const P10B_LIMITED_SMOKE_SENDING_DOMAIN = 'p10b.uckelegroup.com';

function emailAddress(value) {
  const candidate = String(value || '').trim();
  const match = candidate.match(/^(?:[^<>\r\n,;]+\s)?<([^<>\s@,;]+@[^<>\s@,;]+\.[^<>\s@,;]+)>$/)
    || candidate.match(/^([^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+)$/);
  return String(match?.[1] || match?.[0] || '').toLowerCase();
}

function emailDomain(value) {
  return emailAddress(value).split('@')[1] || '';
}

export function resolveCimProviderProfile(environment = process.env) {
  const enabled = environment.DEAL_HUNTER_CIM_PROVIDER_ENABLED === 'true';
  const profile = String(environment.DEAL_HUNTER_CIM_PROVIDER_PROFILE || '').trim();
  if (profile === CONTROLLED_CIM_MAILBOX_PROFILE) {
    // The owner's controlled test can go through Gmail instead of Resend (spec §10 step 5).
    const gmail = String(environment.DEAL_HUNTER_CIM_MAILBOX_PROVIDER || '').trim().toLowerCase() === 'gmail';
    if (gmail) {
      return {
        enabled,
        profile,
        mode: 'controlled-mailbox',
        provider: 'gmail',
        gmailSenderAddress: String(environment.DEAL_HUNTER_GMAIL_SENDER_ADDRESS || '').trim(),
        resendApiKey: '',
        resendFromEmail: '',
        resendReplyTo: '',
        resendInboundDomain: '',
        emailWebhookSecret: '',
        reconciliationApiKey: '',
        allowedRecipients: listFromEnv(
          environment.DEAL_HUNTER_CIM_MAILBOX_ALLOWED_RECIPIENTS,
        ),
      };
    }
    return {
      enabled,
      profile,
      mode: 'controlled-mailbox',
      provider: 'resend',
      resendApiKey: environment.DEAL_HUNTER_CIM_MAILBOX_RESEND_API_KEY || '',
      resendFromEmail: environment.DEAL_HUNTER_CIM_MAILBOX_FROM_EMAIL || '',
      resendReplyTo: environment.DEAL_HUNTER_CIM_MAILBOX_REPLY_TO || '',
      resendInboundDomain: environment.DEAL_HUNTER_CIM_MAILBOX_INBOUND_DOMAIN || '',
      emailWebhookSecret: environment.DEAL_HUNTER_CIM_MAILBOX_WEBHOOK_SECRET || '',
      reconciliationApiKey:
        environment.DEAL_HUNTER_CIM_MAILBOX_RECONCILIATION_API_KEY || '',
      allowedRecipients: listFromEnv(
        environment.DEAL_HUNTER_CIM_MAILBOX_ALLOWED_RECIPIENTS,
      ),
    };
  }
  if (profile === CONTROLLED_CIM_LIMITED_SMOKE_PROFILE) {
    return {
      enabled,
      profile,
      mode: 'controlled-mailbox-limited-smoke',
      provider: 'resend',
      resendApiKey: environment.DEAL_HUNTER_CIM_LIMITED_SMOKE_RESEND_API_KEY || '',
      resendFromEmail: environment.DEAL_HUNTER_CIM_LIMITED_SMOKE_FROM_EMAIL || '',
      resendReplyTo: '',
      resendInboundDomain: '',
      emailWebhookSecret: '',
      reconciliationApiKey: '',
      sendingDomain: environment.DEAL_HUNTER_CIM_LIMITED_SMOKE_SENDING_DOMAIN || '',
      apiKeyPermission: environment.DEAL_HUNTER_CIM_LIMITED_SMOKE_KEY_PERMISSION || '',
      apiKeyDomainRestriction: environment.DEAL_HUNTER_CIM_LIMITED_SMOKE_KEY_DOMAIN || '',
      allowedRecipients: listFromEnv(
        environment.DEAL_HUNTER_CIM_LIMITED_SMOKE_ALLOWED_RECIPIENTS,
      ),
    };
  }
  if (profile === PRODUCTION_CIM_PROVIDER_PROFILE) {
    return {
      enabled,
      profile,
      mode: 'production',
      provider: 'resend',
      resendApiKey: environment.RESEND_API_KEY || '',
      resendFromEmail: environment.RESEND_FROM_EMAIL || '',
      resendReplyTo: environment.RESEND_REPLY_TO || '',
      resendInboundDomain: environment.RESEND_INBOUND_DOMAIN || '',
      emailWebhookSecret:
        environment.EMAIL_WEBHOOK_SECRET || environment.RESEND_WEBHOOK_SECRET || '',
      reconciliationApiKey: environment.RESEND_API_KEY || '',
      allowedRecipients: [],
    };
  }
  if (profile === PRODUCTION_GMAIL_CIM_PROVIDER_PROFILE) {
    return {
      enabled,
      profile,
      mode: 'production-gmail',
      provider: 'gmail',
      gmailSenderAddress: String(environment.DEAL_HUNTER_GMAIL_SENDER_ADDRESS || '').trim(),
      resendApiKey: '',
      resendFromEmail: '',
      resendReplyTo: '',
      resendInboundDomain: '',
      emailWebhookSecret: '',
      reconciliationApiKey: '',
      allowedRecipients: [],
    };
  }
  return { enabled, profile, mode: 'unknown', provider: '', resendApiKey: '',
    resendFromEmail: '', resendReplyTo: '', resendInboundDomain: '',
    emailWebhookSecret: '', reconciliationApiKey: '', allowedRecipients: [] };
}

/** True when the selected CIM provider profile sends through the owner's Gmail mailbox. */
export function cimProviderUsesGmail(config) {
  const profile = config?.dealHunter?.cimProvider;
  return profile?.provider === 'gmail'
    && ['production-gmail', 'controlled-mailbox'].includes(profile?.mode);
}

export function getCimProviderDeliveryConfig(config) {
  const profile = config?.dealHunter?.cimProvider;
  if (!['controlled-mailbox', 'controlled-mailbox-limited-smoke', 'production',
    'production-gmail'].includes(profile?.mode)) return config;
  return {
    ...config,
    delivery: {
      ...(config?.delivery || {}),
      provider: profile.provider,
      ...(profile.provider === 'gmail'
        ? { gmailSenderAddress: profile.gmailSenderAddress || '' } : {}),
      resendApiKey: profile.resendApiKey,
      resendFromEmail: profile.resendFromEmail,
      resendReplyTo: profile.resendReplyTo,
      resendInboundDomain: profile.resendInboundDomain,
      emailWebhookSecret: profile.emailWebhookSecret,
    },
  };
}

/**
 * The config for fetching received email content from Resend. Replies to the Resend reply domain
 * arrive through Resend even when broker email is sent through Gmail, and the Gmail profiles carry
 * no Resend key, so they read content with the app's own Resend key.
 */
export function getInboundContentConfig(config) {
  return cimProviderUsesGmail(config) ? config : getCimProviderDeliveryConfig(config);
}

export function getCimWebhookAuthority(config) {
  const profile = config?.dealHunter?.cimProvider;
  // Gmail sends produce no Resend events, so the Gmail controlled test keeps the app's own
  // webhook secret (digest delivery events), exactly as production Gmail does.
  if (profile?.mode === 'controlled-mailbox' && profile.provider !== 'gmail') {
    return { providerProfile: profile.profile, secret: profile.emailWebhookSecret,
      requireSignedProviderEvent: true };
  }
  if (profile?.mode === 'controlled-mailbox-limited-smoke') {
    return { providerProfile: profile.profile, secret: '',
      requireSignedProviderEvent: true };
  }
  return { providerProfile: profile?.profile || '',
    secret: config?.delivery?.emailWebhookSecret || '', requireSignedProviderEvent: false };
}

export function getCimProviderReconciliationConfig(config) {
  const profile = config?.dealHunter?.cimProvider;
  if (cimProviderUsesGmail(config)) {
    // Gmail reconciliation reads the owner's mailbox (findSent); there is no API key.
    return { providerProfile: profile.profile, provider: 'gmail', apiKey: '' };
  }
  if (profile?.mode === 'controlled-mailbox') {
    return { providerProfile: profile.profile, provider: profile.provider,
      apiKey: profile.reconciliationApiKey };
  }
  return { providerProfile: profile?.profile || '', provider: 'resend',
    apiKey: profile?.mode === 'production'
      ? profile.reconciliationApiKey : config?.delivery?.resendApiKey || '' };
}

// The controlled-mailbox test through Gmail: one allowed recipient, sent from the configured
// Gmail sender, with replies going back to that same mailbox.
function validateGmailControlledMailboxBinding(profile, binding) {
  const blockers = [];
  if (profile.profile !== CONTROLLED_CIM_MAILBOX_PROFILE
    || binding.providerProfile !== profile.profile) blockers.push('profile_mismatch');
  const sender = emailAddress(profile.gmailSenderAddress);
  if (!sender) blockers.push('outbound_credentials_missing');
  const configuredRecipients = Array.isArray(profile.allowedRecipients)
    ? profile.allowedRecipients : [];
  const allowedRecipients = Array.from(new Set(configuredRecipients
    .map(emailAddress).filter(Boolean)));
  if (allowedRecipients.length !== 1 || configuredRecipients.length !== 1) {
    blockers.push('mailbox_recipient_allowlist_invalid');
  }
  const rawToAddresses = Array.isArray(binding.toAddresses) ? binding.toAddresses : [];
  const rawCcAddresses = Array.isArray(binding.ccAddresses) ? binding.ccAddresses : [];
  const rawBccAddresses = Array.isArray(binding.bccAddresses) ? binding.bccAddresses : [];
  const toAddresses = rawToAddresses.map(emailAddress).filter(Boolean);
  if (allowedRecipients.length !== 1 || toAddresses.length !== 1
    || rawToAddresses.length !== 1 || toAddresses[0] !== allowedRecipients[0]
    || rawCcAddresses.length > 0 || rawBccAddresses.length > 0) {
    blockers.push('mailbox_recipient_mismatch');
  }
  if (!sender || emailAddress(binding.fromAddress) !== sender) {
    blockers.push('mailbox_sender_mismatch');
  }
  if (binding.replyToAddress && emailAddress(binding.replyToAddress) !== sender) {
    blockers.push('mailbox_reply_domain_mismatch');
  }
  const uniqueBlockers = Array.from(new Set(blockers));
  return { ok: uniqueBlockers.length === 0, blockers: uniqueBlockers };
}

export function validateCimProviderProfileBinding(config, binding = {}) {
  const profile = config?.dealHunter?.cimProvider;
  const selectedControlled = profile?.mode === 'controlled-mailbox';
  const requestedControlled = binding.providerProfile === CONTROLLED_CIM_MAILBOX_PROFILE;
  const selectedLimited = profile?.mode === 'controlled-mailbox-limited-smoke';
  const requestedLimited = binding.providerProfile === CONTROLLED_CIM_LIMITED_SMOKE_PROFILE;
  const selectedGmail = profile?.mode === 'production-gmail';
  const requestedGmail = binding.providerProfile === PRODUCTION_GMAIL_CIM_PROVIDER_PROFILE;
  if (selectedGmail || requestedGmail) {
    // Production Gmail sends only from the configured owner mailbox, with replies to it.
    const sender = emailAddress(profile?.gmailSenderAddress);
    const blockers = [];
    if (!selectedGmail || !requestedGmail || profile.provider !== 'gmail'
      || profile.profile !== PRODUCTION_GMAIL_CIM_PROVIDER_PROFILE) blockers.push('profile_mismatch');
    if (!sender) blockers.push('outbound_credentials_missing');
    if (!sender || emailAddress(binding.fromAddress) !== sender) blockers.push('mailbox_sender_mismatch');
    if (binding.replyToAddress && emailAddress(binding.replyToAddress) !== sender) {
      blockers.push('mailbox_reply_domain_mismatch');
    }
    return { ok: blockers.length === 0, blockers };
  }
  if (!selectedControlled && !requestedControlled && !selectedLimited && !requestedLimited) {
    return { ok: true, blockers: [] };
  }
  const blockers = [];
  if (selectedLimited || requestedLimited) {
    if (!selectedLimited || profile.profile !== CONTROLLED_CIM_LIMITED_SMOKE_PROFILE
      || binding.providerProfile !== profile.profile || profile.provider !== 'resend') {
      blockers.push('profile_mismatch');
    }
    const configuredRecipients = Array.isArray(profile?.allowedRecipients)
      ? profile.allowedRecipients : [];
    const allowedRecipients = Array.from(new Set(configuredRecipients
      .map(emailAddress).filter(Boolean)));
    const rawToAddresses = Array.isArray(binding.toAddresses) ? binding.toAddresses : [];
    const rawCcAddresses = Array.isArray(binding.ccAddresses) ? binding.ccAddresses : [];
    const rawBccAddresses = Array.isArray(binding.bccAddresses) ? binding.bccAddresses : [];
    const toAddresses = rawToAddresses.map(emailAddress).filter(Boolean);
    const sendingDomain = String(profile?.sendingDomain || '').trim().toLowerCase();
    if (allowedRecipients.length !== 1 || configuredRecipients.length !== 1
      || allowedRecipients[0] !== P10B_LIMITED_SMOKE_RECIPIENT) {
      blockers.push('mailbox_recipient_allowlist_invalid');
    }
    if (toAddresses.length !== 1 || rawToAddresses.length !== 1
      || toAddresses[0] !== P10B_LIMITED_SMOKE_RECIPIENT
      || rawCcAddresses.length > 0 || rawBccAddresses.length > 0) {
      blockers.push('mailbox_recipient_mismatch');
    }
    if (!emailAddress(binding.fromAddress)
      || emailAddress(binding.fromAddress) !== emailAddress(profile?.resendFromEmail)) {
      blockers.push('mailbox_sender_mismatch');
    }
    if (sendingDomain !== P10B_LIMITED_SMOKE_SENDING_DOMAIN
      || emailDomain(binding.fromAddress) !== sendingDomain
      || emailDomain(profile?.resendFromEmail) !== sendingDomain) {
      blockers.push('limited_smoke_sender_domain_mismatch');
    }
    if (binding.replyToAddress || profile?.resendReplyTo) {
      blockers.push('limited_smoke_reply_to_forbidden');
    }
    if (profile?.resendInboundDomain || profile?.emailWebhookSecret) {
      blockers.push('limited_smoke_inbound_forbidden');
    }
    if (profile?.reconciliationApiKey) blockers.push('limited_smoke_reconciliation_forbidden');
    const uniqueBlockers = Array.from(new Set(blockers));
    return { ok: uniqueBlockers.length === 0, blockers: uniqueBlockers };
  }
  if (selectedControlled && profile.provider === 'gmail') {
    return validateGmailControlledMailboxBinding(profile, binding);
  }
  if (!selectedControlled || profile.profile !== CONTROLLED_CIM_MAILBOX_PROFILE
    || binding.providerProfile !== profile.profile || profile.provider !== 'resend') {
    blockers.push('profile_mismatch');
  }
  if (!profile?.resendApiKey || !profile?.resendFromEmail) {
    blockers.push('outbound_credentials_missing');
  }
  if (!profile?.emailWebhookSecret) blockers.push('signed_webhook_missing');
  if (!profile?.reconciliationApiKey) blockers.push('reconciliation_credentials_missing');
  const configuredRecipients = Array.isArray(profile?.allowedRecipients)
    ? profile.allowedRecipients : [];
  const allowedRecipients = Array.from(new Set(configuredRecipients
    .map(emailAddress).filter(Boolean)));
  if (allowedRecipients.length !== 1
    || configuredRecipients.length !== 1) {
    blockers.push('mailbox_recipient_allowlist_invalid');
  }
  const rawToAddresses = Array.isArray(binding.toAddresses) ? binding.toAddresses : [];
  const rawCcAddresses = Array.isArray(binding.ccAddresses) ? binding.ccAddresses : [];
  const rawBccAddresses = Array.isArray(binding.bccAddresses) ? binding.bccAddresses : [];
  const toAddresses = rawToAddresses
    .map(emailAddress).filter(Boolean);
  const ccAddresses = rawCcAddresses
    .map(emailAddress).filter(Boolean);
  const bccAddresses = rawBccAddresses
    .map(emailAddress).filter(Boolean);
  if (allowedRecipients.length !== 1 || toAddresses.length !== 1
    || rawToAddresses.length !== toAddresses.length
    || rawCcAddresses.length !== ccAddresses.length
    || rawBccAddresses.length !== bccAddresses.length
    || toAddresses[0] !== allowedRecipients[0] || rawCcAddresses.length > 0
    || rawBccAddresses.length > 0) blockers.push('mailbox_recipient_mismatch');
  if (!emailAddress(binding.fromAddress)
    || emailAddress(binding.fromAddress) !== emailAddress(profile?.resendFromEmail)) {
    blockers.push('mailbox_sender_mismatch');
  }
  const inboundDomain = String(profile?.resendInboundDomain || '').trim().toLowerCase();
  if (!inboundDomain || emailDomain(binding.replyToAddress) !== inboundDomain
    || emailDomain(profile?.resendReplyTo) !== inboundDomain) {
    blockers.push('mailbox_reply_domain_mismatch');
  }
  const uniqueBlockers = Array.from(new Set(blockers));
  return { ok: uniqueBlockers.length === 0, blockers: uniqueBlockers };
}

let cachedConfig;

export function getConfig() {
  if (cachedConfig) {
    return cachedConfig;
  }

  const defaultPublicOrigin = isProduction ? 'https://www.uckelegroup.com' : 'http://localhost:5173';
  const adminUsername = process.env.ADMIN_USERNAME || (isProduction ? '' : 'admin');
  const adminPassword = process.env.ADMIN_PASSWORD || (isProduction ? '' : 'change-me-now');
  const sessionSecret =
    process.env.ADMIN_SESSION_SECRET || (isProduction ? '' : 'local-development-session-secret');
  const adminAuthMode = process.env.ADMIN_AUTH_MODE || (isProduction ? 'magic-link' : 'hybrid');
  const adminEmail = process.env.ADMIN_EMAIL || process.env.LEAD_NOTIFICATION_EMAIL || (isProduction ? '' : 'mathew@example.com');
  const viewerUsername = process.env.ADMIN_VIEWER_USERNAME || process.env.SMB_DEAL_HUNTER_VIEWER_USERNAME || (isProduction ? '' : 'smb-deal-hunter');
  const viewerPassword = process.env.ADMIN_VIEWER_PASSWORD || process.env.SMB_DEAL_HUNTER_VIEWER_PASSWORD || (isProduction ? '' : 'view-only-local');
  const viewerEmails = listFromEnv(process.env.ADMIN_VIEWER_EMAILS || process.env.SMB_DEAL_HUNTER_VIEWER_EMAILS);
  const sqlitePath = process.env.SQLITE_PATH || path.join(rootDir, 'data', 'uckele-group.sqlite');
  const defaultDataDir = path.dirname(sqlitePath);
  const cimProvider = resolveCimProviderProfile();
  // The Resend controlled harnesses run keyless: they blank the app's own delivery settings so
  // nothing but the harness can send. The Gmail controlled test (runbook Part C step 5) runs on
  // production, where the digest and admin sign-in links still need Resend; its broker email is
  // confined by the CIM profile binding (one allowed recipient), not by blanking app delivery.
  const controlledMailbox = ['controlled-mailbox', 'controlled-mailbox-limited-smoke']
    .includes(cimProvider.mode) && cimProvider.provider !== 'gmail';

  cachedConfig = {
    rootDir,
    isProduction,
    server: {
      port: numberFromEnv(process.env.PORT, 8787),
      origin: process.env.PUBLIC_SITE_URL || defaultPublicOrigin,
      outboundRequestTimeoutMs: numberFromEnv(process.env.OUTBOUND_HTTP_TIMEOUT_MS, 1000 * 10),
    },
    storage: {
      provider: process.env.STORAGE_PROVIDER || 'sqlite',
      sqlitePath,
      supabaseUrl: process.env.SUPABASE_URL || '',
      supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    },
    backup: {
      enabled: booleanFromEnv(process.env.BACKUP_ENABLED, isProduction && (process.env.STORAGE_PROVIDER || 'sqlite') === 'sqlite'),
      directory: process.env.BACKUP_DIRECTORY || path.join(defaultDataDir, 'backups'),
      retentionDays: Math.max(1, numberFromEnv(process.env.BACKUP_RETENTION_DAYS, 14)),
      retentionCount: Math.max(1, numberFromEnv(process.env.BACKUP_RETENTION_COUNT, 14)),
      time: process.env.BACKUP_DAILY_TIME || '03:30',
      timezone: process.env.BACKUP_TIMEZONE || 'America/Los_Angeles',
      checkIntervalMs: Math.max(60_000, numberFromEnv(process.env.BACKUP_CHECK_INTERVAL_MS, 1000 * 60 * 15)),
    },
    delivery: {
      provider: controlledMailbox ? 'console' : process.env.DELIVERY_PROVIDER || 'console',
      fallbackRecipient: process.env.LEAD_NOTIFICATION_EMAIL || (isProduction ? '' : 'mathew@example.com'),
      resendApiKey: controlledMailbox ? '' : process.env.RESEND_API_KEY || '',
      resendFromEmail: controlledMailbox ? '' : process.env.RESEND_FROM_EMAIL || '',
      resendReplyTo: controlledMailbox ? '' : process.env.RESEND_REPLY_TO || '',
      resendInboundDomain: controlledMailbox ? '' : process.env.RESEND_INBOUND_DOMAIN || '',
      emailWebhookSecret: controlledMailbox
        ? '' : process.env.EMAIL_WEBHOOK_SECRET || process.env.RESEND_WEBHOOK_SECRET || '',
      formspreeEndpoint: process.env.FORMSPREE_ENDPOINT || '',
      emailjsServiceId: process.env.EMAILJS_SERVICE_ID || '',
      emailjsTemplateId: process.env.EMAILJS_TEMPLATE_ID || '',
      emailjsPublicKey: process.env.EMAILJS_PUBLIC_KEY || '',
      emailjsPrivateKey: process.env.EMAILJS_PRIVATE_KEY || '',
      emailjsRateLimitMs: numberFromEnv(process.env.EMAILJS_RATE_LIMIT_MS, 1000),
    },
    brand: {
      companyName: process.env.EMAIL_BRAND_COMPANY_NAME || 'Uckele Group',
      websiteUrl: process.env.PUBLIC_SITE_URL || defaultPublicOrigin,
      mailingAddress: process.env.EMAIL_BRAND_MAILING_ADDRESS || '',
    },
    crm: {
      webhookUrl: process.env.CRM_WEBHOOK_URL || '',
      webhookSecret: process.env.CRM_WEBHOOK_SECRET || '',
    },
    turnstile: {
      siteKey: process.env.TURNSTILE_SITE_KEY || process.env.VITE_TURNSTILE_SITE_KEY || '',
      secretKey: process.env.TURNSTILE_SECRET_KEY || '',
    },
    admin: {
      authMode: adminAuthMode,
      email: adminEmail,
      username: adminUsername,
      password: adminPassword,
      viewerEmails,
      viewerUsername,
      viewerPassword,
      sessionSecret,
      magicLinkSecret: process.env.ADMIN_MAGIC_LINK_SECRET || sessionSecret,
      magicLinkTtlMs: numberFromEnv(process.env.ADMIN_MAGIC_LINK_TTL_MS, 1000 * 60 * 20),
      allowPasswordAuth:
        adminAuthMode === 'password' ||
        adminAuthMode === 'hybrid' ||
        booleanFromEnv(process.env.ADMIN_ALLOW_PASSWORD_AUTH, !isProduction),
      sessionCookieName: 'ug_admin_session',
      sessionMaxAgeMs: numberFromEnv(process.env.ADMIN_SESSION_MAX_AGE_MS, 1000 * 60 * 60 * 12),
    },
    workflow: {
      defaultAssignee: process.env.DEFAULT_LEAD_ASSIGNEE || 'Mathew Uckele',
      defaultFollowUpDelayHours: numberFromEnv(process.env.DEFAULT_FOLLOW_UP_DELAY_HOURS, 24),
    },
    followUp: {
      emailEnabled: booleanFromEnv(process.env.FOLLOW_UP_EMAIL_ENABLED, false),
      aiEnabled: booleanFromEnv(process.env.FOLLOW_UP_AI_ENABLED, false),
      aiApiKeyConfigured: Boolean(process.env.OPENAI_API_KEY?.trim()),
      aiModel: process.env.FOLLOW_UP_AI_MODEL || '',
      aiReasoningEffort: process.env.FOLLOW_UP_AI_REASONING_EFFORT || 'low',
      aiTimeoutMs: explicitNumberFromEnv(process.env.FOLLOW_UP_AI_TIMEOUT_MS, 12_000),
      aiMaxContextChars: explicitNumberFromEnv(process.env.FOLLOW_UP_AI_MAX_CONTEXT_CHARS, 30_000),
      aiMaxOutputTokens: explicitNumberFromEnv(process.env.FOLLOW_UP_AI_MAX_OUTPUT_TOKENS, 1_600),
      aiMaxRetries: explicitNumberFromEnv(process.env.FOLLOW_UP_AI_MAX_RETRIES, 0),
      aiRateLimitPerMinute: explicitNumberFromEnv(process.env.FOLLOW_UP_AI_RATE_LIMIT_PER_MINUTE, 10),
      aiDataHandlingApprovalId: process.env.FOLLOW_UP_AI_DATA_HANDLING_APPROVAL_ID || '',
      aiAcceptedEvalVersion: process.env.FOLLOW_UP_AI_ACCEPTED_EVAL_VERSION || '',
      aiCostRateApprovalId: process.env.FOLLOW_UP_AI_COST_RATE_APPROVAL_ID || '',
      aiSyntheticSmokeId: process.env.FOLLOW_UP_AI_SYNTHETIC_SMOKE_ID || '',
      timezone: process.env.FOLLOW_UP_TIMEZONE || process.env.DEAL_HUNTER_CIM_FOLLOW_UP_TIMEZONE || 'America/Los_Angeles',
      sendWindowStart: process.env.FOLLOW_UP_SEND_WINDOW_START || '08:00',
      sendWindowEnd: process.env.FOLLOW_UP_SEND_WINDOW_END || '17:00',
      weekdaysOnly: booleanFromEnv(process.env.FOLLOW_UP_WEEKDAYS_ONLY, true),
      dailyCap: Math.max(1, Math.min(numberFromEnv(process.env.FOLLOW_UP_DAILY_CAP, 25), 500)),
      recipientRollingCap: Math.max(1, Math.min(numberFromEnv(process.env.FOLLOW_UP_RECIPIENT_30_DAY_CAP, 4), 50)),
      maxTouches: Math.max(1, Math.min(numberFromEnv(process.env.FOLLOW_UP_MAX_TOUCHES, 3), 10)),
      cadenceHours: numberListFromEnv(process.env.FOLLOW_UP_CADENCE_HOURS, [48, 72, 96]).slice(0, 10),
      senderName: process.env.FOLLOW_UP_SENDER_NAME || process.env.EMAIL_BRAND_COMPANY_NAME || 'Uckele Group',
      senderEmail: controlledMailbox
        ? '' : process.env.FOLLOW_UP_SENDER_EMAIL || process.env.RESEND_FROM_EMAIL || '',
      replyTo: controlledMailbox
        ? '' : process.env.FOLLOW_UP_REPLY_TO || process.env.RESEND_REPLY_TO || '',
      requireSignedPreview: booleanFromEnv(process.env.FOLLOW_UP_REQUIRE_SIGNED_PREVIEW, true),
      requireVerifiedReply: booleanFromEnv(process.env.FOLLOW_UP_REQUIRE_VERIFIED_REPLY, isProduction),
      physicalPostalAddress: process.env.FOLLOW_UP_PHYSICAL_POSTAL_ADDRESS || process.env.EMAIL_BRAND_MAILING_ADDRESS || '',
      optOutBaseUrl: process.env.FOLLOW_UP_OPT_OUT_BASE_URL || '',
      replyOptOutEnabled: booleanFromEnv(process.env.FOLLOW_UP_REPLY_OPT_OUT_ENABLED, false),
    },
    dealHunter: {
      recipient: process.env.DEAL_HUNTER_EMAIL_RECIPIENT || adminEmail,
      cronSecret: process.env.DEAL_HUNTER_CRON_SECRET || '',
      cimProvider: {
        ...cimProvider,
      },
      // The owner's Gmail mailbox for Pursue sending. All empty until the owner sets them;
      // tokenKey is a 32-byte base64 AES-256-GCM key for the stored refresh token.
      gmail: {
        clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
        clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || '',
        senderAddress: (process.env.DEAL_HUNTER_GMAIL_SENDER_ADDRESS || '').trim(),
        tokenKey: process.env.DEAL_HUNTER_GMAIL_TOKEN_KEY || '',
      },
      // The owner's name, the From display name on Pursue CIM emails. The emails end with the
      // owner's Gmail signature, read from Gmail (pursueEmailSignature.js). Sending is refused by
      // readiness (signature_incomplete) while the name is blank or no signature is loaded, so
      // this is not a startup requirement.
      sender: {
        name: (process.env.DEAL_HUNTER_SENDER_NAME || '').trim(),
      },
      sheetCsvUrls: listFromEnv(process.env.DEAL_HUNTER_SHEET_CSV_URLS || process.env.DEAL_HUNTER_SHEET_CSV_URL),
      // Opened by the admin's Daily Deal Update button. Read here only, and never sent in a page
      // or an API body.
      dailyDealSheetUrl: googleSheetUrlFromEnv(process.env.DEAL_HUNTER_DAILY_DEAL_SHEET_URL),
      // Airtable is retired from Deal Hunter. Keep the public configuration
      // field pinned off so an obsolete deployment variable cannot silently
      // reintroduce it into source collection or Stage 2 source policy.
      airtableEnabled: false,
      lookbackDays: numberFromEnv(process.env.DEAL_HUNTER_LOOKBACK_DAYS, 4),
      maxSourceRecords: numberFromEnv(process.env.DEAL_HUNTER_MAX_SOURCE_RECORDS, 8000),
      sheetCsvMaxPayloadBytes: numberFromEnv(process.env.DEAL_HUNTER_SHEET_CSV_MAX_PAYLOAD_BYTES, 8 * 1024 * 1024),
      dealOsExportMaxPayloadBytes: explicitNumberFromEnv(process.env.DEAL_HUNTER_DEAL_OS_EXPORT_MAX_PAYLOAD_BYTES, 8 * 1024 * 1024),
      dealOsExportMaxRecords: explicitNumberFromEnv(process.env.DEAL_HUNTER_DEAL_OS_EXPORT_MAX_RECORDS, 1000),
      dealOsExportMaxAgeHours: explicitNumberFromEnv(process.env.DEAL_HUNTER_DEAL_OS_EXPORT_MAX_AGE_HOURS, 72),
      dailyEmail: {
        enabled: booleanFromEnv(process.env.DEAL_HUNTER_DAILY_EMAIL_ENABLED, isProduction),
        time: process.env.DEAL_HUNTER_DAILY_EMAIL_TIME || '08:00',
        timezone: process.env.DEAL_HUNTER_DAILY_EMAIL_TIMEZONE || 'America/Los_Angeles',
        checkIntervalMs: numberFromEnv(process.env.DEAL_HUNTER_DAILY_EMAIL_CHECK_INTERVAL_MS, 1000 * 60),
        retryIntervalMs: numberFromEnv(process.env.DEAL_HUNTER_DAILY_EMAIL_RETRY_INTERVAL_MS, 1000 * 60 * 30),
        markerDir: process.env.DEAL_HUNTER_DAILY_EMAIL_MARKER_DIR || path.join(defaultDataDir, 'deal-hunter-daily-email'),
      },
      // Weekday Sheet sync, then automatic Pursue. Ships off; the schedule is fixed by the spec.
      sheetSync: {
        enabled: process.env.DEAL_HUNTER_SHEET_SYNC_ENABLED === 'true',
        runAt: '07:30',
        timezone: 'America/Los_Angeles',
        retryIntervalMs: 1_800_000,
        retryUntil: '12:00',
        checkIntervalMs: 60_000,
      },
      // The 15-minute Pursue sender (spec 2026-11-03 §5.1). Ships off.
      pursueSender: {
        enabled: process.env.DEAL_HUNTER_PURSUE_SENDER_ENABLED === 'true',
        intervalMinutes: 15,
      },
      // The 5-minute Gmail reply poller (spec 2026-11-03 §6). Ships off.
      replyPoller: {
        enabled: process.env.DEAL_HUNTER_PURSUE_REPLY_POLLER_ENABLED === 'true',
        intervalMinutes: 5,
      },
      cimFollowUp: {
        enabled: booleanFromEnv(process.env.DEAL_HUNTER_CIM_FOLLOW_UP_ENABLED, false),
        checkIntervalMs: numberFromEnv(process.env.DEAL_HUNTER_CIM_FOLLOW_UP_CHECK_INTERVAL_MS, 1000 * 60 * 60),
        firstDelayHours: numberFromEnv(process.env.DEAL_HUNTER_CIM_FOLLOW_UP_FIRST_DELAY_HOURS, 48),
        intervalHours: numberFromEnv(process.env.DEAL_HUNTER_CIM_FOLLOW_UP_INTERVAL_HOURS, 72),
        maxCount: Math.max(0, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_FOLLOW_UP_MAX_COUNT, 3), 10)),
        delaySequenceHours: numberListFromEnv(process.env.DEAL_HUNTER_CIM_FOLLOW_UP_DELAYS_HOURS, [48, 72, 96]).slice(0, 10),
        weekdaysOnly: booleanFromEnv(process.env.DEAL_HUNTER_CIM_FOLLOW_UP_WEEKDAYS_ONLY, true),
        timezone: process.env.DEAL_HUNTER_CIM_FOLLOW_UP_TIMEZONE || 'America/Los_Angeles',
        sendWindowStart: process.env.DEAL_HUNTER_CIM_FOLLOW_UP_SEND_WINDOW_START || '08:00',
        sendWindowEnd: process.env.DEAL_HUNTER_CIM_FOLLOW_UP_SEND_WINDOW_END || '17:00',
      },
      // Automatic Pursue ships off; its mode lives in a durable activation record.
      // This is only the default active-mode cap per owner business date (1-10).
      autoPursue: {
        activeDailyCap: Math.max(1, Math.min(Math.trunc(numberFromEnv(process.env.DEAL_HUNTER_AUTO_PURSUE_ACTIVE_DAILY_CAP, 3)), 10)),
      },
      cimOutreach: {
        paused: booleanFromEnv(process.env.DEAL_HUNTER_CIM_OUTREACH_PAUSED, false),
        recipientCap24Hours: explicitNumberFromEnv(process.env.DEAL_HUNTER_CIM_RECIPIENT_24_HOUR_CAP, 1),
        recipientCap30Days: explicitNumberFromEnv(process.env.DEAL_HUNTER_CIM_RECIPIENT_30_DAY_TOUCH_CAP, 4),
        overrideMaxHours: explicitNumberFromEnv(process.env.DEAL_HUNTER_CIM_RECIPIENT_OVERRIDE_MAX_HOURS, 24),
      },
      cimAutomation: {
        stage: Math.max(1, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_STAGE, 1), 3)),
        paused: booleanFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_PAUSED, true),
        stage2MinimumReviews: Math.max(25, numberFromEnv(process.env.DEAL_HUNTER_CIM_STAGE2_MIN_REVIEWS, 25)),
        stage2MinimumEligibleCohort: Math.max(10, numberFromEnv(process.env.DEAL_HUNTER_CIM_STAGE2_MIN_ELIGIBLE_COHORT, 10)),
        stage2MinimumUnchangedApprovalRate: Math.max(0.95, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_STAGE2_MIN_UNCHANGED_APPROVAL_RATE, 0.95), 1)),
        stage3MinimumReviews: Math.max(50, numberFromEnv(process.env.DEAL_HUNTER_CIM_STAGE3_MIN_REVIEWS, 50)),
        stage3MinimumApprovalRate: Math.max(0.9, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_STAGE3_MIN_APPROVAL_RATE, 0.9), 1)),
        ruleVersion: 'cim-stage2-trusted-rules-v3',
        sourcePolicyVersion: 'cim-stage2-smb-sheet-only-v1',
        minimumScore: Math.max(90, numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_MIN_SCORE, 90)),
        canaryDailyInitialCap: 1,
        activeDailyInitialCap: Math.max(1, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_DAILY_CAP, 3), 10)),
        recipientFirstContactOnly: true,
        maximumProfitMultiple: Math.max(1, numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_MAX_PROFIT_MULTIPLE, 4)),
        timezone: process.env.DEAL_HUNTER_CIM_AUTOMATION_TIMEZONE || 'America/Los_Angeles',
        sendWindowStart: process.env.DEAL_HUNTER_CIM_AUTOMATION_SEND_WINDOW_START || '08:00',
        sendWindowEnd: process.env.DEAL_HUNTER_CIM_AUTOMATION_SEND_WINDOW_END || '17:00',
        weekdaysOnly: booleanFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_WEEKDAYS_ONLY, true),
        allowedSourceIds: listFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_ALLOWED_SOURCE_IDS || 'sheet-0'),
        maximumSourceAgeHours: Math.max(1, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_SOURCE_MAX_AGE_HOURS, 24), 168)),
        shadowFreshnessHours: Math.max(1, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_SHADOW_MAX_AGE_HOURS, 24), 168)),
        activationMaxAgeHours: Math.max(1, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_ACTIVATION_MAX_AGE_HOURS, 168), 720)),
        adverseEventWindowDays: Math.max(7, Math.min(numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_ADVERSE_WINDOW_DAYS, 30), 90)),
        physicalPostalAddress: process.env.DEAL_HUNTER_CIM_AUTOMATION_PHYSICAL_POSTAL_ADDRESS || process.env.EMAIL_BRAND_MAILING_ADDRESS || '',
        replyOptOutEnabled: booleanFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_REPLY_OPT_OUT_ENABLED, false),
        complianceClassificationReference: process.env.DEAL_HUNTER_CIM_AUTOMATION_COMPLIANCE_REFERENCE || '',
        copyAcceptanceReference: process.env.DEAL_HUNTER_CIM_AUTOMATION_COPY_ACCEPTANCE_REFERENCE || '',
        senderAuthenticationReference: process.env.DEAL_HUNTER_CIM_AUTOMATION_SENDER_AUTH_REFERENCE || '',
        dmarcReviewReference: process.env.DEAL_HUNTER_CIM_AUTOMATION_DMARC_REVIEW_REFERENCE || '',
        schedulerEnabled: booleanFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_SCHEDULER_ENABLED, false),
        schedulerCheckIntervalMs: Math.max(60_000, numberFromEnv(process.env.DEAL_HUNTER_CIM_AUTOMATION_CHECK_INTERVAL_MS, 15 * 60 * 1000)),
      },
    },
    secureDocuments: {
      tokenSecret: process.env.SECURE_DOCUMENTS_TOKEN_SECRET || sessionSecret,
      requestTtlMs: numberFromEnv(process.env.SECURE_DOCUMENTS_REQUEST_TTL_MS, 1000 * 60 * 60 * 24 * 14),
      maxUploadBytes: numberFromEnv(process.env.SECURE_DOCUMENTS_MAX_UPLOAD_BYTES, 8 * 1024 * 1024),
      maxTotalUploadBytes: numberFromEnv(process.env.SECURE_DOCUMENTS_MAX_TOTAL_UPLOAD_BYTES, 24 * 1024 * 1024),
      maxConcurrentUploads: Math.max(1, numberFromEnv(process.env.SECURE_DOCUMENTS_MAX_CONCURRENT_UPLOADS, 2)),
      storageDir: process.env.SECURE_DOCUMENTS_STORAGE_DIR || path.join(rootDir, 'data', 'secure-documents'),
    },
    protection: {
      contactJsonLimit: process.env.CONTACT_JSON_LIMIT || '64kb',
      rateLimitWindowMs: numberFromEnv(process.env.RATE_LIMIT_WINDOW_MS, 1000 * 60 * 10),
      rateLimitRetentionMs: numberFromEnv(process.env.RATE_LIMIT_RETENTION_MS, 1000 * 60 * 60 * 24 * 30),
      rateLimitMax: numberFromEnv(process.env.RATE_LIMIT_MAX, 6),
      minSubmitTimeMs: numberFromEnv(process.env.MIN_SUBMIT_TIME_MS, 4000),
      spamScoreThreshold: numberFromEnv(process.env.SPAM_SCORE_THRESHOLD, 50),
    },
    analytics: {
      enabled: booleanFromEnv(process.env.ANALYTICS_ENABLED, true),
      retentionDays: Math.max(1, numberFromEnv(process.env.ANALYTICS_RETENTION_DAYS, 90)),
      rateLimitWindowMs: Math.max(1_000, numberFromEnv(process.env.ANALYTICS_RATE_LIMIT_WINDOW_MS, 60_000)),
      rateLimitMax: Math.max(1, numberFromEnv(process.env.ANALYTICS_RATE_LIMIT_MAX, 120)),
    },
  };

  return cachedConfig;
}

export function validateConfig(config = getConfig()) {
  const errors = [];
  const warnings = [];
  const requireValue = (value, label) => {
    if (!String(value || '').trim()) {
      errors.push(`${label} is required.`);
    }
  };
  const requirePositiveNumber = (value, label, { integer = false, max = Infinity } = {}) => {
    if (value === undefined) {
      return;
    }
    const numericValue = Number(value);
    if (
      !Number.isFinite(numericValue) ||
      numericValue <= 0 ||
      numericValue > max ||
      (integer && !Number.isInteger(numericValue))
    ) {
      errors.push(`${label} must be a positive${integer ? ' integer' : ''}${Number.isFinite(max) ? ` no greater than ${max}` : ''}.`);
    }
  };
  const requireNonNegativeNumber = (value, label, { integer = false, max = Infinity } = {}) => {
    if (value === undefined) {
      return;
    }
    const numericValue = Number(value);
    if (
      !Number.isFinite(numericValue) ||
      numericValue < 0 ||
      numericValue > max ||
      (integer && !Number.isInteger(numericValue))
    ) {
      errors.push(`${label} must be a non-negative${integer ? ' integer' : ''}${Number.isFinite(max) ? ` no greater than ${max}` : ''}.`);
    }
  };
  const requireHttpUrl = (value, label, { originOnly = false } = {}) => {
    if (value === undefined || value === null || value === '') {
      return;
    }

    try {
      const url = new URL(String(value));
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('invalid protocol or credentials');
      }
      if (originOnly && (url.pathname !== '/' || url.search || url.hash)) {
        throw new Error('not an origin');
      }
    } catch {
      errors.push(`${label} must be a valid HTTP(S)${originOnly ? ' origin without a path, query, or fragment' : ' URL'}.`);
    }
  };
  const configuredEmailAddress = (value) => {
    const normalized = String(value || '').trim();
    if (/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(normalized)) return normalized;
    return normalized.match(/^[^<>\r\n,]{1,160}<([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})>$/i)?.[1] || '';
  };
  const markerParentIsWritable = (value) => {
    let candidate = path.resolve(String(value || ''));
    while (!existsSync(candidate)) {
      const parent = path.dirname(candidate);
      if (parent === candidate) return false;
      candidate = parent;
    }
    try {
      if (!statSync(candidate).isDirectory()) return false;
      accessSync(candidate, constants.W_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (!['sqlite', 'supabase'].includes(config.storage.provider)) {
    errors.push('STORAGE_PROVIDER must be sqlite or supabase.');
  }

  if (!['console', 'resend', 'emailjs', 'formspree'].includes(config.delivery.provider)) {
    errors.push('DELIVERY_PROVIDER must be console, resend, emailjs, or formspree.');
  }

  if (!['password', 'magic-link', 'hybrid'].includes(config.admin.authMode)) {
    errors.push('ADMIN_AUTH_MODE must be password, magic-link, or hybrid.');
  }

  if (Boolean(config.turnstile.siteKey) !== Boolean(config.turnstile.secretKey)) {
    errors.push('TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY must be configured together.');
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: config.dealHunter.dailyEmail.timezone }).format();
  } catch {
    errors.push('DEAL_HUNTER_DAILY_EMAIL_TIMEZONE is not a valid IANA timezone.');
  }

  try {
    new Intl.DateTimeFormat('en-US', {
      timeZone: config.dealHunter.cimFollowUp?.timezone || config.dealHunter.dailyEmail.timezone,
    }).format();
  } catch {
    errors.push('DEAL_HUNTER_CIM_FOLLOW_UP_TIMEZONE is not a valid IANA timezone.');
  }

  try {
    new Intl.DateTimeFormat('en-US', {
      timeZone: config.dealHunter.cimAutomation?.timezone || 'America/Los_Angeles',
    }).format();
  } catch {
    errors.push('DEAL_HUNTER_CIM_AUTOMATION_TIMEZONE is not a valid IANA timezone.');
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: config.backup?.timezone || 'America/Los_Angeles' }).format();
  } catch {
    errors.push('BACKUP_TIMEZONE is not a valid IANA timezone.');
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: config.followUp?.timezone || 'America/Los_Angeles' }).format();
  } catch {
    errors.push('FOLLOW_UP_TIMEZONE is not a valid IANA timezone.');
  }

  if (config.storage.provider === 'supabase') {
    requireValue(config.storage.supabaseUrl, 'SUPABASE_URL');
    requireValue(config.storage.supabaseServiceRoleKey, 'SUPABASE_SERVICE_ROLE_KEY');
    requireHttpUrl(config.storage.supabaseUrl, 'SUPABASE_URL');
  }

  if (config.delivery.provider === 'resend') {
    requireValue(config.delivery.resendApiKey, 'RESEND_API_KEY');
    requireValue(config.delivery.resendFromEmail, 'RESEND_FROM_EMAIL');
    requireValue(config.delivery.fallbackRecipient, 'LEAD_NOTIFICATION_EMAIL');
  }

  if (config.delivery.provider === 'emailjs') {
    requireValue(config.delivery.emailjsServiceId, 'EMAILJS_SERVICE_ID');
    requireValue(config.delivery.emailjsTemplateId, 'EMAILJS_TEMPLATE_ID');
    requireValue(config.delivery.emailjsPublicKey, 'EMAILJS_PUBLIC_KEY');
    requireValue(config.delivery.fallbackRecipient, 'LEAD_NOTIFICATION_EMAIL');
  }

  if (config.delivery.provider === 'formspree') {
    requireValue(config.delivery.formspreeEndpoint, 'FORMSPREE_ENDPOINT');
    requireHttpUrl(config.delivery.formspreeEndpoint, 'FORMSPREE_ENDPOINT');
  }

  requireHttpUrl(config.server?.origin, 'PUBLIC_SITE_URL', { originOnly: true });
  requireHttpUrl(config.crm?.webhookUrl, 'CRM_WEBHOOK_URL');

  const scheduledTime = String(config.dealHunter.dailyEmail.time || '10:15');
  const scheduledTimeMatch = scheduledTime.match(/^(\d{2}):(\d{2})$/);
  if (!scheduledTimeMatch || Number(scheduledTimeMatch[1]) > 23 || Number(scheduledTimeMatch[2]) > 59) {
    errors.push('DEAL_HUNTER_DAILY_EMAIL_TIME must use a valid 24-hour HH:MM value.');
  }

  const backupTime = String(config.backup?.time || '03:30');
  const backupTimeMatch = backupTime.match(/^(\d{1,2}):(\d{2})$/);
  if (!backupTimeMatch || Number(backupTimeMatch[1]) > 23 || Number(backupTimeMatch[2]) > 59) {
    errors.push('BACKUP_DAILY_TIME must use a valid 24-hour HH:MM value.');
  }

  requirePositiveNumber(config.server?.port, 'PORT', { integer: true, max: 65_535 });
  requirePositiveNumber(config.server?.outboundRequestTimeoutMs, 'OUTBOUND_HTTP_TIMEOUT_MS');
  requirePositiveNumber(config.delivery?.emailjsRateLimitMs, 'EMAILJS_RATE_LIMIT_MS');
  requirePositiveNumber(config.admin.magicLinkTtlMs, 'ADMIN_MAGIC_LINK_TTL_MS');
  requirePositiveNumber(config.admin.sessionMaxAgeMs, 'ADMIN_SESSION_MAX_AGE_MS');
  requirePositiveNumber(config.secureDocuments.requestTtlMs, 'SECURE_DOCUMENTS_REQUEST_TTL_MS');
  requirePositiveNumber(config.secureDocuments.maxUploadBytes, 'SECURE_DOCUMENTS_MAX_UPLOAD_BYTES', { integer: true });
  requirePositiveNumber(config.secureDocuments.maxTotalUploadBytes, 'SECURE_DOCUMENTS_MAX_TOTAL_UPLOAD_BYTES', { integer: true });
  requirePositiveNumber(config.secureDocuments.maxConcurrentUploads, 'SECURE_DOCUMENTS_MAX_CONCURRENT_UPLOADS', { integer: true });
  requirePositiveNumber(config.dealHunter.dailyEmail.checkIntervalMs, 'DEAL_HUNTER_DAILY_EMAIL_CHECK_INTERVAL_MS');
  requirePositiveNumber(config.dealHunter.dailyEmail.retryIntervalMs, 'DEAL_HUNTER_DAILY_EMAIL_RETRY_INTERVAL_MS');
  requirePositiveNumber(config.dealHunter.cimFollowUp?.checkIntervalMs, 'DEAL_HUNTER_CIM_FOLLOW_UP_CHECK_INTERVAL_MS');
  requirePositiveNumber(config.dealHunter.cimFollowUp?.firstDelayHours, 'DEAL_HUNTER_CIM_FOLLOW_UP_FIRST_DELAY_HOURS');
  requirePositiveNumber(config.dealHunter.cimFollowUp?.intervalHours, 'DEAL_HUNTER_CIM_FOLLOW_UP_INTERVAL_HOURS');
  requirePositiveNumber(config.dealHunter.cimAutomation?.schedulerCheckIntervalMs, 'DEAL_HUNTER_CIM_AUTOMATION_CHECK_INTERVAL_MS');
  requireNonNegativeNumber(config.dealHunter.cimFollowUp?.maxCount, 'DEAL_HUNTER_CIM_FOLLOW_UP_MAX_COUNT', { integer: true, max: 10 });
  requirePositiveNumber(config.dealHunter.cimOutreach?.recipientCap24Hours, 'DEAL_HUNTER_CIM_RECIPIENT_24_HOUR_CAP', { integer: true, max: 100 });
  requirePositiveNumber(config.dealHunter.cimOutreach?.recipientCap30Days, 'DEAL_HUNTER_CIM_RECIPIENT_30_DAY_TOUCH_CAP', { integer: true, max: 500 });
  requirePositiveNumber(config.dealHunter.cimOutreach?.overrideMaxHours, 'DEAL_HUNTER_CIM_RECIPIENT_OVERRIDE_MAX_HOURS', { integer: true, max: 168 });
  if (Number(config.dealHunter.cimOutreach?.recipientCap30Days) < Number(config.dealHunter.cimOutreach?.recipientCap24Hours)) {
    errors.push('DEAL_HUNTER_CIM_RECIPIENT_30_DAY_TOUCH_CAP must be greater than or equal to DEAL_HUNTER_CIM_RECIPIENT_24_HOUR_CAP.');
  }
  const cimWindowTimes = [
    [config.dealHunter.cimFollowUp?.sendWindowStart ?? '08:00', 'DEAL_HUNTER_CIM_FOLLOW_UP_SEND_WINDOW_START'],
    [config.dealHunter.cimFollowUp?.sendWindowEnd ?? '17:00', 'DEAL_HUNTER_CIM_FOLLOW_UP_SEND_WINDOW_END'],
  ];
  const cimWindowMinutes = cimWindowTimes.map(([value, name]) => {
    const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
      errors.push(`${name} must use a valid zero-padded 24-hour HH:MM value.`);
      return null;
    }
    return Number(match[1]) * 60 + Number(match[2]);
  });
  if (cimWindowMinutes.every((value) => value !== null) && cimWindowMinutes[0] >= cimWindowMinutes[1]) {
    errors.push('DEAL_HUNTER_CIM_FOLLOW_UP_SEND_WINDOW_START must be earlier than DEAL_HUNTER_CIM_FOLLOW_UP_SEND_WINDOW_END.');
  }
  const stage2WindowTimes = [
    [config.dealHunter.cimAutomation?.sendWindowStart ?? '08:00', 'DEAL_HUNTER_CIM_AUTOMATION_SEND_WINDOW_START'],
    [config.dealHunter.cimAutomation?.sendWindowEnd ?? '17:00', 'DEAL_HUNTER_CIM_AUTOMATION_SEND_WINDOW_END'],
  ];
  const stage2WindowMinutes = stage2WindowTimes.map(([value, name]) => {
    const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
      errors.push(`${name} must use a valid zero-padded 24-hour HH:MM value.`);
      return null;
    }
    return Number(match[1]) * 60 + Number(match[2]);
  });
  if (stage2WindowMinutes.every((value) => value !== null) && stage2WindowMinutes[0] >= stage2WindowMinutes[1]) {
    errors.push('DEAL_HUNTER_CIM_AUTOMATION_SEND_WINDOW_START must be earlier than DEAL_HUNTER_CIM_AUTOMATION_SEND_WINDOW_END.');
  }
  if (stage2WindowMinutes[0] !== null
    && (stage2WindowMinutes[0] < 8 * 60 || stage2WindowMinutes[0] >= 17 * 60)) {
    errors.push('DEAL_HUNTER_CIM_AUTOMATION_SEND_WINDOW_START must be within 08:00 inclusive and 17:00 exclusive.');
  }
  requirePositiveNumber(config.dealHunter.lookbackDays, 'DEAL_HUNTER_LOOKBACK_DAYS');
  requirePositiveNumber(config.dealHunter.maxSourceRecords, 'DEAL_HUNTER_MAX_SOURCE_RECORDS', { integer: true });
  requirePositiveNumber(config.dealHunter.sheetCsvMaxPayloadBytes, 'DEAL_HUNTER_SHEET_CSV_MAX_PAYLOAD_BYTES', { integer: true });
  requirePositiveNumber(config.dealHunter.dealOsExportMaxPayloadBytes, 'DEAL_HUNTER_DEAL_OS_EXPORT_MAX_PAYLOAD_BYTES', { integer: true, max: 20 * 1024 * 1024 });
  requirePositiveNumber(config.dealHunter.dealOsExportMaxRecords, 'DEAL_HUNTER_DEAL_OS_EXPORT_MAX_RECORDS', { integer: true, max: 1000 });
  requirePositiveNumber(config.dealHunter.dealOsExportMaxAgeHours, 'DEAL_HUNTER_DEAL_OS_EXPORT_MAX_AGE_HOURS', { max: 24 * 30 });
  requirePositiveNumber(config.protection?.rateLimitWindowMs, 'RATE_LIMIT_WINDOW_MS');
  requirePositiveNumber(config.protection?.rateLimitRetentionMs, 'RATE_LIMIT_RETENTION_MS');
  requirePositiveNumber(config.protection?.rateLimitMax, 'RATE_LIMIT_MAX', { integer: true });
  requirePositiveNumber(config.protection?.minSubmitTimeMs, 'MIN_SUBMIT_TIME_MS');
  requirePositiveNumber(config.protection?.spamScoreThreshold, 'SPAM_SCORE_THRESHOLD');
  requirePositiveNumber(config.analytics?.retentionDays, 'ANALYTICS_RETENTION_DAYS', { integer: true, max: 3650 });
  requirePositiveNumber(config.analytics?.rateLimitWindowMs, 'ANALYTICS_RATE_LIMIT_WINDOW_MS');
  requirePositiveNumber(config.analytics?.rateLimitMax, 'ANALYTICS_RATE_LIMIT_MAX', { integer: true });
  requirePositiveNumber(config.backup?.retentionDays, 'BACKUP_RETENTION_DAYS', { integer: true });
  requirePositiveNumber(config.backup?.retentionCount, 'BACKUP_RETENTION_COUNT', { integer: true });
  requirePositiveNumber(config.backup?.checkIntervalMs, 'BACKUP_CHECK_INTERVAL_MS');
  requirePositiveNumber(config.followUp?.aiTimeoutMs, 'FOLLOW_UP_AI_TIMEOUT_MS', { integer: true, max: 60_000 });
  requirePositiveNumber(config.followUp?.aiMaxContextChars, 'FOLLOW_UP_AI_MAX_CONTEXT_CHARS', { integer: true, max: 100_000 });
  requirePositiveNumber(config.followUp?.aiMaxOutputTokens, 'FOLLOW_UP_AI_MAX_OUTPUT_TOKENS', { integer: true, max: 4_000 });
  requireNonNegativeNumber(config.followUp?.aiMaxRetries, 'FOLLOW_UP_AI_MAX_RETRIES', { integer: true, max: 2 });
  requirePositiveNumber(config.followUp?.aiRateLimitPerMinute, 'FOLLOW_UP_AI_RATE_LIMIT_PER_MINUTE', { integer: true, max: 120 });
  requirePositiveNumber(config.followUp?.dailyCap, 'FOLLOW_UP_DAILY_CAP', { integer: true, max: 500 });
  requirePositiveNumber(config.followUp?.recipientRollingCap, 'FOLLOW_UP_RECIPIENT_30_DAY_CAP', { integer: true, max: 50 });
  requirePositiveNumber(config.followUp?.maxTouches, 'FOLLOW_UP_MAX_TOUCHES', { integer: true, max: 10 });

  for (const [value, label] of [
    [config.followUp?.sendWindowStart || '08:00', 'FOLLOW_UP_SEND_WINDOW_START'],
    [config.followUp?.sendWindowEnd || '17:00', 'FOLLOW_UP_SEND_WINDOW_END'],
  ]) {
    const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
      errors.push(`${label} must use a valid 24-hour HH:MM value.`);
    }
  }

  if (config.followUp?.aiEnabled) {
    requireValue(config.followUp.aiModel, 'FOLLOW_UP_AI_MODEL');
    requireValue(config.followUp.aiReasoningEffort, 'FOLLOW_UP_AI_REASONING_EFFORT');
    requireValue(config.followUp.aiDataHandlingApprovalId, 'FOLLOW_UP_AI_DATA_HANDLING_APPROVAL_ID');
    requireValue(config.followUp.aiAcceptedEvalVersion, 'FOLLOW_UP_AI_ACCEPTED_EVAL_VERSION');
    requireValue(config.followUp.aiCostRateApprovalId, 'FOLLOW_UP_AI_COST_RATE_APPROVAL_ID');
    requireValue(config.followUp.aiSyntheticSmokeId, 'FOLLOW_UP_AI_SYNTHETIC_SMOKE_ID');
    if (!config.followUp.aiApiKeyConfigured) {
      errors.push('OPENAI_API_KEY is required when FOLLOW_UP_AI_ENABLED=true.');
    }
    if (!FOLLOW_UP_AI_REASONING_EFFORTS.includes(config.followUp.aiReasoningEffort)) {
      errors.push(`FOLLOW_UP_AI_REASONING_EFFORT must be one of: ${FOLLOW_UP_AI_REASONING_EFFORTS.join(', ')}.`);
    }
    if (config.followUp.aiAcceptedEvalVersion !== FOLLOW_UP_EVAL_VERSION) {
      errors.push(`FOLLOW_UP_AI_ACCEPTED_EVAL_VERSION must equal the current accepted corpus version (${FOLLOW_UP_EVAL_VERSION}).`);
    }
    if (Number(config.followUp.aiTimeoutMs) < 1_000) {
      errors.push('FOLLOW_UP_AI_TIMEOUT_MS must be at least 1000.');
    }
    if (Number(config.followUp.aiMaxContextChars) < 2_000) {
      errors.push('FOLLOW_UP_AI_MAX_CONTEXT_CHARS must be at least 2000.');
    }
    if (Number(config.followUp.aiMaxOutputTokens) < 256) {
      errors.push('FOLLOW_UP_AI_MAX_OUTPUT_TOKENS must be at least 256.');
    }
  }

  if (config.followUp?.emailEnabled) {
    if (config.delivery.provider !== 'resend') {
      errors.push('DELIVERY_PROVIDER=resend is required when generic CRM follow-up email is enabled.');
    }
    requireValue(config.delivery.resendApiKey, 'RESEND_API_KEY');
    requireValue(config.followUp.senderEmail, 'FOLLOW_UP_SENDER_EMAIL or RESEND_FROM_EMAIL');
    requireValue(config.followUp.replyTo, 'FOLLOW_UP_REPLY_TO or RESEND_REPLY_TO');
    const followUpSender = String(config.followUp.senderEmail || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase() || '';
    const deliverySender = String(config.delivery.resendFromEmail || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase() || '';
    const followUpReplyTo = String(config.followUp.replyTo || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase() || '';
    const deliveryReplyTo = String(config.delivery.resendReplyTo || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase() || '';
    if (followUpSender && deliverySender && followUpSender !== deliverySender) {
      errors.push('FOLLOW_UP_SENDER_EMAIL must match the RESEND_FROM_EMAIL address.');
    }
    if (followUpReplyTo && deliveryReplyTo && followUpReplyTo !== deliveryReplyTo) {
      errors.push('FOLLOW_UP_REPLY_TO must match RESEND_REPLY_TO.');
    }
    if (followUpReplyTo && config.delivery.resendInboundDomain
      && followUpReplyTo.split('@')[1] !== String(config.delivery.resendInboundDomain).trim().toLowerCase().replace(/^@/, '')) {
      errors.push('FOLLOW_UP_REPLY_TO must use RESEND_INBOUND_DOMAIN.');
    }
    if (config.isProduction && config.followUp.requireSignedPreview === false) {
      errors.push('FOLLOW_UP_REQUIRE_SIGNED_PREVIEW cannot be disabled in production.');
    }
    if (config.followUp.requireSignedPreview !== false && String(config.admin?.sessionSecret || '').length < 16) {
      errors.push('ADMIN_SESSION_SECRET is required to sign exact CRM follow-up previews.');
    }
    requireValue(config.delivery.emailWebhookSecret, 'RESEND_WEBHOOK_SECRET or EMAIL_WEBHOOK_SECRET');
    requireValue(config.delivery.resendInboundDomain, 'RESEND_INBOUND_DOMAIN');
    requireValue(config.followUp.physicalPostalAddress, 'FOLLOW_UP_PHYSICAL_POSTAL_ADDRESS or EMAIL_BRAND_MAILING_ADDRESS');
    if (!config.followUp.replyOptOutEnabled && !config.followUp.optOutBaseUrl) {
      errors.push('FOLLOW_UP_REPLY_OPT_OUT_ENABLED=true or FOLLOW_UP_OPT_OUT_BASE_URL is required when generic CRM follow-up email is enabled.');
    }
    requireHttpUrl(config.followUp.optOutBaseUrl, 'FOLLOW_UP_OPT_OUT_BASE_URL');
  }

  if (
    Number.isFinite(Number(config.protection?.rateLimitRetentionMs)) &&
    Number.isFinite(Number(config.protection?.rateLimitWindowMs)) &&
    Number(config.protection.rateLimitRetentionMs) < Number(config.protection.rateLimitWindowMs)
  ) {
    errors.push('RATE_LIMIT_RETENTION_MS must be greater than or equal to RATE_LIMIT_WINDOW_MS.');
  }

  if (config.isProduction) {
    // The keyless Resend controlled harness blanks the app's own email, so production can't run
    // it (2026-11-06 outage). Name the cause before the delivery errors it produces.
    const cimProfile = config.dealHunter?.cimProvider;
    if (['controlled-mailbox', 'controlled-mailbox-limited-smoke'].includes(cimProfile?.mode)
      && cimProfile?.provider !== 'gmail') {
      errors.push(cimProfile.mode === 'controlled-mailbox'
        ? `DEAL_HUNTER_CIM_PROVIDER_PROFILE=${cimProfile.profile} needs DEAL_HUNTER_CIM_MAILBOX_PROVIDER=gmail in production; without it the controlled harness turns off the app's own email. Unset the profile or set the provider to gmail.`
        : `DEAL_HUNTER_CIM_PROVIDER_PROFILE=${cimProfile.profile} is an offline harness that turns off the app's own email, so production can't run it. Unset the profile.`);
    }
    requireValue(config.admin.email, 'ADMIN_EMAIL');

    if (String(config.admin.sessionSecret || '').length < 32) {
      errors.push('ADMIN_SESSION_SECRET must contain at least 32 characters in production.');
    }

    if (['magic-link', 'hybrid'].includes(config.admin.authMode) && String(config.admin.magicLinkSecret || '').length < 32) {
      errors.push('ADMIN_MAGIC_LINK_SECRET must contain at least 32 characters when magic-link authentication is enabled.');
    }

    if (String(config.secureDocuments.tokenSecret || '').length < 32) {
      errors.push('SECURE_DOCUMENTS_TOKEN_SECRET must contain at least 32 characters in production.');
    }

    if (config.secureDocuments.tokenSecret === config.admin.sessionSecret) {
      errors.push('SECURE_DOCUMENTS_TOKEN_SECRET must be different from ADMIN_SESSION_SECRET in production.');
    }

    if (config.delivery.provider === 'console') {
      errors.push('DELIVERY_PROVIDER=console is not allowed in production.');
    }

    if (config.delivery.provider === 'formspree') {
      errors.push('DELIVERY_PROVIDER=formspree is inbound-only and cannot support production admin or Deal Hunter email. Use resend or emailjs.');
    }

    if (config.dealHunter.dailyEmail?.enabled) {
      const recipient = config.dealHunter.recipient || config.admin.email || '';
      if (config.delivery.provider !== 'resend') {
        errors.push('DELIVERY_PROVIDER=resend is required when the production Daily Deal Hunter digest is enabled.');
      }
      requireValue(config.delivery.resendApiKey, 'RESEND_API_KEY for the enabled Daily Deal Hunter digest');
      requireValue(recipient, 'DEAL_HUNTER_EMAIL_RECIPIENT or ADMIN_EMAIL for the enabled Daily Deal Hunter digest');
      requireValue(config.delivery.resendFromEmail, 'RESEND_FROM_EMAIL for the enabled Daily Deal Hunter digest');
      requireValue(config.delivery.emailWebhookSecret, 'RESEND_WEBHOOK_SECRET or EMAIL_WEBHOOK_SECRET for the enabled Daily Deal Hunter digest');
      if (recipient && !configuredEmailAddress(recipient)) {
        errors.push('DEAL_HUNTER_EMAIL_RECIPIENT or ADMIN_EMAIL must be a valid Daily Deal Hunter digest recipient.');
      }
      if (config.delivery.resendFromEmail && !configuredEmailAddress(config.delivery.resendFromEmail)) {
        errors.push('RESEND_FROM_EMAIL must contain a valid Daily Deal Hunter digest sender address.');
      }
      if (config.dealHunter.dailyEmail.time !== '08:00') {
        errors.push('DEAL_HUNTER_DAILY_EMAIL_TIME must be 08:00 when the production Daily Deal Hunter digest is enabled.');
      }
      if (config.dealHunter.dailyEmail.timezone !== 'America/Los_Angeles') {
        errors.push('DEAL_HUNTER_DAILY_EMAIL_TIMEZONE must be America/Los_Angeles when the production Daily Deal Hunter digest is enabled.');
      }
      if (Number(config.dealHunter.dailyEmail.retryIntervalMs) < 30 * 60 * 1000) {
        errors.push('DEAL_HUNTER_DAILY_EMAIL_RETRY_INTERVAL_MS must be at least 1800000 for definitive provider retries.');
      }
      if (!config.dealHunter.dailyEmail.markerDir
        || !markerParentIsWritable(config.dealHunter.dailyEmail.markerDir)) {
        errors.push('DEAL_HUNTER_DAILY_EMAIL_MARKER_DIR must have a writable existing parent for the enabled Daily Deal Hunter digest.');
      }
    }

    const magicLinkUsable = ['magic-link', 'hybrid'].includes(config.admin.authMode)
      && Boolean(config.admin.email && config.admin.magicLinkSecret)
      && !['console', 'formspree'].includes(config.delivery.provider);
    const passwordUsable = ['password', 'hybrid'].includes(config.admin.authMode)
      && Boolean(config.admin.allowPasswordAuth && config.admin.username && config.admin.password);
    if (!magicLinkUsable && !passwordUsable) {
      errors.push('Production configuration must provide at least one usable admin authentication path.');
    }

    if (config.dealHunter.cimFollowUp.enabled) {
      if (config.delivery.provider !== 'resend') {
        errors.push('DELIVERY_PROVIDER=resend is required when CIM follow-ups are enabled.');
      }
      if (!config.delivery.emailWebhookSecret) {
        errors.push('RESEND_WEBHOOK_SECRET or EMAIL_WEBHOOK_SECRET is required when CIM follow-ups are enabled.');
      }
      requireValue(config.delivery.resendReplyTo, 'RESEND_REPLY_TO');
      requireValue(config.delivery.resendInboundDomain, 'RESEND_INBOUND_DOMAIN');

      const replyAddress = String(config.delivery.resendReplyTo || '').match(/<?([^<>\s]+@[^<>\s]+)>?/)?.[1] || '';
      const replyDomain = replyAddress.split('@')[1]?.toLowerCase().replace(/\.+$/, '') || '';
      const inboundDomain = String(config.delivery.resendInboundDomain || '').trim().toLowerCase().replace(/^@/, '').replace(/\.+$/, '');
      if (replyAddress && inboundDomain && replyDomain !== inboundDomain) {
        errors.push('RESEND_REPLY_TO must use the RESEND_INBOUND_DOMAIN when CIM follow-ups are enabled.');
      }
    }
  } else if (config.admin.password === 'change-me-now') {
    warnings.push('The local admin account is using the documented development password.');
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function assertValidConfig(config = getConfig()) {
  const validation = validateConfig(config);

  if (!validation.ok) {
    const error = new Error(`Invalid application configuration:\n- ${validation.errors.join('\n- ')}`);
    error.name = 'ConfigurationError';
    throw error;
  }

  return validation;
}
