-- =====================================================================
-- 0148: 분류 기본값의 고정 항목 해제·이름 변경·삭제를 기존 회원에게도 반영
--   · 고정 → 해제(또는 고정 상태로 이름 변경, 삭제): 같은 유형·이름의 회원 대분류도 고정 해제
--     (수입 "정산"은 정산 기능이 이름으로 찾는 분류라 항상 고정 — 해제하지 않음)
--   · 지금까지 해제가 반영되지 않아 남아 있던 고정 표시도 정리
-- 0147 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.unlock_default_category(p_type text, p_name text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_type = 'income' and p_name = '정산' then return; end if;
  -- 같은 유형·이름의 다른 기본값이 아직 고정이면 그대로
  if exists (select 1 from public.default_categories where type = p_type and name = p_name and locked and parent_id is null) then return; end if;
  update public.categories set locked = false
   where type = p_type and name = p_name and locked and parent_id is null;
end;
$$;
revoke execute on function public.unlock_default_category(text, text) from public, anon, authenticated;

create or replace function public.trg_default_category_locked()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.parent_id is null and old.locked then perform public.unlock_default_category(old.type, old.name); end if;
    return old;
  end if;
  -- 고정 해제, 또는 고정인 채 이름·유형 변경: 예전 이름의 회원 분류는 고정 해제
  if tg_op = 'UPDATE' and old.parent_id is null and old.locked
     and (not new.locked or old.name is distinct from new.name or old.type is distinct from new.type) then
    perform public.unlock_default_category(old.type, old.name);
  end if;
  if new.parent_id is null and new.locked
     and (tg_op = 'INSERT' or not old.locked or old.name is distinct from new.name or old.type is distinct from new.type) then
    perform public.sync_locked_default_category(new.type, new.name, new.emoji, new.color);
  end if;
  return new;
end;
$$;

drop trigger if exists default_category_locked_sync on public.default_categories;
create trigger default_category_locked_sync
  after insert or update or delete on public.default_categories
  for each row execute function public.trg_default_category_locked();

-- 이미 해제됐는데 회원 쪽에 남은 고정 표시 정리
update public.categories c set locked = false
 where c.locked and c.parent_id is null
   and not (c.type = 'income' and c.name = '정산')
   and not exists (select 1 from public.default_categories d where d.locked and d.parent_id is null and d.type = c.type and d.name = c.name);
