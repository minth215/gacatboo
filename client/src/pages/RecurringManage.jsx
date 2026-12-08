import { useEffect, useState, useCallback, useRef } from 'react';
import RecurringFilterSheet, { RECURRING_FILTER_DEFAULT } from '../components/RecurringFilterSheet.jsx';
import { useNavigate } from 'react-router-dom';
import { db, flatCategories } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { fmtNum, fmtForeign, dotDate } from '../lib/format.js';
import { describeRule, periodDetailLabel, BUSINESS_DAY_LABELS, RECURRENCE_PRESETS, WEEKDAY_LABELS, resolveRecurrence } from '../lib/recurrence.js';
import PageHeader from '../components/PageHeader.jsx';
import RecurrenceModal from '../components/RecurrenceModal.jsx';
import BareSelect from '../components/BareSelect.jsx';
import { DayCardRow } from '../components/TransactionList.jsx';

// 입금 반복은 총대(수입)/멤버(지출) 두 관점이 공존 — 지금 보는 사람이 총대인지에 따라 표시 전환
function viewOf(r, userId) {
  const isOwnerView = r.target === 'subscription_deposit' && r.group?.owner_id === userId;
  const dispType = r.target === 'subscription_deposit' ? (isOwnerView ? 'income' : 'expense') : r.type;
  const dispName = isOwnerView ? r.leader_category_name : r.category_name;
  const dispEmoji = isOwnerView ? r.leader_category_emoji : r.category_emoji;
  const dispSource = r.target === 'subscription_deposit' ? (isOwnerView ? r.deposit_source_name : r.source_name) : r.source_name;
  return { dispType, dispName, dispEmoji, dispSource };
}


// 반복 관리 카드(그룹 멤버 상세의 정기 입금/결제 카드도 같은 모양)
// 이모지 배경: 지금 보는 사람의 분류 관리에서 지정한 색(보이는 분류 이름·수입/지출로 찾음).
// 그룹 반복(입금·결제)은 규칙에 색 스냅샷이 없거나 상대방 색이라 항상 내 분류에서 찾는다.
export function ruleTileColor(r, userId, cats) {
  const { dispType, dispName } = viewOf(r, userId);
  const mine = dispType !== 'transfer' ? (cats || []).find((c) => c.type === dispType && c.name === dispName)?.color : null;
  return mine || (!r.group_id && r.category_color) || (r.group_id ? 'rgba(255,255,255,.7)' : (dispType === 'income' ? '#E5FBF6' : dispType === 'transfer' ? '#EFEDF5' : '#FFE9EF'));
}

export function RuleCard({ r, userId, subLine, isOpen, onOpenChange, onTap, onDelete, badge = null, cats = [] }) {
  const { dispType, dispName, dispEmoji } = viewOf(r, userId);
  return (
      <DayCardRow
        index={0} count={1} clickable
        isOpen={isOpen} onOpenChange={onOpenChange}
        onTap={onTap} onDelete={onDelete}
        background={r.group_id ? 'linear-gradient(135deg, var(--k-bg-fff1f3) 0%, var(--k-bg-fff6ea) 100%)' : 'var(--k-bg-fff)'}
      >
        <span className="tx-tile" style={{ background: ruleTileColor(r, userId, cats) }}>
          {dispEmoji || (dispType === 'income' ? '💰' : dispType === 'transfer' ? '🔁' : '💸')}
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="tx-row-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="ttext">{r.content || dispName || (dispType === 'income' ? '수입' : dispType === 'transfer' ? '이체' : '지출')}</span>
            {badge}
          </div>
          <div className="tx-row-sub">{subLine}</div>
        </div>
        {/* 보조 화폐로 입력한 반복이면 가계부 카드처럼 보조 화폐 금액 + 아래 작은 원화 금액 */}
        <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flex: 'none' }}>
          <span style={{ fontSize: 14.5, fontWeight: 700, whiteSpace: 'nowrap', letterSpacing: '-.3px', color: dispType === 'income' ? '#2CDDB9' : dispType === 'transfer' ? 'var(--k-tx-4b4752)' : '#FF4358' }}>
            {dispType === 'transfer' ? '' : (dispType === 'income' ? '+' : '-')}{r.input_currency ? fmtForeign(r.input_amount, r.input_currency) : fmtNum(r.amount)}
          </span>
          {/* 보조 화폐 반복: 주 화폐 금액은 회차마다 결제 당일 환율로 계산 */}
          {r.input_currency && <span style={{ fontSize: 10.5, color: 'var(--k-tx-a29ead)', marginTop: 1 }}>당일 환율 적용</span>}
        </span>
      </DayCardRow>
  );
}
// 카드 아래 줄: 분류 · 원천 · 반복 주기(보는 사람 기준)
export function ruleSubLine(r, userId) {
  const { dispName, dispSource } = viewOf(r, userId);
  return [dispName, dispSource, periodDetailLabel(r)].filter(Boolean).join(' · ');
}

