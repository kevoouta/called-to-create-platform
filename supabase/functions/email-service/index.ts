interface EmailJob {
  id: number;
  event_type: string;
  recipient_email: string;
  recipient_name?: string | null;
  sender_email: string;
  sender_name: string;
  template_key: string;
  payload: Record<string, unknown>;
  attempt_count: number;
  max_attempts: number;
  process_after: string;
}

interface EmailServiceRequest {
  action: 'process_outbox';
}

const supabaseUrl = Deno.env.get('SUPABASE_URL');
const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const emailServiceWorkerSecret = Deno.env.get('EMAIL_SERVICE_WORKER_SECRET');
const brevoApiKey = Deno.env.get('BREVO_API_KEY');
const brevoTestMode = (Deno.env.get('BREVO_TEST_MODE') ?? 'true').toLowerCase() !== 'false';
const brevoNewsletterListId = Deno.env.get('BREVO_NEWSLETTER_LIST_ID');
const allowedOrigins = (Deno.env.get('ALLOWED_ORIGINS') ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

function jsonResponse(body: unknown, status = 200, origin: string | null = null) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  if (origin && allowedOrigins.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function escapeHtml(value: unknown) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function required(value: string | undefined, name: string) {
  if (!value) throw new Error(`Missing required function secret: ${name}`);
  return value;
}

async function serviceRequest(path: string, init?: RequestInit) {
  const url = required(supabaseUrl, 'SUPABASE_URL').replace(/\/+$/, '');
  const key = required(supabaseServiceRoleKey, 'SUPABASE_SERVICE_ROLE_KEY');
  const result = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...init?.headers,
    },
  });
  const text = await result.text();
  if (!result.ok) throw new Error(`Supabase request failed (${result.status}): ${text}`);
  return text ? JSON.parse(text) : null;
}

function senderForTemplate(templateKey: string, job: EmailJob) {
  if (templateKey === 'payment_receipt' || templateKey === 'purchase_delivery') {
    return {
      email: 'billing@called2create.africa',
      name: 'Called to Create Payments & Billing',
    };
  }
  if (templateKey === 'newsletter_subscribed') {
    return {
      email: 'newsletter@called2create.africa',
      name: 'Called to Create Africa',
    };
  }
  return {
    email: job.sender_email || 'hello@called2create.africa',
    name: job.sender_name || 'Called to Create',
  };
}

