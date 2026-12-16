create table if not exists public.email_delivery_jobs (
  id bigint generated always as identity primary key,
  event_type text not null,
  recipient_email text not null,
  recipient_name text,
  sender_email text not null default 'hello@called2create.africa',
  sender_name text not null default 'Called to Create',
  template_key text not null,
  payload jsonb not null default '{}'::jsonb,
  dedupe_key text,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'failed')),
  attempt_count integer not null default 0,
  max_attempts integer not null default 5,
  locked_at timestamptz,
  last_error text,
  process_after timestamptz not null default now(),
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

create unique index if not exists email_delivery_jobs_dedupe_key_idx
  on public.email_delivery_jobs (dedupe_key)
  where dedupe_key is not null;

create index if not exists email_delivery_jobs_pending_idx
  on public.email_delivery_jobs (status, process_after, created_at);

alter table public.email_delivery_jobs enable row level security;
revoke all on public.email_delivery_jobs from public, anon, authenticated;
grant all on public.email_delivery_jobs to service_role;

create or replace function public.enqueue_email_delivery(
  p_event_type text,
  p_recipient_email text,
  p_recipient_name text,
  p_template_key text,
  p_payload jsonb default '{}'::jsonb,
  p_dedupe_key text default null,
  p_sender_email text default 'hello@called2create.africa',
  p_sender_name text default 'Called to Create'
) returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  job_id bigint;
begin
  if p_recipient_email is null
    or length(btrim(p_recipient_email)) = 0
    or p_template_key is null
    or length(btrim(p_template_key)) = 0 then
    raise exception 'Invalid email delivery request';
  end if;

  insert into public.email_delivery_jobs (
    event_type,
    recipient_email,
    recipient_name,
    sender_email,
    sender_name,
    template_key,
    payload,
    dedupe_key
  )
  values (
    p_event_type,
    lower(btrim(p_recipient_email)),
    nullif(btrim(coalesce(p_recipient_name, '')), ''),
    p_sender_email,
    p_sender_name,
    p_template_key,
    coalesce(p_payload, '{}'::jsonb),
    p_dedupe_key
  )
  on conflict (dedupe_key) where dedupe_key is not null do nothing
  returning id into job_id;

  return job_id;
end;
$$;

revoke all on function public.enqueue_email_delivery(
  text, text, text, text, jsonb, text, text, text
) from public, anon, authenticated;
grant execute on function public.enqueue_email_delivery(
  text, text, text, text, jsonb, text, text, text
) to service_role;

create or replace function public.claim_email_delivery_jobs(p_limit integer default 25)
returns setof public.email_delivery_jobs
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update public.email_delivery_jobs
  set status = 'failed',
      locked_at = null,
      last_error = 'Worker stopped while processing this email.'
  where status = 'sending'
    and locked_at < now() - interval '10 minutes'
    and attempt_count >= max_attempts;

  return query
  with candidates as (
    select id
    from public.email_delivery_jobs
    where attempt_count < max_attempts
      and (
        (status = 'pending' and process_after <= now())
        or (status = 'sending' and locked_at < now() - interval '10 minutes')
      )
    order by process_after, created_at
    limit least(greatest(coalesce(p_limit, 25), 1), 25)
    for update skip locked
  )
  update public.email_delivery_jobs as job
  set status = 'sending',
      attempt_count = job.attempt_count + 1,
      locked_at = now()
  from candidates
  where job.id = candidates.id
  returning job.*;
end;
$$;

revoke all on function public.claim_email_delivery_jobs(integer)
  from public, anon, authenticated;
grant execute on function public.claim_email_delivery_jobs(integer)
  to service_role;

create or replace function public.enqueue_beta_email()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'INSERT' then
    perform public.enqueue_email_delivery(
      'beta.applicant_received',
      new.email,
      new.full_name,
      'beta_applicant_received',
      jsonb_build_object('discipline', new.discipline, 'goals', new.goals),
      'beta_applicant_received:' || lower(btrim(new.email)),
      'hello@called2create.africa',
      'Called to Create'
    );
    return new;
  end if;

  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    if new.status = 'approved' then
      perform public.enqueue_email_delivery(
        'beta.approved',
        new.email,
        new.full_name,
        'beta_approved',
        jsonb_build_object('discipline', new.discipline),
        'beta_approved:' || lower(btrim(new.email)),
        'hello@called2create.africa',
        'Called to Create'
      );
    elsif new.status = 'rejected' then
      perform public.enqueue_email_delivery(
        'beta.rejected',
        new.email,
        new.full_name,
        'beta_rejected',
        '{}'::jsonb,
        'beta_rejected:' || lower(btrim(new.email)),
        'hello@called2create.africa',
        'Called to Create'
      );
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enqueue_beta_email() from public, anon, authenticated;

drop trigger if exists enqueue_beta_email on public.beta_tester_signups;
create trigger enqueue_beta_email
  after insert or update on public.beta_tester_signups
  for each row
  execute function public.enqueue_beta_email();

