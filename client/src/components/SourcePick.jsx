import { depositableTree } from '../lib/sourceFilter.js';

// 원천 셀렉트(원천만, 원천 그룹은 라벨). excludeCards: 신용카드/체크카드 그룹은 "입금 허용"을 켠 원천만(입금·출금 계좌용)
// excludeOnnuri: 디지털 온누리 그룹 제외(공금 통장 선택). 다른 공금 그룹의 공금 통장 사본(멤버용)은 항상 제외.
// excludePool: 공금 통장(총무 통장·멤버 사본 모두) 제외 — 송금 수단·정산 수단처럼 공금 그룹 밖에서 쓰는 선택지
// onEdit: 지정하면 맨 아래 "편집"(원천 관리로 이동 — 기록 페이지와 같음)
export default function SourcePick({ tree, value, onChange, placeholder = '원천 선택', excludeCards = true, excludeOnnuri = false, excludePool = false, style, onEdit }) {
  const groups = (excludeCards ? depositableTree(tree, value) : (tree || []))
    .filter((t) => !excludeOnnuri || t.group_type !== 'onnuri' || (t.children || []).some((c) => String(c.id) === String(value)))
    .map((t) => ({ ...t, children: (t.children || []).filter((c) => (!c.pool_origin_id && !(excludePool && c.pool_group_id)) || String(c.id) === String(value)) }))
    .filter((t) => t.children.length);
  return (
    <select
      value={value || ''} onChange={(e) => { if (e.target.value === '__edit__') { onEdit?.(); return; } onChange(e.target.value); }}
      style={{
        fontFamily: 'inherit', fontSize: 13.75, background: 'var(--k-bg-faf9f8)', border: '1.5px solid var(--k-bd-efeef2)', borderRadius: 14,
        padding: '14px 16px', outline: 'none', width: '100%', boxSizing: 'border-box', WebkitAppearance: 'none', appearance: 'none',
        color: value ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)', ...style,
      }}
    >
      <option value="">{placeholder}</option>
      {groups.map((t) => (
        <optgroup key={t.id} label={t.name}>
          {t.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </optgroup>
      ))}
      {onEdit && <option value="__edit__">편집</option>}
    </select>
  );
}
