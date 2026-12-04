-- =====================================================================
-- 0141: 공금 그룹용 공동 총무 지정 알림 템플릿(co_leader_assigned_pool) 제거
--   · 공동 총무 지정 알림은 정산·공금 그룹 모두 co_leader_assigned 하나로
-- 0140 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
delete from public.user_notification_event_prefs where event_key = 'co_leader_assigned_pool';
delete from public.notification_templates where event_key = 'co_leader_assigned_pool';
