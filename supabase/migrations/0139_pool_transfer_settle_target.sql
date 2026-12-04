-- =====================================================================
-- 0139: 공금 이체 "출금"의 정산 대상을 멤버가 고를 수 있게
--   · pooled_fund_transfers.settlement_target_id: 멤버가 고른 정산 대상(멤버 본인의 지출 기록)
--     비어 있으면 예전처럼 그 멤버의 마지막 입금(지출) — 분류가 "정산"인 출금만
-- 0138 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.pooled_fund_transfers add column if not exists settlement_target_id bigint references public.transactions(id) on delete set null;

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
    v_type := 'income'; v_src_name := t.to_source_name; v_cat := coalesce(nullif(t.category_name, ''), '정산');
  else
    v_type := 'expense'; v_src_name := t.from_source_name; v_cat := coalesce(nullif(t.category_name, ''), '공금');
  end if;
  -- 멤버가 직접 고른 분류면 그 이모지, 아니면(총무 대신 입력) 멤버의 같은 이름 분류 이모지
  if coalesce(t.category_name, '') <> '' then v_emoji := t.category_emoji;
  else select emoji into v_emoji from public.categories where user_id = v_uid and type = v_type and name = v_cat order by id limit 1;
  end if;
  -- 정산 대상(마지막 입금)은 분류가 "정산"인 출금만
  -- 멤버가 고른 정산 대상(내 지출)이 있으면 그것, 없으면 마지막 입금(0139)
  v_target := case when t.direction = 'out' and v_cat = '정산' then coalesce(
    (select x.id from public.transactions x where x.id = t.settlement_target_id and x.user_id = v_uid),
    public.pool_transfer_last_in_tx(t.group_id, t.member_id, t.date)) end;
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
      settlement_target_id, input_currency, input_amount, fx_rate, items
    ) values (
      v_uid, null, v_type, t.date, t.amount, v_src_id, coalesce(v_src_name, ''), null, '',
      v_cat, coalesce(v_emoji, ''), coalesce(t.content, ''), coalesce(t.memo, ''), t.created_by, 'pooled_fund_transfer', t.id, t.group_id,
      v_target, coalesce(t.input_currency, ''), t.input_amount, t.fx_rate, t.items
    ) returning id into v_tx;
    update public.pooled_fund_transfers set member_tx_id = v_tx where id = t.id;
  else
    update public.transactions set
      date = t.date, amount = t.amount, source_id = v_src_id, source_name = coalesce(v_src_name, ''),
      to_source_id = null, to_source_name = '', category_name = v_cat, category_emoji = coalesce(v_emoji, ''),
      content = coalesce(t.content, ''), memo = coalesce(t.memo, ''), origin_id = t.id,
      settlement_target_id = v_target, items = t.items
    where id = v_tx;
  end if;
end;
$$;

