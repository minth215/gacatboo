-- =====================================================================
-- 0132: subscriptions 테이블 정리 → group_members.deposit_source_id
--   · subscriptions 에는 그룹 정산 수단(공금 그룹은 공금 통장) 하나만 남아 있었다. 이를 멤버 행으로 옮김:
--       - group_members.deposit_source_id(0123 의 settle_source_id 를 이 이름으로 바꿈)
--       - 총무/총대·공동 총무: 각자 정산(입금)받는 원천
--       - 공금 그룹: 모든 멤버가 본인 원천 중 공금 통장(총무는 실제 통장, 멤버는 수락 때 만든 사본)
--   · 공금 통장 이름은 총무의 deposit_source_id 원천 이름에서 읽음(group_pool_name) — 그룹에 이름을 따로 두지 않음.
--     (입금 내역·반복 규칙의 deposit_source_name 은 기록 당시 이름 스냅샷이라 그대로 둠)
--   · subscriptions 를 읽던 DB 함수(공금 이체 입력/수정, 초대 수락)를 바꾸고 테이블을 지움.
-- 0131 이후 실행. 여러 번 실행해도 안전(subscriptions 가 이미 없으면 옮기기 단계는 건너뜀).
-- =====================================================================
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'group_members' and column_name = 'settle_source_id')
     and not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'group_members' and column_name = 'deposit_source_id') then
    alter table public.group_members rename column settle_source_id to deposit_source_id;
  end if;
end $$;
alter table public.group_members add column if not exists deposit_source_id bigint references public.sources(id) on delete set null;

-- 총무/총대의 정산 수단(공금 통장) 옮기기
do $$
begin
  if to_regclass('public.subscriptions') is not null then
    update public.group_members m set deposit_source_id = s.deposit_source_id
      from public.subscriptions s
     where m.group_id = s.group_id and m.role = 'owner' and m.deposit_source_id is null and s.deposit_source_id is not null;
    -- 원천 id 가 없고 이름만 있는 예전 그룹: 총무 원천에서 같은 이름의 세부 원천
    update public.group_members m set deposit_source_id = (
        select c.id from public.sources c where c.user_id = m.user_id and c.name = s.deposit_source_name order by (c.parent_id is null), c.id limit 1)
      from public.subscriptions s
     where m.group_id = s.group_id and m.role = 'owner' and m.deposit_source_id is null and coalesce(s.deposit_source_name, '') <> '';
  end if;
end $$;

-- 공금 통장 이름 = 총무의 정산 수단(공금 통장) 원천 이름
create or replace function public.group_pool_name(p_group_id bigint)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select s.name from public.group_members m join public.sources s on s.id = m.deposit_source_id
                    where m.group_id = p_group_id and m.role = 'owner' order by m.id limit 1), '');
$$;
grant execute on function public.group_pool_name(bigint) to authenticated;

-- 공금 그룹 멤버: 본인 원천 중 공금 통장 사본(세부 원천 우선)
update public.group_members m set deposit_source_id = (
    select c.id from public.sources c
     where c.user_id = m.user_id and c.name = public.group_pool_name(m.group_id)
     order by (c.parent_id is null), c.id limit 1)
  from public.groups g
 where g.id = m.group_id and g.category = '공금' and m.role <> 'owner' and m.user_id is not null and m.deposit_source_id is null;

create or replace function public.create_pooled_fund_transfer(
  p_group_id bigint, p_member_id bigint, p_date date, p_amount bigint,
  p_from_source_name text, p_content text, p_memo text
) returns bigint
language plpgsql security definer set search_path = public as $create_pft$
declare
  v_uid uuid := auth.uid();
  v_owner uuid; v_member_uid uuid;
  v_pool_name text; v_from_id bigint; v_to_id bigint;
  v_tx bigint; v_transfer_id bigint;
begin
  select owner_id into v_owner from public.groups where id = p_group_id;
  if v_owner is null then raise exception '그룹을 찾을 수 없습니다.'; end if;
  select user_id into v_member_uid from public.group_members where id = p_member_id and group_id = p_group_id;
  if not found then raise exception '멤버를 찾을 수 없습니다.'; end if;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '이체 내역을 입력할 권한이 없습니다.';
  end if;

  v_pool_name := public.group_pool_name(p_group_id);

  v_tx := null;
  if v_member_uid is not null then
    select id into v_from_id from public.sources where user_id = v_member_uid and parent_id is null and name = p_from_source_name limit 1;
    select id into v_to_id from public.sources where user_id = v_member_uid and parent_id is null and name = v_pool_name limit 1;
    insert into public.transactions(
      user_id, group_id, type, date, amount, source_id, source_name, to_source_id, to_source_name,
      category_name, content, memo, created_by, origin_type, origin_group_id
    ) values (
      v_member_uid, null, 'transfer', p_date, p_amount, v_from_id, coalesce(p_from_source_name,''), v_to_id, v_pool_name,
      '이체', coalesce(p_content,''), coalesce(p_memo,''), v_uid, 'pooled_fund_transfer', p_group_id
    ) returning id into v_tx;
  end if;

  insert into public.pooled_fund_transfers(group_id, member_id, date, amount, from_source_name, content, memo, member_tx_id, created_by)
  values (p_group_id, p_member_id, p_date, p_amount, coalesce(p_from_source_name,''), coalesce(p_content,''), coalesce(p_memo,''), v_tx, v_uid)
  returning id into v_transfer_id;

  return v_transfer_id;
end;
$create_pft$;

