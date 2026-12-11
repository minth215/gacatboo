import { useEffect, useState } from 'react';
import { dotDate } from '../lib/format.js';
import { createPortal } from 'react-dom';

// 가계부 필터 하단 모달(시안 2a 그대로). 유형(전체/수입/지출/이체)은 하나만, 분류(대분류-소분류)·원천(원천 그룹-원천)은 체크 목록으로 여러 개 선택.
// 고른 값은 "적용하기"를 눌러야 반영(그냥 닫으면 버림). 초기화는 창 안의 선택만 처음 상태로.
const TYPES = [{ key: 'all', label: '전체' }, { key: 'income', label: '수입' }, { key: 'expense', label: '지출' }, { key: 'transfer', label: '이체' }];
// 기간 선택 날짜 입력(가계부 검색 결과의 컨트롤 바에서 사용, 통계 페이지 "기간 선택" 컨트롤 바와 동일): 보이는 글자는 직접 그리고,
// 실제 <input type="date">를 영역 전체에 투명하게 덮어 탭만 받게 한다.
export function DateField({ value, onChange }) {
  return (
    <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', alignSelf: 'stretch', gap: 4 }}>
      <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-191722)', letterSpacing: '-.2px', pointerEvents: 'none' }}>{dotDate(value)}</span>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#a29ead" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none', pointerEvents: 'none' }}>
        <rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" />
      </svg>
      <input
        type="date" value={value} onChange={(e) => e.target.value && onChange(e.target.value)}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, border: 'none', padding: 0, margin: 0, cursor: 'pointer' }}
      />
    </span>
  );
}
// 모두 해제한 상태(빈 배열 = 전체와 구분). 이 값만 있으면 어떤 기록에도 맞지 않음
export const FILTER_NONE = '__none__';
const toggleIn = (arr, val) => (arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val]);

const ChevDown = () => <svg width="13" style={{ flex: "none" }} viewBox="0 0 24 24" fill="none" stroke="#8b8798" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>;
const ChevRight = () => <svg width="13" style={{ flex: "none" }} viewBox="0 0 24 24" fill="none" stroke="#8b8798" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 6 15 12 9 18" /></svg>;

