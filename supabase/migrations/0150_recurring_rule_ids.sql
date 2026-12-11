-- =====================================================================
-- 0150: 반복 항목의 분류·원천을 id 로 연결 + 사용 중인 분류·원천 삭제 금지
--   · recurring_rules 저장 시 category_id / source_id / to_source_id 가 비어 있으면 이름으로 찾아 채움(기존 규칙도 한 번)
--     (그룹 입금 반복은 멤버·총무 분류를 이름으로 쓰므로 그대로)
--   · 분류 이름·이모지·색, 원천 이름이 바뀌면 그 id 를 쓰는 반복 항목의 이름(스냅샷)도 함께 변경
--   · 반복으로 자동 생성되는 기록에도 반복 항목의 분류 id 를 넣음
--   · 반복 항목에서 쓰는 분류·원천은 삭제 불가 → '반복 항목에서 사용 중이므로 삭제할 수 없습니다'
--     (원천 그룹·대분류는 그 아래 원천·소분류가 쓰여도 불가. 그룹 입금 반복의 이름 연결도 확인)
-- 0149 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

-- 1) 반복 항목 저장 시 id 채우기
create or replace function public.rule_category_id_for(p_uid uuid, p_type text, p_name text)
returns bigint language sql stable security definer set search_path = public as $$
  select id from public.categories
   where user_id = p_uid and type = p_type and name = p_name
   order by (parent_id is null) desc, id limit 1;
$$;

create or replace function public.trg_rule_fill_ids()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.target, 'transaction') <> 'transaction' then return new; end if;
  if new.category_id is null and coalesce(new.category_name, '') <> '' then
    new.category_id := public.rule_category_id_for(new.user_id, new.type, new.category_name);
  end if;
  if new.source_id is null and coalesce(new.source_name, '') <> '' then
    new.source_id := public.tx_source_id_for(new.user_id, new.group_id, new.source_name);
  end if;
  if new.to_source_id is null and coalesce(new.to_source_name, '') <> '' then
    new.to_source_id := public.tx_source_id_for(new.user_id, new.group_id, new.to_source_name);
  end if;
  return new;
end;
$$;
drop trigger if exists trg_rule_fill_ids on public.recurring_rules;
create trigger trg_rule_fill_ids
  before insert or update of category_id, category_name, source_id, source_name, to_source_id, to_source_name on public.recurring_rules
  for each row execute function public.trg_rule_fill_ids();

update public.recurring_rules set category_name = category_name
 where coalesce(target, 'transaction') = 'transaction'
   and ((category_id is null and category_name <> '') or (source_id is null and source_name <> '') or (to_source_id is null and to_source_name <> ''));

-- 2) 반복으로 생성되는 기록의 분류 id(반복 항목과 같은 이름이면 그 id)
create or replace function public.trg_tx_rule_category_id()
returns trigger language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if new.recurring_id is null or new.category_id is not null then return new; end if;
  select category_id, category_name into r from public.recurring_rules where id = new.recurring_id;
  if r.category_id is not null and r.category_name = new.category_name then new.category_id := r.category_id; end if;
  return new;
end;
$$;
drop trigger if exists zz_tx_rule_category_id on public.transactions;
create trigger zz_tx_rule_category_id
  before insert on public.transactions
  for each row execute function public.trg_tx_rule_category_id();

-- 3) 이름 바뀌면 반복 항목 스냅샷도
create or replace function public.trg_category_sync_rules()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_parent public.categories;
begin
  if new.parent_id is not null then
    select * into v_parent from public.categories where id = new.parent_id;
    update public.recurring_rules set category_name = new.name,
      category_emoji = coalesce(v_parent.emoji, ''), category_color = coalesce(nullif(v_parent.color, ''), category_color)
     where category_id = new.id;
  else
    update public.recurring_rules set category_name = new.name, category_emoji = coalesce(new.emoji, ''), category_color = coalesce(new.color, '')
     where category_id = new.id;
    update public.recurring_rules set category_emoji = coalesce(new.emoji, ''), category_color = coalesce(nullif(new.color, ''), category_color)
     where category_id in (select id from public.categories where parent_id = new.id);
  end if;
  -- 그룹 입금 반복(이름 연결): 총무 수입 분류
  if old.name is distinct from new.name and new.type = 'income' then
    update public.recurring_rules set leader_category_name = new.name
     where user_id = new.user_id and target = 'subscription_deposit' and leader_category_name = old.name;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_category_sync_rules on public.categories;
