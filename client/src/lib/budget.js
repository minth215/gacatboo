// 예산 적용 값 계산(분류별·전체 공통): 그 달 재정의 ?? 그 해 기본(month 0) ?? null(미설정)
export function effectiveOf(rows, month) {
  const own = rows.find((r) => r.month === month);
  if (own) return Number(own.amount);
  const base = rows.find((r) => r.month === 0);
  return base ? Number(base.amount) : null;
}

// 분류 하나(id)의 그 달 예산
export const catOwnBudget = (catRows, id, month) => effectiveOf(catRows.filter((r) => r.category_id === id), month);

// 대분류의 소분류 예산 합(설정한 소분류만). 하나도 없으면 null
export function subBudgetSum(catRows, cat, month) {
  const vals = (cat.children || []).map((x) => catOwnBudget(catRows, x.id, month)).filter((v) => v != null);
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
}

// 대분류의 그 달 예산: 대분류(전체) 예산이 있으면 그 값, 없으면 소분류 예산 합, 둘 다 없으면 null
export function catMonthBudget(catRows, cat, month) {
  const own = catOwnBudget(catRows, cat.id, month);
  return own != null ? own : subBudgetSum(catRows, cat, month);
}

// 그 달 분류별 예산 합(설정한 분류만). cats: 이 종류(수입/지출)의 대분류(children = 소분류)
export function categorySum(catRows, cats, month) {
  return cats.reduce((s, c) => s + (catMonthBudget(catRows, c, month) || 0), 0);
}

// 전체 예산 검사: 그 달 전체 예산(설정돼 있으면)이 분류별 예산 합보다 커야 함. 어긋나는 첫 달과 값들을 돌려줌
export function findBudgetConflict(totalRows, catRows, cats) {
  for (let m = 1; m <= 12; m++) {
    const total = effectiveOf(totalRows, m);
    if (total == null) continue;
    const sum = categorySum(catRows, cats, m);
    if (sum > 0 && total <= sum) return { month: m, total, sum };
  }
  return null;
}

// 소분류 예산 합이 대분류(전체) 예산을 넘는 달(대분류 예산이 있는 달만).
// override: 그 달 대분류 예산이 월별 재정의인지(아니면 기본 예산을 따름)
export function findSubConflicts(catRows, cat) {
  const out = [];
  for (let m = 1; m <= 12; m++) {
    const own = catOwnBudget(catRows, cat.id, m);
    if (own == null) continue;
    const sum = subBudgetSum(catRows, cat, m);
    if (sum != null && sum > own) {
      out.push({ month: m, own, sum, override: catRows.some((r) => r.category_id === cat.id && r.month === m) });
    }
  }
  return out;
}
