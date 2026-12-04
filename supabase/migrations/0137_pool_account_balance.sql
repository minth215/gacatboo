-- =====================================================================
-- 0137: 공금 통장 현재 금액에 공금 그룹 기록 반영
--   · 총무의 공금 통장 원천(sources.pool_group_id 가 있고 pool_origin_id 가 없는 원천)의 현재 금액 =
--     기준 금액 + (기준 시점 이후~오늘) 개인 기록 + 그룹 이체 내역(입금 +, 출금 −) + 거래 내역(수입 +, 지출 −)
--   · my_source_balances(0115)에 위 두 가지를 더한 것(나머지는 그대로)
-- 0136 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.my_source_balances()
returns table (source_id bigint, current_balance numeric)
language sql stable security definer set search_path = public as $$
  with today as (select (now() at time zone 'Asia/Seoul')::date as d),
  mine as (
    select s.id, coalesce(s.balance, 0) as base, coalesce(nullif(s.balance_currency, ''), 'KRW') as cur,
           case when s.balance_set_at is null then null else (s.balance_set_at at time zone 'Asia/Seoul')::date end as from_date
    from public.sources s
    where s.user_id = auth.uid()
      and coalesce((select p.group_type from public.sources p where p.id = s.parent_id), s.group_type) not in ('credit', 'check')
  ),
  -- 화폐별 최근 환율(원/1단위): 내 기록 중 그 화폐로 입력한 가장 최근 기록
  rates as (
    select distinct on (t.input_currency) t.input_currency as cur, t.fx_rate as rate
    from public.transactions t
    where t.user_id = auth.uid() and coalesce(t.input_currency, '') <> '' and t.fx_rate is not null and t.fx_rate > 0
    order by t.input_currency, t.date desc, t.id desc
  ),
  eff as (
    select t.source_id as sid, t.date, t.amount, coalesce(t.input_currency, '') as icur, t.input_amount,
           case t.type when 'income' then 1 else -1 end as sign, null::text as tcur, null::numeric as tamt
    from public.transactions t where t.user_id = auth.uid() and t.source_id is not null and t.type in ('income', 'expense', 'transfer')
    union all
    -- 이체 입금 쪽: 입금 원천 화폐로 받은 금액(to_amount)이 있으면 그 값
    select t.to_source_id, t.date, t.amount, coalesce(t.input_currency, ''), t.input_amount, 1,
           coalesce(nullif(t.to_currency, ''), 'KRW'), t.to_amount
    from public.transactions t where t.user_id = auth.uid() and t.to_source_id is not null and t.type = 'transfer'
    union all
    -- 온누리 가맹점 결제: 차감 시점 잔액 기준 차감액(원화)
    select d.source_id, t.date, d.amount, '', null, -1, null, null
    from public.my_onnuri_deductions() d join public.transactions t on t.id = d.tx_id
    union all
    -- 공금 통장(총무의 실제 통장, 0133 pool_group_id): 그룹 이체 내역(입금 +, 출금 −)
    select s.id, p.date, p.amount, coalesce(p.input_currency, ''), p.input_amount,
           case when p.direction = 'out' then -1 else 1 end, null, null
    from public.sources s join public.pooled_fund_transfers p on p.group_id = s.pool_group_id
    where s.user_id = auth.uid() and s.pool_group_id is not null and s.pool_origin_id is null
    union all
    -- 공금 통장: 그룹 거래 내역(수입 +, 지출 −, 0136)
    select s.id, e.date, e.amount, '', null,
           case when e.type = 'income' then 1 else -1 end, null, null
    from public.sources s join public.pooled_fund_expenses e on e.group_id = s.pool_group_id
    where s.user_id = auth.uid() and s.pool_group_id is not null and s.pool_origin_id is null
  )
  select m.id, round(m.base + coalesce(sum(
           e.sign * case
             when e.tamt is not null and e.tcur = m.cur then e.tamt
             when m.cur = 'KRW' then e.amount
             when e.icur = m.cur and e.input_amount is not null then e.input_amount
             else e.amount / nullif((select r.rate from rates r where r.cur = m.cur), 0)
           end
         ) filter (where e.date <= (select d from today) and (m.from_date is null or e.date >= m.from_date)), 0), 2)
  from mine m left join eff e on e.sid = m.id
  group by m.id, m.base, m.cur;
$$;
grant execute on function public.my_source_balances() to authenticated;
