import { createPortal } from 'react-dom';

// 반복 관리 필터 하단 모달(그룹 페이지 필터와 같은 모양). 선택은 바로 반영되고 "적용하기"는 모달만 닫는다.
// type: 'all' | 'income' | 'expense' | 'transfer'(가계부 필터와 같은 탭) / scopes: [] = 전체, ['personal','group']
// showEnded: 종료일이 지난 반복 표시(기본 숨김)
const toggleIn = (arr, v) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
const TYPES = [['all', '전체'], ['income', '수입'], ['expense', '지출'], ['transfer', '이체']];
export const RECURRING_FILTER_DEFAULT = { type: 'all', scopes: [], showEnded: false };

export default function RecurringFilterSheet({ filter, setFilter, onClose }) {
  const chipRow = (label, key, options) => (
    <>
      <div style={{ flex: 'none', marginTop: 22, fontSize: 12.75, fontWeight: 700, color: 'var(--k-tx-191722)' }}>{label}</div>
      <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {[['', '전체'], ...options].map(([v, name]) => {
          const checked = v === '' ? filter[key].length === 0 : filter[key].includes(v);
          return (
            <button
              key={name} type="button"
              onClick={() => setFilter((f) => ({ ...f, [key]: v === '' ? [] : toggleIn(f[key], v) }))}
              style={{ border: `1.5px solid ${checked ? 'var(--k-bd-191722)' : 'var(--k-bd-efeef2)'}`, borderRadius: 999, background: 'var(--k-bg-fff)', color: checked ? 'var(--k-tx-191722)' : 'var(--k-tx-6c6779)', fontFamily: 'inherit', fontSize: 12.25, fontWeight: 600, padding: '8px 14px', cursor: 'pointer' }}
            >{name}</button>
          );
        })}
      </div>
    </>
  );
  return createPortal(
    <div style={{ position: 'fixed', inset: 0, zIndex: 80 }}>
      <div onClick={onClose} style={{ position: 'absolute', inset: 0, background: 'rgba(25,23,34,.42)' }} />
      <div className="ledger-filter-sheet" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, maxHeight: '88%', background: 'var(--k-bg-fff)', borderRadius: '24px 24px 0 0', boxShadow: '0 -12px 32px rgb(var(--k-sh) / calc(.18 * var(--k-sha)))', padding: '10px 20px calc(24px + env(safe-area-inset-bottom))', animation: 'sheet-up .22s ease-out', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ width: 36, height: 4, borderRadius: 2, background: 'var(--k-bg-e4e2e7)', margin: '0 auto 14px', flex: 'none' }} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
          <div style={{ fontSize: 16, fontWeight: 800, color: 'var(--k-tx-191722)', letterSpacing: '-.3px' }}>필터</div>
          <button type="button" onClick={() => setFilter(RECURRING_FILTER_DEFAULT)} style={{ border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 12.25, fontWeight: 700, color: 'var(--k-tx-8b8798)', cursor: 'pointer', padding: '4px 2px' }}>초기화</button>
        </div>
        {/* 유형: 가계부 필터와 같은 탭(하나만) */}
        <div style={{ marginTop: 16, display: 'flex', background: 'var(--k-bg-f4f2f0)', borderRadius: 999, padding: 3, flex: 'none' }}>
          {TYPES.map(([k, label]) => (
            <button
              key={k} type="button" onClick={() => setFilter((f) => ({ ...f, type: k }))}
              style={{ flex: 1, border: 'none', borderRadius: 999, padding: '9px 0', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 700, cursor: 'pointer', background: filter.type === k ? 'var(--k-bg-fff)' : 'transparent', color: filter.type === k ? 'var(--k-tx-191722)' : 'var(--k-tx-8b8798)' }}
            >{label}</button>
          ))}
        </div>
        {chipRow('구분', 'scopes', [['personal', '개인'], ['group', '그룹']])}
        <div style={{ flex: 'none', marginTop: 22, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: 12.75, fontWeight: 700, color: 'var(--k-tx-191722)' }}>종료된 반복 항목 표시</span>
          <button type="button" role="switch" aria-checked={filter.showEnded} aria-label="종료된 반복 항목 표시"
            className={`ios-toggle${filter.showEnded ? ' on' : ''}`} onClick={() => setFilter((f) => ({ ...f, showEnded: !f.showEnded }))}>
            <span className="ios-toggle-knob" />
          </button>
        </div>
        <button type="button" onClick={onClose} style={{ flex: 'none', marginTop: 26, width: '100%', fontFamily: 'inherit', height: 52, border: 'none', borderRadius: 999, background: 'var(--k-bg-191722)', color: 'var(--k-onink-fff)', fontSize: 14, fontWeight: 700, cursor: 'pointer' }}>적용하기</button>
      </div>
    </div>,
    document.body
  );
}
