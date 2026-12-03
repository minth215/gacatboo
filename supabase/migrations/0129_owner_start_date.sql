-- =====================================================================
-- 0129: 총무/총대(그룹을 만든 사람)의 시작일자 = 그룹 시작일자(없으면 그룹 생성일)
--   · 시작일자가 비어 있는 총무/총대 멤버 행을 채움(앱은 그룹 생성·그룹 시작일자 수정 때 함께 맞춤)
-- 0128 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
update public.group_members m
   set start_date = coalesce(g.start_date, (g.created_at at time zone 'Asia/Seoul')::date)
  from public.groups g
 where m.group_id = g.id and m.role = 'owner' and m.start_date is null;
