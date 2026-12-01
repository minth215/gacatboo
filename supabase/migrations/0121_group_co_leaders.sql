-- =====================================================================
-- 0121: 공동 총무(총대)
--   · group_members.co_leader: 총무가 멤버 상세(수정)에서 켜고 끔. 외부 멤버도 가능, 여러 명 가능.
--   · 정산 그룹 결제 내역(transactions, group_id 있음)에 결제자(payer_member_id)를 둔다.
--       - 비어 있으면 총무가 결제한 것(예전과 같음)
--       - 결제자가 회원이면 user_id 가 그 사람(그 사람 가계부에 지출), 외부 멤버면 payer_external = true
--         (누구 가계부에도 지출로 잡히지 않음 — 앱의 가계부/통계 필터)
--   · 권한(기본): 공동 총무는 본인이 결제자인 결제 내역만 입력·수정·삭제하고,
--     본인 결제 내역을 정산 대상으로 하는 입금 내역을 입력·수정할 수 있다.
--   · 입금 내역: 항목(items[].targetId)마다 정산 대상 결제의 결제자에게 수입으로 반영
--       - 총무 몫 → 기존 총무 수입 기록(leader_tx_id), 0원이면 기록 없음
--       - 공동 총무(회원) 몫 → 그 사람 가계부의 수입 기록(origin_type='deposit', origin_member_id = 결제자)
--   · 총무도 입금 내역의 멤버(입금한 사람)가 될 수 있다(공동 총무의 결제를 총무가 정산).
-- 0120 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.group_members add column if not exists co_leader boolean not null default false;
alter table public.transactions add column if not exists payer_member_id bigint references public.group_members(id) on delete set null;
alter table public.transactions add column if not exists payer_external boolean not null default false;
alter table public.transactions add column if not exists origin_member_id bigint;

-- 호출한 사람이 그 그룹의 공동 총무면 그 멤버 id
create or replace function public.my_co_leader_member(p_group_id bigint)
returns bigint language sql security definer stable set search_path = public as $$
  select id from public.group_members
   where group_id = p_group_id and user_id = auth.uid() and co_leader and role <> 'owner'
   order by id limit 1;
$$;
grant execute on function public.my_co_leader_member(bigint) to authenticated;

-- ---------------------------------------------------------------------
-- 결제 내역 권한(0099/0119): 정산 그룹 결제는 총무 또는 "본인이 결제자인" 공동 총무만
-- ---------------------------------------------------------------------
create or replace function public.trg_group_payment_owner_only()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_group bigint;
  v_owner uuid;
  v_category text;
  v_new jsonb := case when tg_op = 'DELETE' then null else to_jsonb(new) end;
  v_old jsonb := case when tg_op = 'INSERT' then null else to_jsonb(old) end;
  v_row jsonb;
  v_co bigint;
begin
  if v_uid is null then return coalesce(new, old); end if;
  v_row := coalesce(v_new, v_old);
  if tg_table_name = 'transactions' then
    if tg_op = 'UPDATE'
       and v_new->'type' is not distinct from v_old->'type' and v_new->'date' is not distinct from v_old->'date'
       and v_new->'amount' is not distinct from v_old->'amount' and v_new->'content' is not distinct from v_old->'content'
       and v_new->'memo' is not distinct from v_old->'memo' and v_new->'items' is not distinct from v_old->'items'
       and v_new->'group_id' is not distinct from v_old->'group_id'
       and v_new->'payer_member_id' is not distinct from v_old->'payer_member_id' then
      return new;
    end if;
    if v_row->>'group_id' is null then return coalesce(new, old); end if;
    if coalesce(v_row->>'type', '') <> 'expense' then return coalesce(new, old); end if;
  end if;
  v_group := (v_row->>'group_id')::bigint;
  select owner_id, category into v_owner, v_category from public.groups where id = v_group;
  if v_owner is null then return coalesce(new, old); end if;
  if tg_table_name = 'transactions' and v_category is distinct from '정산' then return coalesce(new, old); end if;
  if v_owner = v_uid then return coalesce(new, old); end if;
  -- 공동 총무: 정산 그룹 결제 내역 중 본인이 결제자인 것만(수정 전·후 모두)
  if tg_table_name = 'transactions' then
    v_co := public.my_co_leader_member(v_group);
    if v_co is not null
       and (v_new is null or (v_new->>'payer_member_id')::bigint = v_co)
       and (v_old is null or (v_old->>'payer_member_id')::bigint = v_co) then
      return coalesce(new, old);
    end if;
  end if;
  raise exception '결제 내역은 총무/총대만 입력·수정할 수 있습니다.';
end;
$$;

-- ---------------------------------------------------------------------
-- 입금 내역 → 결제자별 수입 반영
-- ---------------------------------------------------------------------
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
    select gm.user_id, s.name into v_uid, v_src_name
      from public.group_members gm left join public.sources s on s.id = gm.withdraw_source_id and s.user_id = gm.user_id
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

create or replace function public.trg_deposit_payees()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if pg_trigger_depth() > 2 then return new; end if;
  perform public.apply_deposit_payees(new.id);
  return new;
end;
$$;
-- 기존 동기화(trg_sync_deposit_txs, 이름순으로 먼저 실행) 뒤에 결제자별로 나눔
drop trigger if exists trg_zz_deposit_payees on public.subscription_deposits;
create trigger trg_zz_deposit_payees after insert or update on public.subscription_deposits
  for each row execute function public.trg_deposit_payees();

