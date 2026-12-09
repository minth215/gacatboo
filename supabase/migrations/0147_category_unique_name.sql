-- =====================================================================
-- 0147: 분류 이름 중복 금지
--   · 대분류: 같은 사용자·같은 유형(수입/지출/이체) 안에서 같은 이름 금지 → '동일한 이름의 분류가 존재합니다'
--   · 소분류: 같은 대분류 아래 같은 이름 금지(다른 대분류 아래는 가능) → '동일한 이름의 소분류가 존재합니다'
--   · 분류 기본값(default_categories)도 같은 규칙
--   · 이미 겹쳐 있는 예전 분류는 그대로 둠(추가하거나 이름·위치·유형을 바꿀 때만 확인)
-- 0146 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.trg_category_unique_name()
returns trigger language plpgsql set search_path = public as $$
declare v_dup boolean;
begin
  if tg_op = 'UPDATE' and new.name is not distinct from old.name and new.parent_id is not distinct from old.parent_id
     and new.type is not distinct from old.type then
    return new;
  end if;
  if tg_table_name = 'categories' then
    select exists (
      select 1 from public.categories x
      where x.user_id = new.user_id and x.type = new.type and x.name = new.name and x.id <> new.id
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
  before insert or update of name, parent_id, type on public.categories
  for each row execute function public.trg_category_unique_name();

drop trigger if exists trg_default_category_unique_name on public.default_categories;
create trigger trg_default_category_unique_name
  before insert or update of name, parent_id, type on public.default_categories
  for each row execute function public.trg_category_unique_name();
