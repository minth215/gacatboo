-- =====================================================================
-- 0140: 공금 그룹 거래 내역은 총무(공동 총무 포함)만 입력·수정·삭제 + 공금 그룹 공동 총무
--   · pool_can_write(group_id): 그룹 총무이거나 공동 총무(group_members.co_leader)
--   · 거래 내역 RPC(입력·수정·삭제·온누리) 권한을 pool_can_write 로, 테이블 직접 쓰기도 같은 조건(RLS)
--     멤버는 조회만
--   · 알림 템플릿 co_leader_assigned_pool: 공금 그룹 공동 총무 지정(정산 수단 안내 없음)
-- 0139 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.pool_can_write(p_group_id bigint)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.groups g where g.id = p_group_id and g.owner_id = auth.uid())
      or public.my_co_leader_member(p_group_id) is not null;
$$;
grant execute on function public.pool_can_write(bigint) to authenticated;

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
  if not public.pool_can_write(p_group_id) then
    raise exception '거래 내역은 총무만 입력할 수 있습니다.';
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
  if not public.pool_can_write(v_group_id) then raise exception '거래 내역은 총무만 수정할 수 있습니다.'; end if;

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

create or replace function public.set_pooled_expense_onnuri(p_id bigint, p_on boolean)
returns void language plpgsql security definer set search_path = public as $$
declare v_group_id bigint;
begin
  select group_id into v_group_id from public.pooled_fund_expenses where id = p_id;
  if v_group_id is null then raise exception '거래 내역을 찾을 수 없습니다.'; end if;
  if not public.pool_can_write(v_group_id) then raise exception '거래 내역은 총무만 수정할 수 있습니다.'; end if;

  update public.pooled_fund_expenses set onnuri = coalesce(p_on, false) where id = p_id;
  update public.transactions t
  set onnuri = coalesce(p_on, false),
      onnuri_source_id = case when coalesce(p_on, false) then (
        select c.id from public.sources g join public.sources c on c.parent_id = g.id
        where g.user_id = t.user_id and g.parent_id is null and g.group_type = 'onnuri'
        order by g.sort_order, g.id, c.sort_order, c.id limit 1
      ) else null end,
      onnuri_amount = null
  where t.id in (select m.transaction_id from public.pooled_fund_expense_members m where m.expense_id = p_id and m.transaction_id is not null);
end;
$$;

create or replace function public.delete_pooled_fund_expense(p_id bigint) returns void
language plpgsql security definer set search_path = public as $delete_pfe$
declare v_group_id bigint;
begin
  select group_id into v_group_id from public.pooled_fund_expenses where id = p_id;
  if v_group_id is null then return; end if;
  if not public.pool_can_write(v_group_id) then raise exception '거래 내역은 총무만 삭제할 수 있습니다.'; end if;
  delete from public.transactions where id in (
    select transaction_id from public.pooled_fund_expense_members where expense_id = p_id and transaction_id is not null
  );
  delete from public.pooled_fund_expenses where id = p_id; -- 멤버 행은 cascade
end;
$delete_pfe$;
grant execute on function public.delete_pooled_fund_expense(bigint) to authenticated;

-- RLS: 멤버는 조회, 쓰기는 총무·공동 총무
drop policy if exists pfe_all on public.pooled_fund_expenses;
drop policy if exists pfe_select on public.pooled_fund_expenses;
drop policy if exists pfe_write on public.pooled_fund_expenses;
create policy pfe_select on public.pooled_fund_expenses for select to authenticated
  using (public.is_group_member(group_id, auth.uid()));
create policy pfe_write on public.pooled_fund_expenses for all to authenticated
  using (public.pool_can_write(group_id)) with check (public.pool_can_write(group_id));

drop policy if exists pfem_all on public.pooled_fund_expense_members;
drop policy if exists pfem_select on public.pooled_fund_expense_members;
drop policy if exists pfem_write on public.pooled_fund_expense_members;
create policy pfem_select on public.pooled_fund_expense_members for select to authenticated
  using (exists (select 1 from public.pooled_fund_expenses e
    where e.id = pooled_fund_expense_members.expense_id and public.is_group_member(e.group_id, auth.uid())));
create policy pfem_write on public.pooled_fund_expense_members for all to authenticated
  using (exists (select 1 from public.pooled_fund_expenses e
    where e.id = pooled_fund_expense_members.expense_id and public.pool_can_write(e.group_id)))
  with check (exists (select 1 from public.pooled_fund_expenses e
    where e.id = pooled_fund_expense_members.expense_id and public.pool_can_write(e.group_id)));

insert into public.notification_templates (event_key, title_template, body_template, emoji, color) values
  ('co_leader_assigned_pool', '공동 총무 지정', '{group_name} 그룹의 공동 총무로 지정되었어요. 이제 거래 내역을 입력할 수 있어요.', '🤝', '#EEEBFE')
on conflict (event_key) do nothing;
