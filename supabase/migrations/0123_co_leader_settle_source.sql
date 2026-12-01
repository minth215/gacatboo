-- =====================================================================
-- 0123: 공동 총무의 정산 수단
--   · group_members.settle_source_id: 공동 총무가 "멤버 정보 수정"에서 정한, 정산(입금)받을 원천.
--     입금 내역에서 공동 총무 몫 수입 기록의 원천으로 쓰고, 없으면 예전처럼 출금 수단.
--   · set_my_settle_source(member_id, source_id): 본인 멤버 행에 본인 원천만 지정 가능.
-- 0122 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================
alter table public.group_members add column if not exists settle_source_id bigint references public.sources(id) on delete set null;

create or replace function public.set_my_settle_source(p_member_id bigint, p_source_id bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.group_members where id = p_member_id and user_id = auth.uid()) then
    raise exception '권한이 없습니다.';
  end if;
  if p_source_id is not null and not exists (select 1 from public.sources where id = p_source_id and user_id = auth.uid()) then
    raise exception '원천을 찾을 수 없습니다.';
  end if;
  update public.group_members set settle_source_id = p_source_id where id = p_member_id;
  -- 이미 만들어진 공동 총무 몫 수입 기록의 원천도 맞춤
  update public.transactions t set source_name = coalesce((select name from public.sources where id = p_source_id), t.source_name)
   where t.origin_type = 'deposit' and t.origin_member_id = p_member_id and p_source_id is not null;
end;
$$;
grant execute on function public.set_my_settle_source(bigint, bigint) to authenticated;

