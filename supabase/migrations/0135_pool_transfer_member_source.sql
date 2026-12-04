-- =====================================================================
-- 0135: 공금 이체 내역의 멤버 원천을 이름이 아니라 원천 ID 로 연결
--   · pooled_fund_transfers.member_source_id: 멤버 개인 원천(입금이면 보낸 원천, 출금이면 받은 원천)
--     from_source_name / to_source_name 은 표시용 스냅샷(총무가 보는 이름 — 멤버 원천은 총무가 조회할 수 없음)
--   · 총무가 다른 멤버 이름으로 대신 입력하면 그 멤버의 송금 수단(group_members.withdraw_source_id)
--   · 미러(개인 가계부)는 member_source_id 로 연결(원천 없이 기록되지 않음)
--   · group_member_send_sources: 총무가 대신 입력할 때 보여 줄 멤버별 송금 수단 이름
-- 0134 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.pooled_fund_transfers add column if not exists member_source_id bigint references public.sources(id) on delete set null;

-- 멤버별 송금 수단(총무: 전체, 멤버: 본인만)
create or replace function public.group_member_send_sources(p_group_id bigint)
returns table(member_id bigint, source_id bigint, source_name text)
language sql stable security definer set search_path = public as $$
  select m.id, s.id, s.name
  from public.group_members m
  join public.groups g on g.id = m.group_id
  left join public.sources s on s.id = m.withdraw_source_id and s.user_id = m.user_id
  where m.group_id = p_group_id
    and (g.owner_id = auth.uid() or m.user_id = auth.uid());
$$;
grant execute on function public.group_member_send_sources(bigint) to authenticated;

-- 멤버 원천 정하기: 넘겨받은 원천이 그 멤버 것이면 그대로, 아니면 기존 값 → 멤버의 송금 수단
create or replace function public.pool_resolve_member_source(p_member_id bigint, p_source_id bigint, p_current bigint)
returns bigint language plpgsql stable security definer set search_path = public as $$
declare v_uid uuid; v_id bigint;
begin
  select user_id into v_uid from public.group_members where id = p_member_id;
  if v_uid is null then return null; end if; -- 외부 멤버
  if p_source_id is not null and exists (select 1 from public.sources where id = p_source_id and user_id = v_uid) then
    return p_source_id;
  end if;
  if p_current is not null and exists (select 1 from public.sources where id = p_current and user_id = v_uid) then
    return p_current;
  end if;
  select withdraw_source_id into v_id from public.group_members where id = p_member_id;
  if v_id is not null and exists (select 1 from public.sources where id = v_id and user_id = v_uid) then return v_id; end if;
  raise exception '멤버의 송금 수단이 없습니다. 멤버가 그룹 내 정보에서 송금 수단을 지정해야 합니다.';
end;
$$;

