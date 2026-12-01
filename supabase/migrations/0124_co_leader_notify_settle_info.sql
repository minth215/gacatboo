-- =====================================================================
-- 0124: 공동 총무 지정 알림 + 결제 대신 입력용 정산 수단 정보
--   · 알림 템플릿 co_leader_assigned(공동 총무 지정)
--   · group_co_leader_settle_info(group_id): 공동 총무별 정산 수단(settle_source_id)과 그 원천이
--     디지털 온누리 연결 카드인지, 그 사람의 디지털 온누리 원천 — 총무가 공동 총무 결제를 대신 입력할 때
--     원천을 그 정산 수단으로 채우고(총무 화면엔 안 보임) 온누리 가맹점 칸 표시 여부를 정하는 데 씀.
-- 0123 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
insert into public.notification_templates (event_key, title_template, body_template, emoji, color) values
  ('co_leader_assigned', '공동 총무 지정', '{group_name} 그룹의 공동 총무로 지정되었어요. 정산 수단을 설정해 주세요.', '🤝', '#EEEBFE')
on conflict (event_key) do nothing;

create or replace function public.group_co_leader_settle_info(p_group_id bigint)
returns table (member_id bigint, settle_source_id bigint, settle_onnuri boolean, onnuri_source_id bigint)
language sql stable security definer set search_path = public as $$
  select gm.id, gm.settle_source_id,
         coalesce(s.onnuri_linked, false)
           and coalesce((select p.group_type from public.sources p where p.id = s.parent_id), '') in ('credit', 'check'),
         (select c.id from public.sources t join public.sources c on c.parent_id = t.id
           where t.user_id = gm.user_id and t.parent_id is null and t.group_type = 'onnuri'
           order by t.sort_order, t.id, c.sort_order, c.id limit 1)
    from public.group_members gm
    left join public.sources s on s.id = gm.settle_source_id and s.user_id = gm.user_id
   where gm.group_id = p_group_id and gm.co_leader and gm.role <> 'owner'
     and public.is_group_member(p_group_id, auth.uid());
$$;
grant execute on function public.group_co_leader_settle_info(bigint) to authenticated;