create or replace function public.pool_transfer_resync_outs(p_group_id bigint, p_member_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select id, date, member_tx_id from public.pooled_fund_transfers
    where group_id = p_group_id and member_id = p_member_id and direction = 'out' and member_tx_id is not null
      and coalesce(nullif(category_name, ''), '정산') = '정산' and settlement_target_id is null
  loop
    update public.transactions set settlement_target_id = public.pool_transfer_last_in_tx(p_group_id, p_member_id, r.date)
    where id = r.member_tx_id;
  end loop;
end;
$$;

drop function if exists public.create_pooled_fund_transfer(bigint, bigint, date, bigint, text, text, text, bigint, text, text, jsonb);
create or replace function public.create_pooled_fund_transfer(
  p_group_id bigint, p_member_id bigint, p_date date, p_amount bigint,
  p_content text, p_memo text, p_direction text, p_member_source_id bigint,
  p_category_name text, p_category_emoji text, p_items jsonb, p_settlement_target_id bigint
) returns bigint
language plpgsql security definer set search_path = public as $create_pft$
declare
  v_uid uuid := auth.uid();
  v_owner uuid; v_member_uid uuid;
  v_dir text := case when p_direction = 'out' then 'out' else 'in' end;
  v_src bigint; v_name text := '';
  v_id bigint;
  v_own boolean;
begin
  select owner_id into v_owner from public.groups where id = p_group_id;
  if v_owner is null then raise exception '그룹을 찾을 수 없습니다.'; end if;
  select user_id into v_member_uid from public.group_members where id = p_member_id and group_id = p_group_id;
  if not found then raise exception '멤버를 찾을 수 없습니다.'; end if;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '이체 내역을 입력할 권한이 없습니다.';
  end if;

  -- 분류·항목은 본인이 입력할 때만(총무가 대신 입력하면 비워 두고 미러는 "공금"/"정산")
  v_own := v_member_uid is not null and v_uid = v_member_uid;
  v_src := public.pool_resolve_member_source(p_member_id, p_member_source_id, null);
  if v_src is not null then select name into v_name from public.sources where id = v_src; end if;

  insert into public.pooled_fund_transfers(group_id, member_id, date, amount, direction, member_source_id, from_source_name, to_source_name, content, memo, created_by, category_name, category_emoji, items, settlement_target_id)
  values (p_group_id, p_member_id, p_date, p_amount, v_dir, v_src,
          case when v_dir = 'in' then coalesce(v_name, '') else '' end,
          case when v_dir = 'out' then coalesce(v_name, '') else '' end,
          coalesce(p_content, ''), coalesce(p_memo, ''), v_uid,
          case when v_own then coalesce(p_category_name, '') else '' end,
          case when v_own then coalesce(p_category_emoji, '') else '' end,
          case when v_own then p_items end,
          case when v_own and v_dir = 'out' then (select x.id from public.transactions x where x.id = p_settlement_target_id and x.user_id = v_member_uid) end)
  returning id into v_id;

  perform public.pool_transfer_sync_mirror(v_id);
  if v_dir = 'in' then perform public.pool_transfer_resync_outs(p_group_id, p_member_id); end if;
  return v_id;
end;
$create_pft$;
grant execute on function public.create_pooled_fund_transfer(bigint, bigint, date, bigint, text, text, text, bigint, text, text, jsonb, bigint) to authenticated;

drop function if exists public.update_pooled_fund_transfer(bigint, date, bigint, text, text, text, bigint, text, text, jsonb);
create or replace function public.update_pooled_fund_transfer(
  p_id bigint, p_date date, p_amount bigint, p_content text, p_memo text, p_direction text, p_member_source_id bigint,
  p_category_name text, p_category_emoji text, p_items jsonb, p_settlement_target_id bigint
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
    content = coalesce(p_content, ''), memo = coalesce(p_memo, ''),
    -- 분류·항목은 본인이 고칠 때만(총무가 고치면 그대로)
    category_name = case when v_uid = v_member_uid then coalesce(p_category_name, '') else category_name end,
    category_emoji = case when v_uid = v_member_uid then coalesce(p_category_emoji, '') else category_emoji end,
    -- 총무가 금액을 바꾸면 멤버의 항목(내용/금액 표)은 맞지 않으므로 비움
    settlement_target_id = case when v_dir <> 'out' then null
      when v_uid = v_member_uid then (select x.id from public.transactions x where x.id = p_settlement_target_id and x.user_id = v_member_uid)
      else settlement_target_id end,
    items = case when v_uid = v_member_uid then p_items when amount is distinct from p_amount then null else items end
  where id = p_id;

  perform public.pool_transfer_sync_mirror(p_id);
  perform public.pool_transfer_resync_outs(v_group_id, v_member_id);
end;
$update_pft$;
grant execute on function public.update_pooled_fund_transfer(bigint, date, bigint, text, text, text, bigint, text, text, jsonb, bigint) to authenticated;
