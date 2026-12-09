import { supabase } from './supabase.js';
import { addMonthsClamped, newUuid } from './format.js';
import { fetchKrwRate } from './currency.js';
import { tileBg } from './tileBg.js';

// supabase 쿼리 에러를 통일된 형태로 던짐
function unwrap({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

// 월 경계 [start, endExclusive). endExclusive = 다음 달 1일.
// Postgres date 는 '2026-06-31' 같은 잘못된 날짜를 거부하므로 상한을 배타적으로 둔다.
function monthBounds(month) {
  const [y, m] = month.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1));
  const endExclusive = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`;
  return { start: `${month}-01`, endExclusive };
}

// 원천 id → "부모 > 자식" 형태의 스냅샷 이름 (플랫 목록 기준)
function sourceName(flat, id) {
  if (!id) return '';
  const s = flat.find((x) => x.id === id);
  return s ? s.name : ''; // 세부 항목명만(상위 항목 표기 없이)
}

// 같은 할부 묶음(installment_group, 없으면 같은 개월 수·내용·분류·원천의 예전 할부 기록)
function installmentGroupFilter(q, t) {
  q = q.eq('user_id', t.user_id);
  if (t.installment_group) return q.eq('installment_group', t.installment_group);
  return q.is('installment_group', null).eq('installment_total', t.installment_total).eq('type', t.type)
    .eq('content', t.content || '').eq('category_name', t.category_name || '').eq('source_name', t.source_name || '');
}

// src/to_src: 원천 이름은 원천 테이블에서 현재 이름을 조인(이름을 바꿔도 바로 반영). 원천이 삭제됐거나
// 다른 회원의 원천이라 조인되지 않으면 기록에 저장된 이름(source_name 스냅샷)을 그대로 쓴다(currentNames).
const TX_SELECT = '*, group:groups(name, category), recurring:recurring_rules(id, label, freq_unit, freq_interval, weekdays), src:sources!source_id(name), to_src:sources!to_source_id(name)';

// 조인한 현재 원천 이름으로 source_name/to_source_name 을 덮어씀(없으면 스냅샷 유지)
function currentNames(r) {
  if (!r) return r;
  const { src, to_src: toSrc, ...rest } = r;
  return {
    ...rest,
    source_name: src?.name ?? r.source_name,
    ...(r.to_source_id != null || r.to_source_name !== undefined ? { to_source_name: toSrc?.name ?? r.to_source_name } : {}),
  };
}

// 출금·입금 화폐가 다른 이체인데 입금 금액(to_amount)이 비어 있는 기록(예: 반복 이체 과거 회차 일괄 생성)을
// 실시간 환율로 채운다: 입금 금액 = 원화 금액(amount) ÷ 입금 화폐 1단위의 원화 값(원화면 amount 그대로).
// rows 를 주면 그 안에서만, 없으면 내 기록 전체에서 찾는다. 채운 행은 rows 객체에도 반영.
async function fillMissingTransferToAmounts(rows = null) {
  const list = rows || unwrap(await supabase.from('transactions').select('id, amount, input_currency, to_currency, to_amount')
    .eq('type', 'transfer').is('to_amount', null).not('to_currency', 'is', null).limit(1000));
  const targets = list.filter((r) => r.type === undefined || r.type === 'transfer')
    .filter((r) => r.to_amount == null && r.to_currency && r.to_currency !== (r.input_currency || 'KRW'));
  for (const r of targets) {
    try {
      const rate = await fetchKrwRate(r.to_currency);
      const toAmount = r.to_currency === 'KRW' ? Math.round(Number(r.amount) || 0) : Math.round(((Number(r.amount) || 0) / rate) * 100) / 100;
      const { error } = await supabase.from('transactions').update({ to_amount: toAmount }).eq('id', r.id);
      if (!error) r.to_amount = toAmount;
    } catch { /* 환율 조회 실패: 다음 조회 때 다시 시도 */ }
  }
}

// 집계용 기록(0089): "집계 포함" OFF 원천 기록은 빼고, 카드 결제 중 집계 제외 디지털 온누리로 차감된 금액은
// 그만큼 금액(amount, eff)을 줄인다. 가계부 합계·검색 합계·분류별/항목별 통계에서 사용.
// 같은 화폐끼리의 이체인데 출금·입금 금액이 다르면 그 차이(원화 환산, 부호: 입금이 많으면 +)를 반환. 그 외 0.
export function transferDiffKrw(r) {
  if (r?.type !== 'transfer' || r.to_amount == null) return 0;
  const fromCur = r.input_currency || 'KRW';
  if ((r.to_currency || fromCur) !== fromCur) return 0;
  const fromAmt = r.input_currency ? Number(r.input_amount) : Number(r.amount);
  const diff = Number(r.to_amount) - (Number(fromAmt) || 0);
  if (!diff) return 0;
  if (fromCur === 'KRW') return Math.round(diff);
  const rate = Number(r.fx_rate) || (fromAmt ? Number(r.amount) / fromAmt : 0);
  return Math.round(diff * rate);
}
// 이체 차액 → 수입(입금이 많음)/지출(입금이 적음) 행으로 바꿔 집계에 넣는다. 차액이 없으면 이체 그대로.
// tf_amount: 원래 이체 금액(검색 합계의 이체 합계용)
export function withTransferDiff(r) {
  const d = transferDiffKrw(r);
  if (!d) return r;
  const a = Math.abs(d);
  return { ...r, type: d > 0 ? 'income' : 'expense', amount: a, ...(r.eff != null ? { eff: a } : {}), transfer_diff: true, tf_amount: Number(r.amount) || 0 };
}

export function countedRows(list, { ledger = false } = {}) {
  return list.filter((r) => !r.excluded).map(withTransferDiff).flatMap((r) => {
    const amt = Number(r.amount) || 0;
    const deduct = Number(r.onnuri_deduct) || 0;
    // 가계부 합계: 신용카드 지출 반영 시점이 "대금 납부일"이면 카드 사용 기록은 빼고(대금 납부 기록으로 반영),
    // 디지털 온누리로 차감된 부분(대금에 안 들어감)만 남김
    if (ledger && r.deferred) {
      const keep = r.onnuri_deduct_excluded ? 0 : Math.min(deduct, amt);
      return keep > 0 ? [{ ...r, amount: keep, ...(r.eff != null ? { eff: Number(r.eff) * (keep / amt) } : {}) }] : [];
    }
    const cut = r.onnuri_deduct_excluded ? deduct : 0;
    if (!cut) return [r];
    const left = Math.max(0, amt - cut);
    if (!left) return [];
    const ratio = amt > 0 ? left / amt : 0;
    return [{ ...r, amount: left, ...(r.eff != null ? { eff: Number(r.eff) * ratio } : {}) }];
  });
}
// 카드 결제 대금 기록(대금 납부 자동 입력 또는 "결제 대금" 분류) — 통계에서는 항상 제외
export const isCardBill = (r) => r.card_bill_source_id != null || r.category_name === '결제 대금';

// 조회 결과를 평탄화 (group_name)
function flattenTx(rows) {
  return (rows || []).map((r) => ({
    ...currentNames(r),
    group_name: r.group?.name || null,
  }));
}

// 같은 날짜 안에서는 마지막으로 저장(입력·수정)한 기록이 위로(0094 touched_at, 없으면 입력 시각)
function sortByTouched(rows) {
  const t = (r) => r.touched_at || r.created_at || '';
  return [...rows].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1)
    : t(a) !== t(b) ? (t(a) < t(b) ? 1 : -1) : (b.id || 0) - (a.id || 0)));
}

// 개인 가계부(내 가계부/검색) 전용 필터: 정산 그룹의 결제 내역은 그룹 멤버 전원에게 RLS로 노출되지만
// (그룹 자체의 "결제 내역" 탭에서는 전원이 봐야 함), 각자의 개인 가계부에는 본인이 작성한 항목만 반영한다.
// 결제자가 외부 멤버인 공동 총무 결제(payer_external)는 누구 가계부에도 잡지 않음(0121)
function hideOthersSettlementPayments(rows, userId) {
  return (rows || []).filter((r) => !(r.group_id && r.group?.category === '정산' && (r.user_id !== userId || r.payer_external)));
}

// 정산(수입) 기록 여부: 대상 하나는 settlement_target_id, 여러 개는 items[].targetId 로 표시
export function isSettlementIncome(r) {
  return r.type !== 'expense' && r.type !== 'transfer'
    && (r.settlement_target_id != null || (Array.isArray(r.items) && r.items.some((it) => it?.targetId != null && it.targetId !== '')));
}
// 같은 기간 안의 정산 상계: 정산 대상 지출 중 정산하고도 남은 금액(eff>0)과, 정산 수입의 초과분(eff>0)이
// 같은 기간에 함께 있으면 서로 상계한다(작은 쪽만큼 양쪽에서 뺌). 예) 10월 지출 A 30,000·B 20,000,
// A 정산 25,000·B 정산 21,000 → A 남은 5,000 과 B 초과 1,000 을 상계해 10월 수입 0, 지출 4,000.
// rows: eff 가 계산된 기록들(해당 기간), settleMap: 지출 id → 정산 합계. eff 를 바꾼 새 배열을 반환.
export function netSettlementEff(rows, settleMap) {
  const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id || 0) - (b.id || 0));
  const pool = rows.filter((r) => r.type === 'expense' && (settleMap[r.id] || 0) > 0 && r.eff > 0).sort(byDate);
  const extra = rows.filter((r) => r.type === 'income' && isSettlementIncome(r) && r.eff > 0).sort(byDate);
  const sumPool = pool.reduce((t, r) => t + r.eff, 0);
  const sumExtra = extra.reduce((t, r) => t + r.eff, 0);
  let offset = Math.min(sumPool, sumExtra);
  if (offset <= 0) return rows;
  const cut = {};
  const take = (list) => { let left = offset; for (const r of list) { if (left <= 0) break; const d = Math.min(r.eff, left); cut[r.id] = (cut[r.id] || 0) + d; left -= d; } };
  take(pool); take(extra);
  return rows.map((r) => (cut[r.id] ? { ...r, eff: r.eff - cut[r.id] } : r));
}

// 정산 기록 한 건이 대상 지출별로 얼마씩 정산했는지 + 대상 금액 합을 넘겨 적은 차액(extra).
// 합계를 대상 금액 합보다 작게 적었으면 앞 행부터 순서대로 채운다.
function settlementAllocations(r) {
  const total = Number(r.amount) || 0;
  const rows = Array.isArray(r.items) ? r.items.filter((it) => it?.targetId != null && it.targetId !== '') : [];
  if (!rows.length) return { allocs: r.settlement_target_id != null ? [{ tid: Number(r.settlement_target_id), amt: total }] : [], extra: 0 };
  let left = total;
  const allocs = rows.map((it) => {
    const amt = Math.max(0, Math.min(left, Number(it.amount) || 0));
    left -= amt;
    return { tid: Number(it.targetId), amt };
  });
  return { allocs, extra: Math.max(0, left) };
}

// 반복 규칙에 보관할 보조 화폐 정보(그룹 결제/입금 규칙 생성 시 공용)
function ruleCurrency(p) {
  return {
    ...(p?.input_currency ? { input_currency: p.input_currency, input_amount: p.input_amount ?? null, fx_rate: p.fx_rate ?? null } : {}),
    // 카드 "실적 제외"로 기록한 항목의 반복은 자동 등록 회차도 항상 실적 제외(0069)
    ...(p?.exclude_performance ? { exclude_performance: true } : {}),
  };
}

// 분류 목록 → 대분류(children = 소분류) 트리(0145). 소분류는 대분류의 이모지·색을 물려받는다.
// 대분류 색이 비어 있으면 대분류 이름 기준 기본 타일색(소분류 기록도 대분류와 같은 색으로 보이도록)
export function categoryTree(rows) {
  const list = rows || [];
  return list.filter((c) => c.parent_id == null).map((t) => ({
    ...t,
    children: list.filter((c) => c.parent_id === t.id).map((c) => ({
      ...c, emoji: t.emoji || '', color: t.color || tileBg(t.name), parent_name: t.name,
    })),
  }));
}
// 대분류 + 소분류를 한 줄로(이름·id 찾기용). 이미 한 줄로 펼친 목록을 다시 넣어도 그대로(중복 없음)
export const flatCategories = (tops) => {
  const m = new Map();
  (tops || []).forEach((t) => { m.set(t.id, t); if (t.parent_id == null) (t.children || []).forEach((c) => m.set(c.id, c)); });
  return [...m.values()];
};
// 소분류로 저장된 기록의 이모지·색 스냅샷 = 대분류
const subCategorySnapshot = (parent) => ({ category_emoji: parent.emoji || '', category_color: parent.color || tileBg(parent.name) });

export const db = {
  // ---------- 분류 ----------
  // 대분류 목록(0145). 각 대분류의 children = 소분류(이모지·색은 대분류 것을 물려받음, parent_name).
  // 소분류까지 한 줄로 필요하면 flatCategories(목록)
  async listCategories(type) {
    let q = supabase.from('categories').select('*').order('sort_order').order('id');
    if (type) q = q.eq('type', type);
    return categoryTree(unwrap(await q));
  },
  // parentId: 소분류로 추가(같은 수입/지출, 대분류 아래 맨 뒤)
  async addCategory(userId, type, name, emoji = '', color = '', parentId = null) {
    let q = supabase.from('categories').select('sort_order').eq('type', type).order('sort_order', { ascending: false }).limit(1);
    q = parentId ? q.eq('parent_id', parentId) : q.is('parent_id', null);
    const existing = unwrap(await q);
    const next = (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('categories').insert({
      user_id: userId, type, name, emoji: parentId ? '' : emoji, color: parentId ? '' : color, sort_order: next, ...(parentId ? { parent_id: parentId } : {}),
    }).select().single());
  },
  async updateCategory(id, patch) {
    const cat = unwrap(await supabase.from('categories').update(patch).eq('id', id).select().single());
    // 이 분류로 등록된 기존 거래의 스냅샷(이름/이모지/배경색)도 함께 갱신 — 소분류는 대분류의 이모지·색
    if (cat.parent_id) {
      const parent = unwrap(await supabase.from('categories').select('*').eq('id', cat.parent_id).single());
      await supabase.from('transactions').update({ category_name: cat.name, ...subCategorySnapshot(parent) }).eq('category_id', id);
    } else {
      await supabase.from('transactions').update({ category_name: cat.name, category_emoji: cat.emoji || '', category_color: cat.color || '' }).eq('category_id', id);
      const subs = unwrap(await supabase.from('categories').select('id').eq('parent_id', id)).map((x) => x.id);
      if (subs.length) await supabase.from('transactions').update(subCategorySnapshot(cat)).in('category_id', subs);
    }
    return cat;
  },
  async deleteCategory(id) {
    return unwrap(await supabase.from('categories').delete().eq('id', id));
  },
  // 드래그 정렬 후 순서 일괄 반영
  async reorderCategories(orderedIds) {
    await Promise.all(orderedIds.map((id, i) => supabase.from('categories').update({ sort_order: i }).eq('id', id)));
  },
  async getCategory(id) {
    return unwrap(await supabase.from('categories').select('*').eq('id', id).single());
  },

  // ---------- 분류별 예산 ----------
  // month: 0 = 그 해의 기본 예산(재정의 없는 모든 달에 적용), 1~12 = 특정 달 재정의.
  // 화면에 보여줄 값 계산(= 재정의 ?? 기본 예산 ?? 미설정)은 클라이언트에서 한다.
  async listCategoryBudgetsForYear(year) {
    return unwrap(await supabase.from('category_budgets').select('*').eq('year', year));
  },
  async listCategoryBudgetsForCategoryYear(categoryId, year) {
    return unwrap(await supabase.from('category_budgets').select('*').eq('category_id', categoryId).eq('year', year));
  },
  // 내보내기: 연도 구분 없이 전체 예산 재정의 행
  async listAllCategoryBudgets() {
    return unwrap(await supabase.from('category_budgets').select('*'));
  },
  async upsertCategoryBudget(userId, categoryId, year, month, amount) {
    return unwrap(await supabase.from('category_budgets')
      .upsert({ user_id: userId, category_id: categoryId, year, month, amount, updated_at: new Date().toISOString() }, { onConflict: 'user_id,category_id,year,month' })
      .select().single());
  },
  // 값을 비우면(= 재정의 해제) 기본 예산을 다시 따르도록 행을 지운다.
  async deleteCategoryBudget(categoryId, year, month) {
    return unwrap(await supabase.from('category_budgets').delete().eq('category_id', categoryId).eq('year', year).eq('month', month));
  },

  // ---------- 수입/지출 전체 예산(0113) — 분류별 예산과 같은 규칙(month 0 = 기본) ----------
  async listTotalBudgetsForYear(year, type) {
    let q = supabase.from('total_budgets').select('*').eq('year', year);
    if (type) q = q.eq('type', type);
    return unwrap(await q);
  },
  async upsertTotalBudget(userId, type, year, month, amount) {
    return unwrap(await supabase.from('total_budgets')
      .upsert({ user_id: userId, type, year, month, amount, updated_at: new Date().toISOString() }, { onConflict: 'user_id,type,year,month' })
      .select().single());
  },
  async deleteTotalBudget(type, year, month) {
    return unwrap(await supabase.from('total_budgets').delete().eq('type', type).eq('year', year).eq('month', month));
  },

  // ---------- 원천 ----------
  async listSources() {
    // 삭제된 원천(0142 deleted_at)은 제외 — 삭제된 원천 페이지에서만 조회
    const raw = unwrap(await supabase.from('sources').select('*').order('sort_order').order('id')).filter((s) => !s.deleted_at);
    // 현재 금액(0085): 기준 금액 + 기준 시점 이후~오늘 기록 합. 함수가 없으면(마이그레이션 전) 기준 금액 그대로
    const { data: bal } = await supabase.rpc('my_source_balances');
    const balMap = new Map((bal || []).map((b) => [b.source_id, Number(b.current_balance)]));
    const flat = raw.map((s) => ({ ...s, current_balance: balMap.has(s.id) ? balMap.get(s.id) : s.balance }));
    // 환전 시점 환율 원천: 현재 환율·적용 잔액(book_rate, book_balance)
    await Promise.all(flat.filter((s) => s.fx_mode === 'book').map(async (s) => {
      const fx = await this.sourceBookFx(s, flat).catch(() => null);
      if (fx) { s.book_rate = fx.rate; s.book_balance = fx.balance; }
    }));
    const tops = flat.filter((s) => s.parent_id == null).map((t) => ({ ...t, children: flat.filter((c) => c.parent_id === t.id) }));
    return { tree: tops, flat };
  },
  // groupType: 원천 그룹(최상위) 특성 'general' | 'credit' | 'check' — 하위 원천은 지정하지 않음(0067)
  async addSource(userId, name, parentId = null, groupType = null) {
    let q = supabase.from('sources').select('sort_order').order('sort_order', { ascending: false }).limit(1);
    q = parentId ? q.eq('parent_id', parentId) : q.is('parent_id', null);
    const existing = unwrap(await q);
    const next = (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('sources').insert({
      user_id: userId, name, parent_id: parentId, sort_order: next,
      ...(!parentId && groupType ? { group_type: groupType } : {}),
    }).select().single());
  },
  async updateSource(id, name, groupType) {
    const before = unwrap(await supabase.from('sources').select('name').eq('id', id).single());
    const saved = unwrap(await supabase.from('sources').update({ name, ...(groupType ? { group_type: groupType } : {}) }).eq('id', id).select().single());
    // 이름이 바뀌면 이 원천으로 저장된 기록·반복·즐겨찾기·그룹 결제/입금의 원천 이름(스냅샷)도 함께 변경
    if (before?.name !== saved.name) {
      const jobs = [
        ['transactions', 'source_id', 'source_name'], ['transactions', 'to_source_id', 'to_source_name'],
        ['recurring_rules', 'source_id', 'source_name'], ['recurring_rules', 'to_source_id', 'to_source_name'],
        ['favorite_transactions', 'source_id', 'source_name'], ['favorite_transactions', 'to_source_id', 'to_source_name'],
        ['subscription_payments', 'source_id', 'source_name'], ['subscription_deposits', 'source_id', 'source_name'],
      ];
      await Promise.all(jobs.map(([table, idCol, nameCol]) => supabase.from(table).update({ [nameCol]: saved.name }).eq(idCol, id).then(() => {}, () => {})));
    }
    return saved;
  },
  // 드래그 정렬 후 순서 일괄 반영(같은 부모 안의 원천 id 순서)
  async reorderSources(orderedIds) {
    await Promise.all(orderedIds.map((id, i) => supabase.from('sources').update({ sort_order: i }).eq('id', id)));
  },
  async reorderDefaultSources(orderedIds) {
    await Promise.all(orderedIds.map((id, i) => supabase.from('default_sources').update({ sort_order: i }).eq('id', id)));
  },
  // 삭제 = 삭제 표시(0142). 원천 그룹이면 그 아래 원천도 함께. 설정·기록 연결은 그대로 남아 복원 가능
  async deleteSource(id) {
    const { error } = await supabase.rpc('delete_source', { p_id: id });
    if (error) throw new Error(error.message);
  },
  // 삭제된 원천 목록(최근 삭제 순) — parent_name: 원천 그룹 이름(그룹도 삭제됐으면 parent_deleted)
  async listDeletedSources() {
    const all = unwrap(await supabase.from('sources').select('*'));
    const byId = new Map(all.map((x) => [x.id, x]));
    return all.filter((x) => x.deleted_at)
      .map((x) => {
        const p = x.parent_id != null ? byId.get(x.parent_id) : null;
        return {
          ...x, parent_name: p?.name || '', parent_deleted: !!p?.deleted_at,
          // 원천 그룹: 함께 지웠던 원천 수
          child_count: x.parent_id == null ? all.filter((c) => c.parent_id === x.id && c.deleted_at === x.deleted_at).length : 0,
        };
      })
      .sort((a, b) => (a.deleted_at < b.deleted_at ? 1 : a.deleted_at > b.deleted_at ? -1 : b.id - a.id));
  },
  // 복원(0142): 원천 그룹이면 함께 지웠던 원천도, 원천이면 지워진 원천 그룹도 함께
  async restoreSource(id) {
    const { error } = await supabase.rpc('restore_source', { p_id: id });
    if (error) throw new Error(error.message);
  },
  // 완전 삭제(삭제된 원천 페이지): 행 자체를 지움(원천 그룹이면 그 아래 원천도). 기록의 원천 연결은 비워짐
  async purgeSource(id) {
    return unwrap(await supabase.from('sources').delete().eq('id', id).not('deleted_at', 'is', null));
  },
  // 온누리 가맹점 결제(0086·0087): 차감할 디지털 온누리 원천(첫 세부 항목)만 지정.
  // 차감액은 저장 시점이 아니라 차감 시점(기록 날짜순) 잔액으로 서버가 계산(my_onnuri_deductions).
  async onnuriFields(on) {
    if (!on) return { onnuri: false, onnuri_source_id: null, onnuri_amount: null };
    const flat = unwrap(await supabase.from('sources').select('*').order('sort_order').order('id')).filter((s) => !s.deleted_at);
    const onnuriTops = flat.filter((s) => s.parent_id == null && s.group_type === 'onnuri').map((s) => s.id);
    const item = onnuriTops.map((tid) => flat.find((s) => s.parent_id === tid)).find(Boolean);
    return { onnuri: true, onnuri_source_id: item?.id ?? null, onnuri_amount: null };
  },
  // 그룹 결제 미러 기록(가계부 지출)에 온누리 가맹점 정보 반영
  async applyOnnuriToTx(txId, on, amount) {
    if (!txId) return;
    return unwrap(await supabase.from('transactions').update(await this.onnuriFields(on)).eq('id', txId));
  },
  // 수정 저장 시 같은 날짜 안에서 맨 위로(0094)
  async touchTx(txId) {
    if (!txId) return;
    await supabase.from('transactions').update({ touched_at: new Date().toISOString() }).eq('id', txId);
  },
  // 그룹 입금·공금 내역 수정 시 미러 기록들을 같은 날짜 안에서 맨 위로(0095)
  async touchGroupRecord(kind, id) {
    await supabase.rpc('touch_group_record_txs', { p_kind: kind, p_id: Number(id) });
  },
  async getTxOnnuri(txId) {
    if (!txId) return null;
    const { data } = await supabase.from('transactions').select('onnuri').eq('id', txId).maybeSingle();
    return data;
  },
  // 기록 페이지 "카드" 선택: 납부일(기록 날짜) 기준 청구 기간과 그 기간 카드 사용 금액(온누리 차감 제외)
  async cardBillAmount(cardId, due) {
    const { data, error } = await supabase.rpc('card_bill_amount', { p_card: Number(cardId), p_due: due });
    if (error) throw new Error(error.message);
    const r = (data || [])[0];
    return r ? { start: r.period_start, end: r.period_end, amount: Number(r.amount) || 0 } : null;
  },
  // 신용카드 대금 납부 자동 입력(0090): 이미 도래한 납부일의 결제 대금 기록 생성
  async generateMyCardBills() {
    const { data, error } = await supabase.rpc('generate_my_card_bills');
    if (error) throw new Error(error.message);
    return Number(data) || 0;
  },
  // 세부 항목 상세(0082): { balance, linked_source_id, payment_day }
  // 환전 시점 환율 계산(금액처럼 기준 시점 관리): 사용자가 정한 환율(fx_book_rate)·시점(fx_rate_set_at) 이후의
  // 기록을 날짜순으로 다시 훑어 현재 환율과 그 환율이 적용되는 잔액을 구한다.
  //   · 환전(다른 화폐에서 이 원천으로 이체): (잔액 × 환율 + 환전 금액 × 그 환전의 환율) ÷ (잔액 + 환전 금액)
  //     — 잔액이 없으면(다 썼으면) 그 환전의 환율로 새로 시작
  //   · 지출·출금(이 원천 또는 연결된 카드): 잔액만 줄어듦(0 아래로는 내려가지 않음)
  //   · 그 밖의 입금(같은 화폐 이체·수입): 잔액만 늘어남
  // 시작 잔액 = 현재 금액 − (기준 시점 이후 금액에 반영된 기록들의 합). excludeId: 수정 중인 기록은 빼고 계산.
  async sourceBookFx(acct, flat, { excludeId = null } = {}) {
    if (!acct || acct.fx_mode !== 'book') return null;
    const cur = acct.balance_currency || 'KRW';
    if (cur === 'KRW') return null;
    const { data: sess } = await supabase.auth.getSession();
    const uid = sess?.session?.user?.id;
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const kstDate = (ts) => (ts ? new Date(new Date(ts).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10) : null);
    const fxFrom = kstDate(acct.fx_rate_set_at);
    const balFrom = kstDate(acct.balance_set_at);
    const cards = (flat || []).filter((c) => c.linked_source_id === acct.id).map((c) => c.id);
    const ors = [`source_id.eq.${acct.id}`, `to_source_id.eq.${acct.id}`, ...(cards.length ? [`source_id.in.(${cards.join(',')})`] : [])];
    let q = supabase.from('transactions').select('id, date, type, amount, input_currency, input_amount, source_id, to_source_id, to_amount, to_currency, card_bill_source_id')
      .or(ors.join(',')).lte('date', today).order('date').order('id');
    if (uid) q = q.eq('user_id', uid);
    if (fxFrom) q = q.gte('date', fxFrom);
    const rows = unwrap(await q);
    let live = null;
    const liveRate = async () => { if (live == null) live = await fetchKrwRate(cur).catch(() => 0); return live; };
    // 이 원천 화폐로 환산한 금액
    const inCur = async (t, side) => {
      if (side === 'to' && t.to_amount != null && (t.to_currency || 'KRW') === cur) return Number(t.to_amount);
      if ((t.input_currency || '') === cur && t.input_amount != null) return Number(t.input_amount);
      const r = await liveRate();
      return r ? Number(t.amount) / r : 0;
    };
    const events = [];
    for (const t of rows) {
      const isCard = cards.includes(t.source_id);
      if (t.to_source_id === acct.id && t.type === 'transfer') {
        const amt = await inCur(t, 'to');
        const fromCur = t.input_currency || 'KRW';
        events.push({ t, d: amt, counted: true, rate: fromCur !== cur && amt > 0 ? Number(t.amount) / amt : null });
      } else if (t.source_id === acct.id) {
        // 이 원천에서 낸 카드 대금 중 연결 카드의 대금은 카드 사용 기록으로 이미 반영
        if (t.card_bill_source_id != null && cards.includes(t.card_bill_source_id)) {
          events.push({ t, d: -(await inCur(t, 'from')), counted: true, skipBook: true });
          continue;
        }
        const amt = await inCur(t, 'from');
        events.push({ t, d: t.type === 'income' ? amt : -amt, counted: true });
      } else if (isCard && (t.type === 'expense' || t.type === 'income')) {
        const amt = await inCur(t, 'from');
        events.push({ t, d: t.type === 'income' ? amt : -amt, counted: false });
      }
    }
    // 시작 잔액: 현재 금액에서 기준 시점 이후 금액에 반영된 기록을 되돌림
    let bal = Number(acct.current_balance) || 0;
    for (const e of events) if (e.counted && (!balFrom || e.t.date >= balFrom)) bal -= e.d;
    // (수정 중인 기록도 현재 금액에서는 되돌리고, 아래 다시 훑을 때는 빼서 계산)
    bal = Math.max(0, bal);
    let rate = Number(acct.fx_book_rate) || 0;
    for (const e of events) {
      if (e.skipBook || e.t.id === excludeId) continue;
      if (e.rate != null) {
        rate = bal > 0 && rate > 0 ? (bal * rate + e.d * e.rate) / (bal + e.d) : e.rate;
        bal += e.d;
      } else {
        bal = Math.max(0, bal + e.d);
      }
    }
    return { currency: cur, rate, balance: Math.round(bal * 100) / 100 };
  },
  async updateSourceDetails(id, patch) {
    return unwrap(await supabase.from('sources').update(patch).eq('id', id));
  },
  // kind: 'payment' | 'deposit'. value: true 로 지정하면 같은 종류의 기존 지정은 자동 해제됨(사용자당 하나씩).
  async setPrimarySource(id, kind, value) {
    return unwrap(await supabase.rpc('set_primary_source', { p_source_id: id, p_kind: kind, p_value: value }));
  },

  // ---------- 분류·원천 기본값(관리자 > 기타 관리, 0078) ----------
  // 새로 가입한 회원에게 처음 만들어 줄 분류·원천. 분류/원천 관리 페이지가 admin 모드에서 이 API 를 쓴다.
  async listDefaultCategories(type) {
    let q = supabase.from('default_categories').select('*').order('sort_order').order('id');
    if (type) q = q.eq('type', type);
    return categoryTree(unwrap(await q));
  },
  async addDefaultCategory(type, name, emoji = '', color = '', locked = false, parentId = null) {
    let q = supabase.from('default_categories').select('sort_order').eq('type', type).order('sort_order', { ascending: false }).limit(1);
    q = parentId ? q.eq('parent_id', parentId) : q.is('parent_id', null);
    const existing = unwrap(await q);
    const next = (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('default_categories').insert({
      type, name, emoji: parentId ? '' : emoji, color: parentId ? '' : color, sort_order: next,
      ...(locked && !parentId ? { locked: true } : {}), ...(parentId ? { parent_id: parentId } : {}),
    }).select().single());
  },
  async updateDefaultCategory(id, patch) {
    return unwrap(await supabase.from('default_categories').update(patch).eq('id', id).select().single());
  },
  async deleteDefaultCategory(id) {
    return unwrap(await supabase.from('default_categories').delete().eq('id', id));
  },
  async reorderDefaultCategories(orderedIds) {
    await Promise.all(orderedIds.map((id, i) => supabase.from('default_categories').update({ sort_order: i }).eq('id', id)));
  },
  async listDefaultSources() {
    const flat = unwrap(await supabase.from('default_sources').select('*').order('sort_order').order('id'));
    const tops = flat.filter((s) => s.parent_id == null).map((t) => ({ ...t, children: flat.filter((c) => c.parent_id === t.id) }));
    return { tree: tops, flat };
  },
  async addDefaultSource(name, parentId = null, groupType = null) {
    let q = supabase.from('default_sources').select('sort_order').order('sort_order', { ascending: false }).limit(1);
    q = parentId ? q.eq('parent_id', parentId) : q.is('parent_id', null);
    const existing = unwrap(await q);
    const next = (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('default_sources').insert({
      name, parent_id: parentId, sort_order: next, ...(!parentId && groupType ? { group_type: groupType } : {}),
    }).select().single());
  },
  async updateDefaultSource(id, name, groupType) {
    return unwrap(await supabase.from('default_sources').update({ name, ...(groupType ? { group_type: groupType } : {}) }).eq('id', id).select().single());
  },
  async moveDefaultSource(id, parentId) {
    return unwrap(await supabase.from('default_sources').update({ parent_id: parentId }).eq('id', id));
  },
  async deleteDefaultSource(id) {
    return unwrap(await supabase.from('default_sources').delete().eq('id', id));
  },
  // 주결제/주입금수단 기본값: 같은 종류는 하나만(지정하면 나머지 해제)
  async setDefaultPrimarySource(id, kind, value) {
    const col = kind === 'payment' ? 'is_primary_payment' : kind === 'settle' ? 'is_primary_settle' : 'is_primary_deposit';
    if (value) unwrap(await supabase.from('default_sources').update({ [col]: false }).eq(col, true));
    return unwrap(await supabase.from('default_sources').update({ [col]: !!value }).eq('id', id));
  },

  // ---------- 장바구니(0111) ----------
  async listCartItems() {
    return unwrap(await supabase.from('cart_items').select('*').order('created_at', { ascending: false }));
  },
  async getCartItem(id) {
    return unwrap(await supabase.from('cart_items').select('*').eq('id', id).single());
  },
  async saveCartItem(id, p) {
    const row = {
      content: (p.content || '').trim(), planned_date: p.planned_date || null,
      category_id: p.category_id || null, category_name: p.category_name || '', category_emoji: p.category_emoji || '',
      link: (p.link || '').trim(), items: p.items || [], memo: (p.memo || '').trim(), updated_at: new Date().toISOString(),
      link_name: (p.link_name || '').trim(), show_thumb: !!p.show_thumb, thumb_url: p.thumb_url || '',
    };
    if (id) return unwrap(await supabase.from('cart_items').update(row).eq('id', id).select().single());
    return unwrap(await supabase.from('cart_items').insert(row).select().single());
  },
  async updateCartChecks(id, items) {
    return unwrap(await supabase.from('cart_items').update({ items }).eq('id', id));
  },
  async markCartPurchased(id, txId) {
    return unwrap(await supabase.from('cart_items').update({ purchased_tx_id: txId || null, purchased_at: new Date().toISOString() }).eq('id', id));
  },
  // 링크의 대표 이미지·제목(link-preview Edge Function). 실패하면 빈 값
  async linkPreview(url) {
    const { data, error } = await supabase.functions.invoke('link-preview', { body: { url } });
    if (error) throw new Error('썸네일을 불러오지 못했어요');
    return { image: data?.image || '', title: data?.title || '' };
  },
  // 구매 완료 → 구매 예정으로 되돌리기(가계부에 남긴 기록은 그대로, 연결만 해제)
  async unmarkCartPurchased(id) {
    return unwrap(await supabase.from('cart_items').update({ purchased_tx_id: null, purchased_at: null }).eq('id', id));
  },
  async deleteCartItem(id) {
    return unwrap(await supabase.from('cart_items').delete().eq('id', id));
  },

  // ---------- 화폐 설정(보조 화폐) ----------
  // 주 화폐(원화)는 행이 없고 항상 기본값으로 취급. 여기 목록은 "추가로 쓸 수 있는" 보조 화폐만 담는다.
  async listCurrencies() {
    return unwrap(await supabase.from('user_currencies').select('*').order('sort_order').order('id'));
  },
  async addCurrency(userId, code) {
    const existing = unwrap(await supabase.from('user_currencies').select('sort_order').order('sort_order', { ascending: false }).limit(1));
    const next = (existing[0]?.sort_order ?? -1) + 1;
    const { data, error } = await supabase.from('user_currencies').insert({ user_id: userId, code, sort_order: next }).select().single();
    if (error) throw new Error(error.code === '23505' ? '이미 추가된 화폐입니다.' : error.message);
    return data;
  },
  async deleteCurrency(id) {
    return unwrap(await supabase.from('user_currencies').delete().eq('id', id));
  },

  // ---------- 반복 수입/지출 ----------
  // 생성/삭제와 종료일 수정만 지원(그 외 필드 수정은 해제 후 재등록). 실제 거래 생성은 서버 pg_cron이 매일 수행.
  async listRecurringRules() {
    const rows = unwrap(await supabase.from('recurring_rules').select('*, group:groups(name, owner_id, category), member:group_members!member_id(nickname)').eq('active', true).order('created_at', { ascending: false }));
    return rows.map((r) => ({ ...r, group_name: r.group?.name || null }));
  },
  // 내보내기: 비활성(해제된) 규칙도 포함한 전체 목록
  async listAllRecurringRules() {
    return unwrap(await supabase.from('recurring_rules').select('*').order('created_at', { ascending: false }));
  },
  // 규칙을 삭제하면 연결된 과거 거래의 recurring_id 는 자동으로 null 이 됨(on delete set null) — 과거 내역은 유지.
  async deleteRecurringRule(id) {
    return unwrap(await supabase.from('recurring_rules').delete().eq('id', id));
  },
  // 반복 종료일 설정/해제. 값이 있으면 그 날짜까지만(포함) 반복 생성(서버 함수에서 체크).
  async getRecurringRule(id) {
    return unwrap(await supabase.from('recurring_rules').select('*').eq('id', id).single());
  },
  async updateRecurringRule(id, patch) {
    return unwrap(await supabase.from('recurring_rules').update(patch).eq('id', id).select().single());
  },
  async updateRecurringRuleEndDate(id, endDate) {
    return unwrap(await supabase.from('recurring_rules').update({ end_date: endDate || null }).eq('id', id).select().single());
  },
  // 영업일 보정: 'none' | 'before'(전 영업일) | 'after'(후 영업일). 월/연 반복에만 의미가 있음.
  async updateRecurringRuleBusinessDay(id, rule) {
    return unwrap(await supabase.from('recurring_rules').update({ business_day_rule: rule }).eq('id', id).select().single());
  },
  // 과거 날짜로 반복을 새로 걸었을 때 밀린 회차를 한 번에 생성(시작일 다음날 ~ 오늘). 생성 개수 반환.
  async backfillRecurringRule(ruleId) {
    const { data, error } = await supabase.rpc('backfill_recurring_rule', { p_rule_id: ruleId });
    if (error) throw new Error(error.message);
    // 오늘까지 처리했음을 표시 — 매일 자동 실행의 "놓친 회차 따라잡기"가 같은 기간을 다시 훑지 않게(0060)
    await supabase.rpc('mark_recurring_rule_run', { p_rule_id: ruleId }); // 실패(마이그레이션 전)해도 무시 — 오류는 반환값으로만 옴
    // 화폐가 다른 이체 회차의 입금 금액을 실시간 환율로 채움
    await fillMissingTransferToAmounts().catch(() => {});
    return data;
  },

  // ---------- 트랜잭션 ----------
  async listTransactions({ month, groupId = null }) {
    const { start, endExclusive } = monthBounds(month);
    let q = supabase.from('transactions').select(TX_SELECT).gte('date', start).lt('date', endExclusive)
      .order('date', { ascending: false }).order('id', { ascending: false });
    if (groupId) q = q.eq('group_id', groupId);
    // 개인 가계부 화면: 보통 group_id 가 없는 내 항목만 보여주되, 그룹 내에서 설정한 반복 항목은
    // (반복 설정을 건 그룹 거래 자체 포함) 그룹 카드 스타일로 개인 가계부에도 함께 노출
    else q = q.or('group_id.is.null,recurring_id.not.is.null');
    return flattenTx(unwrap(await q));
  },
  // 내보내기: 개인 가계부(그룹에 속하지 않은 내 항목) 전체. 반복 설정이 걸려 개인 화면에도
  // 함께 노출되는 그룹 거래는 가계부 내보내기 범위가 아니라 "그룹" 범위에서 다루므로 제외.
  async listAllPersonalTransactions(userId) {
    return flattenTx(unwrap(await supabase.from('transactions').select(TX_SELECT)
      .is('group_id', null).eq('user_id', userId)
      .order('date', { ascending: false }).order('id', { ascending: false }).limit(20000)));
  },
  // 그룹 내역 탭(정산형 등): 월 이동 없이 전체 기간을 한 번에 불러와 월별로 묶어 보여줄 때 사용
  async listGroupTransactionsAll(groupId) {
    const rows = unwrap(await supabase.from('transactions').select(TX_SELECT).eq('group_id', groupId)
      .order('date', { ascending: false }).order('id', { ascending: false }).limit(2000));
    return flattenTx(rows);
  },

  // 개인 가계부: 개인 항목 + 내가 속한 그룹 항목(반영)
  async listLedger({ month, userId }) {
    const { start, endExclusive } = monthBounds(month);
    const rows = unwrap(await supabase.from('transactions').select(TX_SELECT)
      .gte('date', start).lt('date', endExclusive)
      .order('date', { ascending: false }).order('id', { ascending: false }));
    await fillMissingTransferToAmounts(rows).catch(() => {}); // 입금 금액이 빈 환전 기록이 남아 있으면 채움
    return this.attachExcluded(await this.attachOnnuri(await this.attachSubscriptionPeriods(sortByTouched(flattenTx(hideOthersSettlementPayments(rows, userId))))));
  },
  // 구독 그룹의 결제/입금이 가계부에 반영된 항목에 회차(몇 회분) 정보를 붙인다.
  // 가계부 행에는 회차가 없어서 원본(subscription_payments/deposits)에서 가져오며,
  // 회차 개념이 없는 정산 그룹 등은 제외하고 카테고리가 '구독'인 그룹만 대상으로 한다.
  // 조회에 실패해도 가계부 표시는 막지 않도록 원래 행을 그대로 돌려준다.
  async attachSubscriptionPeriods(rows) {
    const idsOf = (type) => [...new Set(rows.filter((r) => r.origin_type === type && r.origin_id != null).map((r) => r.origin_id))];
    const payIds = idsOf('payment');
    const depIds = idsOf('deposit');
    if (!payIds.length && !depIds.length) return rows;
    try {
      const [pays, deps] = await Promise.all([
        payIds.length ? supabase.from('subscription_payments').select('id, periods, group_id').in('id', payIds) : { data: [] },
        depIds.length ? supabase.from('subscription_deposits').select('id, periods, group_id').in('id', depIds) : { data: [] },
      ]);
      const src = [
        ...(pays.data || []).map((x) => ({ ...x, type: 'payment' })),
        ...(deps.data || []).map((x) => ({ ...x, type: 'deposit' })),
      ];
      const groupIds = [...new Set(src.map((x) => x.group_id))];
      if (!groupIds.length) return rows;
      const { data: groups } = await supabase.from('groups').select('id, category').in('id', groupIds);
      const subGroups = new Set((groups || []).filter((g) => g.category === '구독').map((g) => g.id));
      const periods = {};
      src.forEach((x) => { if (subGroups.has(x.group_id)) periods[`${x.type}:${x.id}`] = Math.max(Number(x.periods) || 1, 1); });
      return rows.map((r) => {
        const n = periods[`${r.origin_type}:${r.origin_id}`];
        return n ? { ...r, periods: n } : r;
      });
    } catch (e) {
      console.error(e);
      return rows;
    }
  },

  async getTransaction(id) {
    return currentNames(unwrap(await supabase.from('transactions').select(TX_SELECT).eq('id', id).single()));
  },

  // 전체 기간 검색 (개인+참여그룹, RLS 범위). 구조 필터는 서버, 텍스트는 화면에서.
  async searchTransactions({ from, to, type, category, source, userId } = {}) {
    // 전체 기간 검색도 빠짐없이: 서버 한 번 응답 한도(1000건) 단위로 끝까지 이어서 조회
    const PAGE = 1000;
    const all = [];
    for (let offset = 0; ; offset += PAGE) {
      let query = supabase.from('transactions').select(TX_SELECT)
        .order('date', { ascending: false }).order('id', { ascending: false }).range(offset, offset + PAGE - 1);
      if (from) query = query.gte('date', from);
      if (to) query = query.lte('date', to);
      if (type === 'income' || type === 'expense' || type === 'transfer') query = query.eq('type', type);
      if (category) query = query.eq('category_name', category);
      if (source) query = query.eq('source_name', source);
      const rows = unwrap(await query);
      all.push(...rows);
      if (rows.length < PAGE || all.length >= 20000) break;
    }
    return this.attachExcluded(await this.attachOnnuri(await this.attachSubscriptionPeriods(sortByTouched(flattenTx(hideOthersSettlementPayments(all, userId))))));
  },

  // 대표 "내용" 입력창의 자동완성 후보: 과거에 쓴 내용(중복 제거, 최신순)
  async listContentSuggestions(userId) {
    const rows = unwrap(await supabase.from('transactions').select('content')
      .eq('user_id', userId).neq('content', '')
      .order('date', { ascending: false }).order('id', { ascending: false }).limit(500));
    const seen = new Set(); const out = [];
    for (const r of rows || []) {
      const c = (r.content || '').trim();
      if (c && !seen.has(c)) { seen.add(c); out.push(c); if (out.length >= 100) break; }
    }
    return out;
  },
  // 항목(영수증형 표) "항목명" 입력창의 자동완성 후보: 최근 기록들의 items[].name 을 모아
  // 중복 없이 최신순으로. content 와 달리 items 는 jsonb 배열이라 클라이언트에서 펼쳐서 모은다.
  async listItemNameSuggestions(userId) {
    const rows = unwrap(await supabase.from('transactions').select('items')
      .eq('user_id', userId).not('items', 'is', null)
      .order('date', { ascending: false }).order('id', { ascending: false }).limit(300));
    const seen = new Set(); const out = [];
    outer:
    for (const r of rows || []) {
      for (const it of (Array.isArray(r.items) ? r.items : [])) {
        const n = (it?.name || '').trim();
        if (n && !seen.has(n)) { seen.add(n); out.push(n); if (out.length >= 100) break outer; }
      }
    }
    return out;
  },

  // ---------- 정산 ----------
  // 정산 대상 선택용: 최근 개인 지출 목록 (기본 최근 120일)
  async listRecentExpenses(userId, { days = 120, includeId = null } = {}) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - days);
    const since = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const rows = unwrap(await supabase.from('transactions')
      .select('id, date, amount, content, category_name, category_emoji')
      .eq('user_id', userId).is('group_id', null).eq('type', 'expense')
      .gte('date', since).order('date', { ascending: false }).order('id', { ascending: false }));
    // 편집 중인 대상(여러 건일 수 있음)이 기간 밖이면 포함
    const missing = [].concat(includeId ?? []).map(Number).filter((v) => v && !rows.some((r) => r.id === v));
    if (missing.length) {
      const extra = unwrap(await supabase.from('transactions')
        .select('id, date, amount, content, category_name, category_emoji').in('id', missing));
      rows.unshift(...(extra || []));
    }
    return rows;
  },
  // 정산(수입) 기록 전체 — 대상이 하나면 settlement_target_id, 여러 개면 items[].targetId 로 표시된다.
  async listSettlementIncomeRows() {
    const rows = unwrap(await supabase.from('transactions')
      .select('id, date, amount, settlement_target_id, items')
      .eq('type', 'income').or('settlement_target_id.not.is.null,items.not.is.null')
      .order('date', { ascending: true }).order('id', { ascending: true }));
    return (rows || []).filter(isSettlementIncome);
  },
  // 대상 지출 id 들에 매겨진 정산(수입) 합계 맵 { targetId: sum }
  async settlementsByTarget(expenseIds) {
    if (!expenseIds || !expenseIds.length) return {};
    const want = new Set(expenseIds.map(Number));
    const rows = await this.listSettlementIncomeRows();
    const map = {};
    rows.forEach((r) => settlementAllocations(r).allocs.forEach(({ tid, amt }) => {
      if (want.has(tid)) map[tid] = (map[tid] || 0) + amt;
    }));
    return map;
  },
  // 정산 수입 건별 초과분(수입으로 계상되는 금액) 맵 { 정산수입행ID: 초과분 }
  // 한 지출에 여러 정산 수입이 걸린 경우 날짜순으로 지출액을 먼저 소진시키고, 남는 만큼을 각 건의 초과분으로 계상
  // → 초과분이 지출 월이 아니라 '정산 수입이 들어온 달'의 수입으로 잡히도록 함.
  // 정산 대상 여러 건을 한 기록에 담은 경우 대상별 금액을 각각 소진시키고, 합계를 대상 금액 합보다
  // 크게 적은 차액은 그대로 초과분이 된다.
  async settlementExcessByRow() {
    const rows = await this.listSettlementIncomeRows();
    const allocsByRow = rows.map((r) => ({ r, ...settlementAllocations(r) }));
    const ids = [...new Set(allocsByRow.flatMap((x) => x.allocs.map((a) => a.tid)))];
    if (!ids.length) return {};
    const targets = unwrap(await supabase.from('transactions').select('id, amount').in('id', ids));
    const remaining = {};
    (targets || []).forEach((t) => { remaining[t.id] = Number(t.amount); });
    const excessMap = {};
    allocsByRow.forEach(({ r, allocs, extra }) => {
      let excess = extra;
      allocs.forEach(({ tid, amt }) => {
        const rem = remaining[tid] || 0;
        const consumed = Math.min(rem, amt);
        excess += amt - consumed;
        remaining[tid] = rem - consumed;
      });
      excessMap[r.id] = excess;
    });
    return excessMap;
  },

  async saveTransaction({ id, userId, payload, sourcesFlat }) {
    const category_name = payload.category_name ?? '';
    const source_name = payload.source_name !== undefined
      ? payload.source_name
      : sourceName(sourcesFlat || [], payload.source_id);
    const base = {
      type: payload.type,
      date: payload.date,
      amount: payload.amount,
      category_id: payload.category_id || null,
      category_name,
      category_emoji: payload.category_emoji ?? '',
      category_color: payload.category_color ?? '',
      source_id: payload.source_id || null,
      source_name,
      ...(payload.type === 'transfer' ? { to_source_id: payload.to_source_id || null, to_source_name: payload.to_source_name || '' } : {}),
      // 이체 입금 쪽 금액·화폐(0115) — 폼이 값을 보낼 때만
      ...(payload.type === 'transfer' && payload.to_amount !== undefined ? { to_amount: payload.to_amount ?? null, to_currency: payload.to_currency || null } : {}),
      content: (payload.content || '').trim(),
      memo: (payload.memo || '').trim(),
      items: payload.items ?? null,
      settlement_target_id: payload.settlement_target_id ?? null,
      input_currency: payload.input_currency || '',
      input_amount: payload.input_currency ? payload.input_amount ?? null : null,
      fx_rate: payload.input_currency ? payload.fx_rate ?? null : null,
      // 카드 실적 제외(0068) — 폼이 값을 보낼 때만 저장
      ...(payload.exclude_performance !== undefined ? { exclude_performance: !!payload.exclude_performance } : {}),
      // 온누리 가맹점(0086) — 폼이 값을 보낼 때만(차감액은 아래에서 계산)
      ...(payload.onnuri !== undefined ? await this.onnuriFields(!!payload.onnuri) : {}),
      // 다른 사람(공동 총무) 결제를 대신 입력: 온누리 차감 원천은 그 사람의 디지털 온누리(0124)
      ...(payload.onnuri && payload.onnuri_source_id !== undefined ? { onnuri_source_id: payload.onnuri_source_id } : {}),
      // 결제 대금 기록의 카드·청구 기간(0090·0091) — 폼이 값을 보낼 때만
      ...(payload.card_bill_source_id !== undefined ? {
        card_bill_source_id: payload.card_bill_source_id, card_bill_period_start: payload.card_bill_period_start ?? null, card_bill_period_end: payload.card_bill_period_end ?? null,
      } : {}),
      // 결제자(0121, 공동 총무가 있는 정산 그룹 결제) — 폼이 값을 보낼 때만
      ...(payload.payer_member_id !== undefined ? { payer_member_id: payload.payer_member_id, payer_external: !!payload.payer_external } : {}),
      // 할부 회차(0075) — 할부로 새로 만들 때만
      ...(payload.installment_total ? { installment_no: payload.installment_no, installment_total: payload.installment_total, installment_group: payload.installment_group || null } : {}),
    };

    // 반복 설정을 새로 켠 경우: 규칙을 먼저 만들고 이 거래에 연결(규칙의 시작일 = 이 거래의 날짜)
    let recurring_id;
    if (payload.recurrence) {
      const r = payload.recurrence;
      const rule = unwrap(await supabase.from('recurring_rules').insert({
        user_id: userId, group_id: payload.group_id || null, type: payload.type, amount: payload.amount,
        category_id: base.category_id, category_name: base.category_name,
        category_emoji: base.category_emoji, category_color: base.category_color,
        source_id: base.source_id, source_name: base.source_name,
        ...(payload.type === 'transfer' ? { to_source_id: base.to_source_id, to_source_name: base.to_source_name } : {}),
        content: base.content, memo: base.memo,
        // 보조 화폐 입력·항목도 규칙에 보관(반복 관리 카드 표시 + 자동 기록에 그대로 반영 — 0064).
        // 정산 대상이 담긴 항목은 회차마다 같은 정산이 반복되면 안 되므로 제외.
        ...(base.input_currency ? { input_currency: base.input_currency, input_amount: base.input_amount, fx_rate: base.fx_rate } : {}),
        ...((Array.isArray(base.items) && base.items.length && !base.items.some((it) => it?.targetId != null)) ? { items: base.items } : {}),
        ...(base.exclude_performance ? { exclude_performance: true } : {}),
        // 정산 그룹 결제의 결제자(0122) — 자동 생성되는 회차도 같은 결제자로
        ...(payload.payer_member_id ? { payer_member_id: payload.payer_member_id } : {}),
        start_date: r.start_date || payload.date,
        freq_unit: r.freq_unit, freq_interval: r.freq_interval, weekdays: r.weekdays || [], label: r.label, business_day_rule: r.business_day_rule || 'none', anchor_day: r.anchor_day ?? null,
      }).select().single());
      recurring_id = rule.id;
    }

    let saved;
    if (id) {
      // 수정 화면에서 저장하면(내용이 같아도) 같은 날짜 안에서 맨 위로
      const patch = { ...base, touched_at: new Date().toISOString(), ...(recurring_id ? { recurring_id } : {}), ...(payload.payer_user_id ? { user_id: payload.payer_user_id } : {}) };
      saved = unwrap(await supabase.from('transactions').update(patch).eq('id', id).select(TX_SELECT).single());
    } else {
      // 결제자가 다른 회원(공동 총무/총무)이면 그 사람 가계부 기록으로
      const insert = { ...base, user_id: payload.payer_user_id || userId, created_by: userId, group_id: payload.group_id || null, ...(recurring_id ? { recurring_id } : {}) };
      saved = unwrap(await supabase.from('transactions').insert(insert).select(TX_SELECT).single());
    }
    // 과거 날짜로 반복을 새로 걸었고 사용자가 일괄 생성을 선택한 경우: 밀린 회차를 한 번에 생성
    if (recurring_id && payload.backfillPast) await this.backfillRecurringRule(recurring_id);
    return saved;
  },
  // ---------- 이체 수수료(연결된 지출 기록) ----------
  // 이체 기록에 수수료를 추가하면, 별도의 지출 기록(분류=수수료, 원천=출금 원천과 동일)이
  // 함께 생기고 linked_transaction_id 로 이체 기록과 연결된다(이체 기록 삭제 시 함께 삭제됨).
  async getLinkedFee(transferId) {
    return unwrap(await supabase.from('transactions').select(TX_SELECT).eq('linked_transaction_id', transferId).maybeSingle());
  },
  async saveLinkedFee({ id, userId, transferId, date, content, amount, source_id, source_name }) {
    const base = {
      type: 'expense', date, amount,
      category_id: null, category_name: '수수료', category_emoji: '', category_color: '',
      source_id: source_id || null, source_name: source_name || '',
      content: (content || '').trim(), memo: '',
      linked_transaction_id: transferId,
    };
    if (id) return unwrap(await supabase.from('transactions').update(base).eq('id', id).select(TX_SELECT).single());
    return unwrap(await supabase.from('transactions').insert({ ...base, user_id: userId, created_by: userId }).select(TX_SELECT).single());
  },
  async deleteLinkedFee(id) {
    return unwrap(await supabase.from('transactions').delete().eq('id', id));
  },

  async deleteTransaction(id) {
    return unwrap(await supabase.from('transactions').delete().eq('id', id));
  },
  // 할부 기록 전체 삭제: 같은 묶음(installment_group)의 기록을 모두 지운다.
  // 묶음 값이 없는 예전 할부 기록은 같은 개월 수·내용·분류·원천의 할부 기록을 한 묶음으로 본다.
  async deleteInstallmentGroup(t) {
    if (!t?.installment_total) return this.deleteTransaction(t.id);
    return unwrap(await installmentGroupFilter(supabase.from('transactions').delete(), t));
  },
  // 같은 할부 묶음의 회차들(회차 순) — 기록 수정 화면의 누적 결제 금액 표시용
  async listInstallmentParts(t) {
    if (!t?.installment_total) return [];
    return unwrap(await installmentGroupFilter(supabase.from('transactions').select('id, installment_no, amount'), t).order('installment_no', { ascending: true }));
  },
  // 할부 선결제(이후 회차 삭제): 이 회차와 그 뒤 회차를 지우고, 지운 금액을 바로 앞 회차에 더한다.
  // 회차 표시(n/N)와 할부 총 금액은 그대로(예: 30만 원 3개월에서 3/3 삭제 → 2/3 회차가 20만 원).
  async deleteInstallmentAfter(t) {
    if (!t?.installment_total) return this.deleteTransaction(t.id);
    if (t.installment_no <= 1) return this.deleteInstallmentGroup(t);
    const parts = unwrap(await installmentGroupFilter(supabase.from('transactions').select('*'), t).order('installment_no', { ascending: true }));
    const removed = parts.filter((p) => p.installment_no >= t.installment_no);
    const prev = parts.filter((p) => p.installment_no < t.installment_no).pop();
    const moved = removed.reduce((s, p) => s + Number(p.amount), 0);
    if (removed.length) unwrap(await supabase.from('transactions').delete().in('id', removed.map((p) => p.id)));
    if (prev && moved) {
      const amt = Number(prev.amount) + moved;
      const ratio = Number(prev.amount) > 0 ? amt / Number(prev.amount) : 1;
      unwrap(await supabase.from('transactions').update({
        amount: amt,
        ...(Array.isArray(prev.items) && prev.items.length === 1 ? { items: [{ ...prev.items[0], qty: 1, amount: amt, ...(prev.items[0].input_amount != null ? { input_amount: Math.round(prev.items[0].input_amount * ratio * 100) / 100 } : {}) }] } : {}),
        ...(prev.input_amount != null ? { input_amount: Math.round(prev.input_amount * ratio * 100) / 100 } : {}),
      }).eq('id', prev.id));
    }
  },
  // 할부 개월 수 수정: 묶음 전체 금액 합계를 새 개월 수로 다시 나눠(1회차 = 몫 + 나머지) 일괄 수정하고,
  // 늘어난 회차는 마지막 기록을 복사해 한 달씩 추가, 줄어든 회차는 삭제한다.
  // t: 방금 저장한 회차 기록(수정 화면의 값). 1회차 날짜를 기준으로 새 회차 날짜를 정한다.
  // newTotal = 1 이면 1회차 기록에 전체 금액을 담아 일시불(일반 기록)로 되돌린다.
  async resizeInstallment(t, newTotal) {
    const parts = unwrap(await installmentGroupFilter(supabase.from('transactions').select('*'), t).order('installment_no', { ascending: true }));
    if (!parts.length) return;
    const group = t.installment_group || newUuid();
    const total = parts.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    const per = Math.floor(total / newTotal);
    const amtOf = (no) => (no === 1 ? total - per * (newTotal - 1) : per);
    const first = parts.find((p) => p.installment_no === 1);
    const baseDate = first ? first.date : addMonthsClamped(t.date, -(t.installment_no - 1));
    const scaled = (p, amt) => {
      const ratio = Number(p.amount) > 0 ? amt / Number(p.amount) : 1;
      return {
        amount: amt, installment_total: newTotal, installment_group: group,
        ...(Array.isArray(p.items) && p.items.length === 1 ? { items: [{ ...p.items[0], qty: 1, amount: amt, ...(p.items[0].input_amount != null ? { input_amount: Math.round(p.items[0].input_amount * ratio * 100) / 100 } : {}) }] } : {}),
        ...(p.input_amount != null ? { input_amount: Math.round(p.input_amount * ratio * 100) / 100 } : {}),
      };
    };
    const byNo = new Map(parts.map((p) => [p.installment_no, p]));
    // 줄어든 회차 삭제
    const removeIds = parts.filter((p) => p.installment_no > newTotal).map((p) => p.id);
    if (removeIds.length) unwrap(await supabase.from('transactions').delete().in('id', removeIds));
    const template = parts.filter((p) => p.installment_no <= newTotal).pop() || t;
    for (let no = 1; no <= newTotal; no++) {
      const amt = amtOf(no);
      const p = byNo.get(no);
      if (p) {
        // 1개월로 바꾸면 일시불: 할부 표시(회차·묶음)를 지워 일반 기록으로
        const patch = newTotal === 1 ? { ...scaled(p, amt), installment_no: null, installment_total: null, installment_group: null } : scaled(p, amt);
        unwrap(await supabase.from('transactions').update(patch).eq('id', p.id));
      } else {
        const { id: _id, created_at: _c, updated_at: _u, recurring_id: _r, linked_transaction_id: _l, ...rest } = template;
        unwrap(await supabase.from('transactions').insert({
          ...rest, ...scaled(template, amt), date: addMonthsClamped(baseDate, no - 1), installment_no: no,
          ...(newTotal === 1 ? { installment_no: null, installment_total: null, installment_group: null } : {}),
        }));
      }
    }
  },
  // 가계부 선택 모드의 일괄 수정(내용/날짜/분류/원천): 그룹 결제·입금 미러 항목 여부와 무관하게
  // transactions 테이블 자체만 직접 갱신한다(일괄 수정은 단순 표시값 변경이라 원본 구독/정산 데이터와
  // 동기화할 필요가 없음 — 다만 삭제는 원본까지 지워야 해서 deletePayment/deleteDeposit 를 그대로 씀).
  async bulkUpdateTransactions(ids, patch) {
    return unwrap(await supabase.from('transactions').update(patch).in('id', ids));
  },

  // ---------- 즐겨찾기(자주 쓰는 기록 템플릿) ----------
  async listFavoriteTransactions(userId) {
    return unwrap(await supabase.from('favorite_transactions').select('*').eq('user_id', userId).order('created_at', { ascending: false }));
  },
  async addFavoriteTransaction(userId, payload) {
    return unwrap(await supabase.from('favorite_transactions').insert({ ...payload, user_id: userId }).select().single());
  },
  async deleteFavoriteTransaction(id) {
    return unwrap(await supabase.from('favorite_transactions').delete().eq('id', id));
  },

  // ---------- 그룹 ----------
  async listGroups(userId) {
    // 내가 멤버인 그룹만 RLS로 노출됨
    const groups = unwrap(await supabase.from('groups').select('*, owner:profiles!groups_owner_id_fkey(display_name), group_members(count)')
      .order('created_at', { ascending: false }));
    // 내가 공동 총무인 그룹(0121) — 목록의 "공동 총무" 배지
    // 내 멤버 행: 공동 총무 여부 + 내 종료일자(지나면 그룹 목록에서 종료된 그룹처럼)
    const { data: myRows } = await supabase.from('group_members').select('group_id, co_leader, start_date, end_date').eq('user_id', userId);
    const coSet = new Set((myRows || []).filter((r) => r.co_leader).map((r) => r.group_id));
    const myEnd = Object.fromEntries((myRows || []).filter((r) => r.end_date).map((r) => [r.group_id, r.end_date]));
    const myStart = Object.fromEntries((myRows || []).filter((r) => r.start_date).map((r) => [r.group_id, r.start_date]));
    return groups.map((g) => ({
      ...g,
      owner_name: g.owner?.display_name || '',
      member_count: g.group_members?.[0]?.count ?? 0,
      my_co_leader: coSet.has(g.id),
      my_end_date: myEnd[g.id] || null,
      my_start_date: myStart[g.id] || null,
    }));
  },
  // 내보내기: 내가 속한 그룹(소유/멤버)의 메타데이터와 멤버 목록만(결제·입금·공금 등 다른
  // 멤버와 공유되는 활동 내역은 한 사람 소유로 보기 어려워 내보내기 범위에서 제외).
  async listMyGroupsExport() {
    const groups = unwrap(await supabase.from('groups').select('*').order('created_at', { ascending: false }));
    const ids = groups.map((g) => g.id);
    const group_members = ids.length ? unwrap(await supabase.from('group_members').select('*').in('group_id', ids)) : [];
    return { groups, group_members };
  },
  async createGroup(userId, { name, description, category, category_emoji, color, start_date, end_date, nickname }) {
    const g = unwrap(await supabase.from('groups').insert({
      name, description: description || '', category, category_emoji: category_emoji || '', color: color || '', owner_id: userId,
      start_date: start_date || null, end_date: end_date || null,
    }).select().single());
    unwrap(await supabase.from('group_members').insert({
      // 총무/총대 본인의 시작일자도 그룹 시작일자와 같게
      group_id: g.id, user_id: userId, role: 'owner', nickname: (nickname || '').trim(),
      // 그룹 시작일자(없으면 만든 날)
      start_date: start_date || new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10), end_date: end_date || null,
    }));
    return g;
  },
  async updateGroup(id, patch) {
    const g = unwrap(await supabase.from('groups').update({
      name: patch.name?.trim(), description: (patch.description || '').trim(),
      category: patch.category, category_emoji: patch.category_emoji || '', color: patch.color || '',
      start_date: patch.start_date || null, end_date: patch.end_date || null,
    }).eq('id', id).select().single());
    // 총무/총대(그룹을 만든 사람)의 시작일자는 그룹 시작일자와 같게
    if (patch.start_date) {
      await supabase.from('group_members').update({ start_date: patch.start_date }).eq('group_id', id).eq('role', 'owner');
    }
    // 그룹 종료일자보다 늦거나 비어 있는 멤버 종료일자, 그룹 시작일자보다 이른 멤버 시작일자는
    // DB 가 그룹 기간에 맞춤(0130) — 더 이른 종료일자를 가진 멤버는 그대로 둠
    return g;
  },

  // ---------- 그룹 카테고리 (사용자별 선택지, 이름만 관리 — 이모지/색상은 그룹마다 독립 설정) ----------
  async listGroupCategories() {
    return unwrap(await supabase.from('group_categories').select('*').order('sort_order').order('id'));
  },
  async addGroupCategory(userId, name) {
    const existing = unwrap(await supabase.from('group_categories').select('sort_order').order('sort_order', { ascending: false }).limit(1));
    const next = (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('group_categories').insert({ user_id: userId, name, sort_order: next }).select().single());
  },
  async updateGroupCategory(id, { name, oldName }) {
    const gc = unwrap(await supabase.from('group_categories').update({ name }).eq('id', id).select().single());
    // 이 카테고리를 쓰는 (내가 소유한) 기존 그룹의 이름도 함께 갱신
    if (oldName) {
      await supabase.from('groups').update({ category: gc.name }).eq('category', oldName);
    }
    return gc;
  },
  async deleteGroupCategory(id) {
    return unwrap(await supabase.from('group_categories').delete().eq('id', id));
  },
  async reorderGroupCategories(orderedIds) {
    await Promise.all(orderedIds.map((id, i) => supabase.from('group_categories').update({ sort_order: i }).eq('id', id)));
  },
  async getGroup(id) {
    const group = unwrap(await supabase.from('groups').select('*, owner:profiles!groups_owner_id_fkey(display_name)').eq('id', id).single());
    const rows = unwrap(await supabase.from('group_members')
      .select('*, profiles(username, display_name)') // *: external_username(0074) 이전 DB에서도 동작
      .eq('group_id', id));
    // 메모는 총무/총대만 조회 가능(RLS). 아니면 빈 결과.
    const notes = {};
    (unwrap(await supabase.from('group_member_notes').select('member_id, memo').eq('group_id', id)) || [])
      .forEach((n) => { notes[n.member_id] = n.memo; });
    // 멤버가 수락하며 정한 닉네임(self_nickname, 0097)은 총무/총대가 아닌 멤버들에게 보임.
    // 총무/총대에게는 본인이 정한 닉네임(nickname) 그대로.
    const { data: sess } = await supabase.auth.getSession();
    const viewerIsOwner = sess?.session?.user?.id === group.owner_id;
    const members = rows.map((m) => ({
      id: m.id, group_id: group.id, user_id: m.user_id, role: m.role, co_leader: !!m.co_leader,
      nickname: (!viewerIsOwner && m.self_nickname) || m.nickname || m.profiles?.display_name || '멤버',
      owner_nickname: m.nickname || '', self_nickname: m.self_nickname || '',
      withdraw_source_id: m.withdraw_source_id ?? null,
      deposit_source_id: m.deposit_source_id ?? null, // 정산 수단(총무·공동 총무), 공금 그룹은 내 공금 통장(0132)
      settle_source_id: m.deposit_source_id ?? null, // (공동 총무 정산 수단 — 예전 이름 호환)
      username: m.profiles?.username || null,
      external_username: m.external_username || null, // 외부 멤버로 추가된 회원의 표시용 아이디
      is_account: !!m.user_id,
      pending: m.status === 'pending', // 아이디를 연결해 초대했지만 아직 수락 전
      start_date: m.start_date, end_date: m.end_date, contact: m.contact,
      next_due_override: m.next_due_override, settlement_override: m.settlement_override,
      memo: notes[m.id] || '',
    })).sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : (a.nickname || '').localeCompare(b.nickname || '')));
    return { group: { ...group, owner_name: group.owner?.display_name || '' }, members };
  },
  // externalUsername: 회원이지만 초대하지 않고 외부 멤버로 추가할 때 카드에 보여줄 아이디(표시용)
  async addMember(groupId, { nickname, start_date, end_date, contact, memo, username, externalUsername }) {
    let user_id = null;
    let extUsername = (externalUsername || '').trim() || null;
    if (username && username.trim()) {
      // select('*'): 그룹 초대 허용(allow_group_invite) 칸이 없던 DB(0073 이전)에서도 동작하도록
      const prof = unwrap(await supabase.from('profiles').select('*').eq('username', username.trim()).maybeSingle());
      if (!prof) throw new Error('해당 아이디의 사용자를 찾을 수 없습니다.');
      if (prof.status !== 'approved') throw new Error('승인된 사용자만 연결할 수 있습니다.');
      // 그룹 초대를 허용하지 않은 회원은 초대장 없이 외부 멤버로 추가(이미 친구여도 동일)
      if (prof.allow_group_invite === false) extUsername = prof.username;
      else {
        const exists = unwrap(await supabase.from('group_members').select('id').eq('group_id', groupId).eq('user_id', prof.id).maybeSingle());
        if (exists) throw new Error('이미 멤버로 추가된 계정입니다.');
        user_id = prof.id;
      }
    }
    const row = unwrap(await supabase.from('group_members').insert({
      group_id: groupId, user_id, role: 'member',
      nickname: (nickname || '').trim(),
      start_date: start_date || null, end_date: end_date || null,
      contact: (contact || '').trim() || null,
      // 아이디를 연결한 초대는 받은 사람이 수락해야 실제 멤버가 됨(알림에서 수락/거절).
      status: user_id ? 'pending' : 'active',
      ...(!user_id && extUsername ? { external_username: extUsername } : {}),
    }).select('id').single());
    if (memo && memo.trim()) {
      unwrap(await supabase.from('group_member_notes').insert({ member_id: row.id, group_id: groupId, memo: memo.trim() }));
    }
    if (user_id) {
      const group = unwrap(await supabase.from('groups').select('name, category').eq('id', groupId).maybeSingle());
      const vars = { group_name: group?.name || '', group_id: groupId };
      const link = `/groups/${groupId}`;
      this.notifyUser(user_id, 'group_invite', vars, link, { member_id: row.id }).catch(() => {});
      this.sendPushBestEffort(user_id, 'group_invite', vars, link);
      // 공금 통장 자동 추가는 수락 시점(respondToGroupInvite)으로 옮겨졌음
    }
    return row;
  },
  // 초대 없이 외부 멤버로 추가했던 회원(external_username 이 남아 있는 멤버)을 뒤늦게 초대.
  // 그 아이디의 회원 계정을 연결하고 초대 대기(pending)로 바꾼 뒤 초대 알림을 보낸다.
  async inviteExternalMember(groupId, member) {
    const username = (member.external_username || '').trim();
    if (!username) throw new Error('초대할 회원 아이디가 없습니다.');
    const prof = unwrap(await supabase.from('profiles').select('*').eq('username', username).maybeSingle());
    if (!prof || prof.status !== 'approved') throw new Error('해당 아이디의 회원을 찾을 수 없습니다.');
    if (prof.allow_group_invite === false) throw new Error(`${member.nickname} 님은 그룹 초대 비허용 상태입니다`);
    const exists = unwrap(await supabase.from('group_members').select('id').eq('group_id', groupId).eq('user_id', prof.id).maybeSingle());
    if (exists) throw new Error('이미 멤버로 연결된 계정입니다.');
    unwrap(await supabase.from('group_members').update({ user_id: prof.id, status: 'pending' }).eq('id', member.id));
    const group = unwrap(await supabase.from('groups').select('name, category').eq('id', groupId).maybeSingle());
    const vars = { group_name: group?.name || '', group_id: groupId };
    const link = `/groups/${groupId}`;
    this.notifyUser(prof.id, 'group_invite', vars, link, { member_id: member.id }).catch(() => {});
    this.sendPushBestEffort(prof.id, 'group_invite', vars, link);
  },
  async updateMember(memberId, groupId, patch) {
    const upd = {
      nickname: (patch.nickname || '').trim(),
      start_date: patch.start_date || null, end_date: patch.end_date || null,
      contact: (patch.contact || '').trim() || null,
    };
    if ('next_due_override' in patch) upd.next_due_override = patch.next_due_override || null;
    if ('co_leader' in patch) upd.co_leader = !!patch.co_leader; // 공동 총무/총대(0121)
    // 회원 연결(외부 멤버에 회원 아이디를 표시용으로 연결 — 이후 초대 가능)
    if ('external_username' in patch) upd.external_username = patch.external_username || null; // 연결 해제는 빈 값
    unwrap(await supabase.from('group_members').update(upd).eq('id', memberId));
    if ('memo' in patch) {
      unwrap(await supabase.from('group_member_notes').upsert({ member_id: memberId, group_id: groupId, memo: (patch.memo || '').trim() }));
    }
  },
  // 정산 탭: 멤버별 정산 금액 수동 조정(null 이면 기본 균등분배 금액 사용)
  async updateMemberSettlementOverride(memberId, amount) {
    return unwrap(await supabase.from('group_members')
      .update({ settlement_override: amount == null ? null : Math.max(Math.round(Number(amount)) || 0, 0) })
      .eq('id', memberId));
  },
  async removeMember(memberId) {
    return unwrap(await supabase.from('group_members').delete().eq('id', memberId));
  },

  // 정산 그룹 결제 내역의 "참여 멤버 + 멤버별 금액"(transaction_id 여러 개를 한 번에 조회 가능 —
  // 정산 탭에서 모든 결제 건의 분담 내역을 한 번에 집계할 때 사용).
  async listSettlementSplits(txIds) {
    if (!txIds?.length) return [];
    return unwrap(await supabase.from('transaction_settlement_members').select('*').in('transaction_id', txIds));
  },
  // 특정 결제 건의 참여 멤버 구성을 통째로 교체(제외된 멤버는 행 자체가 없음 = 0명이면 전부 삭제).
  async saveSettlementSplit(txId, rows) {
    await supabase.from('transaction_settlement_members').delete().eq('transaction_id', txId);
    if (!rows?.length) return;
    unwrap(await supabase.from('transaction_settlement_members')
      .insert(rows.map((r) => ({ transaction_id: txId, member_id: r.member_id, amount: Math.max(Math.round(Number(r.amount)) || 0, 0) }))));
  },
  async deleteGroup(id) {
    return unwrap(await supabase.from('groups').delete().eq('id', id));
  },

  // ---------- 구독 설정 ----------
  // 총무/총대 본인의 그룹 멤버 행 갱신(닉네임·출금 수단 등)
  // 그룹 복사용 설정값: 그룹 정보(시작일 = 오늘, 종료일 없음) + 내 정보(닉네임·정산 수단·공금 출금 수단) + 멤버(나 제외).
  // 회원 멤버는 아이디로 다시 초대(초대 비허용이면 외부 멤버), 외부 멤버·비회원은 그대로. 기록은 복사하지 않음.
  async groupCopyTemplate(groupId, userId) {
    const { group, members } = await this.getGroup(groupId);
    const sub = await this.getGroupDepositSource(groupId).catch(() => null);
    const me = members.find((m) => m.user_id === userId);
    const isOwner = group.owner_id === userId;
    const others = members.filter((m) => m.user_id !== userId);
    const profs = await this.listProfilesByIds([...new Set(others.map((m) => m.user_id).filter(Boolean))]).catch(() => []);
    const profOf = (id) => profs.find((p) => p.id === id);
    return {
      name: group.name || '', description: group.description || '', category: group.category || '',
      category_emoji: group.category_emoji || '', color: group.color || '',
      isOwner,
      // 내 정보(총무/총대 정보): 내가 총무/총대일 때만 그 설정 그대로 — 아니면 비워 둠(그룹 만들기 기본값)
      nickname: isOwner ? (me?.owner_nickname || me?.nickname || '') : '',
      depositSourceId: isOwner && sub?.deposit_source_id ? String(sub.deposit_source_id) : '',
      withdrawSourceId: isOwner && me?.withdraw_source_id ? String(me.withdraw_source_id) : '',
      members: others.map((m) => {
        const p = m.user_id ? profOf(m.user_id) : null;
        const username = p?.username || m.username || m.external_username || '';
        const blocked = !!p && p.allow_group_invite === false;
        return {
          // 총무/총대가 정한 닉네임 우선
          nickname: (isOwner ? m.owner_nickname : '') || m.nickname || '멤버',
          username, memo: m.memo || '', contact: m.contact || '',
          // 회원(아이디 연결) 멤버는 다시 초대, 외부 멤버로 있던 회원은 외부 멤버 그대로
          invite: !!m.user_id && !blocked && !!username, blocked,
        };
      }),
    };
  },
  // 그룹 그대로 복사: 위 설정값으로 새 그룹을 만들고(시작일 = 오늘) 멤버를 추가. 실패한 멤버 사유 목록과 함께 반환.
  // template: 미리 만든 설정값(초대 여부를 바꾼 멤버 목록 포함). 없으면 새로 만듦.
  async copyGroup(groupId, userId, template = null) {
    const t = template || await this.groupCopyTemplate(groupId, userId);
    const start = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const g = await this.createGroup(userId, {
      name: t.name, description: t.description, category: t.category, category_emoji: t.category_emoji, color: t.color,
      start_date: start, end_date: '', nickname: t.nickname,
    });
    if (t.depositSourceId) {
      const src = unwrap(await supabase.from('sources').select('name').eq('id', Number(t.depositSourceId)).maybeSingle());
      try { await this.setGroupDepositSource(g.id, { deposit_source_id: Number(t.depositSourceId), deposit_source_name: src?.name || '' }); } catch { /* 무시 */ }
    }
    if (t.category === '공금' && t.withdrawSourceId) {
      try { await this.updateOwnerMember(g.id, userId, { withdraw_source_id: Number(t.withdrawSourceId) }); } catch { /* 무시 */ }
    }
    const errors = [];
    for (const m of t.members) {
      try {
        await this.addMember(g.id, {
          nickname: m.nickname, username: m.invite ? m.username : '', externalUsername: !m.invite ? m.username : '',
          start_date: start, end_date: '', contact: m.contact, memo: m.memo,
        });
      } catch (e) { errors.push(`${m.nickname}: ${e.message}`); }
    }
    return { group: g, errors };
  },
  // 내가 받은 그룹 초대(수락/거절 전, 0125) — 그룹 페이지 초대 카드
  async listMyPendingInvites() {
    const { data, error } = await supabase.rpc('my_pending_group_invites');
    if (error) throw new Error(error.message);
    return data || [];
  },
  // 그룹 페이지에서 응답한 초대: 그 초대의 알림 카드에도 응답 표시(알림 페이지와 같은 상태로)
  async markInviteNotificationsResponded(memberId, response) {
    await supabase.from('notifications').update({ invite_response: response, read_at: new Date().toISOString() })
      .eq('event_key', 'group_invite').eq('data->>member_id', String(memberId)).is('invite_response', null);
  },
  // 공동 총무별 정산 수단(0124) — [{ member_id, settle_source_id, settle_onnuri, onnuri_source_id }]
  async groupCoLeaderSettleInfo(groupId) {
    const { data, error } = await supabase.rpc('group_co_leader_settle_info', { p_group_id: groupId });
    if (error) throw new Error(error.message);
    return data || [];
  },
  // 공동 총무: 정산(입금)받을 내 원천(0123)
  async setMySettleSource(memberId, sourceId) {
    const { error } = await supabase.rpc('set_my_settle_source', { p_member_id: memberId, p_source_id: sourceId ? Number(sourceId) : null });
    if (error) throw new Error(error.message);
  },
  async updateOwnerMember(groupId, userId, patch) {
    return unwrap(await supabase.from('group_members').update(patch).eq('group_id', groupId).eq('user_id', userId));
  },
  // 그룹 정산 수단(공금 그룹은 공금 통장) — 총무/총대 멤버 행의 deposit_source_id(0132, 예전 subscriptions 테이블)
  // 이름은 멤버도 볼 수 있게 DB 함수로(총무 원천은 다른 사람이 직접 못 읽음). { deposit_source_id, deposit_source_name }
  async getGroupDepositSource(groupId) {
    const [{ data: owner }, { data: name }] = await Promise.all([
      supabase.from('group_members').select('deposit_source_id').eq('group_id', groupId).eq('role', 'owner').maybeSingle(),
      supabase.rpc('group_pool_name', { p_group_id: groupId }),
    ]);
    return { group_id: groupId, deposit_source_id: owner?.deposit_source_id ?? null, deposit_source_name: name || '' };
  },
  // 그룹의 결제/입금 반복 일정(다음 결제일·입금일 계산용) — 멤버 누구나 조회(0103 RPC)
  async listGroupRecurringSchedule(groupId) {
    const { data, error } = await supabase.rpc('group_recurring_schedule', { p_group_id: groupId });
    if (error) throw new Error(error.message);
    return data || [];
  },
  // 멤버의 정기 입금 설정(반복 규칙) — 총무/총대와 그 멤버 본인만 보임(0026 RLS).
  // 총대(owner) 멤버는 그룹의 정기 결제 설정(subscription_payment 반복).
  async listMemberRules(member, groupId) {
    let q = supabase.from('recurring_rules').select('*').eq('active', true);
    q = member.role === 'owner'
      ? q.eq('group_id', groupId).eq('target', 'subscription_payment')
      : q.eq('member_id', member.id).eq('target', 'subscription_deposit');
    return unwrap(await q.order('created_at'));
  },
  // 지난 회차 일괄 생성 개수 미리 보기(서버에서 실제로 생성해 보고 되돌림 — 영업일 보정·건너뛰기 규칙 그대로)
  // rule: { target, group_id, member_id, type, category_name, content, amount, start_date, end_date,
  //         freq_unit, freq_interval, weekdays, business_day_rule, generate_on_start }
  async previewBackfill(rule) {
    const { data, error } = await supabase.rpc('preview_recurring_backfill', { p_rule: rule });
    if (error) throw new Error(error.message);
    return Number(data) || 0;
  },
  // 새 그룹 반복 규칙 저장 후: 지난 회차 일괄 생성(선택) 또는 오늘 회차만 바로 생성
  async _startGroupRule(ruleId, backfill) {
    if (backfill) {
      const { error } = await supabase.rpc('backfill_group_rule', { p_rule_id: ruleId });
      if (error) throw new Error(error.message);
    } else {
      await supabase.rpc('run_recurring_rule_today', { p_rule_id: ruleId });
    }
  },
  // 정기 입금 설정(멤버 상세): 입금 기록 없이 반복 규칙만 만든다. 시작일 당일 회차도 자동 생성(generate_on_start).
  // 멤버 쪽 원천을 비워 두면 자동 생성 시 멤버의 그룹 출금 수단이 들어간다(0104).
  async createMemberDepositRule(p, userId) {
    const rule = unwrap(await supabase.from('recurring_rules').insert({
      user_id: userId, group_id: p.group_id, member_id: p.member_id, target: 'subscription_deposit', type: 'income',
      amount: p.amount,
      category_name: p.category_name || '', category_emoji: p.category_emoji || '', source_name: p.source_name || '',
      leader_category_name: p.leader_category_name || '', leader_category_emoji: p.leader_category_emoji || '',
      deposit_source_name: p.deposit_source_name || '',
      content: (p.content || '').trim(), memo: (p.memo || '').trim(),
      ...ruleCurrency(p),
      ...(p.exclude_performance ? { exclude_performance: true } : {}),
      start_date: p.start_date, end_date: p.end_date || null, freq_unit: p.freq_unit, freq_interval: p.freq_interval, weekdays: p.weekdays || [],
      label: p.label, business_day_rule: p.business_day_rule || 'none', generate_on_start: true, anchor_day: p.anchor_day ?? null,
    }).select().single());
    await this._startGroupRule(rule.id, p.backfill);
    this._notifyRecurringRegistered(p.group_id, p.member_id, userId, p.content || p.label || '');
    return rule;
  },
  // 정기 결제 설정(총대 상세): 결제 기록 없이 그룹 결제 반복 규칙만 만든다.
  async createGroupPaymentRule(p, userId) {
    const rule = unwrap(await supabase.from('recurring_rules').insert({
      user_id: userId, group_id: p.group_id, target: 'subscription_payment', type: 'expense',
      amount: p.amount,
      category_id: p.category_id || null, category_name: p.category_name || '', category_emoji: p.category_emoji || '', category_color: p.category_color || '',
      source_id: p.source_id || null, source_name: p.source_name || '',
      content: (p.content || '').trim(), memo: (p.memo || '').trim(), items: p.items || null,
      ...ruleCurrency(p),
      ...(p.exclude_performance ? { exclude_performance: true } : {}),
      start_date: p.start_date, end_date: p.end_date || null, freq_unit: p.freq_unit, freq_interval: p.freq_interval, weekdays: p.weekdays || [],
      label: p.label, business_day_rule: p.business_day_rule || 'none', generate_on_start: true, anchor_day: p.anchor_day ?? null,
    }).select().single());
    await this._startGroupRule(rule.id, p.backfill);
    return rule;
  },
  // 총무/총대의 정산 수단(공금 통장) 지정 — 내 멤버 행에(0132)
  async setGroupDepositSource(groupId, { deposit_source_id }) {
    const { data: sess } = await supabase.auth.getSession();
    return unwrap(await supabase.from('group_members').update({ deposit_source_id: deposit_source_id || null })
      .eq('group_id', groupId).eq('user_id', sess?.session?.user?.id).eq('role', 'owner'));
  },

  // ---------- 결제 내역 (총대 지출 자동기입) ----------
  async listPayments(groupId) {
    return unwrap(await supabase.from('subscription_payments').select('*, recurring:recurring_rules(id, label)')
      .eq('group_id', groupId).order('date', { ascending: false }).order('id', { ascending: false }));
  },
  async getPayment(id) {
    return unwrap(await supabase.from('subscription_payments').select('*, recurring:recurring_rules(id, label)').eq('id', id).single());
  },
  // 정산 대상 후보: 이 그룹에서 입력된 결제 내역(지출)만, tx_id(가계부 지출 항목 id) 기준
  async listGroupPaymentExpenses(groupId) {
    const rows = unwrap(await supabase.from('subscription_payments')
      .select('tx_id, date, amount, content, category_name, category_emoji')
      .eq('group_id', groupId).not('tx_id', 'is', null)
      .order('date', { ascending: false }).order('tx_id', { ascending: false }));
    return (rows || []).map((r) => ({ id: r.tx_id, date: r.date, amount: r.amount, content: r.content, category_name: r.category_name, category_emoji: r.category_emoji }));
  },
  async createPayment(groupId, userId, p) {
    // 항목·보조 화폐 정보(개인 기록과 동일한 칸) — 결제와 미러 거래 양쪽에 같이 저장
    const extra = {
      items: p.items ?? null,
      ...(p.exclude_performance !== undefined ? { exclude_performance: !!p.exclude_performance } : {}),
      input_currency: p.input_currency || '', input_amount: p.input_currency ? (p.input_amount ?? null) : null, fx_rate: p.input_currency ? (p.fx_rate ?? null) : null,
    };
    const tx = unwrap(await supabase.from('transactions').insert({
      user_id: userId, group_id: null, type: 'expense', date: p.date, amount: p.amount,
      category_name: p.category_name || '구독', category_emoji: p.category_emoji || '',
      source_id: p.source_id || null, source_name: p.source_name || '',
      content: (p.content || '').trim(), memo: (p.memo || '').trim(), created_by: userId,
      ...extra,
    }).select('id').single());

    // 반복 설정을 새로 켠 경우: 규칙을 만들고(target='subscription_payment') 결제·미러 거래 양쪽에 연결.
    // 이후 서버(pg_cron)가 생성하는 결제도 동일한 규칙을 보고 같은 방식으로 subscription_payments +
    // 미러 거래를 함께 만듦(아래 generate_due_recurring_transactions 참고).
    let recurring_id = null;
    if (p.recurrence) {
      const r = p.recurrence;
      const rule = unwrap(await supabase.from('recurring_rules').insert({
        user_id: userId, group_id: groupId, target: 'subscription_payment', type: 'expense', amount: p.amount,
        category_name: p.category_name || '구독', category_emoji: p.category_emoji || '',
        source_id: p.source_id || null, source_name: p.source_name || '',
        content: (p.content || '').trim(), memo: (p.memo || '').trim(),
        ...ruleCurrency(p),
        start_date: r.start_date || p.date, freq_unit: r.freq_unit, freq_interval: r.freq_interval, weekdays: r.weekdays || [], label: r.label, business_day_rule: r.business_day_rule || 'none', anchor_day: r.anchor_day ?? null,
      }).select().single());
      recurring_id = rule.id;
      unwrap(await supabase.from('transactions').update({ recurring_id }).eq('id', tx.id));
    }

    const pay = unwrap(await supabase.from('subscription_payments').insert({
      group_id: groupId, date: p.date, amount: p.amount, periods: Math.max(Number(p.periods) || 1, 1),
      category_name: p.category_name || '구독', category_emoji: p.category_emoji || '',
      source_id: p.source_id || null, source_name: p.source_name || '',
      content: (p.content || '').trim(), memo: (p.memo || '').trim(), tx_id: tx.id, created_by: userId,
      recurring_id, ...extra,
    }).select().single());
    // 미러 tx 에 원본 링크
    unwrap(await supabase.from('transactions').update({ origin_type: 'payment', origin_id: pay.id, origin_group_id: groupId }).eq('id', tx.id));
    // 과거 날짜로 반복을 새로 걸었고 사용자가 일괄 생성을 선택한 경우: 밀린 회차를 한 번에 생성
    // (이 결제 행이 먼저 존재해야 밀린 회차 계산의 기준(마지막 결제일·회차)이 맞으므로 가장 마지막에 호출)
    if (recurring_id && p.backfillPast) await this.backfillRecurringRule(recurring_id);
    return pay;
  },
  // 결제 수정 → 트리거가 미러 tx 동기화
  async updatePayment(id, p, userId) {
    // 수정 중에 반복을 새로 켠 경우(원래 반복이 아니었던 결제): 규칙을 만들고 이 결제·미러 거래에 연결
    let recurring_id;
    if (p.recurrence) {
      const existing = unwrap(await supabase.from('subscription_payments').select('group_id, tx_id, recurring_id').eq('id', id).single());
      if (!existing.recurring_id) {
        const r = p.recurrence;
        const rule = unwrap(await supabase.from('recurring_rules').insert({
          user_id: userId, group_id: existing.group_id, target: 'subscription_payment', type: 'expense', amount: p.amount,
          category_name: p.category_name || '구독', category_emoji: p.category_emoji || '',
          source_id: p.source_id || null, source_name: p.source_name || '',
          content: (p.content || '').trim(), memo: (p.memo || '').trim(),
          ...ruleCurrency(p),
          start_date: r.start_date || p.date, freq_unit: r.freq_unit, freq_interval: r.freq_interval, weekdays: r.weekdays || [], label: r.label, business_day_rule: r.business_day_rule || 'none', anchor_day: r.anchor_day ?? null,
        }).select().single());
        recurring_id = rule.id;
        if (existing.tx_id) unwrap(await supabase.from('transactions').update({ recurring_id }).eq('id', existing.tx_id));
      }
    }
    const patch = {
      date: p.date, amount: p.amount, periods: Math.max(Number(p.periods) || 1, 1),
      category_name: p.category_name || '구독', category_emoji: p.category_emoji || '',
      source_id: p.source_id || null, source_name: p.source_name || '',
      content: (p.content || '').trim(), memo: (p.memo || '').trim(),
      ...(p.items !== undefined ? { items: p.items } : {}),
      ...(p.input_currency !== undefined ? {
        input_currency: p.input_currency || '', input_amount: p.input_currency ? (p.input_amount ?? null) : null, fx_rate: p.input_currency ? (p.fx_rate ?? null) : null,
      } : {}),
      ...(p.exclude_performance !== undefined ? { exclude_performance: !!p.exclude_performance } : {}),
      ...(recurring_id ? { recurring_id } : {}),
    };
    const saved = unwrap(await supabase.from('subscription_payments').update(patch).eq('id', id).select().single());
    if (recurring_id && p.backfillPast) await this.backfillRecurringRule(recurring_id);
    return saved;
  },
  async deletePayment(id) {
    const pay = unwrap(await supabase.from('subscription_payments').select('tx_id').eq('id', id).single());
    unwrap(await supabase.from('subscription_payments').delete().eq('id', id));
    if (pay?.tx_id) unwrap(await supabase.from('transactions').delete().eq('id', pay.tx_id));
  },

  // ---------- 입금 내역 (총대 수입 + 멤버 지출 자동기입, RPC) ----------
  async listDeposits(groupId) {
    return this.viewerNicknames(groupId, unwrap(await supabase.from('subscription_deposits')
      .select('*, member:group_members(nickname, self_nickname), recurring:recurring_rules(id, label)')
      .eq('group_id', groupId).order('date', { ascending: false }).order('id', { ascending: false })));
  },
  // 멤버가 정한 닉네임(0097 self_nickname)은 총무/총대가 아닌 사람에게 보임 — 내역의 member.nickname 을 보는 사람 기준으로
  async viewerNicknames(groupId, rows) {
    if (!rows?.some((r) => r.member?.self_nickname)) return rows;
    const [{ data: sess }, { data: g }] = await Promise.all([
      supabase.auth.getSession(), supabase.from('groups').select('owner_id').eq('id', groupId).single(),
    ]);
    if (sess?.session?.user?.id === g?.owner_id) return rows;
    return rows.map((r) => (r.member?.self_nickname ? { ...r, member: { ...r.member, nickname: r.member.self_nickname } } : r));
  },
  async getDeposit(id) {
    return unwrap(await supabase.from('subscription_deposits')
      .select('*, member:group_members(nickname), recurring:recurring_rules(id, label)').eq('id', id).single());
  },
  async createDeposit(p, userId) {
    const { data: depId, error } = await supabase.rpc('create_subscription_deposit', {
      p_group_id: p.group_id, p_member_id: p.member_id, p_date: p.date, p_amount: p.amount,
      p_periods: p.periods, p_category_name: p.category_name || '', p_category_emoji: p.category_emoji || '',
      p_source_id: p.source_id || null, p_source_name: p.source_name || '',
      p_deposit_source_name: p.deposit_source_name || '', p_content: p.content || '', p_memo: p.memo || '',
      p_leader_category_name: p.leader_category_name || '', p_leader_category_emoji: p.leader_category_emoji || '',
      p_leader_settlement_target_id: p.leader_settlement_target_id || null,
      p_items: p.items || null,
    });
    if (error) throw new Error(error.message);
    // 보조 화폐로 입력한 입금: 화폐 정보를 저장(동기화 트리거가 총대/멤버 미러 거래에도 반영 — 0063)
    if (p.input_currency || p.exclude_performance) {
      unwrap(await supabase.from('subscription_deposits').update({
        ...(p.input_currency ? { input_currency: p.input_currency, input_amount: p.input_amount ?? null, fx_rate: p.fx_rate ?? null } : {}),
        ...(p.exclude_performance ? { exclude_performance: true } : {}),
      }).eq('id', depId));
    }

    // 반복 설정을 새로 켠 경우: 규칙을 만들고(target='subscription_deposit') 이 입금과 총대/멤버
    // 미러 거래 양쪽에 연결. 이후 서버(pg_cron)가 생성하는 입금도 같은 규칙을 보고 총대 수입·멤버
    // 지출 미러를 동일하게 만듦(아래 generate_due_recurring_transactions 참고).
    if (p.recurrence) {
      const r = p.recurrence;
      const rule = unwrap(await supabase.from('recurring_rules').insert({
        user_id: userId, group_id: p.group_id, member_id: p.member_id, target: 'subscription_deposit', type: 'income',
        amount: p.amount,
        category_name: p.category_name || '', category_emoji: p.category_emoji || '', source_name: p.source_name || '',
        leader_category_name: p.leader_category_name || '', leader_category_emoji: p.leader_category_emoji || '',
        deposit_source_name: p.deposit_source_name || '',
        content: (p.content || '').trim(), memo: (p.memo || '').trim(),
        ...ruleCurrency(p),
        start_date: r.start_date || p.date, freq_unit: r.freq_unit, freq_interval: r.freq_interval, weekdays: r.weekdays || [], label: r.label, business_day_rule: r.business_day_rule || 'none', anchor_day: r.anchor_day ?? null,
      }).select().single());
      const dep = unwrap(await supabase.from('subscription_deposits').update({ recurring_id: rule.id }).eq('id', depId).select('leader_tx_id, member_tx_id').single());
      const txIds = [dep.leader_tx_id, dep.member_tx_id].filter(Boolean);
      if (txIds.length) unwrap(await supabase.from('transactions').update({ recurring_id: rule.id }).in('id', txIds));
      // 과거 날짜로 반복을 새로 걸었고 사용자가 일괄 생성을 선택한 경우: 밀린 회차를 한 번에 생성
      if (p.backfillPast) await this.backfillRecurringRule(rule.id);
      this._notifyRecurringRegistered(p.group_id, p.member_id, userId, p.content || r.label || '');
    }
    return depId;
  },
  // 입금 수정 → 트리거가 총대/멤버 미러 tx 동기화 (RLS: 총대 또는 본인)
  async updateDeposit(id, p, userId) {
    // 수정 중에 반복을 새로 켠 경우(원래 반복이 아니었던 입금): 규칙을 만들고 총대/멤버 미러 거래에 연결
    let recurring_id;
    if (p.recurrence) {
      const existing = unwrap(await supabase.from('subscription_deposits').select('group_id, member_id, leader_tx_id, member_tx_id, recurring_id').eq('id', id).single());
      if (!existing.recurring_id) {
        const r = p.recurrence;
        const rule = unwrap(await supabase.from('recurring_rules').insert({
          user_id: userId, group_id: existing.group_id, member_id: existing.member_id, target: 'subscription_deposit', type: 'income',
          amount: p.amount,
          category_name: p.category_name || '', category_emoji: p.category_emoji || '', source_name: p.source_name || '',
          leader_category_name: p.leader_category_name || '', leader_category_emoji: p.leader_category_emoji || '',
          deposit_source_name: p.deposit_source_name || '',
          content: (p.content || '').trim(), memo: (p.memo || '').trim(),
          ...ruleCurrency(p),
          start_date: r.start_date || p.date, freq_unit: r.freq_unit, freq_interval: r.freq_interval, weekdays: r.weekdays || [], label: r.label, business_day_rule: r.business_day_rule || 'none', anchor_day: r.anchor_day ?? null,
        }).select().single());
        recurring_id = rule.id;
        const txIds = [existing.leader_tx_id, existing.member_tx_id].filter(Boolean);
        if (txIds.length) unwrap(await supabase.from('transactions').update({ recurring_id }).in('id', txIds));
        this._notifyRecurringRegistered(existing.group_id, existing.member_id, userId, p.content || r.label || '');
      }
    }
    const patch = {
      date: p.date, amount: p.amount, periods: Math.max(Number(p.periods) || 1, 1),
      category_name: p.category_name || '', category_emoji: p.category_emoji || '',
      source_name: p.source_name || '', deposit_source_name: p.deposit_source_name || '',
      content: (p.content || '').trim(), memo: (p.memo || '').trim(),
      leader_category_name: p.leader_category_name || '', leader_category_emoji: p.leader_category_emoji || '',
      leader_settlement_target_id: p.leader_settlement_target_id || null,
      ...(p.items !== undefined ? { items: p.items } : {}),
      ...(p.input_currency !== undefined ? {
        input_currency: p.input_currency || '', input_amount: p.input_currency ? (p.input_amount ?? null) : null, fx_rate: p.input_currency ? (p.fx_rate ?? null) : null,
      } : {}),
      ...(p.exclude_performance !== undefined ? { exclude_performance: !!p.exclude_performance } : {}),
      ...(recurring_id ? { recurring_id } : {}),
    };
    const saved = unwrap(await supabase.from('subscription_deposits').update(patch).eq('id', id).select().single());
    if (recurring_id && p.backfillPast) await this.backfillRecurringRule(recurring_id);
    return saved;
  },
  async deleteDeposit(id) {
    const { error } = await supabase.rpc('delete_subscription_deposit', { p_id: id });
    if (error) throw new Error(error.message);
  },

  // ---------- 공금 그룹: 사용 내역(지출, 참여 멤버별 미러링) ----------
  async listPooledFundExpenses(groupId) {
    return unwrap(await supabase.from('pooled_fund_expenses').select('*').eq('group_id', groupId)
      .order('date', { ascending: false }).order('id', { ascending: false }));
  },
  async getPooledFundExpense(id) {
    return unwrap(await supabase.from('pooled_fund_expenses').select('*').eq('id', id).single());
  },
  async listPooledFundExpenseMembers(expenseIds) {
    if (!expenseIds?.length) return [];
    return unwrap(await supabase.from('pooled_fund_expense_members').select('*').in('expense_id', expenseIds));
  },
  // type: 'expense'(공금 사용) / 'income'(공금 수입, 0136)
  async createPooledFundExpense({ group_id, date, amount, content, memo, items, splits, source_name, type, category_name, category_emoji }) {
    const { data, error } = await supabase.rpc('create_pooled_fund_expense', {
      p_group_id: group_id, p_date: date, p_amount: amount, p_content: content || '', p_memo: memo || '',
      p_items: items || null, p_splits: splits || [], p_source_name: source_name || '',
      p_type: type === 'income' ? 'income' : 'expense', p_category_name: category_name || '', p_category_emoji: category_emoji || '',
    });
    if (error) throw new Error(error.message);
    return data;
  },
  async updatePooledFundExpense(id, { date, amount, content, memo, items, splits, source_name, type, category_name, category_emoji }) {
    const { error } = await supabase.rpc('update_pooled_fund_expense', {
      p_id: id, p_date: date, p_amount: amount, p_content: content || '', p_memo: memo || '',
      p_items: items || null, p_splits: splits || [], p_source_name: source_name || '',
      p_type: type === 'income' ? 'income' : 'expense', p_category_name: category_name || '', p_category_emoji: category_emoji || '',
    });
    if (error) throw new Error(error.message);
  },
  // 공금 사용 내역의 온누리 가맹점 여부(0087) — 참여 멤버 미러 지출에도 반영. 저장할 때마다 다시 호출(수정 시 미러를 새로 만듦)
  async setPooledExpenseOnnuri(id, on) {
    const { error } = await supabase.rpc('set_pooled_expense_onnuri', { p_id: id, p_on: !!on });
    if (error) throw new Error(error.message);
  },
  // 집계 제외(0089): 원천 세부 항목의 "집계 포함"이 OFF 면 excluded=true(온누리 차감분은 onnuri_deduct_excluded)
  // 신용카드 지출 반영 시점(0090): 그룹 expense_timing
  //   'usage'  : 카드 사용 기록이 합계에 반영, 결제 대금 기록은 excluded(회색)
  //   'payment': 카드 사용 기록은 deferred(가계부 합계 제외·금액 먹색), 결제 대금 기록이 합계에 반영
  async attachExcluded(rows) {
    const { data } = await supabase.from('sources').select('*');
    const list = data || [];
    const ex = new Set(list.filter((x) => x.include_in_totals === false).map((x) => x.id));
    const byId = new Map(list.map((x) => [x.id, x]));
    const timingOf = (sid) => {
      const it = byId.get(sid);
      const top = it && (it.parent_id != null ? byId.get(it.parent_id) : it);
      return top?.group_type === 'credit' ? (top.expense_timing || 'usage') : null;
    };
    // 직접 입력한 "결제 대금" 기록: 내용에 신용카드 세부 항목명이 들어 있으면 그 카드 그룹 기준,
    // 없으면 신용카드 그룹 기준(그룹이 여러 개면 하나라도 "대금 납부일"이면 그 기준)
    const creditItems = list.filter((x) => x.parent_id != null && byId.get(x.parent_id)?.group_type === 'credit')
      .sort((a, b) => (b.name || '').length - (a.name || '').length);
    const creditTops = list.filter((x) => x.parent_id == null && x.group_type === 'credit');
    const defaultTiming = creditTops.some((t) => t.expense_timing === 'payment') ? 'payment' : 'usage';
    const billTiming = (r) => {
      if (r.card_bill_source_id != null) return timingOf(r.card_bill_source_id) || 'usage';
      const hit = creditItems.find((c) => c.name && (r.content || '').includes(c.name));
      return hit ? timingOf(hit.id) : defaultTiming;
    };
    return rows.map((r) => {
      const bill = r.type === 'expense' && isCardBill(r);
      const billExcluded = bill && billTiming(r) !== 'payment';
      const deferred = !bill && r.type === 'expense' && timingOf(r.source_id) === 'payment';
      const excluded = (r.source_id != null && ex.has(r.source_id)) || billExcluded;
      return {
        ...r, excluded, deferred,
        ...(r.onnuri_deduct_source_id != null ? { onnuri_deduct_excluded: ex.has(r.onnuri_deduct_source_id) } : {}),
      };
    });
  },
  // 온누리 가맹점 지출에 디지털 온누리 차감액·원천 이름을 붙임(onnuri_deduct, onnuri_deduct_source_id/name).
  // 가계부 원천 필터(디지털 온누리로도 검색), 원천별 통계(카드/디지털 온누리 분리)에서 사용.
  async attachOnnuri(rows) {
    if (!rows.some((r) => r.onnuri)) return rows;
    const ded = await this.onnuriDeductions();
    if (!ded.size) return rows;
    const ids = [...new Set([...ded.values()].map((d) => d.source_id))];
    const names = new Map(unwrap(await supabase.from('sources').select('id, name').in('id', ids)).map((x) => [x.id, x.name]));
    return rows.map((r) => {
      const d = ded.get(r.id);
      return d && d.amount > 0 ? { ...r, onnuri_deduct: d.amount, onnuri_deduct_source_id: d.source_id, onnuri_deduct_source_name: names.get(d.source_id) || '디지털 온누리' } : r;
    });
  },
  // 원천별 통계용: 온누리 가맹점 지출의 디지털 온누리 차감액
  async onnuriDeductions() {
    const { data } = await supabase.rpc('my_onnuri_deductions');
    return new Map((data || []).map((d) => [d.tx_id, { source_id: d.source_id, amount: Number(d.amount) }]));
  },
  async deletePooledFundExpense(id) {
    const { error } = await supabase.rpc('delete_pooled_fund_expense', { p_id: id });
    if (error) throw new Error(error.message);
  },

  // ---------- 공금 그룹: 이체 내역(멤버 본인 가계부에만 미러링) ----------
  async listPooledFundTransfers(groupId) {
    return this.viewerNicknames(groupId, unwrap(await supabase.from('pooled_fund_transfers')
      .select('*, member:group_members(nickname, self_nickname)').eq('group_id', groupId)
      .order('date', { ascending: false }).order('id', { ascending: false })));
  },
  async getPooledFundTransfer(id) {
    return unwrap(await supabase.from('pooled_fund_transfers').select('*, member:group_members(nickname)').eq('id', id).single());
  },
  // direction: 'in'(공금 통장에 입금 — 개인 가계부 지출) / 'out'(공금 통장에서 출금 — 개인 가계부 수입·정산, 0134)
  // member_source_id: 멤버 개인 원천 ID(입금은 보낸 원천, 출금은 받은 원천). null 이면 그 멤버의 송금 수단(0135)
  async createPooledFundTransfer({ group_id, member_id, date, amount, member_source_id, direction, content, memo, category_name, category_emoji, items, settlement_target_id }) {
    const { data, error } = await supabase.rpc('create_pooled_fund_transfer', {
      p_group_id: group_id, p_member_id: member_id, p_date: date, p_amount: amount,
      p_content: content || '', p_memo: memo || '',
      p_direction: direction === 'out' ? 'out' : 'in', p_member_source_id: member_source_id ?? null,
      p_category_name: category_name || '', p_category_emoji: category_emoji || '', p_items: items || null,
      p_settlement_target_id: settlement_target_id ?? null,
    });
    if (error) throw new Error(error.message);
    return data;
  },
  async updatePooledFundTransfer(id, { date, amount, member_source_id, direction, content, memo, category_name, category_emoji, items, settlement_target_id }) {
    const { error } = await supabase.rpc('update_pooled_fund_transfer', {
      p_id: id, p_date: date, p_amount: amount, p_content: content || '', p_memo: memo || '',
      p_direction: direction === 'out' ? 'out' : 'in', p_member_source_id: member_source_id ?? null,
      p_category_name: category_name || '', p_category_emoji: category_emoji || '', p_items: items || null,
      p_settlement_target_id: settlement_target_id ?? null,
    });
    if (error) throw new Error(error.message);
  },
  async setPooledFundTransferCurrency(id, input_currency, input_amount, fx_rate) {
    const { error } = await supabase.rpc('set_pooled_fund_transfer_currency', {
      p_id: id, p_input_currency: input_currency || '', p_input_amount: input_currency ? input_amount : null, p_fx_rate: input_currency ? fx_rate : null,
    });
    if (error) throw new Error(error.message);
  },
  async deletePooledFundTransfer(id) {
    const { error } = await supabase.rpc('delete_pooled_fund_transfer', { p_id: id });
    if (error) throw new Error(error.message);
  },

  // ---------- 내 프로필 ----------
  // 주 화폐 변경(0077)
  async setPrimaryCurrency(code) {
    return unwrap(await supabase.rpc('set_my_primary_currency', { p_code: code }));
  },
  async updateMyProfile(username, displayName) {
    return unwrap(await supabase.rpc('update_my_profile', { p_username: username, p_display_name: displayName }));
  },

  // ---------- 친구 그룹(친구 분류) ----------
  async listFriendGroups() {
    return unwrap(await supabase.from('friend_groups').select('*').order('sort_order').order('id'));
  },
  async addFriendGroup(userId, name) {
    const existing = unwrap(await supabase.from('friend_groups').select('sort_order').order('sort_order', { ascending: false }).limit(1));
    const next = (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('friend_groups').insert({ user_id: userId, name, sort_order: next }).select().single());
  },
  async updateFriendGroup(id, name) {
    return unwrap(await supabase.from('friend_groups').update({ name }).eq('id', id).select().single());
  },
  async deleteFriendGroup(id) {
    return unwrap(await supabase.from('friend_groups').delete().eq('id', id));
  },

  // ---------- 친구 ----------
  async listFriends() {
    return unwrap(await supabase.from('friends').select('*, friend:profiles!friends_friend_user_id_fkey(username, display_name)').order('sort_order').order('id'));
  },
  // 아이디로 가캣부 회원 검색(등록 전 닉네임 미리 채우기용)
  async findProfileByUsername(username) {
    const prof = unwrap(await supabase.from('profiles').select('*').eq('username', username.trim()).maybeSingle());
    // 친구 검색을 허용하지 않은 회원은 아이디가 맞아도 없는 것으로 처리
    if (!prof || prof.allow_friend_search === false) throw new Error('해당 아이디의 사용자를 찾을 수 없습니다.');
    if (prof.status !== 'approved') throw new Error('승인된 사용자만 등록할 수 있습니다.');
    return prof;
  },
  // 회원 친구들의 공개 설정(그룹 초대 허용 등) 조회. select('*'): 0073 이전 DB에서도 동작하도록
  async listProfilesByIds(ids) {
    if (!ids?.length) return [];
    return unwrap(await supabase.from('profiles').select('*').in('id', ids));
  },
  async addFriend(userId, { friendUserId = null, nickname, groupId = null, memo = '' }) {
    if (friendUserId === userId) throw new Error('자기 자신은 친구로 등록할 수 없습니다.');
    if (friendUserId) {
      const exists = unwrap(await supabase.from('friends').select('id').eq('user_id', userId).eq('friend_user_id', friendUserId).maybeSingle());
      if (exists) throw new Error('이미 등록된 친구입니다.');
    }
    const existing = unwrap(await supabase.from('friends').select('sort_order').eq('user_id', userId).order('sort_order', { ascending: false }).limit(1));
    const next = (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('friends').insert({
      user_id: userId, friend_user_id: friendUserId, nickname: nickname.trim(), group_id: groupId, sort_order: next,
      ...(memo && memo.trim() ? { memo: memo.trim() } : {}),
    }).select('*, friend:profiles!friends_friend_user_id_fkey(username, display_name)').single());
  },
  async updateFriend(id, { nickname, groupId = null, memo, friendUserId }) {
    return unwrap(await supabase.from('friends').update({
      nickname: nickname.trim(), group_id: groupId,
      ...(memo !== undefined ? { memo: memo.trim() } : {}),
      ...(friendUserId !== undefined ? { friend_user_id: friendUserId } : {}), // 비회원 친구 → 회원 연결
    })
      .eq('id', id).select('*, friend:profiles!friends_friend_user_id_fkey(username, display_name)').single());
  },
  async deleteFriend(id) {
    return unwrap(await supabase.from('friends').delete().eq('id', id));
  },

  // 내 정보 > 친구 검색 허용 / 그룹 초대 허용(본인만)
  async setMyPrivacy({ allowFriendSearch = null, allowGroupInvite = null }) {
    return unwrap(await supabase.rpc('set_my_privacy', { p_allow_friend_search: allowFriendSearch, p_allow_group_invite: allowGroupInvite }));
  },

  // ---------- 관리자 ----------
  async listUsers() {
    const users = unwrap(await supabase.from('profiles').select('*').order('created_at', { ascending: false }));
    return users.sort((a, b) => (a.status === 'pending' ? -1 : b.status === 'pending' ? 1 : 0));
  },
  async setUserStatus(id, status) {
    const res = unwrap(await supabase.from('profiles').update({ status }).eq('id', id));
    // 승인하면 이메일 인증도 함께 처리(가입 메일의 인증 링크를 누르지 않았어도 로그인 가능). 실패해도 승인은 유지.
    if (status === 'approved') {
      try { await supabase.functions.invoke('admin', { body: { action: 'confirm_email', id } }); } catch {}
    }
    return res;
  },
  async setUserRole(id, role) {
    return unwrap(await supabase.from('profiles').update({ role }).eq('id', id));
  },
  // ---------- 카드 실적(혜택 구간) ----------
  async listCardBenefits() {
    return unwrap(await supabase.from('card_benefit_tiers').select('*')
      .order('source_id').order('threshold'));
  },
  async addCardTier(userId, sourceId, { threshold, benefit }) {
    return unwrap(await supabase.from('card_benefit_tiers').insert({
      user_id: userId, source_id: sourceId,
      threshold: Math.max(Math.round(Number(threshold) || 0), 0), benefit: (benefit || '').trim(),
    }).select().single());
  },
  async updateCardTier(id, { threshold, benefit }) {
    return unwrap(await supabase.from('card_benefit_tiers').update({
      threshold: Math.max(Math.round(Number(threshold) || 0), 0), benefit: (benefit || '').trim(),
    }).eq('id', id).select().single());
  },
  async deleteCardTier(id) {
    return unwrap(await supabase.from('card_benefit_tiers').delete().eq('id', id));
  },

  // ---------- 통계 (클라이언트 집계) ----------
  // 기간 내 거래를 정산 반영 금액(eff)과 함께 반환. 분류별/원천별/항목별 집계는 화면에서 수행.
  // 범위는 가계부(listLedger)와 동일: 내 개인 항목 + 내가 속한 그룹 항목(RLS 범위)
  async statsRows({ start, endExclusive }) {
    // 통계는 내 가계부 탭과 같은 범위: 정산 그룹 결제 내역(그룹 행)은 내가 입력한 것만 — 다른 사람이 입력한 건
    // 내 가계부에 미러링된 기록으로만 반영
    const { data: sess } = await supabase.auth.getSession();
    const rows = hideOthersSettlementPayments(unwrap(await supabase.from('transactions').select(TX_SELECT)
      .gte('date', start).lt('date', endExclusive)
      .order('date', { ascending: false }).order('id', { ascending: false }).limit(5000)), sess?.session?.user?.id);

    const expenses = rows.filter((r) => r.type === 'expense');
    // 이 기간 지출에 매겨진 정산(수입) 합계 — 정산은 다른 기간일 수도 있으므로 전 기간 조회
    const settleMap = await this.settlementsByTarget(expenses.map((r) => r.id));
    // 이 기간에 들어온 정산 수입 — 초과분만 이 기간 수입으로 계상
    const excessMap = await this.settlementExcessByRow();

    const withEff = netSettlementEff(flattenTx(rows).map((r) => {
      // 대상 지출은 정산액만큼 차감(0 하한)
      if (r.type === 'expense') return { ...r, eff: Math.max(0, Number(r.amount) - (settleMap[r.id] || 0)) };
      // 정산 수입은 초과분만 '정산' 수입으로 계상
      if (isSettlementIncome(r)) return { ...r, eff: excessMap[r.id] || 0, category_name: '정산' };
      return { ...r, eff: Number(r.amount) };
    }), settleMap);
    // 카드 실적용 금액(perf_amount): 할부는 1회차에 할부 전체 금액, 나머지 회차는 0
    // (분류/원천/항목별 통계는 그대로 회차 금액)
    const instGroups = [...new Set(withEff.filter((r) => r.installment_total && r.installment_no === 1 && r.installment_group).map((r) => r.installment_group))];
    const instSum = {};
    if (instGroups.length) {
      unwrap(await supabase.from('transactions').select('installment_group, amount').in('installment_group', instGroups))
        .forEach((p) => { instSum[p.installment_group] = (instSum[p.installment_group] || 0) + Number(p.amount); });
    }
    const withPerf = withEff.map((r) => (!r.installment_total ? r : {
      ...r,
      perf_amount: r.installment_no !== 1 ? 0
        // 묶음 값이 없는 예전 할부: 1회차 금액 × 개월 수로 근사
        : (r.installment_group ? (instSum[r.installment_group] ?? Number(r.amount)) : Number(r.amount) * r.installment_total),
    }));
    // 온누리 가맹점 지출: 디지털 온누리 차감액·원천(원천별 통계에서 카드/디지털 온누리로 나눠 집계)
    const withOnnuri = await this.attachOnnuri(withPerf);
    // 구독 그룹 결제/입금이 반영된 항목에 회차(몇 회분) 정보를 붙인다(가계부와 동일).
    return this.attachExcluded(await this.attachSubscriptionPeriods(withOnnuri));
  },

  async groupStats(groupId, month, members) {
    const { start, endExclusive } = monthBounds(month);
    const rows = unwrap(await supabase.from('transactions').select('type, amount, category_name, user_id')
      .eq('group_id', groupId).gte('date', start).lt('date', endExclusive));
    const sum = (arr, t) => arr.filter((r) => r.type === t).reduce((s, r) => s + Number(r.amount), 0);
    const income = sum(rows, 'income');
    const expense = sum(rows, 'expense');

    const byMember = members.map((mem) => {
      const mr = rows.filter((r) => r.user_id === mem.user_id);
      return { name: mem.display_name, income: sum(mr, 'income'), expense: sum(mr, 'expense') };
    }).sort((a, b) => b.expense - a.expense);

    const catMap = {};
    rows.filter((r) => r.type === 'expense').forEach((r) => {
      const n = r.category_name || '미분류';
      catMap[n] = (catMap[n] || 0) + Number(r.amount);
    });
    const byCategory = Object.entries(catMap).map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total);

    return { totals: { income, expense, balance: income - expense }, byMember, byCategory };
  },

  async createUser({ email, password, username, display_name, role }) {
    const { data, error } = await supabase.functions.invoke('admin', {
      body: { action: 'create_user', email, password, username, display_name, role },
    });
    if (error) throw new Error(data?.error || error.message);
    if (data?.error) throw new Error(data.error);
    return data;
  },
  async deleteUser(id) {
    const { data, error } = await supabase.functions.invoke('admin', { body: { action: 'delete_user', id } });
    if (error) throw new Error(data?.error || error.message);
    if (data?.error) throw new Error(data.error);
    return data;
  },
  // 회원 카드/상세에 표시할 이메일 목록(profiles 테이블에는 이메일을 두지 않음 — 전원 조회
  // 가능한 RLS라 다른 사용자에게 노출될 수 있어서). [{id, email}]
  async listUserEmails() {
    const { data, error } = await supabase.functions.invoke('admin', { body: { action: 'list_user_emails' } });
    if (error) throw new Error(data?.error || error.message);
    if (data?.error) throw new Error(data.error);
    return data.users;
  },
  async resetUserPassword(id, password) {
    const { data, error } = await supabase.functions.invoke('admin', { body: { action: 'reset_password', id, password } });
    if (error) {
      // 함수가 오류(4xx/5xx)로 응답하면 본문의 error 메시지를 꺼내 보여줌(기본 메시지는 원인을 알 수 없음)
      let msg = data?.error;
      try { if (!msg && error.context?.json) msg = (await error.context.json())?.error; } catch {}
      throw new Error(msg || error.message);
    }
    if (data?.error) throw new Error(data.error);
    return data;
  },
  // 본인 계정 탈퇴(관리자 권한 불필요 — 로그인한 누구나 자기 자신만 삭제 가능)
  async withdrawMyAccount() {
    const { data, error } = await supabase.functions.invoke('admin', { body: { action: 'delete_self' } });
    if (error) throw new Error(data?.error || error.message);
    if (data?.error) throw new Error(data.error);
    return data;
  },

  // 영수증 사진(base64) → { date, amount, merchant, category } 추출(Gemini Vision, 서버 함수 호출)
  async parseReceipt(image, mimeType, categoryNames) {
    const { data, error } = await supabase.functions.invoke('parse-receipt', {
      body: { image, mimeType, categoryNames },
    });
    if (error) {
      // supabase-js 는 Edge Function이 2xx가 아니면 data 를 비우고 실제 응답 본문을
      // error.context(Response) 안에 읽지 않은 채로 둔다 — 여기서 꺼내야 진짜 에러 메시지가 보임.
      // 함수가 직접 보낸 오류는 { error }, Supabase 게이트웨이 오류(시간·자원 초과, 토큰 등)는
      // { message | msg | code } 형태라 둘 다 꺼내고, 그래도 없으면 상태 코드라도 함께 보여준다.
      let msg = error.message;
      const res = error.context;
      if (res && typeof res.clone === 'function') {
        let text = '';
        try { text = await res.clone().text(); } catch {}
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch {}
        const detail = body?.error || body?.message || body?.msg || body?.code || (text && text.length < 200 ? text : '');
        if (body?.error) msg = body.error;
        else msg = `영수증 인식 서버 오류(${res.status || '?'}${detail ? `: ${detail}` : ''}). 잠시 후 다시 시도해 주세요.`;
      }
      throw new Error(msg);
    }
    if (data?.error) throw new Error(data.error);
    return data;
  },

  // ---------- 알림 ----------
  // 인앱 알림 피드(푸시 허용 여부와 무관하게 항상 쌓임)
  async listNotifications() {
    return unwrap(await supabase.from('notifications').select('*').order('created_at', { ascending: false }).limit(200));
  },
  async countUnreadNotifications() {
    const { count, error } = await supabase.from('notifications').select('id', { count: 'exact', head: true }).is('read_at', null);
    if (error) throw new Error(error.message);
    return count || 0;
  },
  // 초대장 카드에 한 응답 기록(0100) — 읽음 처리도 함께
  async setInviteResponse(id, response) {
    return unwrap(await supabase.from('notifications').update({ invite_response: response, read_at: new Date().toISOString() }).eq('id', id));
  },
  async markNotificationRead(id) {
    return unwrap(await supabase.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', id));
  },
  async markAllNotificationsRead() {
    return unwrap(await supabase.from('notifications').update({ read_at: new Date().toISOString() }).is('read_at', null));
  },
  async deleteNotification(id) {
    return unwrap(await supabase.from('notifications').delete().eq('id', id));
  },

  // 알림 생성(RPC, SECURITY DEFINER — 다른 사용자에게도 알림을 만들 수 있음).
  // group_id 를 vars 에 넣으면 서버에서 호출자·수신자가 같은 그룹 멤버인지 확인함.
  // 실패해도(예: 권한 없음, 템플릿 비활성) 호출부의 본 작업을 막지 않도록 항상 조용히 넘어가게 쓸 것.
  async notifyUser(userId, eventKey, vars = {}, link = null, data = null) {
    const { data: newId, error } = await supabase.rpc('notify_user', { p_user_id: userId, p_event_key: eventKey, p_vars: vars, p_link: link, p_data: data });
    if (error) throw new Error(error.message);
    return newId;
  },

  // 그룹 초대 알림 카드의 수락/거절. 수락해야 실제로 그룹 멤버(status='active')가 되고,
  // 거절하면 멤버 행은 남긴 채 user_id만 비워 외부 멤버로 표기된다.
  // 초대 수락 모달(0097): 그룹 이름·총무가 정한 닉네임
  async getGroupInviteInfo(memberId) {
    const { data, error } = await supabase.rpc('get_group_invite_info', { p_member_id: memberId });
    if (error) throw new Error(error.message);
    return (data || [])[0] || null;
  },
  // 수락 + 내 닉네임·출금 수단 저장(수락 전 입금 내역의 비어 있는 원천도 채움)
  async acceptGroupInvite(memberId, nickname, sourceId) {
    const { error } = await supabase.rpc('accept_group_invite', { p_member_id: memberId, p_nickname: nickname || '', p_source_id: sourceId ? Number(sourceId) : null });
    if (error) throw new Error(error.message);
  },
  // 일반 멤버의 내 정보 수정(0098): 닉네임·출금 수단(+ 과거 입금 내역 원천 일괄 변경 여부)
  async updateMyGroupMember(memberId, { nickname, sourceId, applyPast }) {
    const { error } = await supabase.rpc('update_my_group_member', { p_member_id: memberId, p_nickname: nickname || '', p_source_id: sourceId ? Number(sourceId) : null, p_apply_past: !!applyPast });
    if (error) throw new Error(error.message);
  },
  // 그룹 탈퇴(0098): keep=true 면 내 가계부의 그룹 기록을 분리해 남기고, false 면 삭제
  async leaveGroup(memberId, keep) {
    const { error } = await supabase.rpc('leave_group', { p_member_id: memberId, p_keep: !!keep });
    if (error) throw new Error(error.message);
  },
  async respondToGroupInvite(memberId, accept) {
    const { error } = await supabase.rpc('respond_to_group_invite', { p_member_id: memberId, p_accept: accept });
    if (error) throw new Error(error.message);
  },
  // 받은 사람은 수락 전까지 is_group_member가 false라 group_members 를 직접 조회할 수 없어
  // 상태(대기/수락/거절)만 SECURITY DEFINER RPC로 받아온다.
  async getGroupInviteStatus(memberId) {
    const { data, error } = await supabase.rpc('get_group_invite_status', { p_member_id: memberId });
    if (error) throw new Error(error.message);
    return data?.[0] || null;
  },

  // 구독 그룹에 반복 항목이 등록됐을 때, 등록한 사람이 아닌 "상대방"(총대 ↔ 멤버)에게 알림.
  // 실패해도 반복 등록 자체를 막지 않도록 내부에서 에러를 모두 삼킨다.
  async _notifyRecurringRegistered(groupId, memberId, initiatorUserId, content) {
    try {
      const group = unwrap(await supabase.from('groups').select('id, name, owner_id').eq('id', groupId).maybeSingle());
      const member = unwrap(await supabase.from('group_members').select('user_id').eq('id', memberId).maybeSingle());
      const counterpart = group?.owner_id === initiatorUserId ? member?.user_id : group?.owner_id;
      if (!counterpart || counterpart === initiatorUserId) return;
      const vars = { group_name: group?.name || '', content: (content || '').trim(), group_id: groupId };
      const link = `/groups/${groupId}`;
      this.notifyUser(counterpart, 'recurring_registered', vars, link).catch(() => {});
      this.sendPushBestEffort(counterpart, 'recurring_registered', vars, link);
    } catch {}
  },

  // 알림 설정(푸시 전체 on/off + 상황별 on/off)
  async getNotificationSettings() {
    return unwrap(await supabase.from('user_notification_settings').select('*').maybeSingle());
  },
  async setPushEnabled(userId, enabled) {
    return unwrap(await supabase.from('user_notification_settings')
      .upsert({ user_id: userId, push_enabled: enabled, updated_at: new Date().toISOString() }).select().single());
  },
  async listNotificationEventPrefs() {
    return unwrap(await supabase.from('user_notification_event_prefs').select('*'));
  },
  async setNotificationEventPref(userId, eventKey, enabled) {
    return unwrap(await supabase.from('user_notification_event_prefs')
      .upsert({ user_id: userId, event_key: eventKey, enabled }).select().single());
  },

  // 푸시 구독(기기별). endpoint 가 곧 식별자.
  // 같은 기기(endpoint)를 다른 계정에서 재사용(로그인 전환)할 수 있어, 소유자 교체까지
  // 안전하게 처리하는 RPC(SECURITY DEFINER)를 쓴다. 일반 upsert()는 기존 소유자가 다르면
  // RLS(USING user_id=auth.uid())에 막혀 실패한다.
  async addPushSubscription(userId, sub) {
    const { error } = await supabase.rpc('upsert_push_subscription', {
      p_endpoint: sub.endpoint, p_p256dh: sub.keys.p256dh, p_auth: sub.keys.auth,
    });
    if (error) throw new Error(error.message);
  },
  async removePushSubscription(endpoint) {
    return unwrap(await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint));
  },

  // 관리자: 알림 템플릿 관리(제목/본문/이모지/배경색, {{변수}} 치환 지원)
  async listNotificationTemplates() {
    return unwrap(await supabase.from('notification_templates').select('*').order('sort_order').order('id'));
  },
  // id 는 generated always as identity 라 upsert()로 넘기면(수정 시 기존 id 포함) 에러가 나서
  // 추가/수정을 명시적으로 나눠 처리한다.
  async upsertNotificationTemplate(t) {
    if (t.id) {
      const { id, ...patch } = t;
      return unwrap(await supabase.from('notification_templates').update(patch).eq('id', id).select().single());
    }
    const existing = unwrap(await supabase.from('notification_templates').select('sort_order').order('sort_order', { ascending: false }).limit(1));
    const sort_order = t.sort_order ?? (existing[0]?.sort_order ?? -1) + 1;
    return unwrap(await supabase.from('notification_templates').insert({ ...t, sort_order }).select().single());
  },
  async deleteNotificationTemplate(id) {
    return unwrap(await supabase.from('notification_templates').delete().eq('id', id));
  },
  async reorderNotificationTemplates(orderedIds) {
    await Promise.all(orderedIds.map((id, i) => supabase.from('notification_templates').update({ sort_order: i }).eq('id', id)));
  },

  // 실제 OS 푸시 발송(서버 Edge Function, best-effort). 함수가 아직 배포되지 않았거나
  // 네트워크 문제로 실패해도 호출부에서 조용히 무시하도록 설계됨(인앱 알림은 이미 저장됨).
  async sendPushBestEffort(userId, eventKey, vars = {}, link = null) {
    try {
      await supabase.functions.invoke('send-push', { body: { userId, eventKey, vars, link } });
    } catch {}
  },

  // 공휴일 관리(관리자 전용 쓰기, RLS에서 강제). 월 단위로만 조회해도 충분하지만
  // 달력에 앞뒤 달 일부가 걸쳐 보일 수 있어 범위로 받는다.
  async listHolidays(fromDateStr, toDateStr) {
    return unwrap(await supabase.from('kr_holidays').select('*').gte('date', fromDateStr).lte('date', toDateStr).order('date'));
  },
  async upsertHoliday(dateStr, name) {
    return unwrap(await supabase.from('kr_holidays').upsert({ date: dateStr, name }).select().single());
  },
  async deleteHoliday(dateStr) {
    return unwrap(await supabase.from('kr_holidays').delete().eq('date', dateStr));
  },

  // ---------- 백업 가져오기(설정 > 내보내기로 만든 JSON 복원) ----------
  // 본인이 총무/총대였던 그룹(owner_id = 내보낸 계정)만 가져온다. 다른 사람이 총무인 그룹은
  // 소유권을 옮길 수 없어 제외한다. 가져온 그룹의 멤버 중 아이디(user_id)가 연결돼 있던 멤버는
  // 그 아이디가 이 계정과 무관한 다른 사람의 것이라 user_id 를 비워 "외부" 멤버로 바꿔 넣는다
  // (본인이었던 총무 멤버 행만 새 계정 id로 연결). 결제/입금/공금 등 활동 내역은 여러 멤버가
  // 공유하는 데이터라 함께 가져오지 않는다. 그 외 범위는 새 id 로 다시 만들고, 서로 참조하는
  // id(분류/원천/반복규칙)는 옛id→새id 매핑표로 바꿔 끼워 넣는다.
  async importBackup(userId, payload) {
    if (payload?.app !== 'gacatboo' || !payload?.data) throw new Error('유효하지 않은 백업 파일입니다.');
    const data = payload.data;
    const summary = {};

    // 1) 원천: 최상위 먼저 만들어 옛id→새id 매핑을 얻은 뒤, 자식의 parent_id 를 그 매핑으로 바꿔 넣는다.
    const sourceIdMap = {};
    if (Array.isArray(data.sources) && data.sources.length) {
      const tops = data.sources.filter((s) => s.parent_id == null);
      const children = data.sources.filter((s) => s.parent_id != null);
      for (const s of tops) {
        const row = unwrap(await supabase.from('sources').insert({ user_id: userId, name: s.name, parent_id: null, sort_order: s.sort_order ?? 0 }).select().single());
        sourceIdMap[s.id] = row.id;
      }
      for (const s of children) {
        const row = unwrap(await supabase.from('sources').insert({ user_id: userId, name: s.name, parent_id: sourceIdMap[s.parent_id] ?? null, sort_order: s.sort_order ?? 0 }).select().single());
        sourceIdMap[s.id] = row.id;
      }
      summary.sources = tops.length + children.length;
    }

    // 2) 수입/지출 분류
    const categoryIdMap = {};
    const catRows = [...(data.income_categories || []), ...(data.expense_categories || []), ...(data.transfer_categories || [])];
    // 대분류 먼저, 소분류(0145)는 대분류 id 를 새 id 로 바꿔서(내보내기 형식: 대분류.children, 또는 parent_id 가 있는 행)
    const subRows = [...catRows.flatMap((c) => (c.children || []).map((x) => ({ ...x, parent_id: c.id }))), ...catRows.filter((c) => c.parent_id != null)];
    const topRows = catRows.filter((c) => c.parent_id == null);
    // 이미 같은 이름(같은 유형 대분류 / 같은 대분류 아래 소분류)이 있으면 새로 만들지 않고 그 분류에 연결(0147 이름 중복 금지)
    const existingCats = unwrap(await supabase.from('categories').select('id, type, name, parent_id'));
    for (const c of topRows) {
      const hit = existingCats.find((x) => x.parent_id == null && x.type === c.type && x.name === c.name);
      const row = hit || unwrap(await supabase.from('categories').insert({ user_id: userId, type: c.type, name: c.name, emoji: c.emoji || '', color: c.color || '', sort_order: c.sort_order ?? 0 }).select().single());
      categoryIdMap[c.id] = row.id;
    }
    for (const c of subRows) {
      const pid = categoryIdMap[c.parent_id];
      if (!pid) continue;
      const hit = existingCats.find((x) => x.parent_id === pid && x.name === c.name);
      const row = hit || unwrap(await supabase.from('categories').insert({ user_id: userId, type: c.type, name: c.name, emoji: '', color: '', sort_order: c.sort_order ?? 0, parent_id: pid }).select().single());
      categoryIdMap[c.id] = row.id;
    }
    if (catRows.length) summary.categories = topRows.length + subRows.length;

    // 3) 분류별 예산(매핑에 없는 분류를 참조하던 행은 건너뜀)
    if (Array.isArray(data.category_budgets) && data.category_budgets.length) {
      const rows = data.category_budgets.filter((b) => categoryIdMap[b.category_id])
        .map((b) => ({ user_id: userId, category_id: categoryIdMap[b.category_id], year: b.year, month: b.month, amount: b.amount }));
      if (rows.length) unwrap(await supabase.from('category_budgets').insert(rows));
      summary.category_budgets = rows.length;
    }

    // 4) 카드 실적 구간(원천 매핑이 없으면 건너뜀)
    if (Array.isArray(data.card_benefit_tiers) && data.card_benefit_tiers.length) {
      const rows = data.card_benefit_tiers.filter((t) => sourceIdMap[t.source_id])
        .map((t) => ({ user_id: userId, source_id: sourceIdMap[t.source_id], threshold: t.threshold, benefit: t.benefit, sort_order: t.sort_order ?? 0 }));
      if (rows.length) unwrap(await supabase.from('card_benefit_tiers').insert(rows));
      summary.card_benefit_tiers = rows.length;
    }

    // 5) 친구 분류 + 친구(friend_user_id 는 전역 프로필 id라 매핑 없이 그대로 유지)
    const friendGroupIdMap = {};
    if (Array.isArray(data.friend_groups) && data.friend_groups.length) {
      for (const g of data.friend_groups) {
        const row = unwrap(await supabase.from('friend_groups').insert({ user_id: userId, name: g.name, sort_order: g.sort_order ?? 0 }).select().single());
        friendGroupIdMap[g.id] = row.id;
      }
      summary.friend_groups = data.friend_groups.length;
    }
    if (Array.isArray(data.friends) && data.friends.length) {
      const rows = data.friends.map((f) => ({
        user_id: userId, friend_user_id: f.friend_user_id || null, nickname: f.nickname || '',
        group_id: f.group_id != null ? (friendGroupIdMap[f.group_id] ?? null) : null, sort_order: f.sort_order ?? 0,
      }));
      unwrap(await supabase.from('friends').insert(rows));
      summary.friends = rows.length;
    }

    // 6) 반복 규칙(그룹에 연결된 규칙은 그룹 자체를 가져오지 않으므로 제외하고 개인 규칙만 복원)
    const recurringIdMap = {};
    const personalRules = (data.recurring_rules || []).filter((r) => !r.group_id);
    for (const r of personalRules) {
      const row = unwrap(await supabase.from('recurring_rules').insert({
        user_id: userId, type: r.type, amount: r.amount, target: 'transaction',
        category_id: r.category_id != null ? (categoryIdMap[r.category_id] ?? null) : null,
        category_name: r.category_name || '', category_emoji: r.category_emoji || '', category_color: r.category_color || '',
        source_id: r.source_id != null ? (sourceIdMap[r.source_id] ?? null) : null, source_name: r.source_name || '',
        content: r.content || '', memo: r.memo || '', start_date: r.start_date, end_date: r.end_date || null,
        freq_unit: r.freq_unit, freq_interval: r.freq_interval, weekdays: r.weekdays || [],
        label: r.label || '', active: r.active, business_day_rule: r.business_day_rule || 'none', anchor_day: r.anchor_day ?? null,
      }).select().single());
      recurringIdMap[r.id] = row.id;
    }
    if (personalRules.length) summary.recurring_rules = personalRules.length;

    // 7) 개인 가계부(묶어서 저장 — 한 번에 너무 많이 보내면 실패할 수 있음)
    if (Array.isArray(data.transactions) && data.transactions.length) {
      const rows = data.transactions.map((t) => ({
        user_id: userId, created_by: userId, group_id: null, type: t.type, date: t.date, amount: t.amount,
        category_id: t.category_id != null ? (categoryIdMap[t.category_id] ?? null) : null,
        category_name: t.category_name || '', category_emoji: t.category_emoji || '', category_color: t.category_color || '',
        source_id: t.source_id != null ? (sourceIdMap[t.source_id] ?? null) : null, source_name: t.source_name || '',
        to_source_id: t.to_source_id != null ? (sourceIdMap[t.to_source_id] ?? null) : null, to_source_name: t.to_source_name || '',
        content: t.content || '', memo: t.memo || '',
        input_currency: t.input_currency || null, input_amount: t.input_amount ?? null, fx_rate: t.fx_rate ?? null,
        items: t.items || null,
        recurring_id: t.recurring_id != null ? (recurringIdMap[t.recurring_id] ?? null) : null,
      }));
      const CHUNK = 500;
      for (let i = 0; i < rows.length; i += CHUNK) {
        unwrap(await supabase.from('transactions').insert(rows.slice(i, i + CHUNK)));
      }
      summary.transactions = rows.length;
    }

    // 8) 내가 총무/총대였던 그룹 + 멤버(연결된 아이디는 비워서 외부 멤버로)
    if (Array.isArray(data.groups) && data.groups.length) {
      const exportedBy = payload.exported_by;
      const ownedGroups = exportedBy ? data.groups.filter((g) => g.owner_id === exportedBy) : [];
      const groupIdMap = {};
      for (const g of ownedGroups) {
        const ownerMember = (data.group_members || []).find((m) => m.group_id === g.id && m.role === 'owner');
        const newGroup = await db.createGroup(userId, {
          name: g.name, description: g.description, category: g.category, category_emoji: g.category_emoji,
          color: g.color, start_date: g.start_date, end_date: g.end_date, nickname: ownerMember?.nickname || '',
        });
        groupIdMap[g.id] = newGroup.id;
      }
      if (ownedGroups.length) {
        const otherMembers = (data.group_members || []).filter((m) => groupIdMap[m.group_id] && m.role !== 'owner');
        if (otherMembers.length) {
          const rows = otherMembers.map((m) => ({
            group_id: groupIdMap[m.group_id], user_id: null, role: 'member', // 연결된 아이디였어도 비움(외부 멤버로 표기)
            nickname: m.nickname || '', start_date: m.start_date, end_date: m.end_date || null, contact: m.contact || '',
          }));
          unwrap(await supabase.from('group_members').insert(rows));
        }
        summary.groups = ownedGroups.length;
        summary.group_members = otherMembers.length + ownedGroups.length;
      }
      const skipped = data.groups.length - ownedGroups.length;
      if (skipped > 0) summary.groups_skipped = skipped;
    }
    return summary;
  },
};
