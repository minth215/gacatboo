import { useEffect, useState, useCallback, useMemo } from 'react';
import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import { db } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { fmtNum, currentYear } from '../lib/format.js';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';
import { findBudgetConflict, findSubConflicts } from '../lib/budget.js';
import ConfirmModal from '../components/ConfirmModal.jsx';

const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);
const onlyDigits = (v) => v.replace(/[^0-9]/g, '').replace(/^0+(?=\d)/, '');

// 통계 페이지와 동일한 원형 화살표 버튼 스타일
const roundBtn = {
  width: 32, height: 32, borderRadius: '50%', border: 'none', background: 'var(--k-bg-fff)',
  boxShadow: '0 3px 12px rgb(var(--k-sh) / calc(.1 * var(--k-sha)))', cursor: 'pointer', color: 'var(--k-tx-8b8798)',
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0, flex: 'none',
};
const arrow = (points) => (
  <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><polyline points={points} /></svg>
);

// 금액 입력: 오른쪽 정렬 인라인 필드 + "원" 접미사. value 가 비어 있으면(= 이 달은 재정의 없음)
// placeholder 로 실제 적용될 금액(기본 예산)을 흐리게 보여준다.
function AmountField({ value, placeholder, onChange, onBlur }) {
  return (
    <div style={{ position: 'relative' }}>
      <input
        type="text" inputMode="numeric"
        value={value ? Number(value).toLocaleString('ko-KR') : ''}
        placeholder={placeholder}
        onChange={(e) => onChange(onlyDigits(e.target.value))}
        onBlur={onBlur}
        style={{
          width: 130, textAlign: 'right', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 700, color: 'var(--k-tx-191722)',
          background: 'transparent', border: 'none', outline: 'none', padding: '4px 22px 4px 4px', boxSizing: 'border-box',
        }}
      />
      <span style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', fontSize: 11.5, fontWeight: 600, color: 'var(--k-tx-a29ead)', pointerEvents: 'none' }}>원</span>
    </div>
  );
}

