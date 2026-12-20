-- =====================================================================
-- 0155: 선입금 회차를 반복 설정의 회차(정기 입금일)에 맞춰 세기
--   · 0154 는 입금일을 기준으로 회분만큼 날짜를 더해서, 정기 입금일과 다른 날 입금하면 어긋났음
--     (예: 매달 21일, 9/17 2회분 + 10/22 2회분 → 1/17 기준으로 계산돼 다음 입금일 1/21)
--   · 이제 반복 설정의 회차(시작일부터 주기마다)에 입금을 차례로 채움
--       입금 한 건은 "그 입금일에 가장 가까운 회차"(반 주기 안, 시작일 이전 입금은 첫 회차)부터 채우되,
--       이미 채운 회차가 그보다 뒤면 거기에 이어서 채움
--     위 예: 9/17 → 10/21·11/21, 10/22 → 12/21·1/21 → 다음 입금일 2/21
--   · 정기 입금일보다 며칠 먼저 낸 입금도 그 회차를 채운 것으로 봄(그 회차는 자동 입력하지 않음)
--   · 반복 시작일보다 한 주기 반 넘게 이전의 입금은 세지 않음(예전 반복의 내역)
-- 0154 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

-- 규칙 시작일부터 k 번째 회차(명목 날짜 — 영업일 보정 전, 달 말일은 그 달 마지막 날)
create or replace function public.recurring_nth(r public.recurring_rules, p_k int)
returns date language sql immutable as $$
  select public.recurring_step(r, r.start_date, p_k);
$$;

-- 입금일에 가장 가까운 회차 번호(반 주기 안의 회차, 시작일 이전이면 0)
create or replace function public.recurring_index_near(r public.recurring_rules, p_date date)
returns int language plpgsql immutable as $$
declare
  v_half int := case r.freq_unit
    when 'day'  then greatest(r.freq_interval / 2, 0)
    when 'week' then r.freq_interval * 7 / 2
    when 'year' then r.freq_interval * 182
    else             r.freq_interval * 15 end;
  k int := 0;
begin
  while k < 10000 and public.recurring_nth(r, k) < p_date - v_half loop
    k := k + 1;
  end loop;
  return k;
end;
$$;

-- 셀 입금의 시작: 반복 시작일 한 주기 반 전(그보다 이전 입금은 예전 반복의 내역)
create or replace function public.recurring_since(r public.recurring_rules)
returns date language sql immutable as $$
  select public.recurring_step(r, r.start_date, -1) - (r.start_date - public.recurring_step(r, r.start_date, -1)) / 2;
$$;

-- 입금으로 채운 회차의 다음 회차 날짜(p_before 전 내역만, null 이면 전체). 입금이 없으면 null
create or replace function public.subscription_prepaid_until(r public.recurring_rules, p_before date)
returns date language plpgsql stable security definer set search_path = public as $$
declare d record; v_ptr int; v_start int;
begin
  for d in
    select x.date, greatest(coalesce(x.periods, 1), 1) as periods, x.id from public.subscription_deposits x
     where r.target = 'subscription_deposit' and x.group_id = r.group_id and x.member_id = r.member_id
       and (p_before is null or x.date < p_before) and x.date >= public.recurring_since(r)
    union all
    select x.date, greatest(coalesce(x.periods, 1), 1), x.id from public.subscription_payments x
     where r.target = 'subscription_payment' and x.group_id = r.group_id
       and (p_before is null or x.date < p_before) and x.date >= public.recurring_since(r)
    order by 1, 3
  loop
    v_start := public.recurring_index_near(r, d.date);
    if v_ptr is not null and v_ptr > v_start then v_start := v_ptr; end if;
    v_ptr := v_start + d.periods;
  end loop;
  if v_ptr is null then return null; end if;
  return public.recurring_nth(r, v_ptr);
end;
$$;
