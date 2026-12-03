-- =====================================================================
-- 0130: 멤버 기간은 그룹 기간 안으로
--   · 멤버 시작일자는 그룹 시작일자보다 빠를 수 없고, 멤버 종료일자는 그룹 종료일자보다 늦을 수 없다.
--     (멤버 추가·수정 시 벗어나면 그룹 기간에 맞춰 저장 — 앱 화면에서도 미리 안내)
--   · 그룹 시작/종료일자를 바꾸면 그 밖으로 나간 멤버 기간만 맞춤(더 이른 종료일자를 가진 멤버는 그대로).
--     예전 앱은 그룹 종료일자를 바꾸면 모든 멤버 종료일자를 덮어썼는데, 이제는 늦거나 비어 있는 멤버만.
-- 0129 이후 실행. 여러 번 실행해도 안전.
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
  return new;
end;
$$;
drop trigger if exists trg_member_dates_within_group on public.group_members;
create trigger trg_member_dates_within_group before insert or update of start_date, end_date on public.group_members
  for each row execute function public.trg_member_dates_within_group();

create or replace function public.trg_group_dates_clamp_members()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.start_date is distinct from old.start_date and new.start_date is not null then
    update public.group_members set start_date = new.start_date
     where group_id = new.id and (start_date is null or start_date < new.start_date);
  end if;
  if new.end_date is distinct from old.end_date and new.end_date is not null then
    update public.group_members set end_date = new.end_date
     where group_id = new.id and (end_date is null or end_date > new.end_date);
  end if;
  return new;
end;
$$;
drop trigger if exists trg_group_dates_clamp_members on public.groups;
create trigger trg_group_dates_clamp_members after update of start_date, end_date on public.groups
  for each row execute function public.trg_group_dates_clamp_members();

-- 이미 그룹 기간을 벗어난 멤버 기간 정리
update public.group_members m set start_date = g.start_date
  from public.groups g where m.group_id = g.id and g.start_date is not null and (m.start_date is null or m.start_date < g.start_date);
update public.group_members m set end_date = g.end_date
  from public.groups g where m.group_id = g.id and g.end_date is not null and (m.end_date is null or m.end_date > g.end_date);
