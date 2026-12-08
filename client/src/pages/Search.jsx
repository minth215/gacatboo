import { useEffect, useState, useCallback, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { db, flatCategories } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { fmtPUnit } from '../lib/primaryCurrency.js';
import TransactionList from '../components/TransactionList.jsx';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';
import { useInstallmentDeleteChoice } from '../components/InstallmentDeleteModal.jsx';

export default function Search() {
  const { user } = useAuth();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();

  const [q, setQ] = useState(params.get('q') || '');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);

  // 필터 (전체 기간 서버 조회)
  const [showFilter, setShowFilter] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [typeFilter, setTypeFilter] = useState('all'); // all | income | expense
  const [catFilter, setCatFilter] = useState('');
  const [srcFilter, setSrcFilter] = useState('');

  const [catOptions, setCatOptions] = useState([]);
  const [srcOptions, setSrcOptions] = useState([]);

  useEffect(() => {
    db.listCategories()
      // 대분류 + 소분류(0145) 이름
      .then((cs) => setCatOptions([...new Set(flatCategories(cs).map((c) => c.name).filter(Boolean))]))
      .catch(() => {});
    db.listSources()
      .then(({ flat }) => setSrcOptions([...new Set(flat.map((s) => s.name).filter(Boolean))]))
      .catch(() => {});
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    db.searchTransactions({
      from: from || undefined,
      to: to || undefined,
      type: typeFilter,
      category: catFilter || undefined,
      source: srcFilter || undefined,
      userId: user.id,
    })
      .then(setRows)
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  }, [from, to, typeFilter, catFilter, srcFilter, user.id]);

  useEffect(() => { load(); }, [load]);

  // 텍스트 검색은 클라이언트에서 (내용·분류·원천·메모)
  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return rows;
    return rows.filter((t) => {
      const hay = [t.content, t.category_name, t.source_name, t.memo].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(term);
    });
  }, [rows, q]);

  const fIncome = filtered.filter((t) => t.type === 'income').reduce((s, t) => s + Number(t.amount), 0);
  const fExpense = filtered.filter((t) => t.type === 'expense').reduce((s, t) => s + Number(t.amount), 0);

  const filterActive = !!(from || to || typeFilter !== 'all' || catFilter || srcFilter);
  const resetFilter = () => { setFrom(''); setTo(''); setTypeFilter('all'); setCatFilter(''); setSrcFilter(''); };

  const onSearchChange = (v) => {
    setQ(v);
    const next = new URLSearchParams(params);
    if (v.trim()) next.set('q', v); else next.delete('q');
    setParams(next, { replace: true });
  };

  // 보이는 항목(개인 항목 + 내가 속한 그룹의 공유 항목)은 누가 등록했든 전부 수정/삭제 가능.
  const canEdit = () => true;
  const openEdit = (t) => {
    if (t.origin_type === 'payment') nav(`/tx/${t.origin_id}?group=${t.origin_group_id}&kind=payment`);
    else if (t.origin_type === 'deposit') nav(`/tx/${t.origin_id}?group=${t.origin_group_id}&kind=deposit`);
    else if (t.origin_type === 'pooled_fund_transfer' && t.origin_id) nav(`/tx/${t.origin_id}?group=${t.origin_group_id}&kind=pooled-transfer&from=ledger`);
    else if (t.origin_type) nav(`/groups/${t.origin_group_id}?edit=${t.origin_type}:${t.origin_id}`);
    else nav(`/tx/${t.id}`);
  };
  const [askInstallmentDelete, installmentDeleteEl] = useInstallmentDeleteChoice();
  const remove = async (t) => {
    const msg = t.origin_type === 'pooled_fund_transfer'
      ? '이 항목을 삭제하면 그룹의 이체 내역도 함께 삭제됩니다. 계속할까요?'
      : t.origin_type
      ? '이 항목을 삭제하면 그룹의 결제/입금 내역과 연결된 다른 가계부 항목도 함께 삭제됩니다. 계속할까요?'
      : '이 항목을 삭제할까요?';
    // 할부 기록은 "할부 기록 전체 삭제 / 단건 삭제" 선택
    let choice = 'one';
    if (!t.origin_type && t.installment_total) {
      choice = await askInstallmentDelete(t);
      if (!choice) return;
    } else if (!confirm(msg)) return;
    try {
      if (t.origin_type === 'payment') await db.deletePayment(t.origin_id);
      else if (t.origin_type === 'deposit') await db.deleteDeposit(t.origin_id);
      else if (t.origin_type === 'pooled_fund_transfer' && t.origin_id) await db.deletePooledFundTransfer(t.origin_id);
      else if (choice === 'all') await db.deleteInstallmentGroup(t);
      else if (choice === 'after') await db.deleteInstallmentAfter(t);
      else await db.deleteTransaction(t.id);
      load();
    } catch (e) { alert(e.message); }
  };

  const selStyle = { padding: 10, border: '1px solid var(--line)', borderRadius: 10, background: 'var(--k-bg-fff)' };

  return (
    <div style={{ padding: '44px 0 12px' }}>
      {installmentDeleteEl}
      <PageHeader title="검색" />

      <div className="card" style={{ padding: 10, marginBottom: 12 }}>
        <div className="row">
          <input
            value={q}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="내용·분류·원천 검색 (전체 기간)"
            style={{ flex: 1, padding: 10, border: '1px solid var(--line)', borderRadius: 10, background: 'var(--k-bg-fff)' }}
            autoFocus
          />
          <button className="btn sm" onClick={() => setShowFilter((v) => !v)}>필터{filterActive ? ' •' : ''}</button>
        </div>

        {showFilter && (
          <div style={{ marginTop: 10 }}>
            <label className="small muted" style={{ display: 'block', marginBottom: 4 }}>기간</label>
            <div className="grid2">
              <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} style={selStyle} />
              <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} style={selStyle} />
            </div>

            <div className="pill-toggle" style={{ display: 'flex', width: '100%', marginTop: 8 }}>
              <button style={{ flex: 1 }} className={typeFilter === 'all' ? 'active' : ''} onClick={() => setTypeFilter('all')}>전체</button>
              <button style={{ flex: 1 }} className={typeFilter === 'income' ? 'income active' : ''} onClick={() => setTypeFilter('income')}>수입</button>
              <button style={{ flex: 1 }} className={typeFilter === 'expense' ? 'expense active' : ''} onClick={() => setTypeFilter('expense')}>지출</button>
            </div>

            <div className="grid2" style={{ marginTop: 8 }}>
              <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} style={selStyle}>
                <option value="">분류 전체</option>
                {catOptions.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={srcFilter} onChange={(e) => setSrcFilter(e.target.value)} style={selStyle}>
                <option value="">원천 전체</option>
                {srcOptions.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>

            {filterActive && <button className="btn sm ghost" style={{ marginTop: 8 }} onClick={resetFilter}>필터 초기화</button>}
          </div>
        )}

        <div className="small muted" style={{ marginTop: 8 }}>
          결과 {filtered.length}건 · <span style={{ color: 'var(--income)', fontWeight: 700 }}>+{fmtPUnit(fIncome)}</span> · <span style={{ color: 'var(--expense)', fontWeight: 700 }}>-{fmtPUnit(fExpense)}</span>
        </div>
      </div>

      {loading ? (
        <Spinner />
      ) : (
        <TransactionList
          transactions={filtered}
          canEdit={canEdit}
          onEdit={openEdit}
          onDelete={remove}
        />
      )}
    </div>
  );
}
