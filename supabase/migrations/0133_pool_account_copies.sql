-- =====================================================================
-- 0133: 공금 통장 원천 정리
--   · sources.pool_group_id: 공금 통장 원천 표시(총무의 실제 통장·멤버의 사본 모두). 원천 관리에 "공금" 배지.
--   · sources.pool_origin_id: 멤버 사본이 가리키는 총무의 공금 통장 원천(총무 원천은 비어 있음)
--   · sources.pool_custom_name / pool_custom_parent: 멤버가 사본의 이름·원천 그룹을 직접 바꿨는지
--     (바꾼 것은 유지, 안 바꿨으면 총무 쪽 변경을 따라감)
--   · 초대 수락 시 사본을 총무와 같은 원천 그룹 이름 아래에 만듦(같은 이름의 그룹이 있으면 그 아래, 없으면 그룹도 만듦)
--   · 총무가 공금 통장을 다른 원천으로 바꾸거나(또는 그 원천의 이름·그룹을 바꾸면) 멤버 사본 연결·이름·그룹을 맞춤
--   · 멤버 사본은 멤버가 지울 수 없음(총무만 — 총무는 자기 실제 통장)
--   · 공금 사용·이체의 멤버 가계부 기록은 그 멤버의 사본(group_members.deposit_source_id)으로
-- 0132 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
alter table public.sources add column if not exists pool_group_id bigint references public.groups(id) on delete set null;
alter table public.sources add column if not exists pool_origin_id bigint references public.sources(id) on delete set null;
alter table public.sources add column if not exists pool_custom_name boolean not null default false;
alter table public.sources add column if not exists pool_custom_parent boolean not null default false;

