-- =====================================================================
-- 0136: 공금 그룹 "거래 내역"(구 사용 내역) — 지출뿐 아니라 수입도 기록
--   · pooled_fund_expenses.type: 'expense'(공금 사용) / 'income'(공금 수익 — 이체 외 수입, 예: 계 모임 이자·수익)
--   · category_name / category_emoji: 거래 내역 분류(수정 화면 복원용)
--   · 멤버별 몫(pooled_fund_expense_members)은 수입·지출 모두 저장(수입은 멤버 잔여 금액에 더해짐)
--   · 개인 가계부 미러 없음(0134와 동일)
-- 0135 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.pooled_fund_expenses add column if not exists type text not null default 'expense';
alter table public.pooled_fund_expenses add column if not exists category_name text not null default '';
alter table public.pooled_fund_expenses add column if not exists category_emoji text not null default '';

drop function if exists public.create_pooled_fund_expense(bigint, date, bigint, text, text, jsonb, jsonb, text);
create or replace function public.create_pooled_fund_expense(
  p_group_id bigint, p_date date, p_amount bigint, p_content text, p_memo text,
  p_items jsonb, p_splits jsonb, p_source_name text default '',
  p_type text default 'expense', p_category_name text default '', p_category_emoji text default ''
) returns bigint
language plpgsql security definer set search_path = public as $cpfe$
declare
  v_uid uuid := auth.uid();
  v_expense_id bigint;
  v_split jsonb;
begin
  if not public.is_group_member(p_group_id, v_uid) then
    raise exception '권한이 없습니다.';
  end if;

  insert into public.pooled_fund_expenses(group_id, date, amount, content, memo, items, created_by, type, category_name, category_emoji)
  values (p_group_id, p_date, p_amount, coalesce(p_content,''), coalesce(p_memo,''), p_items, v_uid,
          case when p_type = 'income' then 'income' else 'expense' end, coalesce(p_category_name,''), coalesce(p_category_emoji,''))
  returning id into v_expense_id;

  for v_split in select * from jsonb_array_elements(coalesce(p_splits, '[]'::jsonb)) loop
    if exists (select 1 from public.group_members where id = (v_split->>'member_id')::bigint and group_id = p_group_id) then
      insert into public.pooled_fund_expense_members(expense_id, member_id, amount, transaction_id)
      values (v_expense_id, (v_split->>'member_id')::bigint, (v_split->>'amount')::bigint, null);
    end if;
  end loop;

  return v_expense_id;
end;
$cpfe$;
grant execute on function public.create_pooled_fund_expense(bigint, date, bigint, text, text, jsonb, jsonb, text, text, text, text) to authenticated;

drop function if exists public.update_pooled_fund_expense(bigint, date, bigint, text, text, jsonb, jsonb, text);
create or replace function public.update_pooled_fund_expense(
  p_id bigint, p_date date, p_amount bigint, p_content text, p_memo text,
  p_items jsonb, p_splits jsonb, p_source_name text default '',
  p_type text default 'expense', p_category_name text default '', p_category_emoji text default ''
) returns void
language plpgsql security definer set search_path = public as $upfe$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint;
  v_split jsonb;
begin
  select group_id into v_group_id from public.pooled_fund_expenses where id = p_id;
  if v_group_id is null then raise exception '거래 내역을 찾을 수 없습니다.'; end if;
  if not public.is_group_member(v_group_id, v_uid) then raise exception '권한이 없습니다.'; end if;

  delete from public.transactions where id in (
    select transaction_id from public.pooled_fund_expense_members where expense_id = p_id and transaction_id is not null
  );
  delete from public.pooled_fund_expense_members where expense_id = p_id;

  update public.pooled_fund_expenses
    set date = p_date, amount = p_amount, content = coalesce(p_content,''), memo = coalesce(p_memo,''), items = p_items,
        type = case when p_type = 'income' then 'income' else 'expense' end,
        category_name = coalesce(p_category_name,''), category_emoji = coalesce(p_category_emoji,'')
    where id = p_id;

  for v_split in select * from jsonb_array_elements(coalesce(p_splits, '[]'::jsonb)) loop
    if exists (select 1 from public.group_members where id = (v_split->>'member_id')::bigint and group_id = v_group_id) then
      insert into public.pooled_fund_expense_members(expense_id, member_id, amount, transaction_id)
      values (p_id, (v_split->>'member_id')::bigint, (v_split->>'amount')::bigint, null);
    end if;
  end loop;
end;
$upfe$;
grant execute on function public.update_pooled_fund_expense(bigint, date, bigint, text, text, jsonb, jsonb, text, text, text, text) to authenticated;
