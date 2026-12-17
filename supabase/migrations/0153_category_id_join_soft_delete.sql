-- =====================================================================
-- 0153: 내 기록의 분류는 분류 id 로 관리 + 분류 삭제는 삭제 표시(deleted_at)
--   · 분류 삭제: 행을 지우지 않고 deleted_at 표시(대분류를 지우면 소분류도). 지운 분류도 기록에서 id 로 찾아짐
--       → delete_category(id) RPC. 반복 항목에서 쓰는 분류는 지금처럼 삭제 불가. 분류별 예산은 함께 삭제
--   · 이름 중복 확인·이름으로 찾기·고정 기본값 반영은 삭제되지 않은 분류만
--   · 가계부 기록 저장 시(서버가 만드는 미러 포함):
--       1) 분류 id 가 그 기록 주인의 분류가 아니면(총무가 대신 입력) 비우고 이름으로 다시 찾음
--       2) id 가 없으면 그 사람의 같은 유형·이름의 분류 id 를 채움(정산 미러의 "정산" 포함)
--       3) id 가 있으면 이름·이모지·색은 그 분류 것으로(소분류는 대분류의 이모지·색)
--       4) 끝내 id 가 없고 다른 사람이 대신 입력한 기록이면 이름만 남기고 이모지·색은 기본값(빈 값)
--   · 분류 이름·이모지·색 변경: 내 기록(가계부·반복·즐겨찾기·장바구니)은 고치지 않음(앱이 분류 테이블과 조인해 표시).
--     다른 멤버가 보는 그룹 기록(정산 그룹 결제 내역, 구독·정산 입금/결제, 공금 거래·이체)의 저장된 이름만 갱신
--   · 기존 기록 한 번 맞추기(이름만 있는 기록에 id 채우기)
-- 0152 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

-- 1) 삭제 표시
alter table public.categories add column if not exists deleted_at timestamptz;

-- 2) 이름 중복은 삭제되지 않은 분류끼리만
create or replace function public.trg_category_unique_name()
returns trigger language plpgsql set search_path = public as $$
declare v_dup boolean;
begin
  if tg_op = 'UPDATE' and new.name is not distinct from old.name and new.parent_id is not distinct from old.parent_id
     and new.type is not distinct from old.type
     and (tg_table_name <> 'categories' or (to_jsonb(new) ->> 'deleted_at') is not distinct from (to_jsonb(old) ->> 'deleted_at')) then
    return new;
  end if;
  if tg_table_name = 'categories' then
    if (to_jsonb(new) ->> 'deleted_at') is not null then return new; end if;
    select exists (
      select 1 from public.categories x
      where x.user_id = new.user_id and x.type = new.type and x.name = new.name and x.id <> new.id
        and x.deleted_at is null
        and ((new.parent_id is null and x.parent_id is null) or x.parent_id = new.parent_id)
    ) into v_dup;
  else
    select exists (
      select 1 from public.default_categories x
      where x.type = new.type and x.name = new.name and x.id <> new.id
        and ((new.parent_id is null and x.parent_id is null) or x.parent_id = new.parent_id)
    ) into v_dup;
  end if;
  if v_dup then
    raise exception '%', case when new.parent_id is null then '동일한 이름의 분류가 존재합니다' else '동일한 이름의 소분류가 존재합니다' end;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_category_unique_name on public.categories;
create trigger trg_category_unique_name
  before insert or update of name, parent_id, type, deleted_at on public.categories
  for each row execute function public.trg_category_unique_name();

-- 3) 이름으로 분류 찾기(삭제되지 않은 것, 대분류 우선)
create or replace function public.category_id_for(p_uid uuid, p_type text, p_name text)
returns bigint language sql stable security definer set search_path = public as $$
  select id from public.categories
   where user_id = p_uid and type = p_type and name = p_name and deleted_at is null
   order by (parent_id is null) desc, id limit 1;
$$;

create or replace function public.rule_category_id_for(p_uid uuid, p_type text, p_name text)
returns bigint language sql stable security definer set search_path = public as $$
  select public.category_id_for(p_uid, p_type, p_name);
$$;

