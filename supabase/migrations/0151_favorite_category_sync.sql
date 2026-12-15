-- =====================================================================
-- 0151: 분류 이름·이모지·색 변경을 즐겨찾기에도 반영
--   · 0150 의 분류 변경 트리거(trg_category_sync_rules)에 즐겨찾기(favorite_transactions) 갱신 추가
--     (소분류는 대분류의 이모지·색)
--   · 분류·원천 id 가 비어 있는 즐겨찾기는 이름으로 찾아 채움(저장할 때 + 기존 즐겨찾기 한 번)
--   · 원천 이름 변경은 이미 즐겨찾기에 반영되고 있었음(앱에서)
-- 0150 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.trg_category_sync_rules()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_parent public.categories;
begin
  if new.parent_id is not null then
    select * into v_parent from public.categories where id = new.parent_id;
    update public.recurring_rules set category_name = new.name,
      category_emoji = coalesce(v_parent.emoji, ''), category_color = coalesce(nullif(v_parent.color, ''), category_color)
     where category_id = new.id;
    update public.favorite_transactions set category_name = new.name,
      category_emoji = coalesce(v_parent.emoji, ''), category_color = coalesce(nullif(v_parent.color, ''), category_color)
     where category_id = new.id;
  else
    update public.recurring_rules set category_name = new.name, category_emoji = coalesce(new.emoji, ''), category_color = coalesce(new.color, '')
     where category_id = new.id;
    update public.recurring_rules set category_emoji = coalesce(new.emoji, ''), category_color = coalesce(nullif(new.color, ''), category_color)
     where category_id in (select id from public.categories where parent_id = new.id);
    -- 즐겨찾기도 같은 방식(0151)
    update public.favorite_transactions set category_name = new.name, category_emoji = coalesce(new.emoji, ''), category_color = coalesce(new.color, '')
     where category_id = new.id;
    update public.favorite_transactions set category_emoji = coalesce(new.emoji, ''), category_color = coalesce(nullif(new.color, ''), category_color)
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

create or replace function public.trg_favorite_fill_ids()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.category_id is null and coalesce(new.category_name, '') <> '' and new.type in ('income', 'expense', 'transfer') then
    new.category_id := public.rule_category_id_for(new.user_id, new.type, new.category_name);
  end if;
  if new.source_id is null and coalesce(new.source_name, '') <> '' then
    new.source_id := public.member_source_by_name(new.user_id, new.source_name);
  end if;
  if new.to_source_id is null and coalesce(new.to_source_name, '') <> '' then
    new.to_source_id := public.member_source_by_name(new.user_id, new.to_source_name);
  end if;
  return new;
end;
$$;
drop trigger if exists trg_favorite_fill_ids on public.favorite_transactions;
create trigger trg_favorite_fill_ids
  before insert or update of category_id, category_name, source_id, source_name, to_source_id, to_source_name on public.favorite_transactions
  for each row execute function public.trg_favorite_fill_ids();

update public.favorite_transactions set category_name = category_name
 where (category_id is null and category_name <> '') or (source_id is null and source_name <> '') or (to_source_id is null and to_source_name <> '');