-- 멤버 한 명의 공금 통장 사본 만들기/맞추기
create or replace function public.ensure_pool_copy(p_member_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  m public.group_members;
  v_cat text;
  v_owner_src bigint;
  v_name text; v_parent_name text; v_parent_type text;
  v_copy public.sources;
  v_parent bigint;
  v_old_parent bigint;
begin
  select * into m from public.group_members where id = p_member_id;
  if not found or m.user_id is null or m.role = 'owner' or m.status <> 'active' then return; end if;
  select category into v_cat from public.groups where id = m.group_id;
  if v_cat is distinct from '공금' then return; end if;
  select deposit_source_id into v_owner_src from public.group_members where group_id = m.group_id and role = 'owner' order by id limit 1;
  if v_owner_src is null then return; end if;
  select s.name, p.name, coalesce(p.group_type, 'general') into v_name, v_parent_name, v_parent_type
    from public.sources s left join public.sources p on p.id = s.parent_id where s.id = v_owner_src;
  if v_name is null then return; end if;
  v_parent_name := coalesce(v_parent_name, v_name);

  -- 기존 사본: 이 그룹 표시가 있는 내 원천 → 없으면 지금 연결된 내 원천
  select * into v_copy from public.sources where user_id = m.user_id and pool_group_id = m.group_id and pool_origin_id is not null order by id limit 1;
  if v_copy.id is null and m.deposit_source_id is not null then
    select * into v_copy from public.sources where id = m.deposit_source_id and user_id = m.user_id;
  end if;

  -- 총무와 같은 이름의 원천 그룹(없으면 만듦)
  select id into v_parent from public.sources where user_id = m.user_id and parent_id is null and name = v_parent_name order by id limit 1;
  if v_parent is null and (v_copy.id is null or not v_copy.pool_custom_parent) then
    insert into public.sources(user_id, parent_id, name, group_type, sort_order)
    values (m.user_id, null, v_parent_name, case when v_parent_type in ('credit', 'check', 'onnuri') then 'general' else v_parent_type end,
            coalesce((select max(sort_order) + 1 from public.sources where user_id = m.user_id and parent_id is null), 0))
    returning id into v_parent;
  end if;

  if v_copy.id is null then
    insert into public.sources(user_id, parent_id, name, sort_order, pool_group_id, pool_origin_id)
    values (m.user_id, v_parent, v_name, coalesce((select max(sort_order) + 1 from public.sources where user_id = m.user_id and parent_id = v_parent), 0),
            m.group_id, v_owner_src)
    returning * into v_copy;
  else
    v_old_parent := v_copy.parent_id;
    update public.sources set
      pool_group_id = m.group_id, pool_origin_id = v_owner_src,
      name = case when pool_custom_name then name else v_name end,
      parent_id = case when pool_custom_parent then parent_id else v_parent end
     where id = v_copy.id;
    -- 사본이 원천 그룹 자체였던 예전 구조(그룹만 있고 세부 원천 없음)는 그룹 아래 세부 원천으로
    -- 옮겨 간 뒤 비어 있고 어떤 기록에도 안 쓰인 예전 그룹은 정리
    if v_old_parent is not null and v_old_parent is distinct from (select parent_id from public.sources where id = v_copy.id)
       and not exists (select 1 from public.sources where parent_id = v_old_parent)
       and not exists (select 1 from public.transactions t where t.source_id = v_old_parent or t.to_source_id = v_old_parent) then
      delete from public.sources where id = v_old_parent and user_id = m.user_id;
    end if;
  end if;
  update public.group_members set deposit_source_id = v_copy.id where id = m.id and deposit_source_id is distinct from v_copy.id;
end;
$$;

-- 그룹 전체: 총무 실제 통장 표시 + 멤버 사본 맞추기
create or replace function public.sync_pool_group(p_group_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_owner_src bigint;
  r record;
begin
  if (select category from public.groups where id = p_group_id) is distinct from '공금' then return; end if;
  select deposit_source_id into v_owner_src from public.group_members where group_id = p_group_id and role = 'owner' order by id limit 1;
  update public.sources set pool_group_id = null where pool_group_id = p_group_id and pool_origin_id is null and id is distinct from v_owner_src;
  if v_owner_src is not null then update public.sources set pool_group_id = p_group_id where id = v_owner_src and pool_group_id is distinct from p_group_id; end if;
  for r in select id from public.group_members where group_id = p_group_id and role <> 'owner' and user_id is not null and status = 'active' loop
    perform public.ensure_pool_copy(r.id);
  end loop;
end;
$$;

-- 총무가 공금 통장을 다른 원천으로 바꾸면
create or replace function public.trg_pool_owner_source_changed()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.role = 'owner' and new.deposit_source_id is distinct from old.deposit_source_id then
    perform public.sync_pool_group(new.group_id);
  end if;
  return new;
end;
$$;
drop trigger if exists trg_pool_owner_source_changed on public.group_members;
create trigger trg_pool_owner_source_changed after update of deposit_source_id on public.group_members
  for each row execute function public.trg_pool_owner_source_changed();

-- 총무가 공금 통장 원천의 이름·원천 그룹을 바꾸면(멤버가 직접 바꾸지 않은 사본만 따라감)
create or replace function public.trg_pool_owner_source_renamed()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.pool_group_id is not null and new.pool_origin_id is null
     and (new.name is distinct from old.name or new.parent_id is distinct from old.parent_id) then
    perform public.sync_pool_group(new.pool_group_id);
  end if;
  return new;
end;
$$;
drop trigger if exists trg_pool_owner_source_renamed on public.sources;
create trigger trg_pool_owner_source_renamed after update of name, parent_id on public.sources
  for each row execute function public.trg_pool_owner_source_renamed();
-- 원천 그룹 이름이 바뀌어도(총무 통장의 부모) 따라감
create or replace function public.trg_pool_owner_parent_renamed()
returns trigger language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if new.name is distinct from old.name and new.parent_id is null then
    for r in select distinct pool_group_id from public.sources where parent_id = new.id and pool_group_id is not null and pool_origin_id is null loop
      perform public.sync_pool_group(r.pool_group_id);
    end loop;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_pool_owner_parent_renamed on public.sources;
create trigger trg_pool_owner_parent_renamed after update of name on public.sources
  for each row execute function public.trg_pool_owner_parent_renamed();

-- 멤버 사본은 멤버가 지울 수 없음(그룹·멤버가 없어진 뒤에는 지울 수 있음)
create or replace function public.trg_pool_copy_no_delete()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.pool_origin_id is not null and auth.uid() is not null and exists (
       select 1 from public.group_members m where m.group_id = old.pool_group_id and m.user_id = old.user_id and m.status = 'active'
         and (m.end_date is null or m.end_date >= (now() at time zone 'Asia/Seoul')::date)) then
    raise exception '공금 통장은 총무만 삭제할 수 있습니다.';
  end if;
  return old;
end;
$$;
drop trigger if exists trg_pool_copy_no_delete on public.sources;
create trigger trg_pool_copy_no_delete before delete on public.sources
  for each row execute function public.trg_pool_copy_no_delete();

create or replace function public.respond_to_group_invite(p_member_id bigint, p_accept boolean)
returns void language plpgsql security definer set search_path = public as $respond_invite$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint; v_user_id uuid; v_status text; v_category text; v_dep_name text;
begin
  select group_id, user_id, status into v_group_id, v_user_id, v_status
    from public.group_members where id = p_member_id;
  if not found then raise exception '초대를 찾을 수 없습니다.'; end if;
  if v_user_id is distinct from v_uid then raise exception '본인에게 온 초대만 응답할 수 있습니다.'; end if;
  if v_status <> 'pending' then raise exception '이미 응답한 초대입니다.'; end if;

  if p_accept then
    update public.group_members set status = 'active' where id = p_member_id;

    select category into v_category from public.groups where id = v_group_id;
    if v_category = '공금' then
      -- 공금 통장 사본: 총무와 같은 원천 그룹 이름 아래에(0133)
      perform public.ensure_pool_copy(p_member_id);
    end if;
  else
    update public.group_members set user_id = null, status = 'active' where id = p_member_id;
  end if;
end;
$respond_invite$;

create or replace function public.create_pooled_fund_transfer(
  p_group_id bigint, p_member_id bigint, p_date date, p_amount bigint,
  p_from_source_name text, p_content text, p_memo text
) returns bigint
language plpgsql security definer set search_path = public as $create_pft$
declare
  v_uid uuid := auth.uid();
  v_owner uuid; v_member_uid uuid;
  v_pool_name text; v_from_id bigint; v_to_id bigint;
  v_tx bigint; v_transfer_id bigint;
begin
  select owner_id into v_owner from public.groups where id = p_group_id;
  if v_owner is null then raise exception '그룹을 찾을 수 없습니다.'; end if;
  select user_id into v_member_uid from public.group_members where id = p_member_id and group_id = p_group_id;
  if not found then raise exception '멤버를 찾을 수 없습니다.'; end if;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '이체 내역을 입력할 권한이 없습니다.';
  end if;

  v_pool_name := public.group_pool_name(p_group_id);

  v_tx := null;
  if v_member_uid is not null then
    select id into v_from_id from public.sources where user_id = v_member_uid and parent_id is null and name = p_from_source_name limit 1;
    select deposit_source_id into v_to_id from public.group_members where id = p_member_id;
    -- 받는 원천: 이 멤버의 공금 통장 사본(이름도 멤버가 정한 이름, 0133)
    if v_to_id is not null then v_pool_name := coalesce((select name from public.sources where id = v_to_id), v_pool_name); end if;
    insert into public.transactions(
      user_id, group_id, type, date, amount, source_id, source_name, to_source_id, to_source_name,
      category_name, content, memo, created_by, origin_type, origin_group_id
    ) values (
      v_member_uid, null, 'transfer', p_date, p_amount, v_from_id, coalesce(p_from_source_name,''), v_to_id, v_pool_name,
      '이체', coalesce(p_content,''), coalesce(p_memo,''), v_uid, 'pooled_fund_transfer', p_group_id
    ) returning id into v_tx;
  end if;

  insert into public.pooled_fund_transfers(group_id, member_id, date, amount, from_source_name, content, memo, member_tx_id, created_by)
  values (p_group_id, p_member_id, p_date, p_amount, coalesce(p_from_source_name,''), coalesce(p_content,''), coalesce(p_memo,''), v_tx, v_uid)
  returning id into v_transfer_id;

  return v_transfer_id;
end;
$create_pft$;

create or replace function public.update_pooled_fund_transfer(
  p_id bigint, p_date date, p_amount bigint, p_from_source_name text, p_content text, p_memo text
) returns void
language plpgsql security definer set search_path = public as $update_pft$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint; v_member_id bigint; v_member_uid uuid; v_owner uuid;
  v_tx bigint; v_pool_name text; v_from_id bigint; v_to_id bigint;
begin
  select group_id, member_id, member_tx_id into v_group_id, v_member_id, v_tx from public.pooled_fund_transfers where id = p_id;
  if v_group_id is null then raise exception '이체 내역을 찾을 수 없습니다.'; end if;
  select owner_id into v_owner from public.groups where id = v_group_id;
  select user_id into v_member_uid from public.group_members where id = v_member_id;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '권한이 없습니다.';
  end if;

  if v_tx is not null then
    v_pool_name := public.group_pool_name(v_group_id);
    select id into v_from_id from public.sources where user_id = v_member_uid and parent_id is null and name = p_from_source_name limit 1;
    select deposit_source_id into v_to_id from public.group_members where id = v_member_id;
    -- 받는 원천: 이 멤버의 공금 통장 사본(이름도 멤버가 정한 이름, 0133)
    if v_to_id is not null then v_pool_name := coalesce((select name from public.sources where id = v_to_id), v_pool_name); end if;
    update public.transactions set
      date = p_date, amount = p_amount, source_id = v_from_id, source_name = coalesce(p_from_source_name,''),
      to_source_id = v_to_id, to_source_name = v_pool_name, content = coalesce(p_content,''), memo = coalesce(p_memo,'')
      where id = v_tx;
  end if;

  update public.pooled_fund_transfers set
    date = p_date, amount = p_amount, from_source_name = coalesce(p_from_source_name,''),
    content = coalesce(p_content,''), memo = coalesce(p_memo,'')
    where id = p_id;
end;
$update_pft$;

create or replace function public.create_pooled_fund_expense(
  p_group_id bigint, p_date date, p_amount bigint, p_content text, p_memo text,
  p_items jsonb, p_splits jsonb, p_source_name text default ''
) returns bigint
language plpgsql security definer set search_path = public as $cpfe$
declare
  v_uid uuid := auth.uid();
  v_expense_id bigint;
  v_split jsonb;
  v_member_uid uuid;
  v_tx bigint;
  v_source_id bigint;
begin
  if not public.is_group_member(p_group_id, v_uid) then
    raise exception '권한이 없습니다.';
  end if;

  insert into public.pooled_fund_expenses(group_id, date, amount, content, memo, items, created_by)
  values (p_group_id, p_date, p_amount, coalesce(p_content,''), coalesce(p_memo,''), p_items, v_uid)
  returning id into v_expense_id;

  for v_split in select * from jsonb_array_elements(coalesce(p_splits, '[]'::jsonb)) loop
    select user_id into v_member_uid from public.group_members
      where id = (v_split->>'member_id')::bigint and group_id = p_group_id;
    v_tx := null;
    if v_member_uid is not null then
      -- 이 멤버의 공금 통장 사본(0133), 없으면 예전처럼 이름으로
      select deposit_source_id into v_source_id from public.group_members where id = (v_split->>'member_id')::bigint;
      if v_source_id is null and coalesce(p_source_name,'') <> '' then
        v_source_id := public.member_source_by_name(v_member_uid, p_source_name);
      end if;
      insert into public.transactions(user_id, group_id, type, date, amount, category_name, source_id, source_name, content, memo, created_by, origin_type, origin_group_id)
      values (v_member_uid, null, 'expense', p_date, (v_split->>'amount')::bigint, '공금', v_source_id, coalesce((select name from public.sources where id = v_source_id), p_source_name, ''), coalesce(p_content,''), '', v_uid, 'pooled_fund_expense', p_group_id)
      returning id into v_tx;
    end if;
    insert into public.pooled_fund_expense_members(expense_id, member_id, amount, transaction_id)
    values (v_expense_id, (v_split->>'member_id')::bigint, (v_split->>'amount')::bigint, v_tx);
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
  v_member_uid uuid;
  v_tx bigint;
  v_source_id bigint;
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
    select user_id into v_member_uid from public.group_members
      where id = (v_split->>'member_id')::bigint and group_id = v_group_id;
    v_tx := null;
    if v_member_uid is not null then
      -- 이 멤버의 공금 통장 사본(0133), 없으면 예전처럼 이름으로
      select deposit_source_id into v_source_id from public.group_members where id = (v_split->>'member_id')::bigint;
      if v_source_id is null and coalesce(p_source_name,'') <> '' then
        v_source_id := public.member_source_by_name(v_member_uid, p_source_name);
      end if;
      insert into public.transactions(user_id, group_id, type, date, amount, category_name, source_id, source_name, content, memo, created_by, origin_type, origin_group_id)
      values (v_member_uid, null, 'expense', p_date, (v_split->>'amount')::bigint, '공금', v_source_id, coalesce((select name from public.sources where id = v_source_id), p_source_name, ''), coalesce(p_content,''), '', v_uid, 'pooled_fund_expense', v_group_id)
      returning id into v_tx;
    end if;
    insert into public.pooled_fund_expense_members(expense_id, member_id, amount, transaction_id)
    values (p_id, (v_split->>'member_id')::bigint, (v_split->>'amount')::bigint, v_tx);
  end loop;
end;
$upfe$;

-- 기존 공금 그룹 정리(총무 통장 표시 + 멤버 사본 연결·위치 맞춤)
do $$ declare g record; begin
  for g in select id from public.groups where category = '공금' loop perform public.sync_pool_group(g.id); end loop;
end $$;
