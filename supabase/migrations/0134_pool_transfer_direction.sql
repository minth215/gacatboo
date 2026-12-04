-- =====================================================================
-- 0134: 공금 그룹 이체 내역 "입금/출금" + 개인 가계부 미러링 방식 변경
--   · pooled_fund_transfers.direction: 'in'(멤버 → 공금 통장 입금) / 'out'(공금 통장 → 멤버 출금)
--     to_source_name: 출금일 때 돈을 받는 멤버 개인 원천(입금은 from_source_name 이 멤버 개인 원천)
--   · 개인 가계부 미러
--       입금 → "지출"(분류 공금, 원천 = 멤버가 송금한 원천)
--       출금 → "수입"(분류 정산, 원천 = 받은 원천, 정산 대상 = 그 멤버가 공금 통장에 가장 마지막에 입금한 지출)
--       공금 사용 → 미러 없음(그룹의 사용 내역 탭에서만 조회). 기존 사용 내역 미러는 삭제.
--   · 기존 이체 내역(모두 입금)의 미러는 "지출"로 다시 만듦
-- 0133 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.pooled_fund_transfers add column if not exists direction text not null default 'in';
alter table public.pooled_fund_transfers add column if not exists to_source_name text not null default '';

-- 출금(수입) 미러의 정산 대상: 그 멤버의 가장 마지막 입금(지출) 미러(출금일 이전 우선)
create or replace function public.pool_transfer_last_in_tx(p_group_id bigint, p_member_id bigint, p_date date)
returns bigint language sql stable security definer set search_path = public as $$
  select p.member_tx_id from public.pooled_fund_transfers p
  join public.transactions x on x.id = p.member_tx_id
  where p.group_id = p_group_id and p.member_id = p_member_id and p.direction = 'in'
  order by (p.date <= p_date) desc, p.date desc, p.id desc
  limit 1;
$$;

-- 이체 내역 1건의 멤버 개인 가계부 미러 만들기/맞추기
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
    -- 외부 멤버: 미러 없음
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
  v_src_id := case when coalesce(v_src_name, '') <> '' then public.member_source_by_name(v_uid, v_src_name) end;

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

