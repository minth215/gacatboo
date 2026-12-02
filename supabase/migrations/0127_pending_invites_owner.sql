-- =====================================================================
-- 0127: 그룹 초대 수락/거절 모달 — 총무/총대가 내 친구인지 확인하려고 총무/총대 계정 id 도 반환
-- 0126 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
drop function if exists public.my_pending_group_invites();
create or replace function public.my_pending_group_invites()
returns table (member_id bigint, group_id bigint, name text, category text, category_emoji text, color text, description text, owner_nickname text, owner_id uuid)
language sql stable security definer set search_path = public as $$
  select m.id, g.id, g.name, g.category, g.category_emoji, g.color, coalesce(g.description, ''),
         coalesce((select nullif(o.nickname, '') from public.group_members o where o.group_id = g.id and o.role = 'owner' order by o.id limit 1),
                  (select p.display_name from public.profiles p where p.id = g.owner_id), ''),
         g.owner_id
    from public.group_members m join public.groups g on g.id = m.group_id
   where m.user_id = auth.uid() and m.status = 'pending'
   order by m.id desc;
$$;
grant execute on function public.my_pending_group_invites() to authenticated;
