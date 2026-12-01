-- =====================================================================
-- 0122: 정산 그룹 결제 내역의 결제자를 항상 지정
--   · 공동 총무가 없어도 결제자(payer_member_id)를 총무 멤버로 채워 관리(화면에는 멤버 칸이 안 보여도 됨).
--   · 반복 규칙에도 결제자(recurring_rules.payer_member_id)를 두고, 반복으로 자동 생성되는 결제는
--     규칙의 결제자(없으면 총무)로 — 결제자가 회원 공동 총무면 그 사람 가계부, 외부 멤버면 누구 가계부에도 안 잡힘.
--   · 이미 있는 정산 그룹 결제·반복 규칙도 결제자가 비어 있으면 총무로 채움.
-- 0121 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

alter table public.recurring_rules add column if not exists payer_member_id bigint references public.group_members(id) on delete set null;

create or replace function public.trg_aa_settlement_payer()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_cat text;
  v_uid uuid;
begin
  if new.group_id is null or new.type is distinct from 'expense' or new.payer_member_id is not null then return new; end if;
  select category into v_cat from public.groups where id = new.group_id;
  if v_cat is distinct from '정산' then return new; end if;
  if new.recurring_id is not null then
    select payer_member_id into new.payer_member_id from public.recurring_rules where id = new.recurring_id;
  end if;
  if new.payer_member_id is null then
    select id into new.payer_member_id from public.group_members where group_id = new.group_id and role = 'owner' order by id limit 1;
  end if;
  -- 반복 자동 생성: 결제자 가계부로(회원이면 그 사람, 외부 멤버면 표시만)
  if new.recurring_id is not null and new.payer_member_id is not null then
    select user_id into v_uid from public.group_members where id = new.payer_member_id;
    if v_uid is not null then new.user_id := v_uid; new.payer_external := false;
    else new.payer_external := true; end if;
  end if;
  return new;
end;
$$;
-- 이름순으로 다른 트리거(결제 권한 검사 등)보다 먼저 실행
drop trigger if exists aa_settlement_payer on public.transactions;
create trigger aa_settlement_payer before insert on public.transactions
  for each row execute function public.trg_aa_settlement_payer();

-- 기존 정산 그룹 결제·반복 규칙: 결제자가 비어 있으면 총무
update public.transactions t set payer_member_id = gm.id
  from public.groups g join public.group_members gm on gm.group_id = g.id and gm.role = 'owner'
 where t.group_id = g.id and g.category = '정산' and t.type = 'expense' and t.payer_member_id is null;
update public.recurring_rules r set payer_member_id = gm.id
  from public.groups g join public.group_members gm on gm.group_id = g.id and gm.role = 'owner'
 where r.group_id = g.id and g.category = '정산' and r.type = 'expense' and r.target = 'transaction' and r.payer_member_id is null;