-- 입금 삭제: 결제자별 수입 기록도 함께. 공동 총무도 삭제 가능
create or replace function public.delete_subscription_deposit(p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_dep record;
begin
  select d.*, g.owner_id as owner_id, gm.user_id as member_uid into v_dep
    from public.subscription_deposits d
    join public.groups g on g.id = d.group_id
    join public.group_members gm on gm.id = d.member_id
   where d.id = p_id;
  if not found then raise exception '입금 내역을 찾을 수 없습니다.'; end if;
  if v_uid <> v_dep.owner_id and (v_dep.member_uid is null or v_uid <> v_dep.member_uid)
     and public.my_co_leader_member(v_dep.group_id) is null then
    raise exception '삭제 권한이 없습니다.';
  end if;
  delete from public.transactions where origin_type = 'deposit' and origin_id = p_id;
  if v_dep.leader_tx_id is not null then delete from public.transactions where id = v_dep.leader_tx_id; end if;
  if v_dep.member_tx_id is not null then delete from public.transactions where id = v_dep.member_tx_id; end if;
  delete from public.subscription_deposits where id = p_id;
end;
$$;
grant execute on function public.delete_subscription_deposit(bigint) to authenticated;

-- 입금 수정 권한: 총무 · 입금한 멤버 본인 · 공동 총무
drop policy if exists subdep_update on public.subscription_deposits;
create policy subdep_update on public.subscription_deposits for update to authenticated
  using (
    public.is_group_owner(group_id, auth.uid())
    or exists (select 1 from public.group_members gm where gm.id = member_id and gm.user_id = auth.uid())
    or public.my_co_leader_member(group_id) is not null
  )
  with check (
    public.is_group_owner(group_id, auth.uid())
    or exists (select 1 from public.group_members gm where gm.id = member_id and gm.user_id = auth.uid())
    or public.my_co_leader_member(group_id) is not null
  );

-- 입금 생성: 공동 총무도 입력 가능(0103 과 같고 권한만 추가)
create or replace function public.create_subscription_deposit(
  p_group_id bigint, p_member_id bigint, p_date date, p_amount bigint, p_periods int,
  p_category_name text, p_category_emoji text, p_source_id bigint, p_source_name text,
  p_deposit_source_name text, p_content text, p_memo text,
  p_leader_category_name text, p_leader_category_emoji text, p_leader_settlement_target_id bigint,
  p_items jsonb default null
) returns bigint
language plpgsql security definer set search_path = public as $create_dep$
declare
  v_uid uuid := auth.uid();
  v_owner uuid; v_member_uid uuid; v_nickname text;
  v_lcat text; v_lemoji text;
  v_leader_tx bigint; v_member_tx bigint; v_dep_id bigint;
begin
  select owner_id into v_owner from public.groups where id = p_group_id;
  if v_owner is null then raise exception '그룹을 찾을 수 없습니다.'; end if;

  select user_id, coalesce(nullif(nickname,''), '멤버') into v_member_uid, v_nickname
    from public.group_members where id = p_member_id and group_id = p_group_id;
  if not found then raise exception '멤버를 찾을 수 없습니다.'; end if;

  -- 총무 · 입금한 멤버 본인 · 공동 총무(본인 결제를 정산 대상으로 하는 입금)
  if v_uid <> v_owner and (v_member_uid is null or v_uid <> v_member_uid)
     and public.my_co_leader_member(p_group_id) is null then
    raise exception '입금을 입력할 권한이 없습니다.';
  end if;

  -- 총대 분류: 미지정 시 '정산'
  if coalesce(p_leader_category_name,'') = '' then
    v_lcat := '정산'; v_lemoji := public.group_owner_settle_emoji(p_group_id);
  else
    v_lcat := p_leader_category_name; v_lemoji := coalesce(p_leader_category_emoji,'');
  end if;

  -- 총대 수입 tx
  insert into public.transactions(user_id, group_id, type, date, amount, category_name, category_emoji, source_name, content, memo, created_by, settlement_target_id, items)
  values (v_owner, null, 'income', p_date, p_amount, coalesce(v_lcat,''), coalesce(v_lemoji,''),
          coalesce(p_deposit_source_name,''), coalesce(p_content,'') || ' - ' || v_nickname, coalesce(p_memo,''), v_uid, p_leader_settlement_target_id, p_items)
  returning id into v_leader_tx;

  -- 멤버 지출 tx (계정 멤버만)
  if v_member_uid is not null then
    insert into public.transactions(user_id, group_id, type, date, amount, category_id, category_name, category_emoji, source_id, source_name, content, memo, created_by, items)
    values (v_member_uid, null, 'expense', p_date, p_amount, null, coalesce(p_category_name,''), coalesce(p_category_emoji,''),
            null, coalesce(p_source_name,''), coalesce(p_content,''), coalesce(p_memo,''), v_uid, p_items)
    returning id into v_member_tx;
  end if;

  insert into public.subscription_deposits(
    group_id, member_id, date, amount, periods, category_name, category_emoji, source_id, source_name,
    deposit_source_name, content, memo, leader_tx_id, member_tx_id, created_by,
    leader_category_name, leader_category_emoji, leader_settlement_target_id, items)
  values (p_group_id, p_member_id, p_date, p_amount, greatest(coalesce(p_periods,1),1),
    coalesce(p_category_name,''), coalesce(p_category_emoji,''), null, coalesce(p_source_name,''),
    coalesce(p_deposit_source_name,''), coalesce(p_content,''), coalesce(p_memo,''), v_leader_tx, v_member_tx, v_uid,
    coalesce(v_lcat,''), coalesce(v_lemoji,''), p_leader_settlement_target_id, p_items)
  returning id into v_dep_id;

  update public.transactions set origin_type='deposit', origin_id=v_dep_id, origin_group_id=p_group_id
    where id = v_leader_tx or id = v_member_tx;
  return v_dep_id;
end;
$create_dep$;