-- 4) 분류 삭제(삭제 표시)
create or replace function public.delete_category(p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare v_cat public.categories; x public.categories;
begin
  select * into v_cat from public.categories where id = p_id and user_id = auth.uid() and deleted_at is null;
  if not found then return; end if;
  if v_cat.locked then raise exception '고정 분류는 삭제할 수 없습니다'; end if;
  for x in select * from public.categories where (id = v_cat.id or parent_id = v_cat.id) and deleted_at is null loop
    if public.category_in_rules(x) then raise exception '반복 항목에서 사용 중이므로 삭제할 수 없습니다'; end if;
  end loop;
  delete from public.category_budgets
   where category_id in (select id from public.categories where id = v_cat.id or parent_id = v_cat.id);
  update public.categories set deleted_at = now()
   where (id = v_cat.id or parent_id = v_cat.id) and deleted_at is null;
end;
$$;
revoke execute on function public.delete_category(bigint) from public, anon;
grant execute on function public.delete_category(bigint) to authenticated;

-- 5) 고정 기본값 반영: 삭제된 같은 이름 분류는 되살림(없을 때만 새로)
create or replace function public.sync_locked_default_category(p_type text, p_name text, p_emoji text, p_color text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.categories set locked = true
  where type = p_type and name = p_name and not locked and parent_id is null and deleted_at is null;
  -- 살아 있는 같은 이름이 없는 회원: 가장 최근에 지운 것을 되살림
  update public.categories c set locked = true, deleted_at = null
  where c.id in (
    select distinct on (d.user_id) d.id from public.categories d
     where d.type = p_type and d.name = p_name and d.parent_id is null and d.deleted_at is not null
       and not exists (select 1 from public.categories l where l.user_id = d.user_id and l.type = p_type and l.name = p_name
                         and l.parent_id is null and l.deleted_at is null)
     order by d.user_id, d.deleted_at desc
  );
  insert into public.categories(user_id, type, name, emoji, color, sort_order, locked)
  select p.id, p_type, p_name, coalesce(p_emoji, ''), coalesce(p_color, ''),
         coalesce((select max(c.sort_order) + 1 from public.categories c where c.user_id = p.id and c.type = p_type and c.parent_id is null), 0),
         true
  from public.profiles p
  where not exists (select 1 from public.categories c where c.user_id = p.id and c.type = p_type and c.name = p_name and c.parent_id is null);
end;
$$;
revoke execute on function public.sync_locked_default_category(text, text, text, text) from public, anon, authenticated;

-- 6) 가계부 기록 저장 시 분류 id 맞추기
create or replace function public.trg_tx_fill_category()
returns trigger language plpgsql security definer set search_path = public as $$
declare c public.categories; p public.categories;
begin
  if new.category_id is not null then
    select * into c from public.categories where id = new.category_id;
    -- 다른 사람의 분류(총무가 대신 입력한 결제 등)는 그 기록 주인의 분류가 아님 → 이름으로 다시 찾음
    if not found or c.user_id is distinct from new.user_id then new.category_id := null; end if;
  end if;
  if new.category_id is null and coalesce(new.category_name, '') <> '' then
    new.category_id := public.category_id_for(new.user_id, new.type, new.category_name);
    if new.category_id is not null then select * into c from public.categories where id = new.category_id; end if;
  end if;
  if new.category_id is not null then
    new.category_name := c.name;
    if c.parent_id is not null then
      select * into p from public.categories where id = c.parent_id;
      new.category_emoji := coalesce(p.emoji, '');
      -- 대분류 색이 비어 있으면 앱이 넣은 기본색(대분류 이름 기준) 유지
      new.category_color := coalesce(nullif(p.color, ''), new.category_color, '');
    else
      new.category_emoji := coalesce(c.emoji, '');
      new.category_color := coalesce(c.color, '');
    end if;
  elsif new.created_by is not null and new.created_by is distinct from new.user_id then
    -- 대신 입력된 기록인데 같은 이름의 분류가 없음: 이름만(이모지·색은 기본값)
    new.category_emoji := '';
    new.category_color := '';
  end if;
  return new;
end;
$$;

-- 다른 BEFORE 트리거(결제자 지정, 반복 분류 id 등) 뒤에 돌도록 zzz_
drop trigger if exists zzz_tx_fill_category on public.transactions;
create trigger zzz_tx_fill_category
  before insert or update of category_id, category_name, category_emoji, category_color, type, user_id on public.transactions
  for each row execute function public.trg_tx_fill_category();

