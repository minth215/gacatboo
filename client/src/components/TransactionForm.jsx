import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { db, flatCategories } from '../lib/db.js';
import { depositableTree } from '../lib/sourceFilter.js';
import { useAuth } from '../lib/auth.jsx';
import { today, dotDate, dotDateWithWeekday, fmtWon, fmtNum, renderTemplate, addMonthsClamped, newUuid } from '../lib/format.js';
import { resolveRecurrence, countDueDates } from '../lib/recurrence.js';
import { saveTxDraft, takeTxDraft } from '../lib/txDraft.js';
import { useFavoriteToggle } from '../lib/useFavoriteToggle.js';
import { loadPrefs } from '../lib/prefs.js';
import CalcAmountInput from './CalcAmountInput.jsx';
import { fetchKrwRate } from '../lib/currency.js';
import RecurrenceModal from './RecurrenceModal.jsx';
import { getPrimary, fmtP } from '../lib/primaryCurrency.js';
import { useInstallmentDeleteChoice } from './InstallmentDeleteModal.jsx';
import ConfirmModal from './ConfirmModal.jsx';
import SwipeRemove from './SwipeRemove.jsx';

// "반복 관리" 메뉴와 동일한 반복 아이콘(채워진 순환 화살표)
export const RepeatIcon = ({ color }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill={color}>
    <path d="M12,4V1L8,5l4,4V6c3.31,0,6,2.69,6,6c0,1.01-0.25,1.97-0.7,2.8l1.46,1.46C19.54,15.03,20,13.57,20,12C20,7.58,16.42,4,12,4z M6,12c0-1.01,0.25-1.97,0.7-2.8L5.24,7.74C4.46,8.97,4,10.43,4,12c0,4.42,3.58,8,8,8v3l4-4l-4-4v3c-3.31,0-6-2.69-6-6z" />
  </svg>
);
// 즐겨찾기 등록 별 아이콘 — 미등록이면 속이 빈 옅은 회색 테두리, 등록되면 노란색으로 채워짐
export const StarIcon = ({ filled }) => (
  <svg width="17" height="17" viewBox="0 0 24 24" fill={filled ? '#FFC53D' : 'none'} stroke={filled ? '#FFC53D' : 'var(--k-bd-c7c3cc)'} strokeWidth="1.6" strokeLinejoin="round">
    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
  </svg>
);

// 분류/원천에 id 는 없고 이름(스냅샷)만 있는 항목(그룹 자동기입 등)을 표시하기 위한 센티넬
const SNAP = '__snap__';
// 기록의 분류가 삭제한 내 분류(0153) — 목록에는 없지만 id 그대로 유지
const DELCAT = '__delcat__';

// 정산 참여 멤버 금액 균등분배: 내림으로 나누고 남는 1원 단위는 앞쪽 멤버부터 1원씩 더 받음
function equalSplitAmounts(count, total) {
  if (!count) return [];
  const base = Math.floor(total / count);
  const rem = total - base * count;
  return Array.from({ length: count }, (_, i) => base + (i < rem ? 1 : 0));
}
// 결제 건 전체 기준 멤버별 금액: 항목마다 체크된 멤버가 그 항목 금액을 똑같이 나눈 "정확한 몫"(소수)을 합산한 뒤,
// 합계 단위에서 한 번만 원 단위로 맞춘다(내림 후 남는 원은 소수점이 큰 멤버부터 1원씩) — 항목마다 반올림해
// 생기던 오차(10,000원 항목 3개를 3명이 나누면 10,002/9,999/9,999)가 생기지 않음.
//  · pinned: 합계 펼침에서 직접 입력해 고정한 금액, held: 고정을 푼 직후 스냅샷 { total, amounts }
//  · 고정되지 않은 멤버는 (합계 − 고정 합계)를 각자의 정확한 몫 비율로 나눔
function totalSplitRows(items, members, total, pinned = {}, held = null) {
  const weight = {};
  const joined = new Set();
  for (const it of items) {
    const t = itemTotalOf(it);
    const on = members.filter((m) => it.memberChecked?.[m.id] !== false);
    on.forEach((m) => joined.add(m.id));
    if (!on.length) continue;
    for (const m of on) weight[m.id] = (weight[m.id] || 0) + t / on.length;
  }
  const parts = members.filter((m) => joined.has(m.id));
  const heldAmt = held && held.total === total ? held.amounts : null;
  const pinOf = (m) => (pinned[m.id] != null ? Number(pinned[m.id]) : null);
  const pinnedSum = parts.reduce((s, m) => s + (pinOf(m) ?? 0), 0);
  const free = parts.filter((m) => pinOf(m) == null);
  const pool = Math.max(0, Math.round(total) - pinnedSum);
  const wSum = free.reduce((s, m) => s + Math.max(0, weight[m.id] || 0), 0);
  const exact = free.map((m) => (wSum > 0 ? pool * Math.max(0, weight[m.id] || 0) / wSum : pool / free.length));
  const floors = exact.map((x) => Math.floor(x));
  let rest = pool - floors.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, f: x - Math.floor(x) })).sort((a, b) => b.f - a.f || a.i - b.i);
  for (const o of order) { if (rest <= 0) break; floors[o.i] += 1; rest -= 1; }
  const autoOf = {};
  free.forEach((m, i) => { autoOf[m.id] = floors[i]; });
  return parts.map((m) => {
    const pin = pinOf(m);
    const amount = pin != null ? pin : (heldAmt && heldAmt[m.id] != null ? Number(heldAmt[m.id]) : (autoOf[m.id] || 0));
    return { id: m.id, name: m.nickname, isOwner: m.role === 'owner', coLeader: m.role !== 'owner' && !!m.co_leader, pinned: pin != null, amount };
  });
}
// 저장된 분담 중 지금 멤버 목록에 없는 멤버(그룹에서 내보낸 멤버·그 몫이 옮겨진 짤짤이)의 금액은
// 남아 있는 체크된 멤버들에게 똑같이 나눠 더한다(1원 단위 자투리는 앞 멤버부터) — 수정 화면에서 저장하면 그대로 확정.
// (내보낸 멤버의 분담 행이 이미 지워졌어도, 금액 합계에서 남은 멤버들의 몫을 뺀 만큼을 다시 나눔)
function redistributeOrphans(savedRows, members, memberChecked, total) {
  const present = new Set(members.map((m) => m.id));
  const amounts = {};
  for (const r of savedRows) if (present.has(r.member_id)) amounts[r.member_id] = Number(r.amount) || 0;
  const kept = Object.values(amounts).reduce((a, b) => a + b, 0);
  const orphan = Math.max(0, Math.round((Number(total) || 0) - kept));
  const targets = members.filter((m) => memberChecked[m.id] !== false && amounts[m.id] != null);
  if (orphan > 0 && targets.length) {
    equalSplitAmounts(targets.length, orphan).forEach((a, i) => { amounts[targets[i].id] += a; });
  }
  return amounts;
}
const itemTotalOf = (it) => (Number(it.amount) || 0) * (Number(it.qty) || 1);
const emptyItem = () => ({
  name: '', qty: '1', amount: '', currencyMeta: null, expanded: false, memberChecked: {},
  fromSourceId: '', toSourceId: '', // 이체일 때만 사용(항목명 칸 대신 출금/입금 원천 선택)
  targetId: '', // 분류=정산일 때만 사용(항목명 칸 대신 정산 대상 선택)
});
const ArrowRightIcon = () => (
  <svg width="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><line x1="4" y1="12" x2="20" y2="12" /><polyline points="13 5 20 12 13 19" /></svg>
);

// 사진 파일을 리사이즈 후 base64(순수 데이터, data: 접두어 제외)로 변환(전송 용량 절감용).
// 가계부 페이지의 "영수증으로 기록" 버튼에서도 재사용하기 위해 export.
export async function fileToResizedBase64(file, maxSize = 1280, quality = 0.75) {
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = URL.createObjectURL(file);
  });
  const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  URL.revokeObjectURL(img.src);
  return { base64: dataUrl.split(',')[1], mimeType: 'image/jpeg' };
}

// 자동완성 후보를 입력한 글자로 시작하는 것 우선 → 중간에 포함된 것 다음 순으로 정렬해
// 최대 max 개까지만 추려낸다("내용"/"항목명" 입력창 공용). 아무것도 입력하지 않았으면
// 아무 것도 추천하지 않는다.
export function rankSuggestions(list, query, max = 4) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const starts = []; const contains = [];
  for (const s of list) {
    const low = s.toLowerCase();
    if (low === q) continue; // 이미 입력한 그대로인 건 제안할 필요 없음
    if (low.startsWith(q)) starts.push(s);
    else if (low.includes(q)) contains.push(s);
  }
  return [...starts, ...contains].slice(0, max);
}

// 후보 문자열에서 사용자가 입력한 부분(먹색)과 나머지(회색)를 나눠 표시
function HighlightedText({ text, query }) {
  const idx = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (idx === -1) return <span style={{ color: 'var(--k-tx-a29ead)' }}>{text}</span>;
  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + query.length);
  const after = text.slice(idx + query.length);
  return (
    <>
      {before && <span style={{ color: 'var(--k-tx-a29ead)' }}>{before}</span>}
      <span style={{ color: 'var(--k-tx-191722)' }}>{match}</span>
      {after && <span style={{ color: 'var(--k-tx-a29ead)' }}>{after}</span>}
    </>
  );
}

// 입력창 바로 아래에 뜨는 자체 자동완성 드롭다운(네이티브 datalist 대신 — 모양/동작을
// 직접 제어하기 위함). mousedown 에서 preventDefault 해, 항목을 눌러도 입력창의 포커스가
// 먼저 끊기지 않게 한다(끊기면 onBlur 가 먼저 실행돼 클릭이 무시될 수 있음).
export function SuggestList({ items, query, onPick }) {
  if (!items.length) return null;
  return (
    <div style={{
      position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, zIndex: 40,
      background: 'var(--k-bg-fff)', borderRadius: 12, boxShadow: '0 8px 20px rgb(var(--k-sh) / calc(.14 * var(--k-sha)))',
      border: '1px solid var(--k-bd-f2f1f5)', overflow: 'hidden',
    }}>
      {items.map((s, i) => (
        <button
          key={s} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(s)}
          style={{
            display: 'block', width: '100%', textAlign: 'left', padding: '10px 12px', border: 'none',
            borderTop: i === 0 ? 'none' : '1px solid var(--k-bd-f6f5f3)',
            background: 'transparent', fontFamily: 'inherit', fontSize: 13, cursor: 'pointer',
          }}
        >
          <HighlightedText text={s} query={query} />
        </button>
      ))}
    </div>
  );
}

// 입력창이 포커스돼 있을 때만 우측 끝에 보이는 작은 원형 X(지우기) 버튼. mousedown 에서
// preventDefault 해 버튼을 눌러도 입력창의 포커스(blur)가 먼저 끊기지 않게 한다.
export function ClearButton({ onClear }) {
  return (
    <button
      type="button" aria-label="지우기" onMouseDown={(e) => e.preventDefault()} onClick={onClear}
      style={{
        position: 'absolute', right: 2, top: '50%', transform: 'translateY(-50%)',
        width: 18, height: 18, borderRadius: '50%', border: 'none', background: 'var(--k-bg-e4e2e6)', color: 'var(--k-tx-8b8798)',
        padding: 0, margin: 0, flex: 'none', cursor: 'pointer', lineHeight: 0,
      }}
    >
      {/* flex 정렬 대신 버튼 기준 절대 중앙 배치(translate -50%/-50%)로 고정해, 브라우저별
          flex+svg 정렬 오차 없이 원 한가운데 정확히 오게 한다. */}
      <svg
        width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
        style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', display: 'block' }}
      >
        <line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" />
      </svg>
    </button>
  );
}

// 영수증형 항목 입력 행 한 줄(내용/수량(또는 회차)/금액 [+정산 그룹이면 참여 멤버 펼치기]).
// 이체(isTransfer)일 때는 항목명 칸 대신 출금/입금 원천 셀렉트 두 개 + 화살표를 두고, 수량 칸은 없다.
// 이체 출금/입금 수단 목록: 특성(group_type)이 제외 대상인 원천 그룹은 빼되(출금: 신용카드, 입금: 신용카드·
// 체크카드), 이미 선택돼 있는 값이 그 그룹에 속하면(예전 기록 수정) 그 그룹은 남겨 둔다.
function transferSources(tree, excludeTypes, selectedId) {
  return (tree || []).filter((top) => !excludeTypes.includes(top.group_type)
    || String(top.id) === String(selectedId)
    || (top.children || []).some((c) => String(c.id) === String(selectedId)));
}