export default function LedgerFilterSheet({
  categories, // [{ key: 분류 id, name, emoji, items: [{ key: 소분류 id, label }] }]
  sourceGroups, // [{ key: 원천 그룹 id, name, items: [{ key: 원천 id, label }] }]
  filterType: appliedType, setFilterType: commitType, filterCats: appliedCats, setFilterCats: commitCats, filterSrcs: appliedSrcs, setFilterSrcs: commitSrcs,
  onClose,
  onApply, // "적용하기"(없으면 onClose) — 가계부 검색은 여기서 결과 표시
}) {
  // 분류/원천은 한 번에 하나만 펼침('cat' | 'src' | null)
  // 창 안에서 고르는 값은 작업본 — "적용하기"를 눌렀을 때만 반영, 그냥 닫으면 버림
  const [filterType, setFilterType] = useState(appliedType);
  const [filterCats, setFilterCats] = useState(appliedCats);
  const [filterSrcs, setFilterSrcs] = useState(appliedSrcs);
  const close = () => onClose();
  // 모두 해제한 채로 "적용하기": 하나 이상 고르라는 토스트
  const [toast, setToast] = useState('');
  const [toastKey, setToastKey] = useState(0);
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(''), 2000); return () => clearTimeout(t); }, [toast, toastKey]);
  const apply = () => {
    const msg = (showCategory && filterCats.includes(FILTER_NONE)) ? '한 개 이상의 분류를 선택해 주세요'
      : filterSrcs.includes(FILTER_NONE) ? '한 개 이상의 원천을 선택해 주세요' : '';
    if (msg) { setToast(msg); setToastKey((k) => k + 1); return; }
    commitType(filterType); commitCats(filterCats); commitSrcs(filterSrcs);
    (onApply || onClose)();
  };
  // 처음 펼침: 전체 탭이면 원천, 수입/지출/이체 탭이면 분류
  const [expanded, setExpanded] = useState(() => (filterType === 'all' ? 'src' : 'cat'));
  const catExpanded = expanded === 'cat';
  const srcExpanded = expanded === 'src';
  const toggleSection = (key) => setExpanded((v) => (v === key ? null : key));
  const resetFilter = () => {
    setFilterType('all'); setFilterCats([]); setFilterSrcs([]);
  };
  // 분류는 수입/지출/이체 탭에서만 보임(유형마다 분류가 다름) — 유형을 바꾸면 분류 선택은 해제
  const showCategory = filterType === 'income' || filterType === 'expense' || filterType === 'transfer';
  const onType = (key) => {
    if (key !== filterType) setFilterCats([]);
    setFilterType(key);
    // 전체 탭은 분류가 없으니 원천을, 수입/지출/이체 탭은 분류를 펼침
    if (key !== filterType) setExpanded(key === 'all' ? 'src' : 'cat');
  };

  // 상위-하위 목록을 { key, label, emoji, items: [{ key, label }] } 로 맞춤.
  // 분류·원천 모두 id 로 고름(이름이 같은 다른 분류·원천은 따로).
  const norm = (g) => ({
    key: g.key ?? g.name, label: g.name, emoji: g.emoji || '',
    items: (g.items || []).map((it) => (typeof it === 'object' ? it : { key: it, label: it })),
  });
  // 창 안에서 고른 탭(수입/지출/이체)의 분류만
  const catGroups = categories.filter((c) => !c.type || c.type === filterType).map(norm);
  const srcGroups = sourceGroups.map(norm);

  // 라벨 옆 요약(목록 순서): 하위가 모두 선택된 상위는 상위 이름으로 묶어 표기
  const summaryOf = (groups, selected) => (selected.length === 0 ? '전체' : selected.includes(FILTER_NONE) ? '선택 안 함' : groups.flatMap((g) => {
    if (!g.items.length) return selected.includes(g.key) ? [g.label] : [];
    if (g.items.every((it) => selected.includes(it.key))) return [g.label];
    return g.items.filter((it) => selected.includes(it.key)).map((it) => it.label);
  }).join(', ') || '전체');
  const catSummary = summaryOf(catGroups, filterCats);
  const srcSummary = summaryOf(srcGroups, filterSrcs);

  // 체크 목록(상위-하위): 상위를 누르면 하위 전체 선택/해제. withParent: 상위도 함께 선택값에 넣음
  // (분류: 소분류가 생기기 전에 대분류로 저장된 기록도 걸리도록)
  // 선택값이 비어 있으면 "전체" = 모든 항목이 체크된 것으로 보임. 그 상태에서 하나를 끄면 나머지는 그대로 체크,
  // "전체"와 끈 항목만 해제. 하나하나 다 체크하면 다시 "전체"로
  const treeRows = (groups, selected, setSelected, withParent = false) => {
    const keysOf = (g) => (g.items.length ? (withParent ? [g.key, ...g.items.map((it) => it.key)] : g.items.map((it) => it.key)) : [g.key]);
    const allKeys = groups.flatMap(keysOf);
    const isAll = selected.length === 0;
    const eff = isAll ? allKeys : selected.filter((k) => k !== FILTER_NONE);
    // 다 체크되면 "전체"(빈 배열), 다 해제되면 "선택 안 함"
    const commit = (next) => setSelected(allKeys.length && allKeys.every((k) => next.includes(k)) ? [] : next.length ? next : [FILTER_NONE]);
    // "전체": 체크돼 있으면 모두 해제, 아니면 모두 체크
    const rows = [{ key: '전체', label: '전체', indent: false, bold: true, checked: isAll, onClick: () => setSelected(isAll ? [FILTER_NONE] : []) }];
    groups.forEach((g) => {
      const label = g.emoji ? `${g.emoji} ${g.label}` : g.label;
      if (g.items.length === 0) {
        rows.push({ key: `g:${g.key}`, label, indent: false, bold: false, checked: eff.includes(g.key), onClick: () => commit(toggleIn(eff, g.key)) });
      } else {
        const keys = g.items.map((it) => it.key);
        const allChecked = keys.every((k) => eff.includes(k));
        const all = keysOf(g);
        rows.push({
          key: `g:${g.key}`, label, indent: false, bold: true, checked: allChecked,
          onClick: () => commit(allChecked ? eff.filter((n) => !all.includes(n)) : [...new Set([...eff, ...all])]),
        });
        g.items.forEach((it) => {
          rows.push({
            key: `i:${g.key}/${it.key}`, label: it.label, indent: true, bold: false, checked: eff.includes(it.key),
            // 하위를 하나라도 빼면 상위도 선택에서 뺌
            onClick: () => {
              if (eff.includes(it.key)) return commit(eff.filter((n) => n !== it.key && !(withParent && n === g.key)));
              const next = [...eff, it.key];
              // 하위를 모두 고르면 상위도 함께(분류)
              commit(withParent && keys.every((k) => next.includes(k)) ? [...new Set([...next, g.key])] : next);
            },
          });
        });
      }
    });
    return rows.map((r) => ({
      ...r,
      fg: r.checked ? 'var(--k-tx-191722)' : 'var(--k-tx-6c6779)',
      dotBg: r.checked ? 'var(--k-bg-191722)' : 'var(--k-bg-fff)',
      dotBorder: r.checked ? 'var(--k-bd-191722)' : 'var(--k-bd-d8d5dc)',
      paddingLeft: r.indent ? '26px' : '0px',
      fontWeight: r.bold ? 700 : 500,
    }));
  };
  const srcRows = treeRows(srcGroups, filterSrcs, setFilterSrcs);
  const catRows = treeRows(catGroups, filterCats, setFilterCats, true);
  const checkRows = (rows) => (
    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', flex: '0 1 auto', minHeight: 0, overflowY: 'auto' }}>
      {rows.map((r) => (
        <button
          key={r.key} type="button" onClick={r.onClick}
          style={{ flex: 'none', border: 'none', background: 'transparent', fontFamily: 'inherit', padding: `9px 0 9px ${r.paddingLeft}`, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left' }}
        >
          <span style={{ width: 17, height: 17, borderRadius: 4, border: `1.5px solid ${r.dotBorder}`, background: r.dotBg, flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
            {r.checked && <svg width="9" viewBox="0 0 24 24" fill="none" stroke="var(--k-onink-fff)" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}
          </span>
          <span style={{ fontSize: 13, color: r.fg, fontWeight: r.fontWeight }}>{r.label}</span>
        </button>
      ))}
    </div>
  );

  return createPortal(
    <div style={{ position: 'fixed', inset: 0, zIndex: 80 }}>
      <div onClick={close} style={{ position: 'absolute', inset: 0, background: 'rgba(25,23,34,.42)' }} />
      <div className="ledger-filter-sheet" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, maxHeight: '88%', background: 'var(--k-bg-fff)', borderRadius: '24px 24px 0 0', boxShadow: '0 -12px 32px rgb(var(--k-sh) / calc(.18 * var(--k-sha)))', padding: '10px 20px calc(24px + env(safe-area-inset-bottom))', animation: 'sheet-up .22s ease-out', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ width: 36, height: 4, borderRadius: 2, background: 'var(--k-bg-e4e2e7)', margin: '0 auto 14px', flex: 'none' }} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
          <div style={{ fontSize: 16, fontWeight: 800, color: 'var(--k-tx-191722)', letterSpacing: '-.3px' }}>필터</div>
          <button type="button" onClick={resetFilter} style={{ border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 12.25, fontWeight: 700, color: 'var(--k-tx-8b8798)', cursor: 'pointer', padding: '4px 2px' }}>초기화</button>
        </div>

        <div style={{ marginTop: 16, display: 'flex', background: 'var(--k-bg-f4f2f0)', borderRadius: 999, padding: 3, flex: 'none' }}>
          {TYPES.map((t) => (
            <button
              key={t.key} type="button" onClick={() => onType(t.key)}
              style={{ flex: 1, border: 'none', borderRadius: 999, padding: '9px 0', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 700, cursor: 'pointer', background: filterType === t.key ? 'var(--k-bg-fff)' : 'transparent', color: filterType === t.key ? 'var(--k-tx-191722)' : 'var(--k-tx-8b8798)' }}
            >{t.label}</button>
          ))}
        </div>

        {showCategory && (<>
        <button type="button" onClick={() => toggleSection('cat')} style={{ flex: 'none', marginTop: 22, width: '100%', border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: 'inherit', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ flex: 1, minWidth: 0, marginRight: 10, display: 'flex', alignItems: 'baseline', gap: 4, fontSize: 12.75, textAlign: 'left' }}>
            <span style={{ flex: 'none', fontWeight: 700, color: 'var(--k-tx-191722)' }}>분류</span>
            <span style={{ flex: 1, minWidth: 0, fontWeight: 500, color: 'var(--k-tx-a29ead)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>· {catSummary}</span>
          </span>
          {catExpanded ? <ChevDown /> : <ChevRight />}
        </button>
        {catExpanded && checkRows(catRows)}

        </>)}

        <button type="button" onClick={() => toggleSection('src')} style={{ flex: 'none', marginTop: 22, width: '100%', border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: 'inherit', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ flex: 1, minWidth: 0, marginRight: 10, display: 'flex', alignItems: 'baseline', gap: 4, fontSize: 12.75, textAlign: 'left' }}>
            <span style={{ flex: 'none', fontWeight: 700, color: 'var(--k-tx-191722)' }}>원천</span>
            <span style={{ flex: 1, minWidth: 0, fontWeight: 500, color: 'var(--k-tx-a29ead)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>· {srcSummary}</span>
          </span>
          {srcExpanded ? <ChevDown /> : <ChevRight />}
        </button>
        {srcExpanded && checkRows(srcRows)}

        <button type="button" onClick={apply} style={{ flex: 'none', marginTop: 26, width: '100%', fontFamily: 'inherit', height: 52, border: 'none', borderRadius: 999, background: 'var(--k-bg-191722)', color: 'var(--k-onink-fff)', fontSize: 14, fontWeight: 700, cursor: 'pointer' }}>적용하기</button>
      </div>
      {toast && <div key={toastKey} className="settle-toast" style={{ zIndex: 90 }}>{toast}</div>}
    </div>,
    document.body
  );
}
