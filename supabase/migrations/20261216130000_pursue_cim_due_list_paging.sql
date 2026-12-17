-- The Pursue sender pages past due touches it cannot send now (a broker already emailed today,
-- one whose mail it could not check), so one broker's held touches never hide another broker's.
-- Each _v2 list is its _v1 list (the latest body: 20261103120000) with an (after_due_at,
-- after_touch_id) cursor: only rows after it, in (due_at, id) order. Both are null for the first
-- page. The _v1 lists are unchanged.
create or replace function public.pursue_cim_list_due_initial_touches_v2(
  p_now timestamptz, p_limit integer, p_after_due_at timestamptz, p_after_touch_id text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_now is null or p_limit is null or p_limit not between 1 and 100
    or (p_after_due_at is null) <> (p_after_touch_id is null)
    or pg_catalog.length(p_after_touch_id) = 0 then
    raise exception 'Invalid Pursue CIM due selection';
  end if;
  if public.pursue_cim_current_activation_v1('fl04b-initial', p_now) is null then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(due) order by due.due_at, due.touch_id)
    from (
      select t.id as touch_id, t.campaign_id, t.opportunity_id, t.kind,
        t.state, t.due_at, t.row_version, t.claim_expires_at,
        c.conversation_id, c.terminal_revision as campaign_terminal_revision,
        v.terminal_revision as conversation_terminal_revision,
        c.crm_submission_id, c.recipient_fingerprint as campaign_recipient_fingerprint,
        v.recipient_fingerprint as conversation_recipient_fingerprint,
        v.recipient_address,
        (select coalesce(max(tr.preparation_generation), 0) + 1
          from public.deal_hunter_cim_transmission_touches as m
          join public.deal_hunter_cim_transmissions as tr on tr.id = m.transmission_id
          where m.touch_id = t.id) as preparation_generation
      from public.deal_hunter_cim_campaign_touches as t
      join public.deal_hunter_cim_campaigns as c on c.id = t.campaign_id
      join public.deal_hunter_broker_conversations as v on v.id = c.conversation_id
      where t.kind = 'initial' and t.logical_slot = 'initial' and t.ordinal = 0
        and c.generation = 1 and c.policy_version = 'deal-hunter-cim-autopilot-v1'
        and c.state = 'initial-pending' and v.state = 'open'
        and t.opportunity_id = c.opportunity_id
        and t.due_at <= p_now
        and (c.local_expiry_at is null or c.local_expiry_at > p_now)
        and t.transmission_id is null
        and (t.state = 'scheduled' or (t.state = 'claimed'
          and t.claim_expires_at is not null and t.claim_expires_at <= p_now))
        and t.timezone_revision = c.timezone_revision
        and (p_after_due_at is null or t.due_at > p_after_due_at
          or (t.due_at = p_after_due_at and t.id > p_after_touch_id))
      order by t.due_at, t.id
      limit p_limit
    ) as due
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.pursue_cim_list_due_initial_touches_v2(timestamptz, integer, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.pursue_cim_list_due_initial_touches_v2(timestamptz, integer, timestamptz, text)
  to service_role;

create or replace function public.pursue_cim_list_due_followup_touches_v2(
  p_now timestamptz, p_limit integer, p_after_due_at timestamptz, p_after_touch_id text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_activation_id text;
begin
  if p_now is null or p_limit is null or p_limit not between 1 and 100
    or (p_after_due_at is null) <> (p_after_touch_id is null)
    or pg_catalog.length(p_after_touch_id) = 0 then
    raise exception 'Invalid Pursue CIM due selection';
  end if;
  select a.id into v_activation_id from public.deal_hunter_cim_capability_activations a
    where a.id = public.pursue_cim_current_activation_v1('fl04c-followup', p_now)
      and a.mode = 'active';
  if v_activation_id is null then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(due) order by due.due_at, due.touch_id)
    from (
      select t.id as touch_id, t.campaign_id, t.opportunity_id, t.kind, t.ordinal,
        t.state, t.due_at, t.due_local as "dueLocal", t.row_version, t.claim_expires_at,
        c.conversation_id, c.terminal_revision as campaign_terminal_revision,
        v.terminal_revision as conversation_terminal_revision,
        c.crm_submission_id, c.recipient_fingerprint,
        c.recipient_fingerprint as campaign_recipient_fingerprint,
        v.recipient_fingerprint as conversation_recipient_fingerprint,
        v.recipient_address, c.local_expiry_at as "campaignExpiryAt",
        v_activation_id as activation_id,
        (select coalesce(max(tr.preparation_generation), 0) + 1
          from public.deal_hunter_cim_transmission_touches as m
          join public.deal_hunter_cim_transmissions as tr on tr.id = m.transmission_id
          where m.touch_id = t.id) as preparation_generation
      from public.deal_hunter_cim_campaign_touches as t
      join public.deal_hunter_cim_campaigns as c on c.id = t.campaign_id
      join public.deal_hunter_broker_conversations as v on v.id = c.conversation_id
      where t.kind <> 'initial' and t.logical_slot <> 'initial' and t.ordinal >= 1
        and c.policy_version = 'deal-hunter-cim-autopilot-v1'
        and c.state = 'active-follow-up' and v.state = 'open'
        and t.opportunity_id = c.opportunity_id
        and t.transmission_id is null
        and (t.state = 'scheduled' or (t.state = 'claimed'
          and t.claim_expires_at is not null and t.claim_expires_at <= p_now))
        and t.due_at <= p_now
        and c.local_expiry_at is not null and c.local_expiry_at > p_now
        and t.timezone_revision = c.timezone_revision
        and (p_after_due_at is null or t.due_at > p_after_due_at
          or (t.due_at = p_after_due_at and t.id > p_after_touch_id))
      order by t.due_at, t.id
      limit p_limit
    ) as due
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.pursue_cim_list_due_followup_touches_v2(timestamptz, integer, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.pursue_cim_list_due_followup_touches_v2(timestamptz, integer, timestamptz, text)
  to service_role;
