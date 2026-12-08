-- =====================================================================
-- 0143: 같은 원천 그룹 안에 같은 이름의 원천 금지(삭제된 원천 제외)
--   · 원천 추가, 다른 원천 그룹으로 옮기기, 이름 바꾸기, 삭제된 원천 복원 때 확인
--     → '동일 그룹에 동일한 이름의 원천이 존재합니다' (앱은 이 문구를 토스트로 표시)
--   · 원천 그룹(최상위)끼리는 확인하지 않음. 공금 통장 사본(pool_origin_id)은 자동으로 만들어지므로 제외
--   · 이미 겹쳐 있는 예전 원천은 그대로 둠(이름·그룹·삭제 상태를 바꿀 때만 확인)
-- 0142 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.trg_source_unique_name_in_group()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.parent_id is null or new.deleted_at is not null or new.pool_origin_id is not null then return new; end if;
  if tg_op = 'UPDATE' and new.name is not distinct from old.name and new.parent_id is not distinct from old.parent_id
     and (old.deleted_at is null) = (new.deleted_at is null) then
    return new;
  end if;
  if exists (
    select 1 from public.sources x
    where x.user_id = new.user_id and x.parent_id = new.parent_id and x.name = new.name
      and x.deleted_at is null and x.id <> new.id
  ) then
    raise exception '동일 그룹에 동일한 이름의 원천이 존재합니다';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_source_unique_name_in_group on public.sources;
create trigger trg_source_unique_name_in_group
  before insert or update of name, parent_id, deleted_at on public.sources
  for each row execute function public.trg_source_unique_name_in_group();