function subjectAndHtml(templateKey: string, payload: Record<string, unknown>, name: string) {
  const displayName = name.trim() || 'there';
  const libraryUrl = 'https://called2create.africa/library';
  const betaUrl = 'https://called2create.africa/beta';
  const loginUrl = 'https://called2create.africa/login';

  switch (templateKey) {
    case 'beta_applicant_received':
      return {
        subject: 'We received your Called to Create beta application',
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>Thank you for applying to join the Called to Create beta.</p><p>Our team will review your application and contact you about next steps. You can always follow up at <a href="${betaUrl}">${betaUrl}</a>.</p><p>— Called to Create</p>`,
      };
    case 'beta_approved':
      return {
        subject: 'Your Called to Create beta access is approved',
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>Your beta application has been approved.</p><p>Sign in to the beta with the verified email address you used for the application: <a href="${loginUrl}">${loginUrl}</a>.</p><p>We’re glad to have you testing with us.</p><p>— Called to Create</p>`,
      };
    case 'beta_rejected':
      return {
        subject: 'Your Called to Create beta application update',
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>Thank you for your interest in the Called to Create beta.</p><p>We are unable to offer beta access at this time. We appreciate the time you took to apply and invite you to stay connected for future opportunities.</p><p>— Called to Create</p>`,
      };
    case 'welcome':
      return {
        subject: 'Welcome to Called to Create',
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>Your Called to Create account is ready.</p><p>Explore your learning library or continue to the platform: <a href="${libraryUrl}">${libraryUrl}</a>.</p><p>— Called to Create</p>`,
      };
    case 'payment_receipt':
      return {
        subject: `Payment receipt ${String(payload.reference ?? '')}`.trim(),
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>We received your payment.</p><p>Reference: <strong>${escapeHtml(payload.reference ?? '')}</strong><br>Amount: <strong>${escapeHtml(payload.currency ?? 'KES')} ${(Number(payload.amount_minor ?? 0) / 100).toFixed(2)}</strong></p><p>Thank you for supporting Called to Create.</p><p>— Called to Create Payments & Billing</p>`,
      };
    case 'purchase_delivery':
      return {
        subject: 'Your Called to Create purchase is ready',
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>Your purchase is ready in My Library.</p><p>Open <a href="${libraryUrl}">${libraryUrl}</a> to access your course or digital asset.</p><p>— Called to Create</p>`,
      };
    case 'newsletter_subscribed':
      return {
        subject: 'Welcome to the Called to Create community',
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>Thank you for subscribing to updates from Called to Create.</p><p>You’ll hear from us about platform updates, creative resources, and new releases.</p><p>— Called to Create Africa</p>`,
      };
    default:
      return {
        subject: 'Called to Create update',
        html: `<p>Hi ${escapeHtml(displayName)},</p><p>There is a new update from Called to Create.</p><p>— Called to Create</p>`,
      };
  }
}

async function syncNewsletterContact(email: string, name: string) {
  if (!brevoApiKey) return;
  const listId = Number(brevoNewsletterListId);
  if (!Number.isInteger(listId) || listId <= 0) return;
  const body: Record<string, unknown> = {
    email,
    attributes: {
      FIRSTNAME: name || '',
    },
    listIds: [listId],
    updateEnabled: true,
  };

  const result = await fetch('https://api.brevo.com/v3/contacts', {
    method: 'POST',
    headers: {
      'api-key': brevoApiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!result.ok && result.status !== 204) {
    const text = await result.text();
    throw new Error(`Brevo contact sync failed (${result.status}): ${text}`);
  }
}

async function sendBrevoEmail(job: EmailJob) {
  if (brevoTestMode) return { testMode: true };
  if (!brevoApiKey) throw new Error('Missing required function secret: BREVO_API_KEY');

  if (job.template_key === 'newsletter_subscribed') {
    await syncNewsletterContact(job.recipient_email, job.recipient_name ?? '');
  }

  const templateIdName = `BREVO_TEMPLATE_${job.template_key.toUpperCase()}`;
  const templateIdValue = Deno.env.get(templateIdName);
  const templateId = templateIdValue ? Number(templateIdValue) : NaN;
  const sender = senderForTemplate(job.template_key, job);
  const name = job.recipient_name ?? '';
  const message = subjectAndHtml(job.template_key, job.payload ?? {}, name);

  const body: Record<string, unknown> = {
    sender,
    to: [{ email: job.recipient_email, name: name || undefined }],
  };

  if (Number.isInteger(templateId) && templateId > 0) {
    body.templateId = templateId;
    body.params = { ...job.payload, name };
  } else {
    body.subject = message.subject;
    body.htmlContent = message.html;
  }

  const result = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': brevoApiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!result.ok) {
    const text = await result.text();
    throw new Error(`Brevo send failed (${result.status}): ${text}`);
  }
  return await result.json();
}

async function processOutbox() {
  if (brevoTestMode) {
    return { processed: 0, testMode: true, paused: true };
  }

  const jobs = await serviceRequest(
    'rpc/claim_email_delivery_jobs',
    {
      method: 'POST',
      body: JSON.stringify({ p_limit: 25 }),
    },
  );
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { processed: 0, testMode: brevoTestMode };
  }

  let processed = 0;
  for (const untypedJob of jobs) {
    const job = untypedJob as EmailJob;
    const attemptCount = Number(job.attempt_count ?? 0);

    try {
      await sendBrevoEmail(job);
      await serviceRequest(`email_delivery_jobs?id=eq.${job.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'sent',
          last_error: null,
          sent_at: new Date().toISOString(),
          locked_at: null,
        }),
      });
      processed += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Email delivery failed';
      const maxAttempts = Number(job.max_attempts ?? 5);
      const retry = attemptCount < maxAttempts;
      await serviceRequest(`email_delivery_jobs?id=eq.${job.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: retry ? 'pending' : 'failed',
          last_error: message,
          locked_at: null,
          process_after: retry
            ? new Date(Date.now() + Math.min(60 * attemptCount * attemptCount, 3600) * 1000).toISOString()
            : new Date().toISOString(),
        }),
      });
    }
  }

  return { processed, testMode: brevoTestMode };
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get('Origin');
  if (request.method === 'OPTIONS') {
    const headers = new Headers({ 'Access-Control-Allow-Headers': 'authorization, apikey, content-type' });
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (origin && allowedOrigins.includes(origin)) headers.set('Access-Control-Allow-Origin', origin);
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405, origin);
  }
  if (origin && allowedOrigins.includes(origin) === false) {
    return jsonResponse({ error: 'Origin not allowed.' }, 403, origin);
  }
  if (!supabaseServiceRoleKey || !emailServiceWorkerSecret) {
    return jsonResponse({ error: 'Email service is not configured.' }, 500, origin);
  }
  if (request.headers.get('Authorization') !== `Bearer ${emailServiceWorkerSecret}`) {
    return jsonResponse({ error: 'Unauthorized.' }, 401, origin);
  }

  try {
    const body = await request.json().catch(() => null) as EmailServiceRequest | null;
    if (!body || typeof body !== 'object') {
      return jsonResponse({ error: 'Invalid request body.' }, 400, origin);
    }
    if (body.action === 'process_outbox') {
      return jsonResponse(await processOutbox(), 200, origin);
    }
    return jsonResponse({ error: 'Unsupported action.' }, 400, origin);
  } catch (error) {
    console.error('Email service request failed:', error);
    return jsonResponse({
      error: 'Email service could not complete the request.',
    }, 500, origin);
  }
});
