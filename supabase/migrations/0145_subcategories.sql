-- =====================================================================
-- 0145: 소분류
--   · categories.parent_id / default_categories.parent_id: 소분류면 대분류 id(같은 사용자·같은 수입/지출)
--     대분류를 지우면 소분류도 함께 지워짐. 소분류의 이모지·색은 쓰지 않음(대분류 것을 따름)
--   · 새 회원 기본 분류(seed_user_defaults): 분류 기본값의 소분류도 함께 만듦
--   · 고정 분류 반영(sync_locked_default_category)은 대분류만 대상
-- 0144 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.categories add column if not exists parent_id bigint references public.categories(id) on delete cascade;
alter table public.default_categories add column if not exists parent_id bigint references public.default_categories(id) on delete cascade;
create index if not exists idx_categories_parent on public.categories(parent_id) where parent_id is not null;

create or replace function public.seed_user_defaults(uid uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  gc_n text[] := array['정산','구독','공금'];
  i int;
  top record;
  child record;
  new_top bigint;
begin
  -- 분류: 대분류 → 그 아래 소분류(0145)
  for top in select * from public.default_categories where parent_id is null order by type, sort_order, id loop
    insert into public.categories(user_id, type, name, emoji, color, sort_order, locked)
    values (uid, top.type, top.name, top.emoji, top.color, top.sort_order, top.locked)
    returning id into new_top;
    insert into public.categories(user_id, type, name, emoji, color, sort_order, locked, parent_id)
    select uid, c.type, c.name, '', '', c.sort_order, false, new_top
      from public.default_categories c where c.parent_id = top.id order by c.sort_order, c.id;
  end loop;

  for top in select * from public.default_sources where parent_id is null order by sort_order, id loop
    insert into public.sources(user_id, parent_id, name, group_type, is_primary_payment, is_primary_deposit, is_primary_settle, sort_order)
    values (uid, null, top.name, top.group_type, top.is_primary_payment, top.is_primary_deposit, top.is_primary_settle, top.sort_order)
    returning id into new_top;
    for child in select * from public.default_sources where parent_id = top.id order by sort_order, id loop
      insert into public.sources(user_id, parent_id, name, is_primary_payment, is_primary_deposit, is_primary_settle, sort_order)
      values (uid, new_top, child.name, child.is_primary_payment, child.is_primary_deposit, child.is_primary_settle, child.sort_order);
    end loop;
  end loop;

  for i in 1 .. array_length(gc_n,1) loop
    insert into public.group_categories(user_id, name, emoji, sort_order) values (uid, gc_n[i], '', i-1);
  end loop;
end;
$$;

create or replace function public.sync_locked_default_category(p_type text, p_name text, p_emoji text, p_color text)
returns void language plpgsql security definer set search_path = public as $$
begin
  -- 이미 있는 회원: 고정으로 표시(대분류만)
  update public.categories set locked = true
  where type = p_type and name = p_name and not locked and parent_id is null;
  -- 없는 회원: 새로 만들기(그 종류 대분류의 맨 뒤)
  insert into public.categories(user_id, type, name, emoji, color, sort_order, locked)
  select p.id, p_type, p_name, coalesce(p_emoji, ''), coalesce(p_color, ''),
         coalesce((select max(c.sort_order) + 1 from public.categories c where c.user_id = p.id and c.type = p_type and c.parent_id is null), 0),
         true
  from public.profiles p
  where not exists (select 1 from public.categories c where c.user_id = p.id and c.type = p_type and c.name = p_name and c.parent_id is null);
end;
$$;
revoke execute on function public.sync_locked_default_category(text, text, text, text) from public, anon, authenticated;

-- 고정 기본값 트리거: 소분류는 고정 대상 아님
create or replace function public.trg_default_category_locked()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.parent_id is null and new.locked
     and (tg_op = 'INSERT' or not old.locked or old.name is distinct from new.name or old.type is distinct from new.type) then
    perform public.sync_locked_default_category(new.type, new.name, new.emoji, new.color);
  end if;
  return new;
end;
$$;