create trigger trg_category_sync_rules
  after update of name, emoji, color on public.categories
  for each row execute function public.trg_category_sync_rules();

create or replace function public.trg_source_sync_rules()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.name is not distinct from new.name then return new; end if;
  update public.recurring_rules set source_name = new.name where source_id = new.id;
  update public.recurring_rules set to_source_name = new.name where to_source_id = new.id;
  -- 그룹 입금 반복(이름 연결): 총무 정산 수단
  update public.recurring_rules set deposit_source_name = new.name
   where user_id = new.user_id and target = 'subscription_deposit' and deposit_source_name = old.name;
  return new;
end;
$$;
drop trigger if exists trg_source_sync_rules on public.sources;
create trigger trg_source_sync_rules
  after update of name on public.sources
  for each row execute function public.trg_source_sync_rules();

-- 4) 사용 중인 분류·원천 삭제 금지
create or replace function public.category_in_rules(p_cat public.categories)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.recurring_rules r where r.category_id = p_cat.id)
      or (p_cat.parent_id is null and p_cat.type = 'income' and exists (
            select 1 from public.recurring_rules r
             where r.user_id = p_cat.user_id and r.target = 'subscription_deposit' and r.leader_category_name = p_cat.name))
      or (p_cat.parent_id is null and p_cat.type = 'expense' and exists (
            select 1 from public.recurring_rules r join public.group_members m on m.id = r.member_id
             where m.user_id = p_cat.user_id and r.target = 'subscription_deposit' and r.category_name = p_cat.name));
$$;

create or replace function public.trg_category_no_delete_in_rules()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- 회원이 직접 지울 때만(계정 삭제 등 시스템 정리는 막지 않음)
  if auth.uid() is not null and public.category_in_rules(old) then
    raise exception '반복 항목에서 사용 중이므로 삭제할 수 없습니다';
  end if;
  return old;
end;
$$;
drop trigger if exists trg_category_no_delete_in_rules on public.categories;
create trigger trg_category_no_delete_in_rules
  before delete on public.categories
  for each row execute function public.trg_category_no_delete_in_rules();

create or replace function public.delete_source(p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare s public.sources; v_ids bigint[];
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
  select array_agg(id) into v_ids from public.sources
   where user_id = auth.uid() and deleted_at is null and (id = p_id or parent_id = p_id);
  -- 반복 항목에서 쓰는 원천(그 원천 그룹 아래 원천 포함)
  if exists (select 1 from public.recurring_rules r where r.source_id = any(v_ids) or r.to_source_id = any(v_ids))
     or exists (select 1 from public.recurring_rules r join public.sources x on x.id = any(v_ids)
                 where r.user_id = auth.uid() and r.target = 'subscription_deposit' and r.deposit_source_name = x.name) then
    raise exception '반복 항목에서 사용 중이므로 삭제할 수 없습니다';
  end if;
  update public.sources set deleted_at = now() where id = any(v_ids);
end;
$$;
grant execute on function public.delete_source(bigint) to authenticated;

-- 삭제된 원천 완전 삭제(행 삭제)도 반복 항목에서 쓰면 불가
create or replace function public.trg_source_no_purge_in_rules()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and exists (select 1 from public.recurring_rules r where r.source_id = old.id or r.to_source_id = old.id) then
    raise exception '반복 항목에서 사용 중이므로 삭제할 수 없습니다';
  end if;
  return old;
end;
$$;
drop trigger if exists trg_source_no_purge_in_rules on public.sources;
create trigger trg_source_no_purge_in_rules
  before delete on public.sources
  for each row execute function public.trg_source_no_purge_in_rules();
