-- =====================================================================
-- 0149: 원천 이름만 있고 원천 id 가 비어 있는 가계부 기록에 원천 id 채우기
--   · 서버가 자동으로 만드는 기록(그룹 입금의 총무·공동 총무 수입, 반복 자동 생성 등)은 원천 이름만 넣고 있었음
--   · 저장될 때(추가·원천 이름 변경) 원천 id 가 비어 있으면 그 사람의 원천에서 찾아 채움
--       1) 그 그룹에서 그 사람이 지정한 정산 수단(deposit_source_id)·송금 수단(withdraw_source_id) 중 이름이 같은 것
--       2) 없으면 그 사람의 (삭제되지 않은) 원천 중 같은 이름(member_source_by_name)
--     이체의 입금 원천(to_source_id)도 같은 방식
--   · 기존 기록도 한 번 채움
-- 0148 이후 실행. 여러 번 실행해도 안전.
-- =====================================================================

create or replace function public.tx_source_id_for(p_uid uuid, p_group_id bigint, p_name text)
returns bigint language plpgsql stable security definer set search_path = public as $$
declare v_id bigint;
begin
  if p_uid is null or coalesce(p_name, '') = '' then return null; end if;
  if p_group_id is not null then
    select s.id into v_id
      from public.group_members m
      join public.sources s on s.id in (m.deposit_source_id, m.withdraw_source_id)
     where m.group_id = p_group_id and m.user_id = p_uid
       and s.user_id = p_uid and s.name = p_name and s.deleted_at is null
     order by (s.id = m.deposit_source_id) desc
     limit 1;
    if v_id is not null then return v_id; end if;
  end if;
  return public.member_source_by_name(p_uid, p_name);
end;
$$;

create or replace function public.trg_tx_fill_source_ids()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.source_id is null and coalesce(new.source_name, '') <> '' then
    new.source_id := public.tx_source_id_for(new.user_id, new.origin_group_id, new.source_name);
  end if;
  if new.type = 'transfer' and new.to_source_id is null and coalesce(new.to_source_name, '') <> '' then
    new.to_source_id := public.tx_source_id_for(new.user_id, new.origin_group_id, new.to_source_name);
  end if;
  return new;
end;
$$;

-- 다른 BEFORE 트리거(멤버 입금 미러의 송금 수단 채우기 등) 뒤에 돌도록 이름을 zz_ 로
drop trigger if exists zz_tx_fill_source_ids on public.transactions;
create trigger zz_tx_fill_source_ids
  before insert or update of source_id, source_name, to_source_id, to_source_name on public.transactions
  for each row execute function public.trg_tx_fill_source_ids();

-- 기존 기록 채우기(트리거가 원천 id 를 찾음)
update public.transactions set source_name = source_name
 where source_id is null and coalesce(source_name, '') <> '';
update public.transactions set to_source_name = to_source_name
 where type = 'transfer' and to_source_id is null and coalesce(to_source_name, '') <> '';