-- 한 멤버의 출금(수입) 미러 정산 대상 다시 맞추기(입금을 고치거나 지우면)
create or replace function public.pool_transfer_resync_outs(p_group_id bigint, p_member_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select id, date, member_tx_id from public.pooled_fund_transfers
    where group_id = p_group_id and member_id = p_member_id and direction = 'out' and member_tx_id is not null
  loop
    update public.transactions set settlement_target_id = public.pool_transfer_last_in_tx(p_group_id, p_member_id, r.date)
    where id = r.member_tx_id;
  end loop;
end;
$$;

drop function if exists public.create_pooled_fund_transfer(bigint, bigint, date, bigint, text, text, text);
create or replace function public.create_pooled_fund_transfer(
  p_group_id bigint, p_member_id bigint, p_date date, p_amount bigint,
  p_from_source_name text, p_content text, p_memo text,
  p_direction text default 'in', p_to_source_name text default ''
) returns bigint
language plpgsql security definer set search_path = public as $create_pft$
declare
  v_uid uuid := auth.uid();
  v_owner uuid; v_member_uid uuid;
  v_dir text := case when p_direction = 'out' then 'out' else 'in' end;
  v_id bigint;
begin
  select owner_id into v_owner from public.groups where id = p_group_id;
  if v_owner is null then raise exception '그룹을 찾을 수 없습니다.'; end if;
  select user_id into v_member_uid from public.group_members where id = p_member_id and group_id = p_group_id;
  if not found then raise exception '멤버를 찾을 수 없습니다.'; end if;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '이체 내역을 입력할 권한이 없습니다.';
  end if;

  insert into public.pooled_fund_transfers(group_id, member_id, date, amount, direction, from_source_name, to_source_name, content, memo, created_by)
  values (p_group_id, p_member_id, p_date, p_amount, v_dir,
          case when v_dir = 'in' then coalesce(p_from_source_name, '') else '' end,
          case when v_dir = 'out' then coalesce(p_to_source_name, '') else '' end,
          coalesce(p_content, ''), coalesce(p_memo, ''), v_uid)
  returning id into v_id;

  perform public.pool_transfer_sync_mirror(v_id);
  if v_dir = 'in' then perform public.pool_transfer_resync_outs(p_group_id, p_member_id); end if;
  return v_id;
end;
$create_pft$;
grant execute on function public.create_pooled_fund_transfer(bigint, bigint, date, bigint, text, text, text, text, text) to authenticated;

drop function if exists public.update_pooled_fund_transfer(bigint, date, bigint, text, text, text);
create or replace function public.update_pooled_fund_transfer(
  p_id bigint, p_date date, p_amount bigint, p_from_source_name text, p_content text, p_memo text,
  p_direction text default 'in', p_to_source_name text default ''
) returns void
language plpgsql security definer set search_path = public as $update_pft$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint; v_member_id bigint; v_member_uid uuid; v_owner uuid;
  v_dir text := case when p_direction = 'out' then 'out' else 'in' end;
begin
  select group_id, member_id into v_group_id, v_member_id from public.pooled_fund_transfers where id = p_id;
  if v_group_id is null then raise exception '이체 내역을 찾을 수 없습니다.'; end if;
  select owner_id into v_owner from public.groups where id = v_group_id;
  select user_id into v_member_uid from public.group_members where id = v_member_id;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '권한이 없습니다.';
  end if;

  update public.pooled_fund_transfers set
    date = p_date, amount = p_amount, direction = v_dir,
    from_source_name = case when v_dir = 'in' then coalesce(p_from_source_name, '') else '' end,
    to_source_name = case when v_dir = 'out' then coalesce(p_to_source_name, '') else '' end,
    content = coalesce(p_content, ''), memo = coalesce(p_memo, '')
  where id = p_id;

  perform public.pool_transfer_sync_mirror(p_id);
  perform public.pool_transfer_resync_outs(v_group_id, v_member_id);
end;
$update_pft$;
grant execute on function public.update_pooled_fund_transfer(bigint, date, bigint, text, text, text, text, text) to authenticated;

create or replace function public.delete_pooled_fund_transfer(p_id bigint) returns void
language plpgsql security definer set search_path = public as $delete_pft$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint; v_member_id bigint; v_member_uid uuid; v_owner uuid; v_tx bigint;
begin
  select group_id, member_id, member_tx_id into v_group_id, v_member_id, v_tx from public.pooled_fund_transfers where id = p_id;
  if v_group_id is null then return; end if;
  select owner_id into v_owner from public.groups where id = v_group_id;
  select user_id into v_member_uid from public.group_members where id = v_member_id;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '권한이 없습니다.';
  end if;
  delete from public.pooled_fund_transfers where id = p_id;
  if v_tx is not null then delete from public.transactions where id = v_tx; end if;
  perform public.pool_transfer_resync_outs(v_group_id, v_member_id);
end;
$delete_pft$;
grant execute on function public.delete_pooled_fund_transfer(bigint) to authenticated;

-- 공금 사용: 개인 가계부에 반영하지 않음(멤버별 분담만 저장)
create or replace function public.create_pooled_fund_expense(
  p_group_id bigint, p_date date, p_amount bigint, p_content text, p_memo text,
  p_items jsonb, p_splits jsonb, p_source_name text default ''
) returns bigint
language plpgsql security definer set search_path = public as $cpfe$
declare
  v_uid uuid := auth.uid();
  v_expense_id bigint;
  v_split jsonb;
begin
  if not public.is_group_member(p_group_id, v_uid) then
    raise exception '권한이 없습니다.';
  end if;

  insert into public.pooled_fund_expenses(group_id, date, amount, content, memo, items, created_by)
  values (p_group_id, p_date, p_amount, coalesce(p_content,''), coalesce(p_memo,''), p_items, v_uid)
  returning id into v_expense_id;

  for v_split in select * from jsonb_array_elements(coalesce(p_splits, '[]'::jsonb)) loop
    if exists (select 1 from public.group_members where id = (v_split->>'member_id')::bigint and group_id = p_group_id) then
      insert into public.pooled_fund_expense_members(expense_id, member_id, amount, transaction_id)
      values (v_expense_id, (v_split->>'member_id')::bigint, (v_split->>'amount')::bigint, null);
    end if;
  end loop;

  return v_expense_id;
end;
$cpfe$;

create or replace function public.update_pooled_fund_expense(
  p_id bigint, p_date date, p_amount bigint, p_content text, p_memo text,
  p_items jsonb, p_splits jsonb, p_source_name text default ''
) returns void
language plpgsql security definer set search_path = public as $upfe$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint;
  v_split jsonb;
begin
  select group_id into v_group_id from public.pooled_fund_expenses where id = p_id;
  if v_group_id is null then raise exception '사용 내역을 찾을 수 없습니다.'; end if;
  if not public.is_group_member(v_group_id, v_uid) then raise exception '권한이 없습니다.'; end if;

  delete from public.transactions where id in (
    select transaction_id from public.pooled_fund_expense_members where expense_id = p_id and transaction_id is not null
  );
  delete from public.pooled_fund_expense_members where expense_id = p_id;

  update public.pooled_fund_expenses
    set date = p_date, amount = p_amount, content = coalesce(p_content,''), memo = coalesce(p_memo,''), items = p_items
    where id = p_id;

  for v_split in select * from jsonb_array_elements(coalesce(p_splits, '[]'::jsonb)) loop
    if exists (select 1 from public.group_members where id = (v_split->>'member_id')::bigint and group_id = v_group_id) then
      insert into public.pooled_fund_expense_members(expense_id, member_id, amount, transaction_id)
      values (p_id, (v_split->>'member_id')::bigint, (v_split->>'amount')::bigint, null);
    end if;
  end loop;
end;
$upfe$;

-- 기존 데이터 정리
-- 1) 공금 사용 미러(개인 가계부의 공금 지출) 삭제
do $$ declare v_ids bigint[]; begin
  select array_agg(transaction_id) into v_ids from public.pooled_fund_expense_members where transaction_id is not null;
  if v_ids is not null then
    update public.pooled_fund_expense_members set transaction_id = null where transaction_id = any(v_ids);
    delete from public.transactions where id = any(v_ids);
  end if;
end $$;

-- 2) 기존 이체 내역(입금) 미러를 "지출"로 다시 맞춤 + 출금 정산 대상
do $$ declare r record; begin
  for r in select id from public.pooled_fund_transfers order by date, id loop
    perform public.pool_transfer_sync_mirror(r.id);
  end loop;
  for r in select distinct group_id, member_id from public.pooled_fund_transfers where direction = 'out' loop
    perform public.pool_transfer_resync_outs(r.group_id, r.member_id);
  end loop;
end $$;
