-- =====================================================================
-- 0125: 내가 받은 그룹 초대(수락/거절 전) 목록 — 그룹 페이지의 초대 카드용
--   (수락 전에는 그룹·멤버 행을 직접 조회할 수 없어 SECURITY DEFINER 로 필요한 정보만)
-- 0124 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
create or replace function public.my_pending_group_invites()
returns table (member_id bigint, group_id bigint, name text, category text, category_emoji text, color text)
language sql stable security definer set search_path = public as $$
  select m.id, g.id, g.name, g.category, g.category_emoji, g.color
    from public.group_members m join public.groups g on g.id = m.group_id
   where m.user_id = auth.uid() and m.status = 'pending'
   order by m.id desc;
$$;
grant execute on function public.my_pending_group_invites() to authenticated;
