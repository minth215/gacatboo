-- =====================================================================
-- 0131: 그룹 시작일자를 멤버 종료일자보다 뒤로 옮기면 그 멤버의 종료일자도 함께 밀림
--   예) 그룹 2026-12-01~, 멤버 2026-12-02~2026-12-03 → 그룹 시작일자 2026-12-04 → 멤버 2026-12-04~2026-12-04
--   · 멤버 기간 저장 시에도 종료일자가 시작일자보다 빠르면 시작일자로 맞춤.
-- 0130 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
create or replace function public.trg_member_dates_within_group()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  g_start date; g_end date;
begin
  select start_date, end_date into g_start, g_end from public.groups where id = new.group_id;
  if g_start is not null and (new.start_date is null or new.start_date < g_start) then new.start_date := g_start; end if;
  if g_end is not null and (new.end_date is null or new.end_date > g_end) then new.end_date := g_end; end if;
  if g_end is not null and new.start_date is not null and new.start_date > g_end then new.start_date := g_end; end if;
  -- 종료일자는 시작일자보다 빠를 수 없음(시작일자가 밀리면 종료일자도 함께)
  if new.end_date is not null and new.start_date is not null and new.end_date < new.start_date then new.end_date := new.start_date; end if;
  return new;
end;
$$;

create or replace function public.trg_group_dates_clamp_members()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.start_date is distinct from old.start_date and new.start_date is not null then
    update public.group_members
       set start_date = greatest(coalesce(start_date, new.start_date), new.start_date),
           end_date = case when end_date is not null and end_date < new.start_date then new.start_date else end_date end
     where group_id = new.id and (start_date is null or start_date < new.start_date or (end_date is not null and end_date < new.start_date));
  end if;
  if new.end_date is distinct from old.end_date and new.end_date is not null then
    update public.group_members set end_date = new.end_date
     where group_id = new.id and (end_date is null or end_date > new.end_date);
  end if;
  return new;
end;
$$;

-- 이미 종료일자가 시작일자보다 빠른 멤버 정리
update public.group_members set end_date = start_date where end_date is not null and start_date is not null and end_date < start_date;
