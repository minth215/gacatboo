-- =====================================================================
-- 0152: 분류 이름·이모지·색 변경을 분류가 쓰이는 모든 곳에 일괄 반영
--   · 분류 id 로 연결된 곳: 가계부 기록(개인·그룹), 반복 항목, 즐겨찾기, 장바구니
--   · 이름으로만 저장된 곳(그룹 기능이 다른 사람 분류를 이름으로 기록): 분류 id 없는 가계부 기록(그룹 미러),
--     그룹 결제·입금 내역(총무 결제/수입 분류, 멤버 지출 분류), 공금 거래 내역(입력한 총무), 공금 이체(본인),
--     그룹 입금 반복(총무 수입·멤버 지출 분류)
--   · 소분류는 대분류의 이모지·색. 대분류의 이모지·색을 바꾸면 그 소분류를 쓰는 곳도 함께
--   · 0150/0151 의 분류 변경 트리거(trg_category_sync_rules)를 이것으로 바꿈
-- 0151 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

-- 한 분류(p_id)의 스냅샷을 모든 곳에 적용. p_old_name: 이름으로 저장된 곳을 찾을 예전 이름
create or replace function public.apply_category_snapshot(
  p_uid uuid, p_type text, p_id bigint, p_old_name text, p_name text, p_emoji text, p_color text
) returns void language plpgsql security definer set search_path = public as $$
declare v_emoji text := coalesce(p_emoji, ''); v_color text := coalesce(p_color, '');
begin
  -- 분류 id 로 연결된 곳(색이 비어 있으면 기존 색 유지 — 앱이 이름 기준 기본색을 넣어 둠)
  update public.transactions set category_name = p_name, category_emoji = v_emoji, category_color = coalesce(nullif(v_color, ''), category_color)
   where category_id = p_id;
  update public.recurring_rules set category_name = p_name, category_emoji = v_emoji, category_color = coalesce(nullif(v_color, ''), category_color)
   where category_id = p_id;
  update public.favorite_transactions set category_name = p_name, category_emoji = v_emoji, category_color = coalesce(nullif(v_color, ''), category_color)
   where category_id = p_id;
  update public.cart_items set category_name = p_name, category_emoji = v_emoji
   where category_id = p_id;

  if coalesce(p_old_name, '') = '' then return; end if;

  -- 이름으로만 저장된 곳(그 사람의 기록·그룹 내역)
  update public.transactions set category_name = p_name, category_emoji = v_emoji, category_color = coalesce(nullif(v_color, ''), category_color)
   where user_id = p_uid and category_id is null and type = p_type and category_name = p_old_name;
  update public.cart_items set category_name = p_name, category_emoji = v_emoji
   where user_id = p_uid and category_id is null and category_name = p_old_name and p_type = 'expense';

  if p_type = 'expense' then
    -- 그룹 결제 내역(총무/총대의 지출 분류)
    update public.subscription_payments sp set category_name = p_name, category_emoji = v_emoji
      from public.groups g
     where g.id = sp.group_id and g.owner_id = p_uid and sp.category_name = p_old_name;
    -- 그룹 입금 내역·입금 반복의 멤버 지출 분류
    update public.subscription_deposits d set category_name = p_name, category_emoji = v_emoji
      from public.group_members m
     where m.id = d.member_id and m.user_id = p_uid and d.category_name = p_old_name;
    update public.recurring_rules r set category_name = p_name, category_emoji = v_emoji
      from public.group_members m
     where m.id = r.member_id and m.user_id = p_uid and r.target = 'subscription_deposit' and r.category_name = p_old_name;
  end if;
  if p_type = 'income' then
    -- 그룹 입금 내역·입금 반복의 총무 수입 분류
    update public.subscription_deposits d set leader_category_name = p_name, leader_category_emoji = v_emoji
      from public.groups g
     where g.id = d.group_id and g.owner_id = p_uid and d.leader_category_name = p_old_name;
    update public.recurring_rules set leader_category_name = p_name, leader_category_emoji = v_emoji
     where user_id = p_uid and target = 'subscription_deposit' and leader_category_name = p_old_name;
  end if;
  if p_type in ('income', 'expense') then
    -- 공금 거래 내역(입력한 사람의 분류), 공금 이체(멤버 본인: 입금=지출, 출금=수입)
    update public.pooled_fund_expenses set category_name = p_name, category_emoji = v_emoji
     where created_by = p_uid and type = p_type and category_name = p_old_name;
    update public.pooled_fund_transfers t set category_name = p_name, category_emoji = v_emoji
      from public.group_members m
     where m.id = t.member_id and m.user_id = p_uid and t.category_name = p_old_name
       and (case when t.direction = 'out' then 'income' else 'expense' end) = p_type;
  end if;
end;
$$;

create or replace function public.trg_category_sync_rules()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_parent public.categories; c record;
begin
  if new.parent_id is not null then
    -- 소분류: 이름만 자기 것, 이모지·색은 대분류
    select * into v_parent from public.categories where id = new.parent_id;
    perform public.apply_category_snapshot(new.user_id, new.type, new.id, old.name, new.name, v_parent.emoji, v_parent.color);
  else
    perform public.apply_category_snapshot(new.user_id, new.type, new.id, old.name, new.name, new.emoji, new.color);
    -- 대분류의 이모지·색이 바뀌면 소분류를 쓰는 곳도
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

-- 지금까지 반영되지 않은 곳 한 번 맞추기(지금 분류의 이름·이모지 기준)
do $$ declare c record; p record; begin
  for c in select * from public.categories loop
    if c.parent_id is null then
      perform public.apply_category_snapshot(c.user_id, c.type, c.id, c.name, c.name, c.emoji, c.color);
    else
      select emoji, color into p from public.categories where id = c.parent_id;
      perform public.apply_category_snapshot(c.user_id, c.type, c.id, c.name, c.name, p.emoji, p.color);
    end if;
  end loop;
end $$;
