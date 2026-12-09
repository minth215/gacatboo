-- =====================================================================
-- 0146: 이체 분류
--   · categories / default_categories 의 type 에 'transfer' 허용(수입·지출·이체 분류)
--   · 기본 이체 분류는 관리자 > 분류 기본값 관리의 "이체" 탭에서 추가(새 회원에게 함께 만들어짐)
-- 0145 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.categories drop constraint if exists categories_type_check;
alter table public.categories add constraint categories_type_check check (type in ('income', 'expense', 'transfer'));

alter table public.default_categories drop constraint if exists default_categories_type_check;
alter table public.default_categories add constraint default_categories_type_check check (type in ('income', 'expense', 'transfer'));
