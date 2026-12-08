-- =====================================================================
-- 0142: 원천 삭제를 "삭제 표시"로(복원 가능)
--   · sources.deleted_at: 삭제한 시각. 원천 그룹을 지우면 그 아래 원천도 같은 시각으로 표시
--     행은 남아 있어 기록·카드 연결 계좌·금액 기준 등 모든 설정이 그대로이고, 복원하면 그대로 돌아옴
--   · delete_source(id): 삭제 표시(멤버의 공금 통장 사본은 예전처럼 막음)
--   · restore_source(id): 복원 — 원천 그룹이면 함께 지웠던 원천도, 원천이면 지워진 원천 그룹도 함께.
--     주결제·주입금·주정산 수단이 그사이 다른 원천으로 지정돼 있으면 복원한 원천의 지정만 해제
--   · 삭제된 원천은 이름 찾기(member_source_by_name)·카드 대금 자동 입력·공금 통장 사본 위치 찾기에서 제외
-- 0141 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.sources add column if not exists deleted_at timestamptz;
create index if not exists idx_sources_deleted on public.sources(user_id, deleted_at) where deleted_at is not null;

create or replace function public.delete_source(p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare s public.sources;
begin
  select * into s from public.sources where id = p_id and user_id = auth.uid() and deleted_at is null;
  if s.id is null then raise exception '원천을 찾을 수 없습니다.'; end if;
  -- 공금 통장 사본(활동 중인 멤버)은 총무만 지울 수 있음(0133 trg_pool_copy_no_delete 와 같은 조건)
  if exists (
    select 1 from public.sources c
    join public.group_members m on m.group_id = c.pool_group_id and m.user_id = c.user_id and m.status = 'active'
      and (m.end_date is null or m.end_date >= (now() at time zone 'Asia/Seoul')::date)
    where (c.id = p_id or c.parent_id = p_id) and c.pool_origin_id is not null and c.deleted_at is null
  ) then
    raise exception '공금 통장은 총무만 삭제할 수 있습니다.';
  end if;
  update public.sources set deleted_at = now()
   where user_id = auth.uid() and deleted_at is null and (id = p_id or parent_id = p_id);
end;
$$;
grant execute on function public.delete_source(bigint) to authenticated;

create or replace function public.restore_source(p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.sources;
  v_ids bigint[];
  r record;
begin
  select * into s from public.sources where id = p_id and user_id = auth.uid() and deleted_at is not null;
  if s.id is null then raise exception '삭제된 원천을 찾을 수 없습니다.'; end if;
  if s.parent_id is null then
    -- 원천 그룹: 그룹과 함께 지웠던 원천(같은 시각)
    select array_agg(id) into v_ids from public.sources
     where user_id = s.user_id and (id = s.id or (parent_id = s.id and deleted_at = s.deleted_at));
  else
    -- 원천: 원천 그룹도 지워져 있으면 그룹 행만 함께
    select array_agg(id) into v_ids from public.sources
     where user_id = s.user_id and (id = s.id or (id = s.parent_id and deleted_at is not null));
  end if;
  update public.sources set deleted_at = null where id = any(v_ids);

  -- 주결제·주입금·주정산 수단: 그사이 다른 원천이 지정됐으면 복원한 쪽 지정 해제(사용자당 하나씩)
  for r in select * from public.sources where id = any(v_ids) loop
    if r.is_primary_payment and exists (select 1 from public.sources x where x.user_id = r.user_id and x.is_primary_payment and x.deleted_at is null and x.id <> all(v_ids)) then
      update public.sources set is_primary_payment = false where id = r.id;
    end if;
    if r.is_primary_deposit and exists (select 1 from public.sources x where x.user_id = r.user_id and x.is_primary_deposit and x.deleted_at is null and x.id <> all(v_ids)) then
      update public.sources set is_primary_deposit = false where id = r.id;
    end if;
    if r.is_primary_settle and exists (select 1 from public.sources x where x.user_id = r.user_id and x.is_primary_settle and x.deleted_at is null and x.id <> all(v_ids)) then
      update public.sources set is_primary_settle = false where id = r.id;
    end if;
  end loop;
end;
$$;
grant execute on function public.restore_source(bigint) to authenticated;

create or replace function public.member_source_by_name(p_uid uuid, p_name text)
returns bigint language sql stable security definer set search_path = public as $$
  select coalesce(
    (select c.id from public.sources c where c.user_id = p_uid and c.parent_id is not null and c.name = p_name and c.deleted_at is null order by c.sort_order, c.id limit 1),
    (select c.id from public.sources g join public.sources c on c.parent_id = g.id
      where g.user_id = p_uid and g.parent_id is null and g.name = p_name and g.deleted_at is null and c.deleted_at is null order by c.sort_order, c.id limit 1),
    (select g.id from public.sources g where g.user_id = p_uid and g.parent_id is null and g.name = p_name and g.deleted_at is null limit 1)
  );
$$;

create or replace function public.generate_card_bills(p_uid uuid default null)
returns int language plpgsql security definer set search_path = public as $$
declare
  s record;
  v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_month date;
  v_due date;
  v_start date;
  v_end date;
  v_total bigint;
  v_cat record;
  v_link record;
  v_count int := 0;
  k int;
begin
  for s in
    select c.* from public.sources c join public.sources g on g.id = c.parent_id
    where g.group_type = 'credit' and c.auto_bill and c.linked_source_id is not null and c.payment_day is not null
      and c.bill_start_offset is not null and c.bill_start_day is not null and c.bill_end_offset is not null and c.bill_end_day is not null
      and (p_uid is null or c.user_id = p_uid)
      -- 삭제된 카드·연결 계좌는 자동 입력하지 않음(0142)
      and c.deleted_at is null and g.deleted_at is null
      and exists (select 1 from public.sources l where l.id = c.linked_source_id and l.deleted_at is null)
  loop
    select id, name into v_link from public.sources where id = s.linked_source_id;
    select id, emoji, color into v_cat from public.categories where user_id = s.user_id and type = 'expense' and name = '결제 대금' order by id limit 1;
    for k in -1 .. 0 loop
      v_month := (date_trunc('month', v_today) + make_interval(months => k))::date;
      v_due := public.adjust_business_day(public.card_bill_date(v_month, 0, s.payment_day), coalesce(s.payment_business_rule, 'none'));
      continue when v_due > v_today or v_due < coalesce(s.auto_bill_since, v_today);
      v_start := public.card_bill_date(v_month, s.bill_start_offset, s.bill_start_day);
      v_end := public.card_bill_date(v_month, s.bill_end_offset, s.bill_end_day);
      continue when exists (select 1 from public.transactions t where t.card_bill_source_id = s.id and t.card_bill_period_end = v_end);

      v_total := public.card_bill_total(s.user_id, s.id, v_start, v_end);
      continue when v_total <= 0;

      insert into public.transactions(user_id, type, date, amount, category_id, category_name, category_emoji, category_color,
        source_id, source_name, content, memo, created_by, card_bill_source_id, card_bill_period_start, card_bill_period_end)
      values (s.user_id, 'expense', v_due, v_total, v_cat.id, '결제 대금', coalesce(v_cat.emoji, ''), coalesce(v_cat.color, ''),
        v_link.id, coalesce(v_link.name, ''), s.name || ' 결제 대금', '', s.user_id, s.id, v_start, v_end);
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end;
$$;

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
  select * into v_copy from public.sources where user_id = m.user_id and pool_group_id = m.group_id and pool_origin_id is not null order by deleted_at nulls first, id limit 1;
  if v_copy.id is null and m.deposit_source_id is not null then
    select * into v_copy from public.sources where id = m.deposit_source_id and user_id = m.user_id;
  end if;

  -- 총무와 같은 이름의 원천 그룹(없으면 만듦)
  select id into v_parent from public.sources where user_id = m.user_id and parent_id is null and name = v_parent_name and deleted_at is null order by id limit 1;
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
      parent_id = case when pool_custom_parent then parent_id else v_parent end,
      deleted_at = null -- 탈퇴 후 지웠던 사본은 다시 수락하면 복원(0142)
     where id = v_copy.id;
    update public.sources set deleted_at = null
     where id = (select parent_id from public.sources where id = v_copy.id) and deleted_at is not null;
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