-- 7) 분류 변경 시 갱신할 곳: 다른 멤버가 보는 그룹 기록의 저장된 이름만
create or replace function public.apply_category_snapshot(
  p_uid uuid, p_type text, p_id bigint, p_old_name text, p_name text, p_emoji text, p_color text
) returns void language plpgsql security definer set search_path = public as $$
declare v_emoji text := coalesce(p_emoji, ''); v_color text := coalesce(p_color, '');
begin
  -- 정산 그룹 결제 내역(그룹 기록): 다른 멤버가 결제 내역 탭에서 봄
  update public.transactions set category_name = p_name, category_emoji = v_emoji, category_color = coalesce(nullif(v_color, ''), category_color)
   where category_id = p_id and group_id is not null;

  if coalesce(p_old_name, '') = '' or p_old_name = p_name then return; end if;

  if p_type = 'expense' then
    update public.subscription_payments sp set category_name = p_name, category_emoji = v_emoji
      from public.groups g
     where g.id = sp.group_id and g.owner_id = p_uid and sp.category_name = p_old_name;
    update public.subscription_deposits d set category_name = p_name, category_emoji = v_emoji
      from public.group_members m
     where m.id = d.member_id and m.user_id = p_uid and d.category_name = p_old_name;
    update public.recurring_rules r set category_name = p_name, category_emoji = v_emoji
      from public.group_members m
     where m.id = r.member_id and m.user_id = p_uid and r.target = 'subscription_deposit' and r.category_name = p_old_name;
  end if;
  if p_type = 'income' then
    update public.subscription_deposits d set leader_category_name = p_name, leader_category_emoji = v_emoji
      from public.groups g
     where g.id = d.group_id and g.owner_id = p_uid and d.leader_category_name = p_old_name;
    update public.recurring_rules set leader_category_name = p_name, leader_category_emoji = v_emoji
     where user_id = p_uid and target = 'subscription_deposit' and leader_category_name = p_old_name;
  end if;
  if p_type in ('income', 'expense') then
    update public.pooled_fund_expenses set category_name = p_name, category_emoji = v_emoji
     where created_by = p_uid and type = p_type and category_name = p_old_name;
    update public.pooled_fund_transfers t set category_name = p_name, category_emoji = v_emoji
      from public.group_members m
     where m.id = t.member_id and m.user_id = p_uid and t.category_name = p_old_name
       and (case when t.direction = 'out' then 'income' else 'expense' end) = p_type;
  end if;
end;
$$;

-- 이모지·색만 바뀐 경우에도 그룹 기록(이름 연결)의 이모지는 갱신되도록 old_name 을 넘기되 같은 이름이면 이름 연결 갱신은 건너뜀
create or replace function public.trg_category_sync_rules()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_parent public.categories; c record;
begin
  if new.deleted_at is not null then return new; end if;
  if new.parent_id is not null then
    select * into v_parent from public.categories where id = new.parent_id;
    perform public.apply_category_snapshot(new.user_id, new.type, new.id, old.name, new.name, v_parent.emoji, v_parent.color);
  else
    perform public.apply_category_snapshot(new.user_id, new.type, new.id, old.name, new.name, new.emoji, new.color);
    if old.emoji is distinct from new.emoji or old.color is distinct from new.color then
      for c in select id, name from public.categories where parent_id = new.id loop
        perform public.apply_category_snapshot(new.user_id, new.type, c.id, c.name, c.name, new.emoji, new.color);
      end loop;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_category_sync_rules on public.categories;
create trigger trg_category_sync_rules
  after update of name, emoji, color on public.categories
  for each row execute function public.trg_category_sync_rules();

-- 8) 기존 기록 맞추기: 이름만 있는 기록에 id 채우기, 다른 사람 분류 id 가 들어간 기록 바로잡기(트리거가 처리)
update public.transactions t set category_name = t.category_name
 where (t.category_id is null and coalesce(t.category_name, '') <> '')
    or (t.category_id is not null and exists (
          select 1 from public.categories c where c.id = t.category_id and c.user_id is distinct from t.user_id));