create or replace function public.update_pooled_fund_transfer(
  p_id bigint, p_date date, p_amount bigint, p_from_source_name text, p_content text, p_memo text
) returns void
language plpgsql security definer set search_path = public as $update_pft$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint; v_member_id bigint; v_member_uid uuid; v_owner uuid;
  v_tx bigint; v_pool_name text; v_from_id bigint; v_to_id bigint;
begin
  select group_id, member_id, member_tx_id into v_group_id, v_member_id, v_tx from public.pooled_fund_transfers where id = p_id;
  if v_group_id is null then raise exception '이체 내역을 찾을 수 없습니다.'; end if;
  select owner_id into v_owner from public.groups where id = v_group_id;
  select user_id into v_member_uid from public.group_members where id = v_member_id;
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid) then
    raise exception '권한이 없습니다.';
  end if;

  if v_tx is not null then
    v_pool_name := public.group_pool_name(v_group_id);
    select id into v_from_id from public.sources where user_id = v_member_uid and parent_id is null and name = p_from_source_name limit 1;
    select id into v_to_id from public.sources where user_id = v_member_uid and parent_id is null and name = v_pool_name limit 1;
    update public.transactions set
      date = p_date, amount = p_amount, source_id = v_from_id, source_name = coalesce(p_from_source_name,''),
      to_source_id = v_to_id, to_source_name = v_pool_name, content = coalesce(p_content,''), memo = coalesce(p_memo,'')
      where id = v_tx;
  end if;

  update public.pooled_fund_transfers set
    date = p_date, amount = p_amount, from_source_name = coalesce(p_from_source_name,''),
    content = coalesce(p_content,''), memo = coalesce(p_memo,'')
    where id = p_id;
end;
$update_pft$;

create or replace function public.respond_to_group_invite(p_member_id bigint, p_accept boolean)
returns void language plpgsql security definer set search_path = public as $respond_invite$
declare
  v_uid uuid := auth.uid();
  v_group_id bigint; v_user_id uuid; v_status text; v_category text; v_dep_name text;
begin
  select group_id, user_id, status into v_group_id, v_user_id, v_status
    from public.group_members where id = p_member_id;
  if not found then raise exception '초대를 찾을 수 없습니다.'; end if;
  if v_user_id is distinct from v_uid then raise exception '본인에게 온 초대만 응답할 수 있습니다.'; end if;
  if v_status <> 'pending' then raise exception '이미 응답한 초대입니다.'; end if;

  if p_accept then
    update public.group_members set status = 'active' where id = p_member_id;

    select category into v_category from public.groups where id = v_group_id;
    if v_category = '공금' then
      v_dep_name := public.group_pool_name(v_group_id);
      if coalesce(v_dep_name, '') <> '' and not exists (
        select 1 from public.sources where user_id = v_uid and parent_id is null and name = v_dep_name
      ) then
        insert into public.sources(user_id, parent_id, name, sort_order)
        values (v_uid, null, v_dep_name, coalesce((select max(sort_order) + 1 from public.sources where user_id = v_uid and parent_id is null), 0));
      end if;
      -- 내 공금 통장 사본을 이 그룹의 내 정산 수단으로(0132)
      update public.group_members set deposit_source_id = (
          select c.id from public.sources c where c.user_id = v_uid and c.name = v_dep_name order by (c.parent_id is null), c.id limit 1)
       where id = p_member_id;
    end if;
  else
    update public.group_members set user_id = null, status = 'active' where id = p_member_id;
  end if;
end;
$respond_invite$;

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
      from public.group_members gm left join public.sources s on s.id = coalesce(gm.deposit_source_id, gm.withdraw_source_id) and s.user_id = gm.user_id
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

create or replace function public.set_my_settle_source(p_member_id bigint, p_source_id bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.group_members where id = p_member_id and user_id = auth.uid()) then
    raise exception '권한이 없습니다.';
  end if;
  if p_source_id is not null and not exists (select 1 from public.sources where id = p_source_id and user_id = auth.uid()) then
    raise exception '원천을 찾을 수 없습니다.';
  end if;
  update public.group_members set deposit_source_id = p_source_id where id = p_member_id;
  -- 이미 만들어진 공동 총무 몫 수입 기록의 원천도 맞춤
  update public.transactions t set source_name = coalesce((select name from public.sources where id = p_source_id), t.source_name)
   where t.origin_type = 'deposit' and t.origin_member_id = p_member_id and p_source_id is not null;
end;
$$;

create or replace function public.group_co_leader_settle_info(p_group_id bigint)
returns table (member_id bigint, settle_source_id bigint, settle_onnuri boolean, onnuri_source_id bigint)
language sql stable security definer set search_path = public as $$
  select gm.id, gm.deposit_source_id,
         coalesce(s.onnuri_linked, false)
           and coalesce((select p.group_type from public.sources p where p.id = s.parent_id), '') in ('credit', 'check'),
         (select c.id from public.sources t join public.sources c on c.parent_id = t.id
           where t.user_id = gm.user_id and t.parent_id is null and t.group_type = 'onnuri'
           order by t.sort_order, t.id, c.sort_order, c.id limit 1)
    from public.group_members gm
    left join public.sources s on s.id = gm.deposit_source_id and s.user_id = gm.user_id
   where gm.group_id = p_group_id and gm.co_leader and gm.role <> 'owner'
     and public.is_group_member(p_group_id, auth.uid());
$$;

drop function if exists public.add_pooled_fund_source_for_member(bigint, bigint);
drop table if exists public.subscriptions;