export default function RecurringManage() {
  const nav = useNavigate();
  const { user } = useAuth();
  const [rules, setRules] = useState([]);
  const [picking, setPicking] = useState(false);
  const [detail, setDetail] = useState(null);
  const [saving, setSaving] = useState(false);
  const [openId, setOpenId] = useState(null); // 스와이프로 열린 카드(한 번에 하나)
  // 상단바 검색: 내용·분류·원천·반복 주기 글자로 카드 걸러 보기
  const [searchOpen, setSearchOpen] = useState(false);
  const [q, setQ] = useState('');
  const searchRef = useRef(null);
  // 필터(검색 버튼 오른쪽): 유형·개인/그룹·종료된 반복 표시
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState(RECURRING_FILTER_DEFAULT);
  // 종료된 반복: 종료일이 지난 것(종료일 당일까지는 진행 중)
  const todayStr = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const isEnded = (r) => !!r.end_date && r.end_date < todayStr;
  const filterActive = filter.type !== 'all' || filter.scopes.length > 0 || filter.showEnded !== RECURRING_FILTER_DEFAULT.showEnded;
  const subLineOf = (r) => {
    const { dispName, dispSource } = viewOf(r, user.id);
    return [dispName, dispSource, periodDetailLabel(r)].filter(Boolean).join(' · ');
  };
  const term = q.trim().toLowerCase();
  // 반복 주기별로 묶어서 정렬: 매일 → 평일 → 주말 → 매주 → 격주 → 매월 → 2·3·6개월마다 → 매년 → 사용자화
  // (규칙이 없는 주기는 묶음 자체를 생략). 같은 주기 안에서는 요일(일~토) 순, 그다음 일자 순(매년은 월·일).
  const sortKey = (r) => {
    const wd = (r.weekdays || []).length ? Math.min(...r.weekdays) : 7;
    const [, m, d] = (r.start_date || '0000-00-00').split('-').map(Number);
    return [wd, r.freq_unit === 'year' ? m * 100 + d : d];
  };
  // 구독 그룹 총대 입장: 멤버만 다르고 나머지(내용·분류·원천·주기·날짜·금액)가 같은 입금 반복은 한 장으로 묶음
  const mergeKey = (r) => ((r.target === 'subscription_deposit' && r.group?.owner_id === user.id && r.group?.category !== '정산')
    ? [r.group_id, r.content, r.leader_category_name, r.deposit_source_name, r.freq_unit, r.freq_interval, (r.weekdays || []).join(','),
      periodDetailLabel(r), r.business_day_rule || 'none', r.amount, r.input_currency || '', r.input_amount ?? '',
      // 종료일이 채워진 멤버는 진행 중 묶음에서 빠지고, 종료된 멤버끼리 따로 묶음
      isEnded(r) ? 'ended' : 'active'].join('|')
    : null);
  const mergedRules = (() => {
    const out = []; const byKey = {};
    for (const r of rules) {
      const k = mergeKey(r);
      if (k == null) { out.push(r); continue; }
      if (byKey[k]) { byKey[k]._members.push(r); continue; }
      byKey[k] = { ...r, _members: [r] };
      out.push(byKey[k]);
    }
    // 멤버는 가나다순, 카드·상세 모달은 첫 번째 멤버의 반복으로
    return out.map((g) => {
      if (!g._members) return g;
      const ms = [...g._members].sort((a, b) => (a.member?.nickname || '').localeCompare(b.member?.nickname || '', 'ko'));
      return { ...ms[0], _members: ms };
    });
  })();
  const filteredRules = mergedRules.filter((r) => {
    if (filter.type !== 'all' && viewOf(r, user.id).dispType !== filter.type) return false;
    if (filter.scopes.length && !filter.scopes.includes(r.group_id ? 'group' : 'personal')) return false;
    if (!filter.showEnded && isEnded(r)) return false;
    return true;
  });
  const shownRulesRaw = term
    ? filteredRules.filter((r) => [r.content, subLineOf(r), r.group_name, ...(r._members || []).map((m) => m.member?.nickname)].filter(Boolean).join(' ').toLowerCase().includes(term))
    : filteredRules;
  const ruleSections = PRESET_ORDER
    .map((key) => ({
      key,
      label: RECURRENCE_PRESETS.find((p) => p.key === key)?.label || key,
      items: shownRulesRaw.filter((r) => presetOf(r) === key).sort((a, b) => {
        const ka = sortKey(a), kb = sortKey(b);
        // 종료된(종료일이 지난) 반복은 그 묶음의 맨 뒤
        return (isEnded(a) ? 1 : 0) - (isEnded(b) ? 1 : 0) || ka[0] - kb[0] || ka[1] - kb[1] || (a.content || '').localeCompare(b.content || '', 'ko');
      }),
    }))
    .filter((sec) => sec.items.length);
  const shownRules = shownRulesRaw;

  const load = useCallback(() => db.listRecurringRules().then(setRules).catch((e) => alert(e.message)), []);
  const [cats, setCats] = useState([]); // 내 수입/지출 분류(이모지 배경색)
  useEffect(() => { db.listCategories().then((t) => setCats(flatCategories(t))).catch(() => {}); }, []); // 소분류는 대분류 색
  useEffect(() => { load(); }, [load]);

  const del = async (r) => {
    const many = (r._members?.length || 0) > 1;
    const name = r.content || r.category_name || describeRule(r);
    if (!confirm(many
      ? `'${name}' 반복(멤버 ${r._members.length}명)을 모두 해제할까요? (이미 기록된 내역은 그대로 남습니다)`
      : `'${name}' 반복을 해제할까요? (이미 기록된 내역은 그대로 남습니다)`)) return;
    try {
      for (const x of (r._members || [r])) await db.deleteRecurringRule(x.id);
      load();
      return true;
    } catch (e) { alert(e.message); }
  };

  const onSelectPeriod = (pending) => {
    setPicking(false);
    nav('/new', { state: { pendingRecurrence: pending } });
  };

  const openDetail = (r) => { setEdits({}); setDetail(r); };
  const closeDetail = () => { setEdits({}); setDetail(null); };

  // 상세 모달에서 고친 값은 "수정"을 눌러야 저장(그 전까지는 화면에만 반영)
  const [edits, setEdits] = useState({});
  const saveEndDate = (value) => setEdits((e) => ({ ...e, end_date: value || null }));
  const saveRule = (patch) => setEdits((e) => ({ ...e, ...patch }));
  const saveBusinessDay = (value) => setEdits((e) => ({ ...e, business_day_rule: value }));
  const commitEdits = async () => {
    if (!detail) return;
    const patch = { ...edits };
    if (!Object.keys(patch).length) { closeDetail(); return; }
    setSaving(true);
    try {
      await db.updateRecurringRule(detail.id, patch);
      setRules((prev) => prev.map((x) => (x.id === detail.id ? { ...x, ...patch } : x)));
      closeDetail();
    } catch (e) { alert(e.message); } finally { setSaving(false); }
  };
  // 상세 모달 "삭제": 스와이프 휴지통과 같은 확인 후 삭제, 삭제되면 모달 닫기
  const deleteFromDetail = async () => {
    if (!detail) return;
    if (await del(detail)) closeDetail();
  };

  return (
    <div style={{ padding: '44px 0 104px' }}>
      {/* 검색: 오른쪽 검색 버튼이 왼쪽 "<" 버튼을 덮을 때까지 늘어나 검색창이 됨(닫기는 X) */}
      <PageHeader
        flat
        title={<span style={{ opacity: searchOpen ? 0 : 1, transition: 'opacity 0.26s ease' }}>반복 관리</span>}
        right={(
          <>
          {/* 필터: 검색 버튼 오른쪽(검색창이 열리면 덮임) */}
          <button type="button" aria-label="필터" className={`pg-filter${filterActive ? ' on' : ''}`} onClick={() => setFilterOpen(true)}>
            <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="3 4 21 4 14 13 14 20 10 22 10 13 3 4" /></svg>
          </button>
          <div className={`pg-search with-filter${searchOpen ? ' open' : ''}`}>
            <button
              type="button" className="pg-search-icon" aria-label="검색"
              onClick={() => { if (searchOpen) searchRef.current?.focus(); else { setSearchOpen(true); setTimeout(() => searchRef.current?.focus(), 260); } }}
            >
              <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><line x1="16.2" y1="16.2" x2="21" y2="21" /></svg>
            </button>
            <input
              ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="검색어 입력" type="text" enterKeyHint="search"
              tabIndex={searchOpen ? 0 : -1}
              onKeyDown={(e) => { if (e.key === 'Escape') { setSearchOpen(false); setQ(''); } }}
            />
            {searchOpen && (
              <button type="button" className="pg-search-close" aria-label="검색 닫기" onClick={() => { setSearchOpen(false); setQ(''); }}>
                <svg width="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6 L18 18 M18 6 L6 18" /></svg>
              </button>
            )}
          </div>
          </>
        )}
      />
      {filterOpen && <RecurringFilterSheet filter={filter} setFilter={setFilter} onClose={() => setFilterOpen(false)} />}

      {term && shownRules.length === 0 ? (
        <div className="empty empty-center">검색 결과가 없습니다.</div>
      ) : rules.length > 0 && shownRules.length === 0 ? (
        <div className="empty empty-center">조건에 맞는 반복 항목이 없습니다.</div>
      ) : rules.length === 0 ? (
        <div className="empty empty-center">등록된 반복 항목이 없습니다.</div>
      ) : (
        ruleSections.map(({ key, label, items }, si) => (
          <div key={key} style={{ marginTop: si === 0 ? 14 : 22 }}>
            <div style={{ padding: '0 8px 0 18px', marginBottom: 8, fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>{label}</div>
            {items.map((r, i) => {
          const n = r._members?.length || 0;
          const card = (
            // 종료일이 지난 반복: 종료된 그룹 카드처럼 흐리게
            <div className="tx-daygroup" style={{ marginTop: n > 1 ? 0 : (i === 0 ? 0 : 10), position: 'relative', zIndex: 1, opacity: isEnded(r) ? 0.55 : 1 }}>
              <RuleCard
                cats={cats}
                r={r} userId={user.id} subLine={subLineOf(r)}
                isOpen={openId === r.id} onOpenChange={(open) => setOpenId(open ? r.id : null)}
                onTap={() => openDetail(r)} onDelete={() => del(r)}
                badge={n > 1 ? <span className="tag-periods" style={{ flex: 'none' }}>{n}명</span> : null}
              />
            </div>
          );
          if (n <= 1) return <div key={r.id}>{card}</div>;
          // 여러 멤버가 묶인 카드: 뒤에 카드 두 장이 겹쳐 있는 것처럼
          return (
            <div key={r.id} style={{ position: 'relative', marginTop: i === 0 ? 0 : 10, paddingBottom: 10 }}>
              <div aria-hidden style={{ position: 'absolute', left: 16, right: 16, bottom: 0, height: 30, borderRadius: 16, background: 'var(--k-bg-fff6ea)', boxShadow: '0 2px 8px rgb(var(--k-sh) / calc(.05 * var(--k-sha)))', opacity: 0.7 }} />
              <div aria-hidden style={{ position: 'absolute', left: 8, right: 8, bottom: 5, height: 30, borderRadius: 16, background: 'var(--k-bg-fff1f3)', boxShadow: '0 2px 8px rgb(var(--k-sh) / calc(.06 * var(--k-sha)))' }} />
              {card}
            </div>
          );
            })}
          </div>
        ))
      )}

{/* 검색창이 열려 있을 때는 + 버튼을 숨김 */}
      {!searchOpen && (
              <button className="fab" onClick={() => setPicking(true)} aria-label="반복 추가">
          <svg width="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
        </button>
      )}

      {picking && <RecurrenceModal onClose={() => setPicking(false)} onSelect={onSelectPeriod} />}

      {detail && (() => {
        const view = { ...detail, ...edits }; // 저장 전 고친 값까지 반영해 보여 줌
        const { dispType, dispName, dispEmoji, dispSource } = viewOf(detail, user.id);
        // 실적 제외 반복이면 원천 옆에 "(실적 제외)"(가계부 카드와 동일, 지출로 보이는 경우만)
        const srcLabel = dispSource && detail.exclude_performance && dispType === 'expense' ? `${dispSource} (실적 제외)` : dispSource;
        const sub = [dispName, srcLabel].filter(Boolean).join(' · ') || '—';
        return (
          <div className="catmodal-overlay" onClick={closeDetail}>
            <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--k-tx-191722)' }}>반복 상세</div>
                <button aria-label="닫기" onClick={closeDetail} className="catmodal-icon-btn">
                  <svg width="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
                </button>
              </div>

              {/* 카드를 누르면 반복으로 등록될 내용을 기록 폼에서 수정(이미 등록된 내역은 그대로) */}
              <div
                role="button" onClick={() => nav(`/settings/recurring/${detail.id}/edit`)}
                style={{ display: 'flex', alignItems: 'center', gap: 10, background: detail.group_id ? 'linear-gradient(135deg, var(--k-bg-fff1f3) 0%, var(--k-bg-fff6ea) 100%)' : 'var(--k-bg-faf9f8)', borderRadius: 14, padding: '12px 14px', cursor: 'pointer' }}
              >
                <span className="tx-tile" style={{ background: ruleTileColor(detail, user.id, cats) }}>
                  {dispEmoji || (dispType === 'income' ? '💰' : dispType === 'transfer' ? '🔁' : '💸')}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="tx-row-title"><span className="ttext">{detail.content || dispName || (dispType === 'income' ? '수입' : dispType === 'transfer' ? '이체' : '지출')}</span></div>
                  <div className="tx-row-sub">{sub}</div>
                </div>
                <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flex: 'none' }}>
                  <span style={{ fontSize: 14.5, fontWeight: 700, whiteSpace: 'nowrap', letterSpacing: '-.3px', color: dispType === 'income' ? 'var(--income)' : dispType === 'transfer' ? 'var(--k-tx-8b8798)' : 'var(--expense)' }}>
                    {dispType === 'income' ? '+' : dispType === 'transfer' ? '' : '-'}{detail.input_currency ? fmtForeign(detail.input_amount, detail.input_currency) : fmtNum(detail.amount)}
                  </span>
                  {detail.input_currency && <span style={{ fontSize: 10.5, color: 'var(--k-tx-a29ead)', marginTop: 1 }}>당일 환율 적용</span>}
                </span>
              </div>

              <div style={{ height: 1, background: '#f0eee9' }} />

              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {/* 묶인 입금 반복: 멤버를 골라 그 멤버의 반복을 보고 수정 */}
                {detail.target === 'subscription_deposit' && detail.member && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)', flex: 'none' }}>멤버</span>
                    {(detail._members?.length || 0) > 1 ? (
                      <BareSelect
                        value={String(detail.id)} disabled={saving}
                        options={detail._members.map((m) => [String(m.id), m.member?.nickname || '멤버'])}
                        onChange={(k) => {
                          const next = rules.find((x) => String(x.id) === k);
                          if (next) { setEdits({}); setDetail({ ...next, _members: detail._members }); }
                        }}
                      />
                    ) : (
                      <span style={{ fontSize: 13.25, color: 'var(--k-tx-191722)' }}>{detail.member?.nickname || '멤버'}</span>
                    )}
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)', flex: 'none' }}>반복 기간</span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <BareDate value={view.start_date} disabled={saving} onChange={(v) => v && saveRule({ start_date: v, anchor_day: Number(v.slice(8, 10)) })} />
                    <span style={{ fontSize: 13.25, color: 'var(--k-tx-a29ead)' }}>~</span>
                    <BareDate value={view.end_date || ''} placeholder="종료일 없음" min={view.start_date} disabled={saving} onChange={(v) => v && saveEndDate(v)} />
                    {view.end_date && (
                      <button type="button" aria-label="종료일 지우기" onClick={(e) => { e.preventDefault(); e.stopPropagation(); saveEndDate(''); }} disabled={saving}
                        style={{ position: 'relative', zIndex: 2, width: 16, height: 16, borderRadius: '50%', border: 'none', background: 'var(--k-bg-e4e2e7)', color: '#fff', padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flex: 'none' }}>
                        <svg width="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round"><line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" /></svg>
                      </button>
                    )}
                  </span>
                </div>

                <PeriodEditor rule={view} disabled={saving} onSave={saveRule} />

                {(view.freq_unit === 'month' || view.freq_unit === 'year') && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>영업일 처리</span>
                    <BareSelect value={view.business_day_rule || 'none'} options={Object.entries(BUSINESS_DAY_LABELS)} disabled={saving} onChange={saveBusinessDay} />
                  </div>
                )}
              </div>

              {/* 고친 값은 "수정"을 눌러야 저장 / 삭제는 스와이프 휴지통과 같음 */}
              <button type="button" className="btn-ink-pill" style={{ marginTop: 4, height: 44, fontSize: 14 }} disabled={saving} onClick={commitEdits}>{saving ? '저장 중…' : '수정'}</button>
              <button type="button" onClick={deleteFromDetail} disabled={saving}
                style={{ alignSelf: 'center', marginTop: -10, marginBottom: -6, border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 13, fontWeight: 600, color: '#FF4358', cursor: 'pointer', padding: '2px 10px' }}>삭제</button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

// 테두리 없는 날짜 편집: 보이는 글자(YYYY.MM.DD)는 직접 그리고, 투명한 date input 을 위에 덮어 탭만 받는다.
function BareDate({ value, onChange, placeholder = '', min, disabled }) {
  return (
    // 투명 날짜 입력칸이 글자 영역 밖(옆의 X 버튼 위)으로 넘치지 않게 잘라 둠(모바일 date 입력은 최소 너비가 있음)
    <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', overflow: 'hidden' }}>
      <span style={{ fontSize: 13.25, color: value ? 'var(--k-tx-191722)' : 'var(--k-tx-b7b3bd)', pointerEvents: 'none', whiteSpace: 'nowrap' }}>{value ? dotDate(value) : placeholder}</span>
      <input
        type="date" value={value || ''} min={min || undefined} disabled={disabled} onChange={(e) => onChange(e.target.value)}
        style={{ position: 'absolute', inset: 0, width: '100%', minWidth: 0, maxWidth: '100%', height: '100%', opacity: 0, border: 'none', padding: 0, margin: 0, cursor: 'pointer' }}
      />
    </span>
  );
}

// 테두리 없는 숫자 입력(포커스를 벗어나거나 엔터 시 저장)
function BareNumber({ value, min = 1, max, onCommit, disabled, width = 26 }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => { setDraft(String(value)); }, [value]);
  const commit = () => {
    let n = Math.round(Number(draft));
    if (!Number.isFinite(n) || n < min) n = min;
    if (max != null && n > max) n = max;
    setDraft(String(n));
    if (n !== Number(value)) onCommit(n);
  };
  return (
    <input
      type="text" inputMode="numeric" value={draft} disabled={disabled}
      onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
      onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
      style={{ width, border: 'none', outline: 'none', background: 'transparent', padding: 0, margin: 0, fontFamily: 'inherit', fontSize: 13.25, color: 'var(--k-tx-191722)', textAlign: 'right' }}
    />
  );
}

const PRESET_OPTIONS = RECURRENCE_PRESETS.map((p) => [p.key, p.label]);
const PRESET_ORDER = RECURRENCE_PRESETS.map((p) => p.key); // 매일·평일·주말·매주·격주·매월·2/3/6개월마다·매년·사용자화
const UNIT_OPTIONS = [['day', '일마다'], ['week', '주마다'], ['month', '개월마다'], ['year', '년마다']];

// 저장된 규칙이 어떤 프리셋에 해당하는지(맞는 게 없으면 사용자화)
function presetOf(r) {
  const wd = [...(r.weekdays || [])].sort().join(',');
  if (r.freq_unit === 'day' && r.freq_interval === 1) return 'daily';
  if (r.freq_unit === 'week' && r.freq_interval === 1 && wd === '1,2,3,4,5') return 'weekday';
  if (r.freq_unit === 'week' && r.freq_interval === 1 && wd === '0,6') return 'weekend';
  if (r.freq_unit === 'week' && (r.weekdays || []).length >= 1) {
    if (r.freq_interval === 1) return 'weekly';
    if (r.freq_interval === 2) return 'biweekly';
  }
  if (r.freq_unit === 'month') {
    const m = { 1: 'monthly', 2: 'every2m', 3: 'every3m', 6: 'every6m' }[r.freq_interval];
    if (m) return m;
  }
  if (r.freq_unit === 'year' && r.freq_interval === 1) return 'yearly';
  return 'custom';
}

// 'YYYY-MM-DD' 의 일/월만 바꾼 날짜(그 달 말일을 넘지 않게 보정)
function withMonthDay(dateStr, month, day) {
  const [y, m] = dateStr.split('-').map(Number);
  const mm = month ?? m;
  const last = new Date(y, mm, 0).getDate();
  const dd = Math.min(Math.max(1, day), last);
  return `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

// 반복 주기 편집: 프리셋 셀렉트 + 그에 맞는 단위 표기(일/월·일/요일), 날짜 숫자는 테두리 없이 바로 수정.
// 일·월을 바꾸면 반복 기준이 되는 시작일의 일·월이 바뀐다(서버 자동 기록도 시작일 기준으로 계산).
export function PeriodEditor({ rule, disabled, onSave, labelStyle, rowStyle }) {
  const preset = presetOf(rule);
  const [y, mo, d0] = rule.start_date.split('-').map(Number);
  // 월/연 반복의 기준 일자(30·31일처럼 시작 달에 없어 말일로 저장된 경우에도 원래 일자)
  const d = Number(rule.anchor_day) || d0;
  const dow = new Date(y, mo - 1, d).getDay();
  const labelFor = (r) => describeRule({ ...r, label: '' });

  const changePreset = (key) => {
    if (key === 'custom') {
      onSave({ label: labelFor(rule) });
      return;
    }
    const next = resolveRecurrence({ preset: key, business_day_rule: rule.business_day_rule || 'none' }, rule.start_date);
    onSave({ freq_unit: next.freq_unit, freq_interval: next.freq_interval, weekdays: next.weekdays, label: next.label });
  };
  const customPatch = (patch) => {
    const r = { ...rule, ...patch };
    if (r.freq_unit === 'week' && !(r.weekdays || []).length) r.weekdays = [dow];
    if (r.freq_unit !== 'week') r.weekdays = [];
    onSave({ freq_unit: r.freq_unit, freq_interval: r.freq_interval, weekdays: r.weekdays, label: labelFor(r) });
  };
  // 사용자화 화면은 저장된 규칙이 프리셋과 같아도 계속 펼쳐 두기 위해 따로 기억
  const [customOpen, setCustomOpen] = useState(preset === 'custom');
  const shown = customOpen ? 'custom' : preset;
  const unit = rule.freq_unit;
  const txt = { fontSize: 13.25, color: 'var(--k-tx-191722)' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, ...rowStyle }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)', flex: 'none', whiteSpace: 'nowrap', ...labelStyle }}>반복 주기</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <BareSelect value={shown} options={PRESET_OPTIONS} disabled={disabled} onChange={(k) => { setCustomOpen(k === 'custom'); changePreset(k); }} />
          {shown === 'custom' && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              <BareNumber value={rule.freq_interval} disabled={disabled} onCommit={(n) => customPatch({ freq_interval: n })} />
              <BareSelect value={unit} options={UNIT_OPTIONS} disabled={disabled} onChange={(u) => customPatch({ freq_unit: u })} />
            </span>
          )}
          {(unit === 'month' && shown !== 'daily') && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              <BareNumber value={d} max={31} disabled={disabled} onCommit={(n) => onSave({ start_date: withMonthDay(rule.start_date, null, n), anchor_day: n })} />
              <span style={txt}>일</span>
            </span>
          )}
          {unit === 'year' && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              <BareNumber value={mo} max={12} disabled={disabled} onCommit={(n) => onSave({ start_date: withMonthDay(rule.start_date, n, d), anchor_day: d })} />
              <span style={txt}>월</span>
              <BareNumber value={d} max={31} disabled={disabled} onCommit={(n) => onSave({ start_date: withMonthDay(rule.start_date, null, n), anchor_day: n })} />
              <span style={txt}>일</span>
            </span>
          )}
        </span>
      </div>
      {/* 매주·격주·사용자화(주 단위): 요일 여러 개 선택 */}
      {(shown === 'weekly' || shown === 'biweekly' || (shown === 'custom' && unit === 'week')) && (
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
          {WEEKDAY_LABELS.map((w, i) => {
            const on = (rule.weekdays || []).includes(i);
            return (
              <button
                key={i} type="button" disabled={disabled}
                onClick={() => {
                  const next = on ? (rule.weekdays || []).filter((x) => x !== i) : [...(rule.weekdays || []), i].sort();
                  if (!next.length) return;
                  if (shown === 'custom') customPatch({ weekdays: next });
                  else {
                    const base = shown === 'weekly' ? '매주' : '격주';
                    onSave({ weekdays: next, label: next.length === 1 ? base : `${base} (${next.map((x) => WEEKDAY_LABELS[x]).join(',')})` });
                  }
                }}
                style={{ width: 30, height: 30, borderRadius: '50%', border: 'none', flex: 'none', background: on ? 'var(--k-bg-191722)' : 'var(--k-bg-f4f2f0)', color: on ? 'var(--k-onink-fff)' : 'var(--k-tx-191722)', fontSize: 11.5, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}
              >{w}</button>
            );
          })}
        </div>
      )}
    </div>
  );
}