-- 미러: member_source_id 로 연결(예전 기록은 이름으로 찾음)
create or replace function public.pool_transfer_sync_mirror(p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.pooled_fund_transfers;
  v_uid uuid;
  v_type text; v_src_name text; v_src_id bigint; v_cat text; v_emoji text; v_target bigint;
  v_tx bigint; v_tx_type text;
begin
  select * into t from public.pooled_fund_transfers where id = p_id;
  if t.id is null then return; end if;
  select user_id into v_uid from public.group_members where id = t.member_id;
  if v_uid is null then
    if t.member_tx_id is not null then
      update public.pooled_fund_transfers set member_tx_id = null where id = t.id;
      delete from public.transactions where id = t.member_tx_id;
    end if;
    return;
  end if;

  if t.direction = 'out' then
    v_type := 'income'; v_src_name := t.to_source_name; v_cat := '정산';
    select emoji into v_emoji from public.categories where user_id = v_uid and type = 'income' and name = '정산' order by id limit 1;
    v_target := public.pool_transfer_last_in_tx(t.group_id, t.member_id, t.date);
  else
    v_type := 'expense'; v_src_name := t.from_source_name; v_cat := '공금';
    select emoji into v_emoji from public.categories where user_id = v_uid and type = 'expense' and name = '공금' order by id limit 1;
    v_target := null;
  end if;
  v_src_id := t.member_source_id;
  if v_src_id is null and coalesce(v_src_name, '') <> '' then v_src_id := public.member_source_by_name(v_uid, v_src_name); end if;
  if v_src_id is not null then v_src_name := coalesce((select name from public.sources where id = v_src_id), v_src_name); end if;

  select id, type into v_tx, v_tx_type from public.transactions where id = t.member_tx_id;
  if v_tx is not null and v_tx_type is distinct from v_type then
    update public.pooled_fund_transfers set member_tx_id = null where id = t.id;
    delete from public.transactions where id = v_tx;
    v_tx := null;
  end if;

  if v_tx is null then
    insert into public.transactions(
      user_id, group_id, type, date, amount, source_id, source_name, to_source_id, to_source_name,
      category_name, category_emoji, content, memo, created_by, origin_type, origin_id, origin_group_id,
      settlement_target_id, input_currency, input_amount, fx_rate
    ) values (
      v_uid, null, v_type, t.date, t.amount, v_src_id, coalesce(v_src_name, ''), null, '',
      v_cat, coalesce(v_emoji, ''), coalesce(t.content, ''), coalesce(t.memo, ''), t.created_by, 'pooled_fund_transfer', t.id, t.group_id,
      v_target, coalesce(t.input_currency, ''), t.input_amount, t.fx_rate
    ) returning id into v_tx;
    update public.pooled_fund_transfers set member_tx_id = v_tx where id = t.id;
  else
    update public.transactions set
      date = t.date, amount = t.amount, source_id = v_src_id, source_name = coalesce(v_src_name, ''),
      to_source_id = null, to_source_name = '', category_name = v_cat, category_emoji = coalesce(v_emoji, category_emoji),
      content = coalesce(t.content, ''), memo = coalesce(t.memo, ''), origin_id = t.id,
      settlement_target_id = v_target
    where id = v_tx;
  end if;
end;
$$;

drop function if exists public.create_pooled_fund_transfer(bigint, bigint, date, bigint, text, text, text, text, text);
create or replace function public.create_pooled_fund_transfer(
  p_group_id bigint, p_member_id bigint, p_date date, p_amount bigint,
  p_content text, p_memo text, p_direction text, p_member_source_id bigint
) returns bigint
language plpgsql security definer set search_path = public as $create_pft$
declare
  v_uid uuid := auth.uid();
  v_owner uuid; v_member_uid uuid;
  v_dir text := case when p_direction = 'out' then 'out' else 'in' end;
  v_src bigint; v_name text := '';
  v_id bigint;
begin
  select owner_id into v_owner from public.groups where id = p_group_id;
  if v_owner is null then raise exception '그룹을 찾을 수 없습니다.'; end if;
  select user_id into v_member_uid from public.group_members where id = p_member_id and group_id = p_group_id;
  if not found then raise exception '멤버를 찾을 수 없습니다.'; end if;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '이체 내역을 입력할 권한이 없습니다.';
  end if;

  v_src := public.pool_resolve_member_source(p_member_id, p_member_source_id, null);
  if v_src is not null then select name into v_name from public.sources where id = v_src; end if;

  insert into public.pooled_fund_transfers(group_id, member_id, date, amount, direction, member_source_id, from_source_name, to_source_name, content, memo, created_by)
  values (p_group_id, p_member_id, p_date, p_amount, v_dir, v_src,
          case when v_dir = 'in' then coalesce(v_name, '') else '' end,
          case when v_dir = 'out' then coalesce(v_name, '') else '' end,
          coalesce(p_content, ''), coalesce(p_memo, ''), v_uid)
  returning id into v_id;

  perform public.pool_transfer_sync_mirror(v_id);
  if v_dir = 'in' then perform public.pool_transfer_resync_outs(p_group_id, p_member_id); end if;
  return v_id;
end;
$create_pft$;
grant execute on function public.create_pooled_fund_transfer(bigint, bigint, date, bigint, text, text, text, bigint) to authenticated;

drop function if exists public.update_pooled_fund_transfer(bigint, date, bigint, text, text, text, text, text);
create or replace function public.update_pooled_fund_transfer(
  p_id bigint, p_date date, p_amount bigint, p_content text, p_memo text, p_direction text, p_member_source_id bigint
) returns void
language plpgsql security definer set search_path = public as $update_pft$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint; v_member_id bigint; v_member_uid uuid; v_owner uuid; v_cur bigint;
  v_dir text := case when p_direction = 'out' then 'out' else 'in' end;
  v_src bigint; v_name text := '';
begin
  select group_id, member_id, member_source_id into v_group_id, v_member_id, v_cur from public.pooled_fund_transfers where id = p_id;
  if v_group_id is null then raise exception '이체 내역을 찾을 수 없습니다.'; end if;
  select owner_id into v_owner from public.groups where id = v_group_id;
  select user_id into v_member_uid from public.group_members where id = v_member_id;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '권한이 없습니다.';
  end if;

  v_src := public.pool_resolve_member_source(v_member_id, p_member_source_id, v_cur);
  if v_src is not null then select name into v_name from public.sources where id = v_src; end if;

  update public.pooled_fund_transfers set
    date = p_date, amount = p_amount, direction = v_dir, member_source_id = v_src,
    from_source_name = case when v_dir = 'in' then coalesce(v_name, '') else '' end,
    to_source_name = case when v_dir = 'out' then coalesce(v_name, '') else '' end,
    content = coalesce(p_content, ''), memo = coalesce(p_memo, '')
  where id = p_id;

  perform public.pool_transfer_sync_mirror(p_id);
  perform public.pool_transfer_resync_outs(v_group_id, v_member_id);
end;
$update_pft$;
grant execute on function public.update_pooled_fund_transfer(bigint, date, bigint, text, text, text, bigint) to authenticated;

-- 기존 이체 내역: 이름으로 멤버 원천 ID 채우기(없으면 송금 수단) + 미러 다시 맞춤
do $$ declare r record; v_uid uuid; v_src bigint; begin
  for r in select * from public.pooled_fund_transfers where member_source_id is null order by date, id loop
    select user_id into v_uid from public.group_members where id = r.member_id;
    continue when v_uid is null;
    v_src := public.member_source_by_name(v_uid, case when r.direction = 'out' then r.to_source_name else r.from_source_name end);
    if v_src is null then
      select withdraw_source_id into v_src from public.group_members where id = r.member_id;
      if v_src is not null and not exists (select 1 from public.sources where id = v_src and user_id = v_uid) then v_src := null; end if;
    end if;
    if v_src is not null then
      update public.pooled_fund_transfers set member_source_id = v_src,
        from_source_name = case when direction = 'in' then (select name from public.sources where id = v_src) else from_source_name end,
        to_source_name = case when direction = 'out' then (select name from public.sources where id = v_src) else to_source_name end
      where id = r.id;
      perform public.pool_transfer_sync_mirror(r.id);
    end if;
  end loop;
end $$;
