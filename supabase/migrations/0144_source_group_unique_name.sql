-- =====================================================================
-- 0144: 원천 그룹도 같은 이름 금지(삭제된 원천 그룹 제외)
--   · 원천 그룹 추가·이름 변경·삭제된 원천 그룹 복원 때 확인
--     → '동일한 이름의 원천 그룹이 존재합니다' (앱은 이 문구를 토스트로 표시)
--   · 원천은 0143 그대로(같은 원천 그룹 안에서만 확인)
--   · 이미 겹쳐 있는 예전 원천 그룹은 그대로 둠(이름·삭제 상태를 바꿀 때만 확인)
-- 0143 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.trg_source_unique_name_in_group()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.deleted_at is not null or new.pool_origin_id is not null then return new; end if;
  if tg_op = 'UPDATE' and new.name is not distinct from old.name and new.parent_id is not distinct from old.parent_id
     and (old.deleted_at is null) = (new.deleted_at is null) then
    return new;
  end if;
  if new.parent_id is null then
    -- 원천 그룹: 내 다른 원천 그룹과 같은 이름 금지
    if exists (
      select 1 from public.sources x
      where x.user_id = new.user_id and x.parent_id is null and x.name = new.name
        and x.deleted_at is null and x.id <> new.id
    ) then
      raise exception '동일한 이름의 원천 그룹이 존재합니다';
    end if;
  elsif exists (
    select 1 from public.sources x
    where x.user_id = new.user_id and x.parent_id = new.parent_id and x.name = new.name
      and x.deleted_at is null and x.id <> new.id
  ) then
    raise exception '동일 그룹에 동일한 이름의 원천이 존재합니다';
  end if;
  return new;
end;
$$;