// /settings/budget/:type/:categoryId — categoryId 가 'total' 이면 그 종류(수입/지출)의 전체 예산.
// 전체 예산은 그 달 분류별 예산 합보다 커야 해서, 어느 쪽을 바꾸든 저장 전에 검사한다(어긋나면 되돌림).
// 소분류 예산: 소분류 예산의 합은 대분류(전체) 예산을 넘을 수 없음 — 넘으면 대분류 예산을 그 합으로 늘릴지 확인.
// 대분류 예산만, 또는 소분류 예산만 정해도 됨(대분류 예산이 없으면 소분류 예산 합이 그 분류의 예산).
export default function BudgetSet() {
  const { type, categoryId } = useParams();
  const isTotal = categoryId === 'total';
  const cid = isTotal ? null : Number(categoryId);
  const typeLabel = type === 'income' ? '수입' : '지출';
  const [params, setParams] = useSearchParams();
  const nav = useNavigate();
  const { user } = useAuth();

  const [year, setYear] = useState(() => params.get('year') || currentYear());
  const [category, setCategory] = useState(null);
  const [defaultAmount, setDefaultAmount] = useState('');
  const [monthAmounts, setMonthAmounts] = useState({});
  const [loading, setLoading] = useState(true);
  // 검사용: 이 종류의 분류 id, 그 해 분류별 예산 전체, 그 해 전체 예산
  const [toast, setToast] = useState('');
  const [toastKey, setToastKey] = useState(0);
  const showToast = (m) => { setToast(m); setToastKey((k) => k + 1); };
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(''), 2600); return () => clearTimeout(t); }, [toast, toastKey]);
  const [cats, setCats] = useState([]); // 이 종류의 대분류(children = 소분류)
  const [ask, setAsk] = useState(null); // { message, resolve } 확인 모달
  const [catRows, setCatRows] = useState([]);
  const [totalRows, setTotalRows] = useState([]);

  const setYearAndUrl = (y) => {
    setYear(y);
    const next = new URLSearchParams(params);
    next.set('year', y);
    setParams(next, { replace: true });
  };

  // 연도 선택기(select) 목록. 현재 연도 기준 앞뒤로 넉넉히 두고, 선택된 연도가 범위 밖이어도 포함시킨다.
  const yearOptions = useMemo(() => {
    const cur = Number(currentYear());
    const set = new Set();
    for (let y = cur - 20; y <= cur + 5; y++) set.add(y);
    set.add(Number(year));
    return [...set].sort((a, b) => a - b).map(String);
  }, [year]);

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      isTotal ? Promise.resolve({ name: `${typeLabel} 전체` }) : db.getCategory(cid),
      db.listCategories(type),
      db.listCategoryBudgetsForYear(Number(year)),
      db.listTotalBudgetsForYear(Number(year), type),
    ]).then(([cat, cats, allCatRows, tRows]) => {
      setCategory(cat);
      setCats(cats);
      setCatRows(allCatRows);
      setTotalRows(tRows);
      const rows = isTotal ? tRows : allCatRows.filter((r) => r.category_id === cid);
      const base = rows.find((r) => r.month === 0);
      setDefaultAmount(base ? String(base.amount) : '');
      const m = {};
      for (const row of rows) { if (row.month >= 1 && row.month <= 12) m[row.month] = String(row.amount); }
      setMonthAmounts(m);
    }).catch((e) => { alert(e.message); nav('/settings/budget'); }).finally(() => setLoading(false));
  }, [cid, isTotal, type, year, nav]);
  useEffect(() => { load(); }, [load]);

  if (loading || !category) return <Spinner />;

  const isSub = !isTotal && category.parent_id != null;
  // 소분류가 있는 대분류(또는 이 소분류의 대분류)
  const group = isTotal ? null : isSub ? cats.find((c) => c.id === category.parent_id) || null
    : (cats.find((c) => c.id === cid && c.children?.length) || null);
  const confirmAsync = (message) => new Promise((resolve) => setAsk({ message, resolve }));

  // 입력값을 저장된 값으로 되돌림(다시 불러오지 않아 화면이 깜빡이지 않음)
  const revert = (month) => {
    const own = (isTotal ? totalRows : catRows.filter((r) => r.category_id === cid));
    if (month === 0) { const b = own.find((r) => r.month === 0); setDefaultAmount(b ? String(b.amount) : ''); }
    else { const o = own.find((r) => r.month === month); setMonthAmounts((prev) => ({ ...prev, [month]: o ? String(o.amount) : '' })); }
  };
  const withRow = (rows, id, month, v) => [
    ...rows.filter((r) => !(r.category_id === id && r.month === month)),
    ...(v ? [{ category_id: id, year: Number(year), month, amount: Number(v) }] : []),
  ];
  // 바꾼 값을 반영해 검사. 막히면 null(입력은 되돌림), 통과하면 함께 저장할 대분류 예산 증액 목록([{ month, amount }])
  const check = async (month, v) => {
    const y = Number(year);
    let nextTotal = totalRows; let nextCat = catRows; const extra = [];
    if (isTotal) nextTotal = [...totalRows.filter((r) => r.month !== month), ...(v ? [{ year: y, month, amount: Number(v) }] : [])];
    else {
      nextCat = withRow(catRows, cid, month, v);
      const conf = group ? findSubConflicts(nextCat, group) : [];
      if (conf.length) {
        const need = Math.max(...conf.map((c) => c.sum));
        if (!isSub) {
          showToast(`소분류 예산의 합(${fmtNum(need)} 원)보다 작게 설정할 수 없어요`);
          revert(month);
          return null;
        }
        const ok = await confirmAsync(`${group.name} 소분류 예산의 합이 전체 예산을 초과합니다. 전체 예산을 ${fmtNum(need)} 원으로 증액할까요?`);
        if (!ok) { revert(month); return null; }
        // 기본 예산을 따르는 달은 기본 예산을, 월별로 정한 달은 그 달 예산을 늘림
        const baseConf = conf.filter((c) => !c.override);
        if (baseConf.length) extra.push({ month: 0, amount: Math.max(...baseConf.map((c) => c.sum)) });
        conf.filter((c) => c.override).forEach((c) => extra.push({ month: c.month, amount: c.sum }));
        extra.forEach((e) => { nextCat = withRow(nextCat, group.id, e.month, e.amount); });
      }
    }
    const c = findBudgetConflict(nextTotal, nextCat, cats);
    if (c) {
      showToast(`${c.month}월 ${typeLabel} 전체 예산(${fmtNum(c.total)} 원)은 분류별 예산 합계(${fmtNum(c.sum)} 원)보다 커야 해요`);
      revert(month);
      return null;
    }
    return extra;
  };
  const upsert = (m, v) => (isTotal ? db.upsertTotalBudget(user.id, type, Number(year), m, Number(v)) : db.upsertCategoryBudget(user.id, cid, Number(year), m, Number(v)));
  const remove = (m) => (isTotal ? db.deleteTotalBudget(type, Number(year), m) : db.deleteCategoryBudget(cid, Number(year), m));
  // 저장 성공 후 검사용 목록만 갱신(다시 불러오면 화면이 깜빡이고 다음 칸 포커스가 풀림)
  const syncLocal = (month, v) => {
    const y = Number(year);
    if (isTotal) setTotalRows((rows) => [...rows.filter((r) => r.month !== month), ...(v ? [{ year: y, month, amount: Number(v) }] : [])]);
    else setCatRows((rows) => [...rows.filter((r) => !(r.category_id === cid && r.month === month)), ...(v ? [{ category_id: cid, year: y, month, amount: Number(v) }] : [])]);
  };
  const save = async (m, v) => {
    const extra = await check(m, v);
    if (!extra) return;
    try {
      // 대분류(전체) 예산을 먼저 늘린 뒤 소분류 예산 저장
      for (const e of extra) await db.upsertCategoryBudget(user.id, group.id, Number(year), e.month, e.amount);
      if (extra.length) setCatRows((rows) => extra.reduce((acc, e) => withRow(acc, group.id, e.month, e.amount), rows));
      if (v) await upsert(m, v); else await remove(m);
      syncLocal(m, v);
      if (extra.length) showToast(`${group.name} 전체 예산을 늘렸어요`);
    } catch (e) { alert(e.message); load(); }
  };
  const saveDefault = () => save(0, defaultAmount);
  const saveMonth = (m) => save(m, monthAmounts[m]);

  return (
    <div style={{ padding: '44px 0 12px' }}>
      <PageHeader title={isTotal ? `${typeLabel} 전체 예산 설정` : group && !isSub ? `${category.name}(전체) 예산 설정` : `${category.name} 예산 설정`} flat />

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <button aria-label="이전" onClick={() => setYearAndUrl(String(Number(year) - 1))} style={roundBtn}>{arrow('15 6 9 12 15 18')}</button>
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', minWidth: 60 }}>
          <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-191722)', letterSpacing: '-.2px', whiteSpace: 'nowrap' }}>{year}년</span>
          <select value={year} aria-label="연도 선택" className="catmodal-date-input" onChange={(e) => setYearAndUrl(e.target.value)}>
            {yearOptions.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        <button aria-label="다음" onClick={() => setYearAndUrl(String(Number(year) + 1))} style={roundBtn}>{arrow('9 6 15 12 9 18')}</button>
      </div>

      <div className="tx-daycard" style={{ marginTop: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '13px 16px' }}>
          <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-tx-191722)' }}>기본 예산</span>
          <AmountField value={defaultAmount} placeholder="0" onChange={setDefaultAmount} onBlur={saveDefault} />
        </div>
      </div>

      <div className="tx-daycard" style={{ marginTop: 18 }}>
        {MONTHS.map((m, i) => (
          <div key={m} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '13px 16px', borderTop: i === 0 ? 'none' : '1.5px solid var(--k-divider)' }}>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--k-tx-191722)' }}>{m}월</span>
            <AmountField
              value={monthAmounts[m] || ''}
              placeholder={defaultAmount ? fmtNum(defaultAmount) : '0'}
              onChange={(v) => setMonthAmounts((prev) => ({ ...prev, [m]: v }))}
              onBlur={() => saveMonth(m)}
            />
          </div>
        ))}
      </div>
      {toast && <div key={toastKey} className="settle-toast">{toast}</div>}
      {ask && (
        <ConfirmModal
          message={ask.message}
          onYes={() => { ask.resolve(true); setAsk(null); }}
          onNo={() => { ask.resolve(false); setAsk(null); }}
        />
      )}
    </div>
  );
}