function ItemRow({
  item, idx, canRemove, qtyLabel, settlementMembers, isTransfer, sources, itemNameSuggestions, onName, onQty, onAmount, onCurrencyChange, onRemove, onToggleExpand, onToggleMember, onFromSource, onToSource,
  isSettlement, recentExpenses, onTarget, usedTargetIds, allowNegative, autoFocusAmount, defaultCurrency, bookFx, noQty = false, fixedName = null,
}) {
  const [nameFocused, setNameFocused] = useState(false);
  // 참여 멤버 금액 입력: 누르면 지금 금액이 placeholder 가 되고 새로 입력(정산 현황 금액 수정과 같은 동작)
  const [nameSuggestOpen, setNameSuggestOpen] = useState(false);
  // 금액 키패드에서 지금 고른 화폐(확정 전 포함) — 보조 화폐면 환산 줄 높이를 바로 확보
  const [liveCurrency, setLiveCurrency] = useState(item.currencyMeta?.input_currency || 'KRW');
  const rankedNameSuggestions = nameSuggestOpen ? rankSuggestions(itemNameSuggestions || [], item.name) : [];
  const hasSplit = !!settlementMembers?.length;
  const cols = (isTransfer || isSettlement) ? '1fr 84px' : hasSplit ? (noQty ? '1fr 14px 84px' : '1fr 14px 46px 84px') : (noQty ? '1fr 84px' : '1fr 46px 84px');
  const sourceSelectStyle = { flex: 1, minWidth: 0, border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 12.5, color: 'var(--k-tx-191722)', outline: 'none', appearance: 'none' };
  return (
    <div>
      {/* 행 삭제: 왼쪽으로 밀면 오른쪽 끝에 삭제 버튼(행이 하나뿐이면 스와이프 없음) */}
      <SwipeRemove enabled={canRemove} onRemove={onRemove}>
      {/* 보조 화폐로 입력한 행: 원화 환산 줄(금액 칸 아래 작은 회색 글씨)이 들어갈 높이를 아래쪽에 더 확보 —
          내용/수량/보조 화폐 금액은 같은 줄에 그대로 정렬되고, 환산 줄만 그 아래에 놓인다 */}
      <div style={{ display: 'grid', gridTemplateColumns: cols, gap: 8, alignItems: 'center', padding: liveCurrency !== 'KRW' ? '5px 0 21px' : '5px 0' }}>
        {isTransfer ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
            <select id="transfer-from-source-select" value={item.fromSourceId} onChange={(e) => onFromSource(e.target.value)} style={sourceSelectStyle}>
              <option value="">출금 수단 선택</option>
              {transferSources(sources, ['credit'], item.fromSourceId).map((top) => (
                top.children?.length ? (
                  <optgroup key={top.id} label={top.name}>
                    {String(item.fromSourceId) === String(top.id) && <option value={top.id}>{top.name}</option>}
                    {top.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </optgroup>
                ) : null /* 원천 그룹은 선택 불가(세부 항목만) */
              ))}
            </select>
            <span style={{ flex: 'none', color: 'var(--k-tx-c7c3cc)', display: 'flex' }}><ArrowRightIcon /></span>
            <select id="transfer-to-source-select" value={item.toSourceId} onChange={(e) => onToSource(e.target.value)} style={sourceSelectStyle}>
              <option value="">입금 수단 선택</option>
              {depositableTree(sources, item.toSourceId).map((top) => (
                top.children?.length ? (
                  <optgroup key={top.id} label={top.name}>
                    {String(item.toSourceId) === String(top.id) && <option value={top.id}>{top.name}</option>}
                    {top.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </optgroup>
                ) : null /* 원천 그룹은 선택 불가(세부 항목만) */
              ))}
            </select>
          </div>
        ) : isSettlement ? (
          <div style={{ position: 'relative', minWidth: 0 }}>
            {/* 실제 select 를 평범한 흐름으로 그대로 두어(항목명 input 과 똑같은 네이티브 폼 컨트롤이라
                둘의 세로 높이가 자연스럽게 일치함), 글자만 투명하게 지우고 그 위에 원하는 모양의
                라벨을 겹쳐서 보여준다(열었을 때 보이는 옵션 목록 글자는 각 option 에 색을 직접 줘서
                select 자체의 color:transparent 를 상속받지 않게 함). */}
            <select
              value={item.targetId} onChange={(e) => onTarget(e.target.value)}
              style={{ width: '100%', border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13.5, color: 'transparent', outline: 'none', minWidth: 0, appearance: 'none' }}
            >
              <option value="" style={{ color: 'var(--k-tx-191722)' }}>정산 대상 선택</option>
              {recentExpenses.filter((x) => !usedTargetIds?.has(String(x.id)) || String(x.id) === item.targetId).map((x) => (
                <option key={x.id} value={x.id} style={{ color: 'var(--k-tx-191722)' }}>{x.date.slice(5).replace('-', '.')} {x.category_emoji || ''} {x.content || x.category_name || '지출'} ({fmtWon(x.amount)})</option>
              ))}
            </select>
            {(() => {
              const picked = recentExpenses.find((x) => String(x.id) === item.targetId);
              const label = picked ? `${picked.category_emoji ? `${picked.category_emoji} ` : ''}${picked.content || picked.category_name || '지출'}` : '';
              return (
                <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', fontSize: 13.5, color: label ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', pointerEvents: 'none' }}>
                  {label || '정산 대상 선택'}
                </span>
              );
            })()}
          </div>
        ) : fixedName ? (
          // 고정 문구(공금 이체: 총무가 다른 멤버의 출금을 대신 입력 — 정산 대상은 서버가 마지막 입금으로)
          <span style={{ minWidth: 0, fontSize: 13.5, color: 'var(--k-tx-191722)' }}>{fixedName}</span>
        ) : (
          <div style={{ position: 'relative', minWidth: 0 }}>
            <input
              type="text" placeholder="항목 기입" value={item.name}
              onChange={(e) => { onName(e.target.value); setNameSuggestOpen(true); }}
              onFocus={() => { setNameFocused(true); setNameSuggestOpen(true); }}
              onBlur={() => { setNameFocused(false); setNameSuggestOpen(false); }}
              autoComplete="off"
              style={{ width: '100%', border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13.5, color: 'var(--k-tx-191722)', outline: 'none', minWidth: 0, padding: nameFocused && item.name ? '0 22px 0 0' : 0 }}
            />
            {nameFocused && item.name && <ClearButton onClear={() => onName('')} />}
            <SuggestList items={rankedNameSuggestions} query={item.name} onPick={(s) => { onName(s); setNameSuggestOpen(false); }} />
          </div>
        )}
        {hasSplit && (
          <button
            type="button" aria-label="참여 멤버 펼치기" onClick={onToggleExpand} className="ro-allow"
            style={{ width: 20, height: 20, border: 'none', background: 'transparent', color: 'var(--k-tx-8b8798)', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', transform: item.expanded ? 'rotate(180deg)' : 'rotate(0deg)' }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
          </button>
        )}
        {!isTransfer && !isSettlement && !noQty && (
          <input
            type="text" inputMode="numeric" placeholder="1" value={item.qty} onChange={(e) => onQty(e.target.value)}
            style={{ border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13.5, color: 'var(--k-tx-191722)', outline: 'none', textAlign: 'center', minWidth: 0 }}
          />
        )}
        <CalcAmountInput
          compact value={item.amount} onChange={onAmount} allowNegative={allowNegative} autoFocus={autoFocusAmount}
          initialCurrency={item.currencyMeta?.input_currency} initialForeignAmount={item.currencyMeta?.input_amount}
          onCurrencyChange={onCurrencyChange} onCurrencySelect={setLiveCurrency} defaultCurrency={defaultCurrency} bookFx={bookFx}
        />
      </div>
      </SwipeRemove>
      {/* 항목별 참여 멤버: 체크만(금액은 합계 행 펼침에서 결제 건 전체 기준으로 표시) */}
      {hasSplit && item.expanded && (
        <div style={{ padding: '2px 0 6px 14px' }}>
          {settlementMembers.map((m) => {
            const on = item.memberChecked?.[m.id] !== false;
            return (
              <label key={m.id} style={{ display: 'grid', gridTemplateColumns: '14px 1fr', gap: 8, alignItems: 'center', padding: '2px 0', cursor: 'pointer' }}>
                <input
                  type="checkbox" checked={on} onChange={() => onToggleMember(m.id)}
                  style={{ width: 14, height: 14, margin: 0, cursor: 'pointer', justifySelf: 'center', accentColor: 'var(--k-tx-6c6779)' }}
                />
                <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, fontSize: 11.5, color: on ? 'var(--k-tx-6c6779)' : 'var(--k-tx-b6b2c0)' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.nickname}</span>
                  {m.role === 'owner' && <span style={{ flex: 'none', fontSize: 8, fontWeight: 700, color: '#FF3B5C', background: 'linear-gradient(90deg,#FDE2E8,#FFE9D6)', borderRadius: 999, padding: '1px 6px' }}>총무</span>}
                  {m.role !== 'owner' && m.co_leader && <span style={{ flex: 'none', fontSize: 8, fontWeight: 700, color: '#FF3B5C', background: 'linear-gradient(90deg,#FDE2E8,#FFE9D6)', borderRadius: 999, padding: '1px 6px' }}>공동 총무</span>}
                </span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

// 수입/지출 항목 작성·수정 폼(영수증형: 대표 내용 + 항목별 행 + 합계). groupId 지정 시 그룹 항목으로 저장.
// fixedType 지정 시 수입/지출 토글을 숨기고 해당 유형으로 고정(예: 그룹 결제=지출).
// defaultCategoryName 지정 시 신규 작성 때 해당 이름의 분류를 기본 선택.
// defaultAmount 지정 시 신규 작성 때 항목 금액을 이 값으로 자동 채움(예: 그룹 결제 → 정기결제금액).
// defaultContentTemplate 지정 시 신규 작성 때 "내용"을 이 템플릿({연}/{월}/{일} 변수 지원)으로 자동 채우고,
// 날짜를 바꾸면 그 날짜 기준으로 다시 채워짐.
// onSubmit 지정 시 db.saveTransaction 대신 이 함수로 저장을 위임(그룹 결제 등 별도 저장 로직).
// qtyLabel: 항목 표의 수량 칸 라벨(기본 "수량", 구독 그룹 결제는 "회차").
// settlementMembers 지정 시(정산 그룹 결제 내역) 각 항목 행에 참여 멤버 펼치기가 생기고, 기본 전원
// 체크·균등분배되며 체크 해제/금액 직접 수정이 가능하다. 저장 시 모든 항목의 합산액이 멤버별로 저장된다.
// initialSettlementSplit 은 기존 저장된 분담 내역([{member_id, amount}])으로, 수정 화면에서 비동기로
// 나중에 도착해도(아직 undefined 인 동안은 초기화를 기다림) 첫 번째 항목 행에 반영된다.
// groupBadge 지정 시({name, color}) 내용 입력 아래에 그룹 배지가 뜬다.
// initialLinkedFee 는 이체 기록에 연결된 수수료 지출 기록(수정 화면에서 비동기로 나중에 도착해도
// 반영됨, undefined=아직 조회 전·null=없음).
const TransactionForm = forwardRef(function TransactionForm({
  initial, groupId, onSaved, onClose, fixedType, allowPoolSources = false, defaultCategoryName, defaultAmount, defaultContentTemplate,
  onSubmit, topNotice, showPeriods, onScanBusyChange, initialPendingRecurrence,
  settlementMembers: settlementMembersAll, initialSettlementSplit, qtyLabel = '수량', groupBadge, initialLinkedFee, defaultTransferToName,
  // defaultTransferFromId: 새 이체의 출금 원천 기본값(공금 그룹: 그룹에 지정한 내 출금 수단)
  defaultTransferFromId,
  fixedSourceName, transferMembers, defaultTransferMemberId,
  // poolTransfer: 공금 그룹 이체 { direction: 'in'|'out', onDirection, sourceId(내 공금 통장) } —
  // 상단 입금/출금 탭, 입금이면 입금 수단·출금이면 출금 수단을 공금 통장으로 고정(변경 불가)
  poolTransfer,
  // typeTabs: { value, onChange } — fixedType 대신 수입/지출 탭(공금 그룹 거래 내역). 참여 멤버 분담은 수입에도 표시
  typeTabs,
  // payerMembers: 정산 그룹에 공동 총무가 있을 때 결제자 선택지([{ id, nickname, user_id }]), defaultPayerId: 기본 결제자(본인)
  payerMembers, defaultPayerId, autoReceiptBase64, autoReceiptMime, autoToast, onDelete,
  // readOnly: 조회 전용(일반 멤버가 그룹 결제 내역을 볼 때) — 입력 잠금, 원천·행 추가·저장/삭제·아이콘 숨김,
  // 분류는 기록에 저장된(총무/총대가 정한) 분류 그대로 표시
  readOnly = false,
  // templateMode: 반복 규칙(반복으로 등록될 내용) 수정 화면 — 즐겨찾기 별·반복 아이콘을 숨김
  templateMode = false,
  // backfillTarget: 반복 일괄 생성 개수 미리 보기용 대상({ target, group_id }) — 그룹 결제 등 별도 저장 로직일 때
  backfillTarget = null,
  // blankDate: 날짜를 비운 채로 시작(장바구니 → 가계부 작성에서 구매 예정일이 미정일 때)
  blankDate = false,
  // periodUnit: 구독 그룹 결제의 1회분(정기 결제 반복 { amount, input_currency, input_amount }) — 회차 자동 계산
  periodUnit = null,
  // periodField: 날짜 칸 대신 보여줄 노드(반복 수정 화면의 "반복 주기")
  periodField = null,
}, ref) {
  const { user } = useAuth();
  const nav = useNavigate();
  const editing = !!initial?.id;
  // 분류/원천 "편집"으로 설정 페이지에 다녀올 때 작성 중이던 내용을 복원하기 위한 구분 키
  const draftSlot = initial?.id ? `tx:${initial.id}` : (groupId ? `g:${groupId}` : 'new');
  const [type, setType] = useState(fixedType || initial?.type || 'expense');
  const [date, setDate] = useState(blankDate ? '' : (initial?.date || today()));
  const [periods] = useState(initial?.periods ? String(initial.periods) : '1');
  // 구독 그룹 결제(showPeriods): 항목 표의 둘째 칸이 "회차" — 입금 내역과 같은 규칙으로, 금액에 곱하지 않고
  // 금액을 정기결제금액으로 나눈 값을 자동으로 채운다(직접 수정 가능). 합계는 금액 그대로, 저장 회차는 행 회차 합.
  const qtyIsPeriods = !!showPeriods;
  const lineTotal = (it) => (qtyIsPeriods ? (Number(it.amount) || 0) : itemTotalOf(it));
  const [categoryId, setCategoryId] = useState(
    initial?.category_id ? String(initial.category_id) : (initial?.category_name ? SNAP : '')
  );
  const [sourceId, setSourceId] = useState(
    initial?.source_id ? String(initial.source_id) : (initial?.source_name ? SNAP : '')
  );
  // 보조 화폐로 입력했던 기록: 항목별로 저장된 화폐 정보(items[].input_currency…)를 복원하고, 항목별 정보가
  // 없는 예전 기록은 기록 단위로 저장된 값(initial.input_currency…)을 해당 항목(금액이 맞는 항목, 없으면 첫 항목)에 붙인다.
  const recordCurrencyMeta = initial?.input_currency
    ? { input_currency: initial.input_currency, input_amount: initial.input_amount != null ? Number(initial.input_amount) : null, fx_rate: initial.fx_rate != null ? Number(initial.fx_rate) : null }
    : null;
  const itemCurrencyMeta = (it) => (it?.input_currency
    ? { input_currency: it.input_currency, input_amount: it.input_amount != null ? Number(it.input_amount) : null, fx_rate: it.fx_rate != null ? Number(it.fx_rate) : null }
    : null);
  const [items, setItems] = useState(() => (
    (fixedType || initial?.type) === 'transfer'
      ? [{ ...emptyItem(), currencyMeta: recordCurrencyMeta, amount: initial?.amount ? String(initial.amount) : '', fromSourceId: initial?.source_id ? String(initial.source_id) : '', toSourceId: initial?.to_source_id ? String(initial.to_source_id) : '' }]
      // 분류=정산: 정산 대상을 여러 건 담은 기록은 items[].targetId 로 행을 복원하고, 그 외에는
      // settlement_target_id 컬럼이 기준값(과거 한때 빈 이름의 항목이 잘못 같이 저장된 적이 있어도 무시).
      // 정산 대상을 고르지 않은 행도 targetId: null 로 함께 저장되므로 그대로 복원(키가 없는 예전 일반 항목은 제외)
      : (initial?.category_name === '정산' && Array.isArray(initial?.items) && initial.items.some((it) => it && 'targetId' in it))
        ? initial.items.filter((it) => it && 'targetId' in it).map((it) => ({ ...emptyItem(), targetId: it.targetId != null ? String(it.targetId) : '', amount: it.amount ? String(it.amount) : '' }))
      : (Array.isArray(initial?.items) && initial.items.length && initial?.category_name !== '정산')
        ? (() => {
          const rows = initial.items.map((it) => ({ ...emptyItem(), name: it.name || '', qty: String(it.qty || 1), amount: it.amount ? String(it.amount) : '', currencyMeta: itemCurrencyMeta(it) }));
          if (recordCurrencyMeta && !rows.some((r) => r.currencyMeta)) {
            const target = recordCurrencyMeta.input_amount != null && recordCurrencyMeta.fx_rate
              ? rows.findIndex((r) => Math.round(recordCurrencyMeta.input_amount * recordCurrencyMeta.fx_rate) === Number(r.amount))
              : -1;
            rows[target >= 0 ? target : 0].currencyMeta = recordCurrencyMeta;
          }
          return rows;
        })()
        : [{ ...emptyItem(), qty: (showPeriods && initial?.periods) ? String(initial.periods) : '1', currencyMeta: (initial?.category_name === '정산') ? null : recordCurrencyMeta, amount: initial?.amount ? String(initial.amount) : (defaultAmount ? String(defaultAmount) : ''), targetId: initial?.settlement_target_id ? String(initial.settlement_target_id) : '' }]
  ));
  const [contentOverride, setContentOverride] = useState(initial?.content ?? null);
  const [contentFocused, setContentFocused] = useState(false);
  const [memo, setMemo] = useState(initial?.memo || '');
  const memoRef = useRef(null);
  // 이체 멤버 선택(transferMembers 지정 시, 예: 공금 그룹 이체 내역). 기본값은 본인이지만
  // "선택 안 함" 없이 항상 누군가로 채워지고, 다른 멤버로 바꿀 수 있다(총무만 전체 멤버 선택 가능).
  const [transferMemberId, setTransferMemberId] = useState(
    initial?.member_id ? String(initial.member_id) : (defaultTransferMemberId ? String(defaultTransferMemberId) : '')
  );
  useEffect(() => {
    if (transferMemberId || !defaultTransferMemberId) return;
    setTransferMemberId(String(defaultTransferMemberId));
  }, [defaultTransferMemberId, transferMemberId]);
  // 결제자(공동 총무가 있는 정산 그룹 결제 내역): 저장된 결제자 → 없으면(총무 결제) 총무 → 기본값(본인)
  const [payerId, setPayerId] = useState(() => {
    if (!payerMembers?.length) return '';
    if (initial?.id) return String(initial.payer_member_id || payerMembers.find((m) => m.role === 'owner')?.id || '');
    return defaultPayerId ? String(defaultPayerId) : String(payerMembers[0].id);
  });
  useEffect(() => {
    if (payerId || !payerMembers?.length) return;
    setPayerId(String(initial?.payer_member_id || defaultPayerId || payerMembers.find((m) => m.role === 'owner')?.id || payerMembers[0].id));
  }, [payerMembers, defaultPayerId]); // eslint-disable-line react-hooks/exhaustive-deps
  // 다른 사람(공동 총무 또는 총무)이 결제한 기록: 내 원천이 아니므로 원천 칸을 숨기고 비워서 저장
  const payerIsOther = !!payerMembers?.length && !!payerId && payerMembers.find((m) => String(m.id) === String(payerId))?.user_id !== user?.id;
  // 이체 수수료(연결된 지출 기록, 한 번만 추가 가능)
  const [feeEnabled, setFeeEnabled] = useState(false);
  const [feeName, setFeeName] = useState('수수료');
  const [feeAmount, setFeeAmount] = useState('');
  const [feeCur, setFeeCur] = useState('KRW'); // 수수료 키패드에서 고른 화폐(단위 칸 표시용)
  const feeInitRef = useRef(false);
  // 반복 설정: 이미 저장된 반복(recurringId)이거나, 아직 저장 전인 선택값(pendingRecurrence) 중 하나만 있을 수 있음
  const [recurringId, setRecurringId] = useState(initial?.recurring?.id || null);
  const [recurringLabel, setRecurringLabel] = useState(initial?.recurring?.label || '');
  const [pendingRecurrence, setPendingRecurrence] = useState(initialPendingRecurrence || null);
  const [showRecurrenceModal, setShowRecurrenceModal] = useState(false);
  // 할부 기록의 개월 수 수정(수정 버튼을 눌러 저장할 때 묶음 전체에 반영)
  const [installmentResize, setInstallmentResize] = useState(null); // 새 개월 수 | null
  const [showInstallmentModal, setShowInstallmentModal] = useState(false);
  // 할부 기록: 같은 묶음의 다른 회차 금액(누적 결제/총 금액 표시용)
  const [installmentParts, setInstallmentParts] = useState(null);
  useEffect(() => {
    if (!initial?.installment_total) return;
    db.listInstallmentParts(initial).then(setInstallmentParts).catch(() => setInstallmentParts(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial?.id]);
  const [backfillPrompt, setBackfillPrompt] = useState(null); // { n, resolve } | null
  const askBackfill = (n) => new Promise((resolve) => setBackfillPrompt({ n, resolve }));

  const [categories, setCategories] = useState([]);
  const [sources, setSources] = useState([]);
  const [sourcesFlat, setSourcesFlat] = useState([]);
  // 기록의 원천이 삭제된 원천(0142, 목록에 없음)이면 "(기존)" 표시로 — 저장해도 연결은 유지
  useEffect(() => {
    if (!sourcesFlat.length || !initial?.source_id || sourceId !== String(initial.source_id)) return;
    if (!sourcesFlat.some((x) => String(x.id) === sourceId) && initial.source_name) setSourceId(SNAP);
  }, [sourcesFlat]); // eslint-disable-line react-hooks/exhaustive-deps
  const [recentExpenses, setRecentExpenses] = useState([]);
  const [contentSuggestions, setContentSuggestions] = useState([]);
  const [contentSuggestOpen, setContentSuggestOpen] = useState(false);
  const [itemNameSuggestions, setItemNameSuggestions] = useState([]);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [toastKey, setToastKey] = useState(0);
  const toastTimer = useRef(null);
  const categorySelectRef = useRef(null);
  const sourceSelectRef = useRef(null);
  const contentInputRef = useRef(null);
  const showToast = (msg) => {
    setToast(msg);
    setToastKey((k) => k + 1);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 2200);
  };
  // 즐겨찾기 선택/복사로 넘어왔을 때(부모가 location.state.toast 로 넘겨줌) 한 번만 토스트 표시
  useEffect(() => {
    if (autoToast) showToast(autoToast);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 필수 선택 칸(분류/원천)을 비워 둔 채 저장하려 할 때: 토스트로 안내하고 해당 셀렉트박스를 바로 열어줌
  const promptRequiredSelect = (refOrId, msg) => {
    showToast(msg);
    const el = typeof refOrId === 'string' ? document.getElementById(refOrId) : refOrId.current;
    el?.focus();
    try { el?.showPicker?.(); } catch {}
  };
  // 분류/원천 셀렉트박스의 "편집" 선택 시: 지금 작성 중인 내용을 기기에 저장해 두고 설정의
  // 관리 페이지로 이동. 그 페이지의 "<" 뒤로가기로 돌아오면 아래 복원 useEffect 가 그대로 되살림.
  const draftAppliedRef = useRef(false);
  const saveDraftAndGo = (path) => {
    saveTxDraft(draftSlot, { type, date, categoryId, sourceId, items, contentOverride, memo, transferMemberId, pendingRecurrence });
    nav(path);
  };
  useEffect(() => {
    if (draftAppliedRef.current) return;
    draftAppliedRef.current = true;
    const d = takeTxDraft(draftSlot);
    if (!d) return;
    if (d.type) setType(d.type);
    if (d.date) setDate(d.date);
    setCategoryId(d.categoryId ?? '');
    setSourceId(d.sourceId ?? '');
    if (Array.isArray(d.items)) setItems(d.items);
    setContentOverride(d.contentOverride ?? null);
    setMemo(d.memo ?? '');
    if (d.transferMemberId) setTransferMemberId(d.transferMemberId);
    if (d.pendingRecurrence) setPendingRecurrence(d.pendingRecurrence);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [busy, setBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [askInstallmentDelete, installmentDeleteEl] = useInstallmentDeleteChoice();
  const handleDelete = async () => {
    if (deleteBusy || !onDelete) return;
    // 할부 기록: 전체/단건 선택, 그 외: 일반 확인
    let choice = 'one';
    if (initial?.installment_total) {
      choice = await askInstallmentDelete(initial);
      if (!choice) return;
    } else if (!confirm('이 기록을 삭제할까요?')) return;
    setDeleteBusy(true);
    try {
      await onDelete(choice);
    } catch (err) {
      setError(err.message);
      setDeleteBusy(false);
    }
  };
  const [scanBusy, setScanBusy] = useState(false);
  const [scanError, setScanError] = useState('');
  const receiptInputRef = useRef(null);

  useImperativeHandle(ref, () => ({ openReceiptPicker: () => receiptInputRef.current?.click() }), []);
  useEffect(() => { onScanBusyChange?.(scanBusy); }, [scanBusy]);

  const [categoriesLoaded, setCategoriesLoaded] = useState(false);
  useEffect(() => {
    db.listCategories().then((tops) => {
      // 대분류 + 소분류(0145)를 한 줄로 — 소분류는 대분류의 이모지·색을 물려받음
      const cs = flatCategories(tops);
      setCategories(cs);
      // 신규 작성 시 기본 분류 자동 선택(예: 그룹 결제 → '구독')
      if (!editing && !categoryId && defaultCategoryName) {
        const c = cs.find((x) => x.type === (fixedType || type) && x.name === defaultCategoryName);
        if (c) setCategoryId(String(c.id));
      }
    }).catch(() => {}).finally(() => setCategoriesLoaded(true));
    db.listSources().then(({ tree, flat }) => {
      // 다른 공금 그룹의 공금 통장 사본(멤버)은 개인 가계부 원천 선택에서 제외(이미 기록된 원천은 유지)
      if (!allowPoolSources) {
        const keep = new Set([initial?.source_id, initial?.to_source_id].filter(Boolean).map(String));
        const hidden = (c) => c.pool_origin_id && !keep.has(String(c.id));
        // 공금 통장만 있던 원천 그룹은 그룹째 숨김
        tree = tree.filter((t) => !(t.children?.length && t.children.every(hidden)))
          .map((t) => ({ ...t, children: (t.children || []).filter((c) => !hidden(c)) }));
      }
      setSources(tree); setSourcesFlat(flat);
    }).catch(() => {});
    db.listRecentExpenses(user.id, { includeId: [initial?.settlement_target_id, ...(Array.isArray(initial?.items) ? initial.items.map((it) => it?.targetId) : [])].filter((v) => v != null) }).then(setRecentExpenses).catch(() => {});
    db.listItemNameSuggestions(user.id).then(setItemNameSuggestions).catch(() => {});
    db.listContentSuggestions(user.id).then(setContentSuggestions).catch(() => {});
  }, []);

  // 분류/원천이 id 없이 이름만 저장된 기록(반복 자동 생성, 그룹 결제 미러 등): 같은 이름의 분류/원천이
  // 지금 목록에 있으면 그 항목으로 바로 선택해, "(기존)" 표시 없이 일반 선택값처럼 보이게 한다.
  // 분류는 저장하려면 반드시 내 분류를 골라야 함(이름만 있는 "(기존)"으로는 저장 불가 — 이체 분류가 없는 이체 제외).
  useEffect(() => {
    if (!categories.length) return;
    let cid = categoryId;
    // 기록의 분류 id 가 지금 목록에 없음: 삭제한 내 분류면 "(삭제된 분류)"로 유지, 아니면(다른 사람 분류) 이름만 있는 기록처럼
    if (cid && cid !== SNAP && cid !== DELCAT && initial?.category_id && cid === String(initial.category_id)
      && !categories.some((x) => String(x.id) === cid)) {
      if (initial.category_deleted) { setCategoryId(DELCAT); return; }
      cid = SNAP;
      setCategoryId(initial.category_name ? SNAP : '');
    }
    if (cid !== SNAP) return;
    const t = fixedType || type;
    const c = categories.find((x) => x.type === t && x.name === initial?.category_name);
    if (c) setCategoryId(String(c.id));
  }, [categories]);
  useEffect(() => {
    if (sourceId !== SNAP || !sourcesFlat.length) return;
    const s = sourcesFlat.find((x) => x.name === initial?.source_name);
    if (s) setSourceId(String(s.id));
  }, [sourcesFlat]);

  // 신규 작성 시 "내용" 기본값 템플릿 적용(비동기로 나중에 도착해도 반영)
  // 항목(내용/수량/금액 표)의 첫 행 이름도 같은 값으로 채움(항목명을 직접 건드리기 전, 항목이 하나일 때만.
  // 이체는 항목 칸이 출금/입금 원천이라 제외, 분류가 정산이면 항목 칸이 정산 대상 셀렉트라 이름은 쓰이지 않음)
  const fillFirstItemName = (v) => {
    if ((fixedType || type) === 'transfer') return;
    setItems((prev) => ((prev.length === 1 && !itemNameTouchedRef.current) ? [{ ...prev[0], name: v }] : prev));
  };
  const lastTemplateRef = useRef(null);
  useEffect(() => {
    // 템플릿이 바뀌면(예: 공금 이체 입금↔출금) 직접 고치지 않은 내용만 새 템플릿으로
    if (!editing && defaultContentTemplate && (contentOverride == null || contentOverride === lastTemplateRef.current)) {
      const v = renderTemplate(defaultContentTemplate, date);
      lastTemplateRef.current = v;
      setContentOverride(v);
      fillFirstItemName(v);
    }
  }, [defaultContentTemplate]);

  // 신규 작성 시 금액 기본값(예: 구독 그룹 결제 → 정기결제금액) 적용(비동기로 나중에 도착해도 반영).
  // 아직 아무것도 입력 안 한 첫 항목 하나뿐일 때만 채운다(사용자가 이미 입력했으면 덮어쓰지 않음).
  useEffect(() => {
    if (editing || !defaultAmount) return;
    setItems((prev) => (prev.length === 1 && !prev[0].name && !prev[0].amount)
      ? [{ ...prev[0], amount: String(defaultAmount) }] : prev);
  }, [defaultAmount]);

  // 신규 작성 시 원천 기본값: 지출은 주결제수단, 수입은 주입금수단(원천 관리에서 지정한 것)
  useEffect(() => {
    if (editing || sourceId || type === 'transfer') return;
    const key = type === 'expense' ? 'is_primary_payment' : 'is_primary_deposit';
    const s = sourcesFlat.find((x) => x[key]);
    if (s) setSourceId(String(s.id));
  }, [editing, type, sourcesFlat]);

  // 메모가 바뀌면(사용자 입력/영수증 인식 등) 높이를 내용에 맞게 늘림
  useEffect(() => {
    const el = memoRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [memo]);

  const onDateChange = (v) => {
    setDate(v);
    if (!editing && defaultContentTemplate) {
      const c = renderTemplate(defaultContentTemplate, v);
      setContentOverride(c);
      fillFirstItemName(c);
    }
  };

  // 반복 아이콘 클릭: 이미 저장된 반복이면 해제 확인, 선택만 해둔 상태면 선택 취소, 둘 다 아니면 모달을 띄움
  const onRecurrenceIconClick = async () => {
    if (recurringId) {
      if (!confirm(`'${recurringLabel || '반복'}' 설정을 해제할까요? (이미 기록된 내역은 그대로 남습니다)`)) return;
      try { await db.deleteRecurringRule(recurringId); setRecurringId(null); setRecurringLabel(''); } catch (err) { alert(err.message); }
      return;
    }
    if (pendingRecurrence) { setPendingRecurrence(null); return; }
    setShowRecurrenceModal(true);
  };

  // 항목 행 조작
  const updateItem = (idx, patch) => setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  // 구독 그룹 결제: 회차 = 금액 ÷ 1회분(정기 결제 반복 금액, 내림·최소 1). 반복이 보조 화폐면 같은 화폐 금액 기준.
  // 정기 결제 설정이 없으면 예전처럼 defaultAmount 기준 반올림.
  const periodsOf = (it) => {
    if (!qtyIsPeriods) return null;
    if (periodUnit) {
      if (periodUnit.input_currency) {
        const m = it.currencyMeta;
        if (Number(periodUnit.input_amount) > 0 && m?.input_currency === periodUnit.input_currency && Number(m.input_amount) > 0) return Math.max(1, Math.floor(Number(m.input_amount) / Number(periodUnit.input_amount)));
        return null;
      }
      if (Number(periodUnit.amount) > 0 && Number(it.amount) > 0) return Math.max(1, Math.floor(Number(it.amount) / Number(periodUnit.amount)));
      return null;
    }
    if (Number(defaultAmount) > 0 && Number(it.amount) > 0) return Math.round(Number(it.amount) / Number(defaultAmount));
    return null;
  };
  const updateItemPeriods = (idx, patch) => setItems((prev) => prev.map((it, i) => {
    if (i !== idx) return it;
    const next = { ...it, ...patch };
    const n = periodsOf(next);
    return n == null ? next : { ...next, qty: String(n) };
  }));
  // 대표 "내용"에 먼저 입력하면 첫 번째 항목명이 아직 비어 있는 동안은 그 값을 그대로 따라가다가,
  // 항목명을 직접 건드리는 순간부터는 더 이상 따라가지 않는다. 처음부터 항목명이 이미 채워져
  // 있었던 경우(수정 화면 등)는 "입력 안 한 상태"가 아니므로 애초에 따라가지 않게 한다.
  const itemNameTouchedRef = useRef(!!items[0]?.name);
  const onItemNameChange = (idx, v) => {
    if (idx === 0) itemNameTouchedRef.current = true;
    updateItem(idx, { name: v });
  };
  const addItem = () => setItems((prev) => [...prev, emptyItem()]);
  const removeItem = (idx) => setItems((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  const toggleItemExpand = (idx) => updateItem(idx, { expanded: !items[idx].expanded });
  // 항목별 참여 멤버 체크: 체크가 바뀌면 합계 기준 금액의 보류 스냅샷은 버리고 다시 자동 계산
  const toggleItemMember = (idx, memberId) => {
    setItems((prev) => prev.map((it, i) => {
      if (i !== idx) return it;
      const checked = it.memberChecked?.[memberId] !== false;
      return { ...it, memberChecked: { ...it.memberChecked, [memberId]: !checked } };
    }));
    setSplitHeld(null);
  };
  // 합계 행 펼침: 결제 건 전체 기준 멤버별 금액(직접 입력하면 고정, 나머지는 자동 재계산)
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitPinned, setSplitPinned] = useState({});
  const [splitHeld, setSplitHeld] = useState(null);
  const [splitFocus, setSplitFocus] = useState(null);
  const [splitDraft, setSplitDraft] = useState('');
  const splitSnapRef = useRef(null);

  // 영수증 사진(base64) → Gemini 로 날짜/금액/상호명/분류 추출 → 폼에 제안값으로 채움(항상 사용자가
  // 확인 후 저장). 폼 안의 "영수증으로 채우기" 버튼과, 가계부 페이지의 촬영 버튼(아래 자동 실행
  // effect)이 공용으로 쓴다.
  const runReceiptScan = async (base64, mimeType) => {
    setScanError('');
    setScanBusy(true);
    try {
      // 소분류가 있는 대분류는 고를 수 없으므로 제외(소분류 이름으로 맞춤)
      const expenseCategoryNames = categories.filter((c) => c.type === 'expense' && !c.children?.length).map((c) => c.name);
      const result = await db.parseReceipt(base64, mimeType, expenseCategoryNames);
      if (!fixedType) setType('expense');
      if (result.date) onDateChange(result.date);
      if (result.merchant) setContentOverride(result.merchant);
      if (result.category) {
        const c = categories.find((x) => x.type === 'expense' && x.name === result.category && !x.children?.length);
        if (c) setCategoryId(String(c.id));
      }
      // 구매 품목을 항목 행에 하나씩 채워줌(수량이 따로 적혀 있지 않으면 1).
      // 품목을 구분 못 했을 때만 총액 하나로 채운다.
      if (Array.isArray(result.items) && result.items.length) {
        setItems(result.items.map((it) => ({ ...emptyItem(), name: it.name || '', qty: String(it.qty || 1), amount: String(it.amount || '') })));
      } else if (result.amount) {
        updateItem(0, { amount: String(result.amount) });
      }
      if (!result.date && !result.amount && !result.merchant && !result.category) {
        setScanError('영수증에서 정보를 인식하지 못했어요. 직접 입력해 주세요.');
      }
    } catch (err) {
      setScanError(err.message || '영수증 인식에 실패했습니다.');
    } finally {
      setScanBusy(false);
    }
  };

  const onReceiptFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const { base64, mimeType } = await fileToResizedBase64(file);
    await runReceiptScan(base64, mimeType);
  };

  // 가계부 페이지의 촬영 버튼으로 사진을 먼저 고르고 이 화면으로 넘어온 경우: 분류 목록이
  // 도착하는 즉시(인식 결과의 분류 매칭에 필요) 한 번만 자동으로 영수증 인식을 실행한다.
  const autoScanRef = useRef(false);
  useEffect(() => {
    if (autoScanRef.current || !autoReceiptBase64 || !categoriesLoaded) return;
    autoScanRef.current = true;
    runReceiptScan(autoReceiptBase64, autoReceiptMime || 'image/jpeg');
  }, [autoReceiptBase64, categoriesLoaded]);

  // 선택지는 대분류 기준: 소분류가 있으면 대분류는 라벨(optgroup)만, 소분류가 없으면 대분류 자체를 선택
  const catOptions = useMemo(() => categories.filter((c) => c.type === type && c.parent_id == null), [categories, type]);
  const selCategory = categories.find((c) => String(c.id) === String(categoryId));
  // 공금 이체(출금=수입)는 분류가 정산이어도 정산 대상은 서버가 자동으로(마지막 입금) — 일반 내용/금액 표
  // 공금 이체: 다른 멤버의 기록(총무가 대신 입력/조회)은 개인 원천·분류·정산 대상을 보이지도 입력하지도 않음
  const poolOther = !!poolTransfer && !!transferMemberId && poolTransfer.myMemberId != null && String(transferMemberId) !== String(poolTransfer.myMemberId);
  const isSettlement = type === 'income' && selCategory?.name === '정산' && !poolOther;
  // "결제 대금" 분류: 분류 다음에 "카드"(신용카드 세부 항목) 필드. 원천은 카드 그룹 제외, 카드의 연결 계좌·청구 기간 금액 자동 채움
  const isBillCat = type === 'expense' && (selCategory?.name === '결제 대금' || (categoryId === SNAP && initial?.category_name === '결제 대금'));
  const [billCardId, setBillCardId] = useState(initial?.card_bill_source_id ? String(initial.card_bill_source_id) : '');
  const [billPeriod, setBillPeriod] = useState(initial?.card_bill_period_end ? { start: initial.card_bill_period_start || null, end: initial.card_bill_period_end } : null);
  const billAutoRef = useRef(false); // 사용자가 카드를 고른 뒤에만 금액 자동 채움(기존 기록 열 때는 그대로)
  useEffect(() => {
    if (!isBillCat || !billCardId || !billAutoRef.current) return;
    let alive = true;
    db.cardBillAmount(billCardId, date).then((r) => {
      if (!alive) return;
      setBillPeriod(r ? { start: r.start, end: r.end } : null);
      // 청구 기간이 입력된 카드면 그 기간 금액으로(항목이 하나일 때)
      if (r && r.amount > 0) setItems((prev) => (prev.length === 1 ? [{ ...prev[0], amount: String(r.amount), currencyMeta: null }] : prev));
    }).catch(() => {});
    return () => { alive = false; };
  }, [isBillCat, billCardId, date]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickBillCard = (cid) => {
    billAutoRef.current = true;
    setBillCardId(cid);
    if (!cid) { setBillPeriod(null); return; }
    const card = sourcesFlat.find((x) => String(x.id) === String(cid));
    if (card?.linked_source_id) setSourceId(String(card.linked_source_id));
  };
  // 이미 다른 행에서 고른 정산 대상은 중복 선택되지 않게 각 행의 선택지에서 뺀다(그 행 자신의
  // 현재 선택값은 예외 — ItemRow 쪽에서 처리).
  const usedSettlementTargetIds = useMemo(
    () => new Set(items.filter((it) => it.targetId).map((it) => String(it.targetId))),
    [items]
  );
  // 정산 대상을 고르면 그 지출 금액을 기본값으로 채워 주되(바로 수정 가능), 선택을 지우면 건드리지 않음.
  // 행마다 각자의 정산 대상을 고를 수 있어(여러 건을 한 번에 입력), idx 로 해당 항목만 갱신한다.
  // 공금 출금 + 분류 정산: 정산 대상 기본값 = 내가 공금 통장에 마지막으로 입금한 지출(한 번만, 변경 가능). 금액 칸은 비워 둠
  const poolLastInId = poolTransfer?.lastInTxId ? String(poolTransfer.lastInTxId) : '';
  useEffect(() => {
    if (!poolTransfer || !isSettlement || poolAutoTargetRef.current || !poolLastInId || readOnly) return;
    if (items.length !== 1 || items[0].targetId) { poolAutoTargetRef.current = true; return; }
    const x = recentExpenses.find((e) => String(e.id) === poolLastInId);
    if (!x) return; // 목록 도착 대기
    poolAutoTargetRef.current = true;
    updateItem(0, { targetId: poolLastInId });
  }, [isSettlement, poolLastInId, recentExpenses]);
  // 마지막 입금이 최근 지출 목록 기간 밖이면 함께 불러옴
  useEffect(() => {
    if (!poolLastInId || recentExpenses.some((e) => String(e.id) === poolLastInId)) return;
    db.listRecentExpenses(user.id, { includeId: [poolLastInId, initial?.settlement_target_id, ...(Array.isArray(initial?.items) ? initial.items.map((it) => it?.targetId) : [])].filter((v) => v != null) })
      .then(setRecentExpenses).catch(() => {});
  }, [poolLastInId]);
  const onItemTargetChange = (idx, value) => {
    const x = recentExpenses.find((e) => String(e.id) === value);
    updateItem(idx, { targetId: value, ...(x ? { amount: String(x.amount) } : {}) });
  };
  const isTransfer = type === 'transfer';
  // 수입/지출/이체 탭을 오갈 때 탭마다 고른 분류·원천(·실적 제외)을 기억해 두었다가, 다시 그 탭으로
  // 돌아오면 복원한다(처음 들어가는 탭은 비어 있는 상태로 시작).
  const tabStashRef = useRef({});
  const switchType = (next) => {
    if (next === type) return;
    tabStashRef.current[type] = { categoryId, sourceId, excludePerformance };
    const saved = tabStashRef.current[next];
    setType(next);
    setCategoryId(saved?.categoryId ?? '');
    // 처음 들어가는 수입/지출 탭은 원천 관리에서 지정한 주입금수단/주결제수단으로(수정 화면 포함)
    const primaryKey = next === 'income' ? 'is_primary_deposit' : next === 'expense' ? 'is_primary_payment' : null;
    const primary = !saved && primaryKey ? sourcesFlat.find((x) => x[primaryKey]) : null;
    setSourceId(saved?.sourceId ?? (primary ? String(primary.id) : ''));
    setExcludePerformance(saved?.excludePerformance ?? false);
  };
  // 카드 실적 포함/제외: 고른 원천이 "신용카드"·"체크카드" 원천 그룹(또는 그 하위)일 때만 선택(기본 포함)
  const [excludePerformance, setExcludePerformance] = useState(!!initial?.exclude_performance);
  const selectedSourceTop = sources.find((top) => String(top.id) === String(sourceId) || (top.children || []).some((c) => String(c.id) === String(sourceId)));
  const showPerformance = !isTransfer && !fixedSourceName && (selectedSourceTop?.group_type === 'credit' || selectedSourceTop?.group_type === 'check');
  // 온누리 가맹점: 디지털 온누리 연결 카드로 지출할 때만(기본 OFF). ON 이면 디지털 온누리 금액에서 먼저 차감.
  const [onnuriOn, setOnnuriOn] = useState(!!initial?.onnuri);
  // 고정 원천(공금 통장 등)은 이름으로 내 원천에서 찾음(세부 항목 우선)
  const selectedSourceItem = fixedSourceName
    ? (sourcesFlat.find((s) => s.parent_id != null && s.name === fixedSourceName) || sourcesFlat.find((s) => s.name === fixedSourceName))
    : sourcesFlat.find((s) => String(s.id) === String(sourceId));
  const selectedItemTop = sources.find((top) => top.id === selectedSourceItem?.parent_id);
  // 디지털 온누리 잔액(첫 세부 항목)이 0원 이하면 표시하지 않음(이미 온누리 가맹점으로 저장된 기록 수정은 예외)
  const onnuriTopIds = sources.filter((t) => t.group_type === 'onnuri').map((t) => t.id);
  const onnuriItem = onnuriTopIds.map((tid) => sourcesFlat.find((s) => s.parent_id === tid)).find(Boolean);
  // 다른 사람(공동 총무) 결제를 대신 입력하면: 그 사람의 정산 수단이 디지털 온누리 연결 카드일 때만
  const payerOther = payerIsOther ? payerMembers.find((m) => String(m.id) === String(payerId)) : null;
  const showOnnuri = payerIsOther ? (type === 'expense' && !!payerOther?.settle_onnuri) : type === 'expense' && !isTransfer && !!selectedSourceItem?.onnuri_linked
    && (selectedItemTop?.group_type === 'credit' || selectedItemTop?.group_type === 'check')
    && (Number(onnuriItem?.current_balance) > 0 || !!initial?.onnuri);
  // 환전 시점 환율: 고른 원천(카드면 연결 계좌)이 "환전 시점" 환율의 보조 화폐 원천이면, 그 화폐로 입력한 지출은
  // 잔액만큼은 환전 시점 환율, 넘는 부분은 실시간 환율로 주 화폐 금액을 계산(항목 순서대로 잔액 차감)
  const bookAcct = (() => {
    if (type !== 'expense' || isTransfer || !selectedSourceItem) return null;
    const acct = selectedSourceItem.linked_source_id ? sourcesFlat.find((x) => x.id === selectedSourceItem.linked_source_id) : selectedSourceItem;
    const cur = acct?.balance_currency;
    return acct && acct.fx_mode === 'book' && cur && cur !== 'KRW' ? acct : null;
  })();
  // 수정 중이면 이 기록을 뺀 환율·잔액을 다시 계산(원천 목록의 값에는 이 기록이 이미 반영돼 있음)
  const [bookFxEdit, setBookFxEdit] = useState(null);
  useEffect(() => {
    setBookFxEdit(null);
    if (!bookAcct || !editing) return undefined;
    let off = false;
    db.sourceBookFx(bookAcct, sourcesFlat, { excludeId: initial.id }).then((fx) => { if (!off) setBookFxEdit(fx ? { ...fx, acctId: bookAcct.id } : null); }).catch(() => {});
    return () => { off = true; };
  }, [bookAcct?.id, editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const bookFxBase = (() => {
    if (!bookAcct) return null;
    if (editing) return bookFxEdit && bookFxEdit.acctId === bookAcct.id && bookFxEdit.rate > 0 ? { currency: bookFxEdit.currency, rate: bookFxEdit.rate, balance: bookFxEdit.balance } : null;
    return Number(bookAcct.book_rate) > 0 ? { currency: bookAcct.balance_currency, rate: Number(bookAcct.book_rate), balance: Math.max(0, Number(bookAcct.book_balance) || 0) } : null;
  })();
  const bookFxFor = (idx) => {
    if (!bookFxBase) return null;
    let used = 0;
    for (let j = 0; j < idx; j++) {
      const m = items[j]?.currencyMeta;
      if (m?.input_currency === bookFxBase.currency) used += (Number(m.input_amount) || 0) * (qtyIsPeriods ? 1 : (Number(items[j].qty) || 1));
    }
    return { ...bookFxBase, balance: Math.max(0, bookFxBase.balance - used), qty: qtyIsPeriods ? 1 : (Number(items[idx]?.qty) || 1) };
  };
  const transferFromName = sourcesFlat.find((s) => String(s.id) === items[0]?.fromSourceId)?.name || '';
  const transferToName = sourcesFlat.find((s) => String(s.id) === items[0]?.toSourceId)?.name || '';

  // 이체 출금/입금 선택을 이름으로 복원(id 가 아니라 이름만 아는 호출자용, 예: 공금 그룹 이체
  // 내역 — 출금은 initial.source_name, 입금은 initial.to_source_name 또는 defaultTransferToName
  // 중 먼저 매칭되는 쪽을 쓴다). 일반 개인 이체(수정)는 이미 id로 채워져 있어 아무 동작 안 함.
  // 원래 이체였던 기록(또는 이체 전용 폼)일 때만 복원 — 지출 기록을 수정하다 이체 탭으로 바꾼 경우엔
  // 지출의 원천(신용/체크카드일 수 있음)을 출금 수단으로 가져오지 않고 비워 둔다.
  const restoreTransferFromInitial = !initial || initial.type === 'transfer' || fixedType === 'transfer';
  useEffect(() => {
    if (!isTransfer || !sourcesFlat.length) return;
    setItems((prev) => {
      if (prev.length !== 1) return prev;
      const cur = prev[0];
      const patch = {};
      if (!cur.fromSourceId && initial?.source_name && restoreTransferFromInitial) {
        const s = sourcesFlat.find((x) => x.name === initial.source_name);
        if (s) patch.fromSourceId = String(s.id);
      }
      const fromId = defaultTransferFromId === 'settle' ? sourcesFlat.find((x) => x.parent_id != null && x.is_primary_settle)?.id : defaultTransferFromId;
      if (!cur.fromSourceId && !patch.fromSourceId && !editing && fromId && sourcesFlat.some((x) => String(x.id) === String(fromId))) {
        patch.fromSourceId = String(fromId);
      }
      if (!cur.toSourceId) {
        const name = (restoreTransferFromInitial ? initial?.to_source_name : '') || defaultTransferToName;
        if (name) { const s = sourcesFlat.find((x) => x.name === name); if (s) patch.toSourceId = String(s.id); }
      }
      return Object.keys(patch).length ? [{ ...cur, ...patch }] : prev;
    });
  }, [isTransfer, sourcesFlat, initial, defaultTransferToName, defaultTransferFromId]);

  // 공금 이체(입금=지출 폼, 출금=수입 폼): 본인 기록만 분류·원천(카드 그룹·공금 통장 제외)
  const poolSrcId = poolTransfer?.sourceId != null ? String(poolTransfer.sourceId) : '';
  const poolDir = poolTransfer?.direction;
  // 그룹 이체 내역에서 연 기록은 공금 통장 기준 색(입금 민트·출금 코랄), 개인 가계부에서 열면 개인 기준(지출 코랄·수입 민트)
  const poolGroupView = !!poolTransfer && !poolTransfer.personalView;
  const poolSourceTree = poolTransfer
    ? (type === 'income' ? depositableTree(sources, sourceId) : transferSources(sources, ['credit'], sourceId))
      .map((t) => ({ ...t, children: (t.children || []).filter((c) => String(c.id) !== poolSrcId || String(c.id) === String(sourceId)) }))
    : null;
  // 원천 기본값: 입금·출금 모두 그룹에 지정한 내 송금 수단(없으면 주 정산 수단)
  const poolSendId = () => {
    const id = defaultTransferFromId === 'settle' ? sourcesFlat.find((x) => x.parent_id != null && x.is_primary_settle)?.id : defaultTransferFromId;
    return id && sourcesFlat.some((x) => String(x.id) === String(id)) ? String(id) : '';
  };
  useEffect(() => {
    if (!poolTransfer || editing || sourceId || !sourcesFlat.length) return;
    const id = poolSendId();
    if (id) setSourceId(id);
  }, [sourcesFlat, defaultTransferFromId]);
  // 입금/출금 탭: 지출/수입 폼 전환 + 원천은 송금 수단 그대로, 출금은 분류 기본값 "정산"
  const poolAutoCatRef = useRef(false);
  const poolAutoTargetRef = useRef(false);
  const poolSwitch = (dir) => {
    if (dir === poolDir) return;
    const keepSource = sourceId;
    switchType(dir === 'out' ? 'income' : 'expense');
    setSourceId(keepSource || poolSendId());
    poolAutoCatRef.current = false;
    poolAutoTargetRef.current = false;
    poolTransfer.onDirection(dir);
  };
  // 저장된 분류(이름만 있음)를 내 분류로 맞춤 — "정산"이면 정산 대상 표가 보이도록
  useEffect(() => {
    if (!poolTransfer || categoryId !== SNAP || !categories.length) return;
    const c = categories.find((x) => x.type === type && x.name === initial?.category_name);
    if (c) setCategoryId(String(c.id));
  }, [categories, categoryId, type]);
  // 출금(수입): 분류가 비어 있으면 "정산"(한 번만 — 사용자가 바꾸거나 지우면 그대로)
  useEffect(() => {
    if (!poolTransfer || poolOther || readOnly || type !== 'income' || categoryId || poolAutoCatRef.current || !categories.length) return;
    poolAutoCatRef.current = true;
    const c = categories.find((x) => x.type === 'income' && x.name === '정산');
    if (c) setCategoryId(String(c.id));
  }, [categories, categoryId, type, poolOther]);

  // 수정 화면: 이체에 연결된 수수료 기록이 이미 있으면 그대로 복원(비동기로 나중에 도착해도 반영)
  useEffect(() => {
    if (feeInitRef.current || !isTransfer) return;
    if (editing && initialLinkedFee === undefined) return; // 아직 조회 전
    feeInitRef.current = true;
    if (initialLinkedFee) {
      setFeeEnabled(true);
      setFeeName(initialLinkedFee.content || '수수료');
      setFeeAmount(initialLinkedFee.amount ? String(initialLinkedFee.amount) : '');
    }
  }, [isTransfer, editing, initialLinkedFee]);

  // 정산 그룹 결제 내역: 항목 행마다 참여 멤버 펼치기 + 멤버별 분담액(균등분배가 기본, 직접 수정 가능)
  // 참여 멤버는 기록 날짜가 그 멤버의 시작일자~종료일자 사이인 멤버만(수정 중인 기록에 이미 들어 있던 멤버는 유지)
  const savedSplitIds = new Set([
    ...((initialSettlementSplit || []).map((r) => r.member_id)),
    ...((Array.isArray(initial?.items) ? initial.items : []).flatMap((it) => (Array.isArray(it?.members) ? it.members.map((r) => r.member_id) : []))),
  ]);
  const settlementMembers = settlementMembersAll
    ? settlementMembersAll.filter((m) => savedSplitIds.has(m.id) || !date || ((!m.start_date || m.start_date <= date) && (!m.end_date || m.end_date >= date)))
    : settlementMembersAll;
  const showMemberSplit = !!settlementMembers?.length && (type === 'expense' || (!!typeTabs && type === 'income'));
  const primaryCode = getPrimary().code;
  const [travelCurrency] = useState(() => { const t = loadPrefs(user?.id).travelCurrency; return t && t !== primaryCode ? t : null; });
  // 개인 기록 + 주 화폐가 원화가 아니면 합계를 주 화폐로 환산해 표시
  const personalPrimary = primaryCode !== 'KRW' && !groupId && !onSubmit;
  // 할부는 개인 지출/수입 기록에서만(이체·정산·멤버 분담·그룹 전용 저장·이미 할부인 기록 제외).
  // 기록 수정에서 할부를 걸면 이 기록이 1회차로 바뀌고 나머지 회차가 새로 생긴다.
  const allowInstallment = !initial?.installment_total && !templateMode && !onSubmit && !isTransfer && !isSettlement && !showMemberSplit;
  const splitInitRef = useRef(false);
  useEffect(() => {
    if (splitInitRef.current) return;
    if (!showMemberSplit) return;
    if (editing && initialSettlementSplit === undefined) return; // 수정 화면: 기존 분담 내역 도착 대기
    splitInitRef.current = true;
    // 항목별 참여 멤버(initial.items[i].members)가 저장돼 있으면 그 체크 상태를 복원,
    // 없는 예전 기록은 저장된 분담 멤버를 첫 행에 체크
    const hasPerItemSplit = editing && Array.isArray(initial?.items) && initial.items.some((it) => Array.isArray(it.members));
    const savedRows = initialSettlementSplit || [];
    if (!hasPerItemSplit && !savedRows.length) return; // 신규이거나 저장된 분담이 없으면 기본값(전원 체크) 유지
    const nextItems = items.map((it, i) => {
      const ids = hasPerItemSplit
        ? (Array.isArray(initial.items[i]?.members) ? new Set(initial.items[i].members.map((r) => r.member_id)) : null)
        : (i === 0 ? new Set(savedRows.map((r) => r.member_id)) : null);
      if (!ids) return it;
      const memberChecked = {};
      for (const m of settlementMembers) memberChecked[m.id] = ids.has(m.id);
      return { ...it, memberChecked };
    });
    setItems(nextItems);
    // 저장된 멤버별 금액(결제 건 전체)은 보류 스냅샷으로 복원 — 그룹에서 내보낸 멤버의 몫은 남은 참여 멤버에게 다시 나눔
    if (savedRows.length) {
      const t = Math.round(nextItems.reduce((acc, it) => acc + lineTotal(it), 0));
      const joined = {};
      for (const it of nextItems) for (const m of settlementMembers) if (it.memberChecked?.[m.id] !== false) joined[m.id] = true;
      const memberChecked = {};
      for (const m of settlementMembers) memberChecked[m.id] = !!joined[m.id];
      const amounts = redistributeOrphans(savedRows.filter((r) => joined[r.member_id] || !settlementMembers.some((m) => m.id === r.member_id)), settlementMembers, memberChecked, t);
      setSplitHeld({ total: t, amounts });
    }
  }, [showMemberSplit, initialSettlementSplit, editing]); // eslint-disable-line react-hooks/exhaustive-deps

  const rowsTotal = items.reduce((s, it) => s + lineTotal(it), 0);
  // 정산 기록의 합계는 행 금액의 합으로 자동 계산되지만 직접 고쳐 적을 수 있다(예: 대상 합 40,000원에
  // 실제로 50,000원을 받음 → 차액은 정산 초과분 수입). 비우면 다시 자동 합계로 돌아간다.
  const [totalOverride, setTotalOverride] = useState(() => {
    if (initial?.category_name !== '정산' || !Array.isArray(initial?.items)) return null;
    const rows = initial.items.filter((it) => it && 'targetId' in it);
    if (!rows.length) return null;
    const sum = rows.reduce((t, it) => t + (Number(it.amount) || 0), 0);
    return Number(initial.amount) !== sum ? String(initial.amount) : null;
  });
  // ---------- 이체: 출금(윗줄, -) / 입금(아랫줄, +) 금액을 각 원천의 금액 화폐로 ----------
  // 한쪽을 입력하면 다른 쪽을 자동으로 채움(같은 화폐면 같은 금액, 다르면 실시간 환율로 환산).
  // 자동으로 채운 값을 사용자가 직접 고치면 그때부터는 따로 둔다.
  const curOfSource = (id) => { const s = sourcesFlat.find((x) => String(x.id) === String(id)); return s?.balance_currency || 'KRW'; };
  const fromCur = curOfSource(items[0]?.fromSourceId);
  const toCur = curOfSource(items[0]?.toSourceId);
  const [fxRates, setFxRates] = useState({ KRW: 1 });
  useEffect(() => {
    if (!isTransfer) return;
    [fromCur, toCur].filter((c) => c !== 'KRW' && fxRates[c] == null).forEach((c) => {
      fetchKrwRate(c).then((r) => setFxRates((prev) => ({ ...prev, [c]: r }))).catch(() => {});
    });
  }, [isTransfer, fromCur, toCur]);
  const roundCur = (v, c) => (c === 'KRW' ? Math.round(v) : Math.round(v * 100) / 100);
  const convertAmt = (v, a, b) => {
    if (v === '' || v == null) return '';
    if (a === b) return String(v);
    const ra = fxRates[a]; const rb = fxRates[b];
    if (!ra || !rb) return null; // 환율을 아직 못 가져옴
    return String(roundCur((Number(v) * ra) / rb, b));
  };
  const [tfFrom, setTfFrom] = useState('');
  const [tfTo, setTfTo] = useState('');
  const autoTfTo = useRef(null);   // 자동으로 채운 입금 금액(같으면 계속 자동 갱신)
  const autoTfFrom = useRef(null);
  const tfInitRef = useRef(false);
  // 수정 화면: 저장된 이체에서 출금/입금 금액 복원(원천·환율이 도착한 뒤 한 번)
  useEffect(() => {
    if (!isTransfer || tfInitRef.current) return;
    if (!(initial?.type === 'transfer' || initial?.amount)) { tfInitRef.current = true; return; }
    if (!sourcesFlat.length || !items[0]?.fromSourceId) return;
    const needRates = [fromCur, toCur].filter((c) => c !== 'KRW');
    if (needRates.some((c) => fxRates[c] == null) && !(initial?.to_amount != null && (fromCur === 'KRW' || initial?.input_currency === fromCur))) return;
    tfInitRef.current = true;
    const krw = Number(initial.amount) || 0;
    const fromV = fromCur === 'KRW' ? krw : (initial.input_currency === fromCur && initial.input_amount != null ? Number(initial.input_amount) : (fxRates[fromCur] ? roundCur(krw / fxRates[fromCur], fromCur) : ''));
    const toV = initial.to_amount != null && (initial.to_currency || 'KRW') === toCur ? Number(initial.to_amount)
      : toCur === 'KRW' ? krw : (initial.input_currency === toCur && initial.input_amount != null ? Number(initial.input_amount) : (fxRates[toCur] ? roundCur(krw / fxRates[toCur], toCur) : ''));
    setTfFrom(fromV === '' ? '' : String(fromV));
    setTfTo(toV === '' ? '' : String(toV));
  }, [isTransfer, sourcesFlat, items[0]?.fromSourceId, items[0]?.toSourceId, fxRates]);
  const onTfFrom = (v) => {
    setTfFrom(v);
    autoTfFrom.current = null;
    if (tfTo === '' || tfTo === autoTfTo.current) {
      const c = convertAmt(v, fromCur, toCur);
      if (c != null) { setTfTo(c); autoTfTo.current = c; }
    }
  };
  const onTfTo = (v) => {
    setTfTo(v);
    autoTfTo.current = null;
    if (tfFrom === '' || tfFrom === autoTfFrom.current) {
      const c = convertAmt(v, toCur, fromCur);
      if (c != null) { setTfFrom(c); autoTfFrom.current = c; }
    }
  };
  // 원천(화폐)이 바뀌면 자동으로 채운 쪽만 다시 환산
  useEffect(() => {
    if (!isTransfer) return;
    if (tfFrom !== '' && (tfTo === '' || tfTo === autoTfTo.current)) {
      const c = convertAmt(tfFrom, fromCur, toCur); if (c != null) { setTfTo(c); autoTfTo.current = c; }
    } else if (tfTo !== '' && tfFrom === autoTfFrom.current) {
      const c = convertAmt(tfTo, toCur, fromCur); if (c != null) { setTfFrom(c); autoTfFrom.current = c; }
    }
  }, [fromCur, toCur, fxRates]);
  // 기록의 원화 금액: 출금이 원화면 출금 금액, 입금이 원화면 입금 금액, 둘 다 외화면 출금 금액 × 환율
  const transferKrw = fromCur === 'KRW' ? (Number(tfFrom) || 0)
    : toCur === 'KRW' ? (Number(tfTo) || 0)
      : Math.round((Number(tfFrom) || 0) * (fxRates[fromCur] || 0));

  const total = isTransfer ? transferKrw : (isSettlement && totalOverride != null && totalOverride !== '') ? Number(totalOverride) : rowsTotal;
  // 정산 대상을 고른 항목의 "내용"(지출 쪽 내용/분류명) — 내용 필드 자동 채움에 사용
  const settlementTargetLabel = (it) => {
    const x = recentExpenses.find((e) => String(e.id) === it.targetId);
    return x ? (x.content || x.category_name || '지출') : '';
  };
  const autoContent = isTransfer
    ? (transferFromName && transferToName ? `${transferFromName} → ${transferToName}` : '')
    : isSettlement
      ? (items.length > 1 ? `${settlementTargetLabel(items[0])} 외 ${items.length - 1}` : settlementTargetLabel(items[0]))
      : items.length > 1 ? `${items[0].name || ''} 외 ${items.length - 1}` : (items[0].name || '');
  const contentValue = contentOverride ?? autoContent;
  // 입력 중에는 지워도 그대로 빈 칸으로 둬서 자유롭게 다시 쓸 수 있게 하고, 포커스를 벗어났을 때
  // 비어 있으면 그제서야 자동 모드(항목명 기반)로 복귀한다.
  const onContentChange = (e) => {
    const v = e.target.value;
    setContentOverride(v);
    setContentSuggestOpen(true);
    // 항목명을 아직 한 번도 직접 건드리지 않았고 항목이 하나뿐이면, 내용에 입력한 값을 그대로
    // 첫 번째 항목명에도 채워준다(둘 다 비어 있는 상태에서 내용을 먼저 쓰는 경우를 위한 편의 기능).
    if (!itemNameTouchedRef.current && items.length === 1) updateItem(0, { name: v });
  };
  const onContentBlur = () => { setContentSuggestOpen(false); if (contentOverride === '') setContentOverride(null); };
  const clearContent = () => { setContentOverride(''); if (!itemNameTouchedRef.current && items.length === 1) updateItem(0, { name: '' }); };
  const pickContentSuggestion = (s) => {
    setContentOverride(s);
    setContentSuggestOpen(false);
    if (!itemNameTouchedRef.current && items.length === 1) updateItem(0, { name: s });
  };
  const rankedContentSuggestions = contentSuggestOpen ? rankSuggestions(contentSuggestions, contentValue) : [];

  // 지금 폼의 분류/원천 해석 결과(submit() 의 계산과 동일한 방식) — 즐겨찾기 저장·비교에 공용으로 씀
  const resolvedCategorySource = useMemo(() => {
    let category_id = null, category_name = '', category_emoji = '', category_color = '';
    if (categoryId === SNAP) {
      category_name = initial?.category_name || '';
      category_emoji = initial?.category_emoji || '';
      category_color = initial?.category_color || '';
    } else if (categoryId === DELCAT) {
      category_id = Number(initial.category_id);
      category_name = initial?.category_name || '';
      category_emoji = initial?.category_emoji || '';
      category_color = initial?.category_color || '';
    } else if (categoryId) {
      const c = categories.find((x) => String(x.id) === String(categoryId));
      if (c) { category_id = Number(c.id); category_name = c.name; category_emoji = c.emoji || ''; category_color = c.color || ''; }
    }
    // 이체: 이체 분류(0146)를 고르지 않았으면(이체 분류가 없을 때) 예전처럼 "이체"
    if (isTransfer && !category_name) category_name = '이체';
    let source_id = null, source_name = '', to_source_id = null, to_source_name = '';
    if (isTransfer) {
      source_id = items[0]?.fromSourceId ? Number(items[0].fromSourceId) : null;
      source_name = sourcesFlat.find((x) => x.id === source_id)?.name || '';
      to_source_id = items[0]?.toSourceId ? Number(items[0].toSourceId) : null;
      to_source_name = sourcesFlat.find((x) => x.id === to_source_id)?.name || '';
    } else if (sourceId === SNAP) {
      source_name = initial?.source_name || '';
      // 삭제된 원천(0142)으로 기록된 경우 연결은 유지(복원하면 그대로)
      source_id = initial?.source_id ?? null;
    } else if (sourceId) {
      source_id = Number(sourceId);
      const s = sourcesFlat.find((x) => x.id === source_id);
      if (s) source_name = s.name;
    }
    return { category_id, category_name, category_emoji, category_color, source_id, source_name, to_source_id, to_source_name };
  }, [isTransfer, categoryId, sourceId, categories, sourcesFlat, items, initial]);

  const favItemsSnapshot = useMemo(() => (
    isTransfer ? null : items
      .filter((it) => it.name.trim() || Number(it.amount) !== 0)
      .map((it) => ({ name: it.name.trim(), qty: Number(it.qty) || 1, amount: Number(it.amount) || 0 }))
  ), [isTransfer, items]);

  // 즐겨찾기(개인별 목록 하나 — 개인/그룹 기록 폼 공용): 지금 폼 내용 그대로를 템플릿으로 등록/해제
  // 신규 기록 화면 진입 시 "내용" 필드에 바로 포커스(수정 화면, 내용이 기본값/템플릿으로 자동으로
  // 채워진 경우는 제외)
  // 설정 > 가계부 커스터마이즈 "기록 순서"가 금액이면 새 기록 화면에서 첫 행 금액 칸(키패드)에 포커스
  // (금액이 이미 채워진 경우 — 즐겨찾기·복사·영수증 등 — 와 반복 수정 화면은 제외)
  const [focusAmountFirst] = useState(() => !editing && !templateMode && !(Number(initial?.amount) > 0) && !autoReceiptBase64
    && loadPrefs(user?.id).recordFocus === 'amount');
  useEffect(() => {
    if (focusAmountFirst) return;
    if (!editing && !defaultContentTemplate && !(initial?.content)) contentInputRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { favorited, toggle: toggleFavorite, busy: favoriteBusy } = useFavoriteToggle({
    type, amount: Math.round(total),
    ...resolvedCategorySource,
    content: contentValue.trim(), memo,
    items: favItemsSnapshot?.length ? favItemsSnapshot : null,
  }, {
    showToast,
    onEmptyContent: () => { showToast('내용을 입력해 주세요'); contentInputRef.current?.focus(); },
  });

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (!contentValue.trim()) {
      showToast('내용을 입력해 주세요');
      contentInputRef.current?.focus();
      return;
    }
    // 공금 이체: 다른 멤버의 기록(총무 대신 입력)은 분류·원천 없음(그 멤버의 송금 수단으로 연결)
    // 분류 필수(이체는 이체 분류가 하나라도 있을 때만)
    // 이름만 있는 분류("(기존)" — 총무가 대신 입력한 기록 등)는 내 분류를 골라야 저장 가능
    if (!poolOther && (!categoryId || categoryId === SNAP) && (!isTransfer || catOptions.length > 0)) return promptRequiredSelect(categorySelectRef, '분류를 선택해 주세요');
    if (!isTransfer && !poolOther && !fixedSourceName && !sourceId && !payerIsOther) return promptRequiredSelect(sourceSelectRef, '원천을 선택해 주세요');
    if (isTransfer && !items[0]?.fromSourceId) return promptRequiredSelect('transfer-from-source-select', '출금 수단을 선택해 주세요');
    if (isTransfer && !items[0]?.toSourceId) return promptRequiredSelect('transfer-to-source-select', '입금 수단을 선택해 주세요');
    if (isTransfer && items[0].fromSourceId === items[0].toSourceId) { showToast('입금 수단과 출금 수단이 동일합니다'); return; }
    if (!date) { showToast('날짜를 선택해 주세요'); return; }
    // 지출 항목은 할인 등 음수 금액을 넣을 수 있지만 합계는 0 이상이어야 함
    if (total < 0) { showToast('합계 금액이 음수입니다'); return; }
    if (transferMembers && !transferMemberId) return setError('멤버를 선택하세요.');
    if (isTransfer && feeEnabled && !(Number(feeAmount) > 0)) return setError('수수료 금액을 입력하세요.');
    const aggregateSplit = showMemberSplit
      ? totalSplitRows(items, settlementMembers, Math.round(total), splitPinned, splitHeld).map((r) => ({ member_id: r.id, amount: r.amount }))
      : null;
    if (showMemberSplit && !aggregateSplit.length) return setError('정산에 참여할 멤버를 1명 이상 선택하세요.');
    setBusy(true);

    // 분류 결정 (SNAP=기존 스냅샷 유지 / 실제 선택 / 선택 안 함). 이체는 이체 분류(0146)가 없으면 "이체".
    let category_id = null, category_name = '', category_emoji = '', category_color = '';
    if (categoryId === SNAP) {
      category_name = initial?.category_name || '';
      category_emoji = initial?.category_emoji || '';
      category_color = initial?.category_color || '';
    } else if (categoryId === DELCAT) {
      category_id = Number(initial.category_id);
      category_name = initial?.category_name || '';
      category_emoji = initial?.category_emoji || '';
      category_color = initial?.category_color || '';
    } else if (categoryId) {
      const c = categories.find((x) => String(x.id) === String(categoryId));
      if (c) { category_id = Number(c.id); category_name = c.name; category_emoji = c.emoji || ''; category_color = c.color || ''; }
    }
    // 이체: 이체 분류(0146)를 고르지 않았으면(이체 분류가 없을 때) 예전처럼 "이체"
    if (isTransfer && !category_name) category_name = '이체';

    // 원천 결정 (source_name 은 명시 전달 → db 가 그대로 사용). 이체는 항목 행의 출금/입금 선택이 곧 원천.
    // fixedSourceName 지정 시(예: 공금 그룹 사용 내역) 원천 선택 자체를 숨기고 그 값으로 고정.
    let source_id = null, source_name = '', to_source_id = null, to_source_name = '';
    if (fixedSourceName) {
      source_name = fixedSourceName;
    } else if (isTransfer) {
      source_id = Number(items[0].fromSourceId);
      source_name = sourcesFlat.find((x) => x.id === source_id)?.name || '';
      to_source_id = Number(items[0].toSourceId);
      to_source_name = sourcesFlat.find((x) => x.id === to_source_id)?.name || '';
    } else if (sourceId === SNAP) {
      source_name = initial?.source_name || '';
      // 삭제된 원천(0142)으로 기록된 경우 연결은 유지(복원하면 그대로)
      source_id = initial?.source_id ?? null;
    } else if (sourceId) {
      source_id = Number(sourceId);
      const s = sourcesFlat.find((x) => x.id === source_id);
      if (s) source_name = s.name; // 세부 항목명만
    }

    // 정산 대상 행(여러 건 가능)은 기록 한 건 안에 items 로 담는다(대상별 금액 + 라벨). 대표 대상(첫 행)은
    // settlement_target_id 에도 넣어 기존 조회와 호환. 대상이 하나이고 합계를 고치지 않았으면 items 없이 저장.
    const settleRows = isSettlement
      ? items.filter((it) => it.targetId || Number(it.amount) > 0).map((it) => ({
        targetId: it.targetId ? Number(it.targetId) : null,
        label: settlementTargetLabel(it),
        amount: Math.round(Number(it.amount) || 0),
      }))
      : [];
    const settleItems = (isSettlement && (settleRows.length > 1 || Math.round(total) !== Math.round(rowsTotal))) ? settleRows : null;

    // 할부: 반복 대신 금액을 개월 수로 나눠 매달 같은 날짜로 한 번에 기록(아래 저장 단계)
    const installment = (!recurringId && pendingRecurrence?.kind === 'installment' && allowInstallment) ? Math.max(Number(pendingRecurrence.months) || 0, 0) : 0;
    const recurrence = (!recurringId && pendingRecurrence && pendingRecurrence.kind !== 'installment') ? resolveRecurrence(pendingRecurrence, date) : null;
    // 과거 날짜로 반복을 새로 걸면, 그동안 밀린 회차를 한 번에 생성할지 물어봄
    let backfillPast = false;
    if (recurrence && (recurrence.start_date || date) < today()) {
      // 생성될 개수는 서버에서 실제 규칙(영업일 보정·이미 기록된 달 건너뛰기)대로 계산
      let n = 0;
      try {
        n = await db.previewBackfill({
          ...(backfillTarget || { target: 'transaction', group_id: groupId || null }),
          type: isTransfer ? 'transfer' : type, category_name, content: (contentValue || '').trim(), amount: Math.round(Number(total) || 0),
          start_date: recurrence.start_date || date, freq_unit: recurrence.freq_unit, freq_interval: recurrence.freq_interval,
          weekdays: recurrence.weekdays || [], business_day_rule: recurrence.business_day_rule || 'none', anchor_day: recurrence.anchor_day ?? null,
        });
      } catch { n = countDueDates(recurrence, recurrence.start_date || date, today()); }
      if (n > 0) backfillPast = await askBackfill(n);
    }

    // 외화 입력 스냅샷: 여러 항목 중 외화로 입력한 첫 항목 기준(보통 항목 1개 또는 전부 원화라 충분함)
    const currencyItem = items.find((it) => it.currencyMeta);
    // 항목별 행(내용/수량/금액)을 그대로 저장해 수정 화면에서도 다시 보이도록 함(이체는 출금/입금
    // 원천이 위에서 이미 source_id/to_source_id 로 저장되므로 items 는 따로 저장하지 않음).
    // 정산 분담이 있으면 항목마다 체크된 멤버/금액도 함께 저장해(items.members) 수정 화면에서
    // 항목별로 다시 체크 상태를 복원할 수 있게 한다(전체 합계는 여전히 aggregateSplit 로 처리).
    const savedItems = (isTransfer || isSettlement) ? null : items
      .filter((it) => it.name.trim() || Number(it.amount) !== 0)
      .map((it) => {
        const base = {
          name: it.name.trim(), qty: Number(it.qty) || 1, amount: Number(it.amount) || 0,
          // 보조 화폐로 입력한 항목은 화폐/입력 금액/환율을 함께 저장해 수정 화면에서 그대로 복원
          ...(it.currencyMeta?.input_currency ? { input_currency: it.currencyMeta.input_currency, input_amount: it.currencyMeta.input_amount, fx_rate: it.currencyMeta.fx_rate } : {}),
        };
        if (!showMemberSplit) return base;
        // 항목별로는 참여 멤버만(금액은 결제 건 전체 기준으로 aggregateSplit 에 저장)
        const members = settlementMembers.filter((m) => it.memberChecked?.[m.id] !== false).map((m) => ({ member_id: m.id }));
        return { ...base, members };
      });
    const payload = {
      type, date, amount: Math.round(total),
      category_id, category_name, category_emoji, category_color,
      source_id, source_name,
      ...(isTransfer ? { to_source_id, to_source_name } : {}),
      content: (contentValue || '').trim(), memo,
      items: isTransfer ? null : isSettlement ? settleItems : (savedItems.length ? savedItems : null),
      // 이체: 출금 원천이 외화면 그 화폐/금액, 입금 쪽은 to_currency/to_amount(0115)
      ...(isTransfer ? {
        input_currency: fromCur !== 'KRW' ? fromCur : null,
        input_amount: fromCur !== 'KRW' ? (Number(tfFrom) || 0) : null,
        fx_rate: fromCur !== 'KRW' && Number(tfFrom) ? Math.round((transferKrw / Number(tfFrom)) * 10000) / 10000 : null,
        to_currency: toCur, to_amount: tfTo === '' ? null : Number(tfTo),
      } : {
        input_currency: currencyItem?.currencyMeta?.input_currency || null,
        input_amount: currencyItem?.currencyMeta?.input_amount ?? null,
        fx_rate: currencyItem?.currencyMeta?.fx_rate ?? null,
      }),
      recurrence, backfillPast,
      settlement_target_id: isSettlement ? (settleRows.find((r) => r.targetId)?.targetId ?? null) : null,
      group_id: groupId || null,
      ...(showPeriods ? {
        periods: qtyIsPeriods
          ? Math.max(items.reduce((t, it) => t + (Number(it.qty) || 0), 0), 1)
          : Math.max(Number(periods) || 1, 1),
      } : {}),
      ...(aggregateSplit ? { aggregateSplit } : {}),
      ...(transferMembers ? { transferMemberId } : {}),
      // 다른 사람 결제: 원천은 그 사람의 정산 수단(이름은 그 사람에게만 보임), 온누리 차감도 그 사람 원천
      ...(payerIsOther ? (() => {
        const pm = payerMembers.find((m) => String(m.id) === String(payerId));
        return { source_id: pm?.settle_source_id || null, source_name: '', ...(onnuriOn && pm?.settle_onnuri ? { onnuri_source_id: pm.onnuri_source_id || null } : {}) };
      })() : {}),
      // 결제자(총무 포함 항상 지정 — 0122): 회원이면 그 사람 가계부, 외부 멤버면 누구 가계부에도 안 잡힘
      ...(payerMembers?.length && payerId ? (() => {
        const pm = payerMembers.find((m) => String(m.id) === String(payerId));
        const isOwnerPayer = !pm || pm.role === 'owner';
        return {
          payer_member_id: pm ? pm.id : null,
          payer_external: !isOwnerPayer && !pm.user_id,
          payer_user_id: isOwnerPayer ? (pm?.user_id || null) : (pm.user_id || null),
        };
      })() : {}),
      // 카드 실적 제외 여부(카드 원천일 때만 의미. 예전에 제외였던 기록을 카드 아닌 원천으로 바꾸면 해제)
      ...((showPerformance || initial?.exclude_performance) ? { exclude_performance: showPerformance && excludePerformance } : {}),
      // 결제 대금: 카드·청구 기간(카드를 고른 경우). 분류를 바꾸면 해제
      ...((isBillCat || initial?.card_bill_source_id) ? {
        card_bill_source_id: isBillCat && billCardId ? Number(billCardId) : null,
        card_bill_period_start: isBillCat && billCardId ? (billPeriod?.start || null) : null,
        card_bill_period_end: isBillCat && billCardId ? (billPeriod?.end || null) : null,
      } : {}),
      // 온누리 가맹점(연결 카드일 때만 의미. 예전에 ON 이던 기록을 다른 원천으로 바꾸면 해제)
      ...((showOnnuri || initial?.onnuri) ? { onnuri: showOnnuri && onnuriOn } : {}),
    };
    let savedTx = null;
    try {
      if (installment >= 2) {
        // 할부: 1회차 = 몫 + 나머지, 이후 회차 = 몫. 날짜는 한 달씩(말일 보정). 내용은 입력 그대로,
        // 회차는 installment_no/total 로 저장(수정 화면 반복 아이콘 자리에 (회차/개월) 표시)
        const totalAmt = Math.round(total);
        const per = Math.floor(totalAmt / installment);
        const installment_group = newUuid();
        for (let i = 0; i < installment; i++) {
          const amt = i === 0 ? totalAmt - per * (installment - 1) : per;
          const part = {
            ...payload, date: addMonthsClamped(date, i), amount: amt,
            installment_no: i + 1, installment_total: installment, installment_group,
            // 항목이 하나면 그 항목 금액을 회차 금액으로, 여러 개면 항목 없이 저장
            items: savedItems?.length === 1 ? [{ ...savedItems[0], qty: 1, amount: amt, ...(savedItems[0].input_amount != null ? { input_amount: Math.round(savedItems[0].input_amount / installment * 100) / 100 } : {}) }] : null,
            input_amount: payload.input_amount != null ? Math.round(payload.input_amount / installment * 100) / 100 : null,
            recurrence: null, backfillPast: false,
          };
          await db.saveTransaction({ id: i === 0 ? initial?.id : undefined, userId: user.id, payload: part, sourcesFlat });
        }
      } else if (onSubmit) await onSubmit(payload);
      else {
        const saved = await db.saveTransaction({ id: initial?.id, userId: user.id, payload, sourcesFlat });
        savedTx = saved;
        // 할부 개월 수를 바꿨으면 묶음 전체 금액을 다시 나누고 회차를 추가/삭제
        // (묶음 값이 없는 예전 기록은 수정 전 내용·분류·원천으로 같은 묶음을 찾음)
        if (installmentResize && initial?.installment_total) {
          await db.resizeInstallment({
            ...saved, user_id: saved.user_id || initial.user_id,
            installment_no: initial.installment_no, installment_total: initial.installment_total, installment_group: initial.installment_group,
            ...(initial.installment_group ? {} : { content: initial.content, category_name: initial.category_name, source_name: initial.source_name }),
          }, installmentResize);
        }
        if (aggregateSplit) await db.saveSettlementSplit(saved.id, aggregateSplit);
        // 이체 수수료: 켜져 있으면 연결된 지출 기록을 생성/수정(분류=수수료, 원천=출금 원천과 동일),
        // 꺼져 있는데 기존에 연결된 기록이 있었으면 삭제
        if (isTransfer) {
          if (feeEnabled) {
            await db.saveLinkedFee({
              id: initialLinkedFee?.id, userId: user.id, transferId: saved.id, date,
              content: feeName.trim() || '수수료', amount: Math.round(Number(feeAmount)),
              source_id, source_name,
            });
          } else if (initialLinkedFee?.id) {
            await db.deleteLinkedFee(initialLinkedFee.id);
          }
        }
      }
      onSaved?.(savedTx);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const rowLabelStyle = { width: 46, flex: 'none', fontSize: 13.5, fontWeight: 400, color: 'var(--k-tx-8b8798)' };
  const rowInputStyle = { flex: 1, minWidth: 0, border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 600, color: 'var(--k-tx-191722)', outline: 'none', textAlign: 'right', padding: 0 };
  // 이체 표(출금·입금·수수료 줄): [내용][부호][금액][단위][삭제] — 금액 오른쪽 끝·부호 위치가 줄마다 같도록 고정 칸.
  // 출금·입금 수단이 모두 주 화폐면 단위 칸을 없앤다.
  const tfShowUnit = !(fromCur === primaryCode && toCur === primaryCode);
  const tfGrid = { display: 'grid', gridTemplateColumns: `minmax(0,1fr) 14px 96px ${tfShowUnit ? '36px' : '0px'}`, alignItems: 'center' };
  const tfUnit = (cur) => (
    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--k-tx-8b8798)', paddingLeft: tfShowUnit ? 4 : 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>
      {tfShowUnit ? cur : ''}
    </span>
  );
  // 공금 이체: 수량 없이 내용/금액
  const noQty = !!poolTransfer;
  const tableCols = (isTransfer || isSettlement) ? '1fr 84px' : showMemberSplit ? (noQty ? '1fr 14px 84px' : '1fr 14px 46px 84px') : (noQty ? '1fr 84px' : '1fr 46px 84px');

  return (
    <form onSubmit={readOnly ? (e) => e.preventDefault() : submit}>
      {topNotice}
      {/* 조회 전용: 입력은 막되(포인터 차단) 글자 색은 그대로, 항목별 참여 멤버 펼치기(.ro-allow)만 허용 */}
      <fieldset className={readOnly ? 'form-readonly' : undefined} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>

      <input
        ref={receiptInputRef} type="file" accept="image/*"
        style={{ display: 'none' }} onChange={onReceiptFile}
      />
      {scanError && <p className="small muted" style={{ margin: '0 2px 12px', color: '#FF4358' }}>{scanError}</p>}

      {typeTabs && !readOnly && (
        <div className="type-pill">
          <button type="button" className={`income ${type === 'income' ? 'active' : ''}`} onClick={() => { switchType('income'); typeTabs.onChange('income'); }}>수입</button>
          <button type="button" className={`expense ${type === 'expense' ? 'active' : ''}`} onClick={() => { switchType('expense'); typeTabs.onChange('expense'); }}>지출</button>
        </div>
      )}
      {poolTransfer && !readOnly && (
        <div className="type-pill">
          <button type="button" className={`expense ${poolDir !== 'out' ? 'active' : ''}`} onClick={() => poolSwitch('in')}>입금</button>
          <button type="button" className={`income ${poolDir === 'out' ? 'active' : ''}`} onClick={() => poolSwitch('out')}>출금</button>
        </div>
      )}
      {!fixedType && (
        <div className="type-pill">
          <button type="button" className={`income ${type === 'income' ? 'active' : ''}`} onClick={() => switchType('income')}>수입</button>
          <button type="button" className={`expense ${type === 'expense' ? 'active' : ''}`} onClick={() => switchType('expense')}>지출</button>
          {!groupId && (
            <button type="button" className={`transfer ${type === 'transfer' ? 'active' : ''}`} onClick={() => switchType('transfer')}>이체</button>
          )}
        </div>
      )}

      {showInstallmentModal && (
        <RecurrenceModal
          date={date} installmentOnly initialMonths={installmentResize || initial?.installment_total}
          onClose={() => setShowInstallmentModal(false)}
          onSelect={(p) => { setInstallmentResize(p.months === initial?.installment_total ? null : p.months); setShowInstallmentModal(false); }}
        />
      )}
      {showRecurrenceModal && (
        <RecurrenceModal date={date} allowInstallment={allowInstallment} onClose={() => setShowRecurrenceModal(false)} onSelect={(p) => { setPendingRecurrence(p); setShowRecurrenceModal(false); }} />
      )}
      {backfillPrompt && (
        <ConfirmModal
          message={`과거의 반복 내역 ${backfillPrompt.n}개를 일괄 생성할까요?`}
          onYes={() => { backfillPrompt.resolve(true); setBackfillPrompt(null); }}
          onNo={() => { backfillPrompt.resolve(false); setBackfillPrompt(null); }}
        />
      )}

      <div className="rcpt-card">
        <div style={{ paddingBottom: groupBadge ? 6 : 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
              <input
                ref={contentInputRef}
                type="text" placeholder="내용" value={contentValue} onChange={onContentChange}
                onFocus={() => { setContentFocused(true); setContentSuggestOpen(true); }}
                onBlur={() => { setContentFocused(false); onContentBlur(); }} autoComplete="off"
                style={{ width: '100%', border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 20, fontWeight: 800, color: 'var(--k-tx-191722)', outline: 'none', padding: `0 ${contentFocused && contentValue ? '26px' : '0'} 0 0` }}
              />
              {contentFocused && contentValue && <ClearButton onClear={clearContent} />}
              <SuggestList items={rankedContentSuggestions} query={contentValue} onPick={pickContentSuggestion} />
            </div>
            {editing && !templateMode && !readOnly && (
              <button
                type="button" onClick={toggleFavorite} disabled={favoriteBusy} aria-label={favorited ? '즐겨찾기 해제' : '즐겨찾기 등록'}
                style={{ flex: 'none', border: 'none', background: 'transparent', padding: 2, cursor: 'pointer', display: 'flex', alignItems: 'center' }}
              >
                <StarIcon filled={favorited} />
              </button>
            )}
            {readOnly ? null : !templateMode && initial?.installment_total ? (
              // 할부로 만든 기록: 반복 아이콘 대신 회차 표시
              // 누르면 할부 개월 수 수정
              <button
                type="button" onClick={() => setShowInstallmentModal(true)} aria-label="할부 개월 수 수정"
                style={{ flex: 'none', border: 'none', background: 'transparent', padding: 2, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)', whiteSpace: 'nowrap' }}
              >
                {installmentResize === 1 ? '일시불' : `(${initial.installment_no}/${installmentResize || initial.installment_total})`}
              </button>
            ) : !templateMode && (
            <button
              type="button" onClick={onRecurrenceIconClick} aria-label="반복 설정"
              style={{ flex: 'none', border: 'none', background: 'transparent', padding: 2, cursor: 'pointer', display: 'flex', alignItems: 'center' }}
            >
              {pendingRecurrence?.kind === 'installment' && allowInstallment && !recurringId ? (
                // 할부 선택 시: 아이콘 대신 "N 개월"(누르면 해제)
                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)', whiteSpace: 'nowrap' }}>{pendingRecurrence.months} 개월</span>
              ) : (
                <RepeatIcon color={!(recurringId || pendingRecurrence) ? 'var(--k-tx-c7c3cc)' : 'var(--k-tx-191722)'} />
              )}
            </button>
            )}
          </div>
        </div>
        {groupBadge && (
          <span style={{ display: 'inline-block', marginBottom: 10, padding: '3px 9px', borderRadius: 999, background: groupBadge.color || 'var(--k-bg-e4e2e6)', fontSize: 10.5, fontWeight: 700, color: 'var(--k-tx-6c6779)' }}>
            {groupBadge.name}
          </span>
        )}

        {payerMembers?.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>멤버</span>
            <select
              value={payerId} onChange={(e) => setPayerId(e.target.value)} aria-label="결제한 멤버"
              disabled={readOnly || payerMembers.length <= 1} style={{ ...rowInputStyle, appearance: 'none', textAlignLast: 'right' }}
            >
              {payerMembers.map((m) => <option key={m.id} value={m.id}>{m.nickname}</option>)}
            </select>
          </div>
        )}

        {transferMembers && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>멤버</span>
            <select
              value={transferMemberId} onChange={(e) => setTransferMemberId(e.target.value)}
              disabled={editing || transferMembers.length <= 1} style={{ ...rowInputStyle, appearance: 'none', textAlignLast: 'right' }}
            >
              {transferMembers.map((m) => <option key={m.id} value={m.id}>{m.nickname}</option>)}
            </select>
          </div>
        )}

        {periodField || (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>날짜</span>
            <div style={{ flex: 1, display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <div style={{ position: 'relative' }}>
                <span style={{ fontSize: 13.5, fontWeight: date ? 600 : 400, color: date ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)' }}>{date ? dotDateWithWeekday(date) : '날짜 선택'}</span>
                <input
                  type="date" value={date} onChange={(e) => onDateChange(e.target.value)} className="catmodal-date-input" aria-label="날짜 선택"
                />
              </div>
            </div>
          </div>
        )}

        {readOnly && !poolOther && (
          // 조회 전용: 기록에 저장된(총무/총대가 정한) 분류 그대로
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>분류</span>
            <span style={{ ...rowInputStyle }}>{initial?.category_emoji ? `${initial.category_emoji} ` : ''}{initial?.category_name || '—'}</span>
          </div>
        )}
        {!readOnly && !poolOther && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>분류</span>
            <select
              ref={categorySelectRef} value={categoryId}
              onChange={(e) => {
                if (e.target.value === '__edit__') { saveDraftAndGo(`/settings/categories/${type}`); return; }
                setCategoryId(e.target.value);
              }}
              style={{ ...rowInputStyle, appearance: 'none', textAlignLast: 'right', fontWeight: categoryId ? 600 : 400, color: categoryId ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)' }}
            >
              <option value="">분류 선택</option>
              {categoryId === SNAP && (
                <option value={SNAP}>{initial?.category_emoji ? `${initial.category_emoji} ` : ''}{initial?.category_name} (기존)</option>
              )}
              {categoryId === DELCAT && (
                <option value={DELCAT}>{initial?.category_emoji ? `${initial.category_emoji} ` : ''}{initial?.category_name} (삭제된 분류)</option>
              )}
              {catOptions.map((c) => (c.children?.length ? (
                <optgroup key={c.id} label={`${c.emoji ? `${c.emoji} ` : ''}${c.name}`}>
                  {/* 소분류가 생기기 전에 대분류로 저장된 기록은 그 값 그대로 보이게 */}
                  {String(categoryId) === String(c.id) && <option value={c.id}>{c.name}</option>}
                  {c.children.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </optgroup>
              ) : <option key={c.id} value={c.id}>{c.emoji ? `${c.emoji} ` : ''}{c.name}</option>))}
              <option value="__edit__">편집</option>
            </select>
          </div>
        )}

        {/* 결제 대금 분류: 카드(신용카드 그룹 세부 항목) */}
        {!isTransfer && isBillCat && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>카드</span>
            <select
              value={billCardId} onChange={(e) => pickBillCard(e.target.value)}
              style={{ ...rowInputStyle, appearance: 'none', textAlignLast: 'right', fontWeight: billCardId ? 600 : 400, color: billCardId ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)' }}
            >
              <option value="">카드 선택</option>
              {sources.filter((t) => t.group_type === 'credit' && t.children?.length).map((t) => (
                <optgroup key={t.id} label={t.name}>
                  {t.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </optgroup>
              ))}
            </select>
          </div>
        )}

        {!isTransfer && fixedSourceName && !readOnly && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>원천</span>
            <span style={{ flex: 1, textAlign: 'right', fontSize: 13.5, fontWeight: 600, color: 'var(--k-tx-191722)' }}>{fixedSourceName}</span>
          </div>
        )}
        {!isTransfer && !fixedSourceName && !readOnly && !payerIsOther && !poolOther && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={rowLabelStyle}>원천</span>
            <select
              ref={sourceSelectRef} value={sourceId}
              onChange={(e) => {
                if (e.target.value === '__edit__') { saveDraftAndGo('/settings/sources'); return; }
                setSourceId(e.target.value);
              }}
              style={{ ...rowInputStyle, appearance: 'none', textAlignLast: 'right', fontWeight: sourceId ? 600 : 400, color: sourceId ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)' }}
            >
              <option value="">원천 선택</option>
              {sourceId === SNAP && <option value={SNAP}>{initial?.source_name} (기존)</option>}
              {/* 수입은 신용카드·체크카드 원천 그룹 제외(이미 선택돼 있던 값은 유지) */}
              {/* 결제 대금 분류도 카드 그룹 제외(카드값이 빠져나갈 계좌) */}
              {(poolTransfer ? poolSourceTree : isBillCat ? transferSources(sources, ['credit', 'check'], sourceId) : type === 'income' ? depositableTree(sources, sourceId) : sources).map((top) => (
                top.children?.length ? (
                  <optgroup key={top.id} label={top.name}>
                    {String(sourceId) === String(top.id) && <option value={top.id}>{top.name}</option>}
                    {top.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </optgroup>
                ) : null /* 원천 그룹은 선택 불가(세부 항목만) */
              ))}
              <option value="__edit__">편집</option>
            </select>
            {/* 신용카드·체크카드 원천이면 같은 줄 오른쪽에 실적 포함/제외 알약 배지(누를 때마다 전환) */}
            {showPerformance && (
              <button
                type="button" onClick={() => setExcludePerformance((v) => !v)} aria-label="카드 실적 포함/제외 전환"
                style={{ flex: 'none', border: 'none', background: 'var(--k-bg-f4f2f0)', borderRadius: 999, padding: '2px 6px', margin: '0 0 0 -7px', fontFamily: 'inherit', fontSize: 9.5, fontWeight: 400, lineHeight: 1.3, color: 'var(--k-tx-a29ead)', cursor: 'pointer', whiteSpace: 'nowrap' }}
              >
                {excludePerformance ? '실적 제외' : '실적 포함'}
              </button>
            )}
          </div>
        )}

        {/* 원천 바로 아래: 온누리 가맹점(디지털 온누리 연결 카드) */}
        {showOnnuri && !readOnly && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
            <span style={{ ...rowLabelStyle, width: 'auto', flex: 1 }}>온누리 가맹점</span>
            <button
              type="button" role="switch" aria-checked={onnuriOn} aria-label="온누리 가맹점"
              className={`ios-toggle${onnuriOn ? ' on' : ''}`} onClick={() => setOnnuriOn((v) => !v)}
            ><span className="ios-toggle-knob" /></button>
          </div>
        )}

        <div style={{ marginTop: 6, display: 'grid', gridTemplateColumns: tableCols, gap: 8, padding: '8px 0', borderTop: '1px dashed var(--k-bd-cfccd4)', borderBottom: '1px dashed var(--k-bd-cfccd4)' }}>
          <span style={{ fontSize: 13.5, fontWeight: 400, color: 'var(--k-tx-8b8798)' }}>내용</span>
          {showMemberSplit && <span />}
          {!isTransfer && !isSettlement && !noQty && <span style={{ fontSize: 13.5, fontWeight: 400, color: 'var(--k-tx-8b8798)', textAlign: 'center' }}>{qtyLabel}</span>}
          <span style={{ fontSize: 13.5, fontWeight: 400, color: 'var(--k-tx-8b8798)', textAlign: 'right' }}>금액</span>
        </div>

        {isTransfer && (
          // 이체: 표 안에 윗줄 출금 수단(-), 아랫줄 입금 수단(+). 금액 단위는 각 원천의 금액 화폐(원천 관리)
          <div style={{ padding: '2px 0' }}>
            {[
              ['from', '출금 수단 선택', 'transfer-from-source-select', items[0]?.fromSourceId, transferSources(sources, ['credit'], items[0]?.fromSourceId), (v) => updateItem(0, { fromSourceId: v }), tfFrom, onTfFrom, fromCur, '-'],
              ['to', '입금 수단 선택', 'transfer-to-source-select', items[0]?.toSourceId, depositableTree(sources, items[0]?.toSourceId), (v) => updateItem(0, { toSourceId: v }), tfTo, onTfTo, toCur, '+'],
            ].map(([key, ph, sid, val, tree, onSrc, amt, onAmt, cur, sign]) => (
              <div key={key} style={{ ...tfGrid, padding: '7px 0' }}>
                <select id={sid} value={val || ''} onChange={(e) => onSrc(e.target.value)} disabled={readOnly}
                  style={{ minWidth: 0, border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13.5, color: val ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)', outline: 'none', appearance: 'none' }}>
                  <option value="">{ph}</option>
                  {tree.map((top) => (top.children?.length ? (
                    <optgroup key={top.id} label={top.name}>
                      {top.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </optgroup>
                  ) : null))}
                </select>
                <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-tx-191722)', textAlign: 'center' }}>{sign}</span>
                  {/* 금액: 전용 키패드(화폐는 원천의 금액 화폐로 고정) */}
                  {readOnly ? (
                    <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--k-tx-191722)', textAlign: 'right' }}>{amt === '' ? '' : Number(amt).toLocaleString('ko-KR', { maximumFractionDigits: 2 })}</span>
                  ) : (
                    <CalcAmountInput compact hideUnit allowEmpty fixedCurrency={cur} value={amt} onChange={(v) => { const nv = v === '' ? '' : String(Math.round(Number(v) * 100) / 100); if (nv !== String(amt)) onAmt(nv); }} />
                  )}
                  {tfUnit(cur)}
              </div>
            ))}
          </div>
        )}

        {!isTransfer && (<>

        {items.map((it, idx) => (
          <ItemRow
            key={idx} item={it} idx={idx} canRemove={!isTransfer && items.length > 1} qtyLabel={qtyLabel} noQty={noQty}
            fixedName={poolOther && type === 'income' ? '출금' : null}
            autoFocusAmount={focusAmountFirst && idx === 0}
            settlementMembers={showMemberSplit ? settlementMembers : null}
            isTransfer={isTransfer} sources={sources}
            isSettlement={isSettlement} recentExpenses={recentExpenses} usedTargetIds={usedSettlementTargetIds}
            allowNegative={type === 'expense' && !isSettlement}
            // 개인 기록(그룹 제외)의 새 금액은 주 화폐로 입력
            // 여행 중인 보조 화폐가 있으면 그 화폐가 기본(주 화폐·환산은 그대로)
            bookFx={bookFxFor(idx)}
            defaultCurrency={(!groupId && !onSubmit && !isSettlement) ? (travelCurrency || (primaryCode !== 'KRW' ? primaryCode : undefined)) : undefined}
            onTarget={(v) => onItemTargetChange(idx, v)}
            onName={(v) => onItemNameChange(idx, v)}
            itemNameSuggestions={itemNameSuggestions}
            onQty={(v) => updateItem(idx, { qty: v.replace(/[^0-9]/g, '') })}
            onAmount={(v) => updateItemPeriods(idx, { amount: v })}
            onCurrencyChange={(meta) => {
              // 화면 진입 시 초기화 호출 등 값이 그대로면 회차를 다시 계산하지 않음(직접 고친 회차 유지)
              const cur = items[idx]?.currencyMeta;
              const same = (cur?.input_currency || '') === (meta?.input_currency || '') && Number(cur?.input_amount ?? -1) === Number(meta?.input_amount ?? -1);
              (same ? updateItem : updateItemPeriods)(idx, { currencyMeta: meta });
            }}
            onRemove={() => removeItem(idx)}
            onToggleExpand={() => toggleItemExpand(idx)}
            onToggleMember={(mid) => toggleItemMember(idx, mid)}
            onFromSource={(v) => updateItem(idx, { fromSourceId: v })}
            onToSource={(v) => updateItem(idx, { toSourceId: v })}
          />
        ))}
        </>)}

        {!isTransfer && !readOnly && !(poolOther && type === 'income') && <button type="button" onClick={addItem} className="rcpt-add-row">+ 행 추가</button>}

        {isTransfer && !onSubmit && feeEnabled && (
          <SwipeRemove onRemove={() => { setFeeEnabled(false); setFeeName('수수료'); setFeeAmount(''); setFeeCur('KRW'); }}>
          <div style={{ ...tfGrid, padding: feeCur !== 'KRW' ? '5px 0 21px' : '5px 0' }}>
            <input
              type="text" placeholder="수수료" value={feeName} onChange={(e) => setFeeName(e.target.value)}
              style={{ border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13.5, color: 'var(--k-tx-191722)', outline: 'none', minWidth: 0 }}
            />
            <span />
            {/* 단위 칸이 있으면 수수료 화폐도 그 칸에만 표시(금액 칸 안의 화폐 표기는 숨김) */}
            <CalcAmountInput compact hideUnit={tfShowUnit} value={feeAmount} onChange={setFeeAmount} onCurrencySelect={setFeeCur} />
            {tfUnit(feeCur)}
          </div>
          </SwipeRemove>
        )}
        {isTransfer && !onSubmit && !feeEnabled && (
          <button type="button" onClick={() => setFeeEnabled(true)} className="rcpt-add-row">+ 수수료 추가</button>
        )}

        {/* 이체는 출금·입금 줄에 금액이 있어 합계 줄을 두지 않음(수수료가 있으면 그 위 경계선만) */}
        {isTransfer ? <div style={{ marginTop: 6, borderTop: '1px dashed var(--k-bd-cfccd4)' }} /> : (
        <div style={{ display: 'grid', gridTemplateColumns: tableCols, gap: 8, alignItems: 'center', padding: '8px 0 0', marginTop: 6, borderTop: '1px dashed var(--k-bd-cfccd4)' }}>
          <span style={{ fontSize: 13.5, fontWeight: 400, color: 'var(--k-tx-8b8798)' }}>합계</span>
          {/* 정산 분담: 항목 행 화살표와 같은 열 — 누르면 결제 건 전체 기준 멤버별 금액 */}
          {showMemberSplit && (
            <button
              type="button" aria-label="멤버별 금액 펼치기" onClick={() => setSplitOpen((v) => !v)} className="ro-allow"
              style={{ width: 20, height: 20, border: 'none', background: 'transparent', color: 'var(--k-tx-8b8798)', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', transform: splitOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
            </button>
          )}
          {!isTransfer && !isSettlement && !noQty && <span />}
          {isSettlement ? (
            <input
              type="text" inputMode="numeric" aria-label="합계 금액"
              value={totalOverride === '' ? '' : fmtNum(total)} placeholder={fmtNum(rowsTotal)}
              onChange={(e) => { const v = e.target.value.replace(/[^0-9]/g, ''); setTotalOverride(v === '' ? '' : String(Number(v))); }}
              onBlur={() => { if (totalOverride === '' || Number(totalOverride) === rowsTotal) setTotalOverride(null); }}
              style={{ width: '100%', minWidth: 0, border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 15.5, fontWeight: 800, color: poolGroupView ? '#FF4358' : '#2CDDB9', outline: 'none', textAlign: 'right', padding: 0 }}
            />
          ) : (
            <span style={{ fontSize: 15.5, fontWeight: 800, color: isTransfer ? 'var(--k-tx-4b4752)' : ((type === 'expense') !== poolGroupView ? '#FF4358' : '#2CDDB9'), textAlign: 'right' }}>{personalPrimary ? `${fmtP(total)} ${primaryCode}` : fmtNum(total)}</span>
          )}
        </div>
        )}
        {showMemberSplit && splitOpen && (() => {
          const t = Math.round(total);
          const rows = totalSplitRows(items, settlementMembers, t, splitPinned, splitHeld);
          return (
            <div style={{ padding: '4px 0 2px 14px' }}>
              {rows.map((m) => {
                const typing = splitFocus === m.id && splitDraft !== '';
                return (
                  <div key={m.id} style={{ display: 'grid', gridTemplateColumns: '1fr 84px', gap: 8, alignItems: 'center', padding: '2px 0' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, fontSize: 11.5, color: 'var(--k-tx-6c6779)' }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</span>
                      {m.isOwner && <span style={{ flex: 'none', fontSize: 8, fontWeight: 700, color: '#FF3B5C', background: 'linear-gradient(90deg,#FDE2E8,#FFE9D6)', borderRadius: 999, padding: '1px 6px' }}>총무</span>}
                      {m.coLeader && <span style={{ flex: 'none', fontSize: 8, fontWeight: 700, color: '#FF3B5C', background: 'linear-gradient(90deg,#FDE2E8,#FFE9D6)', borderRadius: 999, padding: '1px 6px' }}>공동 총무</span>}
                    </span>
                    <input
                      type="text" inputMode="numeric" readOnly={readOnly}
                      value={splitFocus === m.id ? (splitDraft === '' ? '' : Number(splitDraft).toLocaleString('ko-KR')) : Number(m.amount).toLocaleString('ko-KR')}
                      placeholder={splitFocus === m.id ? Number(m.amount).toLocaleString('ko-KR') : undefined}
                      onFocus={() => { splitSnapRef.current = { pinned: splitPinned, held: splitHeld }; setSplitFocus(m.id); setSplitDraft(''); }}
                      onChange={(e) => {
                        const v = e.target.value.replace(/[^0-9]/g, '');
                        setSplitDraft(v);
                        // 입력할 때마다 이 멤버를 그 금액으로 고정하고 나머지 자동 재계산 / 다 지우면 포커스 전 상태로
                        if (v !== '') { setSplitPinned((p) => ({ ...p, [m.id]: Math.max(0, Number(v) || 0) })); setSplitHeld(null); }
                        else if (splitSnapRef.current) { setSplitPinned(splitSnapRef.current.pinned); setSplitHeld(splitSnapRef.current.held); }
                      }}
                      onBlur={() => {
                        // 아무것도 입력하지 않고 나가면 금액은 그대로 두고 고정만 해제(지금 금액 전체를 보류 스냅샷으로)
                        if (splitDraft === '') {
                          const amounts = {}; rows.forEach((r) => { amounts[r.id] = r.amount; });
                          setSplitPinned((p) => { const n = { ...p }; delete n[m.id]; return n; });
                          setSplitHeld({ total: t, amounts });
                        }
                        setSplitFocus(null); setSplitDraft('');
                      }}
                      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                      // 직접 입력한(고정) 금액은 먹색, 자동 계산 금액은 회색
                      style={{ width: '100%', border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 11.5, fontWeight: (m.pinned || typing) ? 700 : 400, color: (m.pinned || typing) ? 'var(--k-tx-191722)' : 'var(--k-tx-8b8798)', textAlign: 'right', outline: 'none', minWidth: 0, padding: 0 }}
                    />
                  </div>
                );
              })}
            </div>
          );
        })()}
        {/* 할부 기록: 합계 밑에 "{누적 결제 금액}/{총 금액} 원 결제"(이 회차는 지금 입력 중인 합계로 계산) */}
        {initial?.installment_total && installmentParts?.length ? (() => {
          const others = installmentParts.filter((p) => p.id !== initial.id);
          const paid = others.filter((p) => p.installment_no < initial.installment_no).reduce((s, p) => s + Number(p.amount), 0) + Math.round(total);
          const whole = others.reduce((s, p) => s + Number(p.amount), 0) + Math.round(total);
          return (
            <div style={{ marginTop: 4, textAlign: 'right', fontSize: 11.5, fontWeight: 400, color: 'var(--k-tx-a29ead)' }}>
              {fmtNum(paid)}/{fmtNum(whole)} 원 결제
            </div>
          );
        })() : null}

        <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="rcpt-dots" />
          <span style={{ flex: 'none', fontSize: 13.5, fontWeight: 400, color: 'var(--k-tx-a29ead)', letterSpacing: '.3px' }}>메모</span>
          <span className="rcpt-dots" style={{ textAlign: 'right' }} />
        </div>
        <textarea
          ref={memoRef} value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="추가 설명을 적어주세요" rows={2}
          style={{ marginTop: 8, width: '100%', border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13.5, lineHeight: 1.5, color: 'var(--k-tx-191722)', outline: 'none', resize: 'none', padding: 0, overflow: 'hidden' }}
        />
      </div>

      {error && <p className="error" style={{ marginTop: 14 }}>{error}</p>}
      {toast && <div key={toastKey} className="settle-toast">{toast}</div>}
      {installmentDeleteEl}
      </fieldset>
      {!readOnly && <button className="btn-ink-pill" style={{ marginTop: 26 }} disabled={busy}>{busy ? '저장 중…' : editing ? '수정' : '저장'}</button>}
      {!readOnly && editing && onDelete && (
        <button
          type="button" onClick={handleDelete} disabled={deleteBusy}
          style={{
            display: 'block', width: '100%', marginTop: 12, border: 'none', background: 'transparent',
            padding: '4px 0', fontFamily: 'inherit', fontSize: 14, fontWeight: 700, color: '#FF6F91', cursor: 'pointer',
          }}
        >
          {deleteBusy ? '삭제 중…' : '삭제'}
        </button>
      )}
    </form>
  );
});

export default TransactionForm;