create or replace function public.enqueue_welcome_email()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  confirmed_email text;
  full_name text;
begin
  if new.email_confirmed_at is not null
    and (tg_op = 'INSERT' or old.email_confirmed_at is distinct from new.email_confirmed_at)
    and new.email is not null then
    confirmed_email := lower(btrim(new.email));
    full_name := nullif(btrim(coalesce(new.raw_user_meta_data->>'full_name', '')), '');

    perform public.enqueue_email_delivery(
      'auth.welcome',
      confirmed_email,
      full_name,
      'welcome',
      '{}'::jsonb,
      'welcome:' || confirmed_email,
      'hello@called2create.africa',
      'Called to Create'
    );
  end if;

  return new;
end;
$$;

revoke all on function public.enqueue_welcome_email() from public, anon, authenticated;

drop trigger if exists enqueue_welcome_email on auth.users;
create trigger enqueue_welcome_email
  after insert or update on auth.users
  for each row
  execute function public.enqueue_welcome_email();

create or replace function public.enqueue_payment_email()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  account_email text;
  account_name text;
begin
  if tg_op = 'UPDATE' and new.status = 'paid' and old.status is distinct from 'paid' then
    select lower(btrim(account.email)),
           nullif(btrim(coalesce(account.raw_user_meta_data->>'full_name', '')), '')
    into account_email, account_name
    from auth.users account
    where account.id = new.user_id;

    if account_email is not null then
      perform public.enqueue_email_delivery(
        'payment.receipt',
        account_email,
        account_name,
        'payment_receipt',
        jsonb_build_object(
          'reference', new.reference,
          'item_type', new.item_type,
          'item_ids', new.item_ids,
          'amount_minor', new.amount_minor,
          'currency', new.currency
        ),
        'payment_receipt:' || new.reference,
        'billing@called2create.africa',
        'Called to Create Payments & Billing'
      );

      perform public.enqueue_email_delivery(
        'purchase.delivery',
        account_email,
        account_name,
        'purchase_delivery',
        jsonb_build_object(
          'reference', new.reference,
          'item_type', new.item_type,
          'item_ids', new.item_ids
        ),
        'purchase_delivery:' || new.reference,
        'hello@called2create.africa',
        'Called to Create'
      );
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enqueue_payment_email() from public, anon, authenticated;

drop trigger if exists enqueue_payment_email on public.payment_orders;
create trigger enqueue_payment_email
  after update on public.payment_orders
  for each row
  execute function public.enqueue_payment_email();

create table if not exists public.newsletter_subscribers (
  id bigint generated always as identity primary key,
  email text not null,
  first_name text,
  created_at timestamptz not null default now()
);

create unique index if not exists newsletter_subscribers_email_idx
  on public.newsletter_subscribers (lower(btrim(email)));

alter table public.newsletter_subscribers enable row level security;
grant insert (email, first_name) on public.newsletter_subscribers to anon, authenticated;

drop policy if exists "Public can subscribe to the newsletter"
  on public.newsletter_subscribers;

create policy "Public can subscribe to the newsletter"
  on public.newsletter_subscribers
  for insert
  to anon, authenticated
  with check (true);

create or replace function public.enqueue_newsletter_email()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.enqueue_email_delivery(
    'newsletter.subscribed',
    new.email,
    new.first_name,
    'newsletter_subscribed',
    jsonb_build_object('first_name', new.first_name),
    'newsletter_subscribed:' || lower(btrim(new.email)),
    'newsletter@called2create.africa',
    'Called to Create Africa'
  );
  return new;
end;
$$;

revoke all on function public.enqueue_newsletter_email() from public, anon, authenticated;

drop trigger if exists enqueue_newsletter_email on public.newsletter_subscribers;
create trigger enqueue_newsletter_email
  after insert on public.newsletter_subscribers
  for each row
  execute function public.enqueue_newsletter_email();

create extension if not exists supabase_vault with schema vault;
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

do $$
begin
  if not exists (
    select 1
    from vault.decrypted_secrets
    where name = 'email_service_worker_secret'
  ) then
    raise exception 'Add the email worker secret to Vault as email_service_worker_secret before applying this migration';
  end if;
end;
$$;

do $$
declare
  existing_job_id bigint;
begin
  select jobid
  into existing_job_id
  from cron.job
  where jobname = 'process-brevo-email-outbox'
  limit 1;

  if existing_job_id is not null then
    perform cron.unschedule(existing_job_id);
  end if;
end;
$$;

select cron.schedule(
  'process-brevo-email-outbox',
  '*/1 * * * *',
  $job$
  select net.http_post(
    url := 'https://ecbftpfbbfvcxreszsfo.supabase.co/functions/v1/email-service',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'email_service_worker_secret'
        limit 1
      )
    ),
    body := '{"action":"process_outbox"}'::jsonb
  );
  $job$
);