create or replace function public.apply_deposit_payees(p_dep_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  d public.subscription_deposits;
  v_owner uuid;
  v_owner_mid bigint;
  v_nick text;
  v_lcat text; v_lemoji text;
  v_co_total numeric := 0;
  v_owner_amt numeric;
  v_owner_items jsonb;
  v_has_targets boolean := false;
  p record;
  v_uid uuid;
  v_src_name text;
  v_emoji text;
  v_tx bigint;
  v_keep bigint[] := '{}';
  v_portions jsonb := '[]'::jsonb;
begin
  select * into d from public.subscription_deposits where id = p_dep_id;
  if not found then return; end if;
  select owner_id into v_owner from public.groups where id = d.group_id;
  select id into v_owner_mid from public.group_members where group_id = d.group_id and role = 'owner' order by id limit 1;
  select coalesce(nullif(nickname,''), '멤버') into v_nick from public.group_members where id = d.member_id;

  -- 항목별 결제자(정산 대상 결제의 payer_member_id, 없으면 총무)
  -- [{payer, amt, items}] — 결제자별 합계와 그 결제자 몫의 항목
  if jsonb_typeof(d.items) = 'array' and exists (
       select 1 from jsonb_array_elements(d.items) e where coalesce(e->>'targetId', '') <> '') then
    v_has_targets := true;
    select coalesce(jsonb_agg(jsonb_build_object('payer', x.payer, 'amt', x.amt, 'items', x.items)), '[]'::jsonb) into v_portions
      from (select coalesce(t.payer_member_id, v_owner_mid) as payer, sum(coalesce((e->>'amount')::numeric, 0)) as amt, jsonb_agg(e) as items
              from jsonb_array_elements(d.items) e
              left join public.transactions t on t.id = nullif(e->>'targetId', '')::bigint
             group by 1) x;
  elsif d.leader_settlement_target_id is not null then
    v_has_targets := true;
    select coalesce(jsonb_agg(jsonb_build_object('payer', coalesce(t.payer_member_id, v_owner_mid), 'amt', d.amount, 'items', d.items)), '[]'::jsonb) into v_portions
      from public.transactions t where t.id = d.leader_settlement_target_id;
  end if;

  select coalesce(sum((e->>'amt')::numeric), 0) into v_co_total
    from jsonb_array_elements(v_portions) e where (e->>'payer')::bigint is distinct from v_owner_mid;
  v_owner_amt := d.amount - v_co_total;
  select e->'items' into v_owner_items from jsonb_array_elements(v_portions) e where (e->>'payer')::bigint = v_owner_mid;

  if coalesce(d.leader_category_name,'') = '' then
    v_lcat := '정산'; v_lemoji := public.group_owner_settle_emoji(d.group_id);
  else
    v_lcat := d.leader_category_name; v_lemoji := coalesce(d.leader_category_emoji,'');
  end if;

  -- 총무 몫(공동 총무 몫이 있을 때만 금액·항목을 나눔)
  if v_co_total > 0 then
    if v_owner_amt > 0 then
      if d.leader_tx_id is not null then
        update public.transactions set amount = v_owner_amt, items = v_owner_items,
          input_currency = '', input_amount = null, fx_rate = null
         where id = d.leader_tx_id and (amount is distinct from v_owner_amt or items is distinct from v_owner_items);
      else
        insert into public.transactions(user_id, group_id, type, date, amount, category_name, category_emoji, source_name, content, memo, created_by, items, origin_type, origin_id, origin_group_id)
        values (v_owner, null, 'income', d.date, v_owner_amt, coalesce(v_lcat,''), coalesce(v_lemoji,''), d.deposit_source_name,
                coalesce(d.content,'') || ' - ' || v_nick, d.memo, d.created_by, v_owner_items, 'deposit', d.id, d.group_id)
        returning id into v_tx;
        update public.subscription_deposits set leader_tx_id = v_tx where id = d.id;
      end if;
    elsif d.leader_tx_id is not null then
      delete from public.transactions where id = d.leader_tx_id;
      update public.subscription_deposits set leader_tx_id = null where id = d.id;
    end if;
  elsif d.leader_tx_id is null and v_has_targets is false then
    null; -- 정산 대상이 없는 예전 입금: 그대로
  elsif d.leader_tx_id is null then
    -- 공동 총무 몫이 없어졌는데(대상 변경) 총무 수입 기록이 없으면 다시 만듦
    insert into public.transactions(user_id, group_id, type, date, amount, category_name, category_emoji, source_name, content, memo, created_by, settlement_target_id, items, origin_type, origin_id, origin_group_id)
    values (v_owner, null, 'income', d.date, d.amount, coalesce(v_lcat,''), coalesce(v_lemoji,''), d.deposit_source_name,
            coalesce(d.content,'') || ' - ' || v_nick, d.memo, d.created_by, d.leader_settlement_target_id, d.items, 'deposit', d.id, d.group_id)
    returning id into v_tx;
    update public.subscription_deposits set leader_tx_id = v_tx where id = d.id;
  end if;

  -- 공동 총무(회원) 몫: 각자 가계부의 수입 기록
  for p in select (e->>'payer')::bigint as payer, (e->>'amt')::numeric as amt, e->'items' as items
             from jsonb_array_elements(v_portions) e
            where (e->>'payer')::bigint is distinct from v_owner_mid and (e->>'amt')::numeric > 0 loop
    -- 공동 총무가 지정한 정산 수단(없으면 출금 수단)
    select gm.user_id, s.name into v_uid, v_src_name
      from public.group_members gm left join public.sources s on s.id = coalesce(gm.settle_source_id, gm.withdraw_source_id) and s.user_id = gm.user_id
     where gm.id = p.payer;
    if v_uid is null then continue; end if; -- 외부 멤버: 가계부 없음
    select c.emoji into v_emoji from public.categories c
     where c.user_id = v_uid and c.type = 'income' and c.name = '정산' order by c.id limit 1;
    select id into v_tx from public.transactions
     where origin_type = 'deposit' and origin_id = d.id and origin_member_id = p.payer limit 1;
    if v_tx is null then
      insert into public.transactions(user_id, group_id, type, date, amount, category_name, category_emoji, source_name, content, memo, created_by, items, origin_type, origin_id, origin_group_id, origin_member_id)
      values (v_uid, null, 'income', d.date, p.amt, '정산', coalesce(v_emoji, ''), coalesce(v_src_name, ''),
              coalesce(d.content,'') || ' - ' || v_nick, d.memo, d.created_by, p.items, 'deposit', d.id, d.group_id, p.payer)
      returning id into v_tx;
    else
      update public.transactions set date = d.date, amount = p.amt, items = p.items,
        content = coalesce(d.content,'') || ' - ' || v_nick, memo = d.memo
       where id = v_tx;
    end if;
    v_keep := v_keep || v_tx;
    v_tx := null;
  end loop;
  delete from public.transactions
   where origin_type = 'deposit' and origin_id = d.id and origin_member_id is not null and not (id = any(v_keep));
end;
$$;
