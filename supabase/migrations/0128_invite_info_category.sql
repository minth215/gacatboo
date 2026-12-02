-- =====================================================================
-- 0128: 초대 입장 모달 — 그룹 종류(공금 그룹이면 송금 수단 설명 문구가 다름)도 함께 반환
-- 0127 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
drop function if exists public.get_group_invite_info(bigint);
create or replace function public.get_group_invite_info(p_member_id bigint)
returns table (group_name text, nickname text, status text, category text)
language sql stable security definer set search_path = public as $$
  select g.name, m.nickname, m.status, g.category
  from public.group_members m join public.groups g on g.id = m.group_id
  where m.id = p_member_id and m.user_id = auth.uid();
$$;
grant execute on function public.get_group_invite_info(bigint) to authenticated;
