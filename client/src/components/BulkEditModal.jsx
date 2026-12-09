import { useEffect, useState } from 'react';
import { db, flatCategories } from '../lib/db.js';
import { today } from '../lib/format.js';
import CategoryOptions from './CategoryOptions.jsx';

const FIELD_TITLE = {
  content: '내용 일괄 수정', date: '날짜 일괄 수정', category: '분류 일괄 수정', source: '원천 일괄 수정',
};

// 가계부 선택 모드에서 고른 항목들의 내용/날짜/분류/원천을 한 번에 같은 값으로 바꾸는 모달.
// field 에 따라 입력 UI만 다르고, 확인을 누르면 onApply(patch) 로 바뀔 값을 넘긴다.
// selectedTypes: 고른 기록들의 유형(income/expense/transfer) — 분류 일괄 수정의 수입/지출/이체 탭 기본값과 유형 변경 확인에 사용
const TYPE_TABS = [['income', '수입'], ['expense', '지출'], ['transfer', '이체']];
const TYPE_LABEL = Object.fromEntries(TYPE_TABS);
export default function BulkEditModal({ field, count, selectedTypes = [], onClose, onApply }) {
  // 분류 탭: 고른 기록 중 가장 많은 유형(같으면 지출 → 수입 → 이체 순)
  const [catTab, setCatTab] = useState(() => {
    const n = (t) => selectedTypes.filter((x) => x === t).length;
    return ['expense', 'income', 'transfer'].reduce((best, t) => (n(t) > n(best) ? t : best), 'expense');
  });
  const [content, setContent] = useState('');
  const [date, setDate] = useState(today());
  const [categoryId, setCategoryId] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [categories, setCategories] = useState([]);
  const [sources, setSources] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    // 대분류 + 소분류(0145) 한 줄로(소분류는 대분류의 이모지·색)
    if (field === 'category') db.listCategories().then((tops) => setCategories(flatCategories(tops))).catch(() => {});
    if (field === 'source') db.listSources().then(({ tree }) => setSources(tree)).catch(() => {});
  }, [field]);

  // 선택지: 고른 탭(수입/지출/이체)의 분류만 — 소분류가 있는 대분류는 라벨, 소분류 선택(CategoryOptions)
  const tabCats = categories.filter((c) => c.type === catTab);

  const confirm = async () => {
    setError('');
    let patch = null;
    if (field === 'content') {
      if (!content.trim()) return setError('내용을 입력하세요.');
      patch = { content: content.trim() };
    } else if (field === 'date') {
      patch = { date };
    } else if (field === 'category') {
      if (!categoryId) return setError('분류를 선택하세요.');
      const c = categories.find((x) => String(x.id) === categoryId && x.type === catTab);
      if (!c) return setError('분류를 선택하세요.');
      // 수입/지출 기록은 이체로 바꿀 수 없음(출금 또는 입금 원천이 비게 됨)
      if (catTab === 'transfer' && selectedTypes.some((t) => t !== 'transfer')) return setError('수입/지출 기록은 이체로 변경할 수 없습니다.');
      // 유형이 바뀌는 기록이 있으면 한 번 더 확인(예: "수입 기록 1 건, 이체 기록 1 건이 포함되어 있습니다.")
      const others = TYPE_TABS.map(([t, label]) => [label, selectedTypes.filter((x) => x === t && t !== catTab).length]).filter(([, n]) => n > 0);
      if (others.length && !window.confirm(`${others.map(([label, n]) => `${label} 기록 ${n} 건`).join(', ')}이 포함되어 있습니다. 일괄 변경하시겠습니까?`)) return;
      patch = {
        type: catTab, category_id: c.id, category_name: c.name, category_emoji: c.emoji || '', category_color: c.color || '',
        // 이체가 수입/지출로 바뀌면 입금 쪽 정보는 비움(원천은 화면 쪽에서 기록마다: 수입=입금 원천, 지출=출금 원천)
        ...(catTab !== 'transfer' ? { to_source_id: null, to_source_name: '', to_amount: null, to_currency: null } : {}),
      };
    } else if (field === 'source') {
      if (!sourceId) return setError('원천을 선택하세요.');
      const flat = sources.flatMap((top) => [top, ...(top.children || [])]);
      const s = flat.find((x) => String(x.id) === sourceId);
      if (!s) return setError('원천을 선택하세요.');
      patch = { source_id: s.id, source_name: s.name };
    }
    if (!patch) return;
    setBusy(true);
    try {
      await onApply(patch);
    } catch (e) {
      setError(e.message || '수정에 실패했습니다.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="catmodal-overlay" onClick={onClose}>
      <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
        {/* 헤더 + 바로 아래 안내 문구(시트의 기본 간격 없이 붙여서) */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--k-tx-191722)' }}>{FIELD_TITLE[field]}</div>
            <button aria-label="닫기" onClick={onClose} className="catmodal-icon-btn">
              <svg width="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
            </button>
          </div>
          <p className="small muted" style={{ margin: '4px 0 0' }}>선택한 {count} 건에 모두 같은 값이 적용됩니다.</p>
        </div>

        {field === 'content' && (
          <input
            type="text" autoFocus value={content} onChange={(e) => setContent(e.target.value)} placeholder="내용"
            style={{ width: '100%', border: '1px solid var(--k-bd-e4e2e6)', borderRadius: 10, padding: '10px 12px', fontFamily: 'inherit', fontSize: 14, color: 'var(--k-tx-191722)' }}
          />
        )}
        {field === 'date' && (
          <input
            type="date" value={date} onChange={(e) => setDate(e.target.value)}
            style={{ width: '100%', border: '1px solid var(--k-bd-e4e2e6)', borderRadius: 10, padding: '10px 12px', fontFamily: 'inherit', fontSize: 14, color: 'var(--k-tx-191722)' }}
          />
        )}
        {field === 'category' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {/* 수입/지출/이체 탭 — 셀렉트에는 고른 탭의 분류만 */}
            <div style={{ display: 'flex', background: 'var(--k-bg-f4f2f0)', borderRadius: 999, padding: 3 }}>
              {TYPE_TABS.map(([t, label]) => (
                <button
                  key={t} type="button" onClick={() => { setCatTab(t); setCategoryId(''); }}
                  style={{ flex: 1, border: 'none', borderRadius: 999, padding: '8px 0', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 700, cursor: 'pointer', background: catTab === t ? 'var(--k-bg-fff)' : 'transparent', color: catTab === t ? 'var(--k-tx-191722)' : 'var(--k-tx-8b8798)' }}
                >{label}</button>
              ))}
            </div>
            <select
              value={categoryId} onChange={(e) => setCategoryId(e.target.value)}
              style={{ width: '100%', border: '1px solid var(--k-bd-e4e2e6)', borderRadius: 10, padding: '10px 12px', fontFamily: 'inherit', fontSize: 14, color: 'var(--k-tx-191722)', background: 'var(--k-bg-fff)' }}
            >
              <option value="">{tabCats.length ? '분류 선택' : `${TYPE_LABEL[catTab]} 분류가 없습니다`}</option>
              <CategoryOptions cats={tabCats} value={categoryId} />
            </select>
          </div>
        )}
        {field === 'source' && (
          <select
            value={sourceId} onChange={(e) => setSourceId(e.target.value)}
            style={{ width: '100%', border: '1px solid var(--k-bd-e4e2e6)', borderRadius: 10, padding: '10px 12px', fontFamily: 'inherit', fontSize: 14, color: 'var(--k-tx-191722)', background: 'var(--k-bg-fff)' }}
          >
            <option value="">원천 선택</option>
            {sources.map((top) => (
              top.children?.length ? (
                <optgroup key={top.id} label={top.name}>
                  {String(sourceId) === String(top.id) && <option value={top.id}>{top.name}</option>}
                  {top.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </optgroup>
              ) : null /* 원천 그룹은 선택 불가(세부 항목만) */
            ))}
          </select>
        )}

        {error && <p className="error" style={{ margin: 0 }}>{error}</p>}

        <button type="button" className="btn-ink-pill" style={{ marginTop: 0, height: 44, fontSize: 14 }} onClick={confirm} disabled={busy}>
          {busy ? '적용 중…' : '적용'}
        </button>
      </div>
    </div>
  );
}
