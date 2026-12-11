import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { flatCategories, db, isSettlementIncome, netSettlementEff, countedRows } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { loadPrefs } from '../lib/prefs.js';
import { fmtP } from '../lib/primaryCurrency.js';
import { currentMonth, shiftMonth, fmtNum, today, shiftDate, weekStartOf, currentYear, periodBounds, periodLabel, shiftPeriod } from '../lib/format.js';
import TransactionList from '../components/TransactionList.jsx';
import CatMascot from '../components/CatMascot.jsx';
import Spinner from '../components/Spinner.jsx';
import { useInstallmentDeleteChoice } from '../components/InstallmentDeleteModal.jsx';
import BulkEditModal from '../components/BulkEditModal.jsx';
import { fileToResizedBase64 } from '../components/TransactionForm.jsx';
import LedgerFilterSheet, { DateField } from '../components/LedgerFilterSheet.jsx';
import { SuggestList, rankSuggestions } from '../components/TransactionForm.jsx';

const roundBtn = (size = 36) => ({
  width: size, height: size, borderRadius: '50%', border: 'none', background: 'var(--k-bg-fff)',
  boxShadow: '0 3px 12px rgb(var(--k-sh) / calc(.1 * var(--k-sha)))', cursor: 'pointer', color: 'var(--k-tx-6c6779)',
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0, flex: 'none',
});

const SEARCH_STASH_KEY = 'ledger:search';
const SEARCH_PERIOD_OPTIONS = { all: '전체', week: '주별', month: '월별', year: '연별', range: '기간 선택' };

export default function Ledger() {
  const { user } = useAuth();
  const nav = useNavigate();
  // 상단바 알림 버튼의 안 읽은 알림 점(알림 화면에서 읽음 처리하면 이벤트로 바로 반영)
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    db.countUnreadNotifications().then(setUnread).catch(() => {});
    const onUnread = (e) => setUnread(Number(e.detail) || 0);
    window.addEventListener('gacatboo:unread', onUnread);
    return () => window.removeEventListener('gacatboo:unread', onUnread);
  }, []);
  const [params, setParams] = useSearchParams();
  const month = params.get('month') || currentMonth();
  const setMonth = useCallback((m) => {
    const next = new URLSearchParams(params);
    next.set('month', m);
    setParams(next, { replace: true });
  }, [params, setParams]);
  const [txs, setTxs] = useState([]);
  const [loading, setLoading] = useState(true);
  // 설정 > 가계부 커스터마이즈: 기본 뷰 / 퀵 메뉴("+" 왼쪽 버튼) / 요약 정산 반영
  const [prefs] = useState(() => loadPrefs(user?.id));
  const [settleMaps, setSettleMaps] = useState({ map: {}, excessMap: {} });
  const [view, setView] = useState(() => (prefs.ledgerView === 'calendar' ? 'calendar' : 'list')); // list | calendar
  const [selDay, setSelDay] = useState(null);
  // "+" 버튼 왼쪽의 촬영 버튼: 사진을 리사이즈까지만 미리 해서(용량 절감) 기록 페이지로
  // 넘기고, 실제 인식(Gemini 호출)은 기록 페이지가 뜬 뒤 자동으로 한 번 실행한다.
  const receiptInputRef = useRef(null);
  const [receiptPicking, setReceiptPicking] = useState(false);
  const onReceiptPick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setReceiptPicking(true);
    try {
      const { base64, mimeType } = await fileToResizedBase64(file);
      nav('/new', { state: { autoReceiptBase64: base64, autoReceiptMime: mimeType } });
    } catch {
      alert('사진을 불러오지 못했습니다.');
    } finally {
      setReceiptPicking(false);
    }
  };

  // 검색(전체 기간). 검색 결과에서 항목을 열었다가 돌아오면(X/저장/삭제) 검색어·필터를 그대로 복원한다.
  const [restoredSearch] = useState(() => {
    try {
      const v = JSON.parse(sessionStorage.getItem(SEARCH_STASH_KEY) || 'null');
      sessionStorage.removeItem(SEARCH_STASH_KEY);
      return v;
    } catch { return null; }
  });
  const rs = restoredSearch || {};
  const [searchOpen, setSearchOpen] = useState(!!restoredSearch);
  const searchRef = useRef(null);
  const [q, setQ] = useState(rs.q || '');
  const [sResults, setSResults] = useState([]);
  const [sLoading, setSLoading] = useState(false);
  const [showSearchFilter, setShowSearchFilter] = useState(!!rs.showSearchFilter);
  // 검색 기간: 전체 | 주별(이번 주) | 월별(이번 달) | 연별(올해) | 기간 선택(sFrom~sTo, 기본 최근 7일)
  const [sPeriod, setSPeriod] = useState(rs.sPeriod || 'all');
  const [sFrom, setSFrom] = useState(rs.sFrom || shiftDate(today(), -6));
  const [sTo, setSTo] = useState(rs.sTo || today());
  // 주별/월별/연별은 통계 페이지처럼 연월 컨트롤 바로 이전/다음 기간 이동(기본: 이번 주/달/해)
  const [sWeek, setSWeek] = useState(rs.sWeek || weekStartOf(today()));
  const [sMonth, setSMonth] = useState(rs.sMonth || currentMonth());
  const [sYear, setSYear] = useState(rs.sYear || currentYear());
  const sAnchor = sPeriod === 'week' ? sWeek : sPeriod === 'year' ? sYear : sPeriod === 'range' ? { from: sFrom, to: sTo } : sMonth;
  const sRange = useMemo(() => {
    if (sPeriod === 'all') return { from: '', to: '' };
    if (sPeriod === 'range') return { from: sFrom, to: sTo };
    const b = periodBounds(sPeriod, sPeriod === 'week' ? sWeek : sPeriod === 'year' ? sYear : sMonth);
    return { from: b.start, to: shiftDate(b.endExclusive, -1) };
  }, [sPeriod, sFrom, sTo, sWeek, sMonth, sYear]);
  const moveSearchPeriod = (delta) => {
    if (sPeriod === 'week') setSWeek((w) => shiftPeriod('week', w, delta));
    else if (sPeriod === 'year') setSYear((y) => shiftPeriod('year', y, delta));
    else if (sPeriod === 'month') setSMonth((m) => shiftPeriod('month', m, delta));
  };
  const yearOptions = useMemo(() => {
    const cur = Number(currentYear());
    const set = new Set();
    for (let y = cur - 20; y <= cur + 5; y++) set.add(y);
    set.add(Number(sYear));
    return [...set].sort((a, b) => a - b).map(String);
  }, [sYear]);
  // 검색은 엔터/키패드 "검색"을 눌렀을 때 실행(그 전에는 결과 영역을 아무것도 표시하지 않음)
  const [submittedQ, setSubmittedQ] = useState(rs.submittedQ ?? null);
  const [qFocused, setQFocused] = useState(false);
  const [contentSuggestions, setContentSuggestions] = useState([]);
  useEffect(() => { db.listContentSuggestions(user.id).then(setContentSuggestions).catch(() => {}); }, [user.id]);
  const rankedQSuggestions = (searchOpen && qFocused) ? rankSuggestions(contentSuggestions, q) : [];
  // 검색어 없이도 검색 가능(빈 검색어 = 필터 조건에 맞는 전체)
  const submitSearch = (value) => {
    const v = (value ?? q).trim();
    setQ(v);
    setSubmittedQ(v);
    searchRef.current?.blur();
  };
  const [sType, setSType] = useState(rs.sType || 'all');
  const [sCat, setSCat] = useState(Array.isArray(rs.sCat) ? rs.sCat : []); // 분류명 여러 개(빈 배열 = 전체)
  const [sSrc, setSSrc] = useState(Array.isArray(rs.sSrc) ? rs.sSrc : []); // 원천명 여러 개(빈 배열 = 전체)
  // 검색 중에 다른 화면(기록 수정/복사)으로 나갈 때 검색 상태를 잠깐 저장(돌아오면 위에서 한 번 읽고 지움)
  const stashSearch = () => {
    if (!searchOpen) return;
    try { sessionStorage.setItem(SEARCH_STASH_KEY, JSON.stringify({ q, submittedQ, showSearchFilter: false, sPeriod, sWeek, sMonth, sYear, sFrom, sTo, sType, sCat, sSrc })); } catch {}
  };

  // 이 달 필터
  const [typeFilter, setTypeFilter] = useState('all');
  const [catFilter, setCatFilter] = useState([]); // 분류명 여러 개(빈 배열 = 전체)
  const [srcFilter, setSrcFilter] = useState([]); // 원천명 여러 개(빈 배열 = 전체)
  const [showFilter, setShowFilter] = useState(false);
  const [catList, setCatList] = useState([]); // 필터 모달용 분류(이모지 포함)
  const [srcTree, setSrcTree] = useState([]); // 필터 모달용 원천(상위 → 하위)

  // 카드 길게 누르기 → 선택(수정) 모드: 여러 항목을 한 번에 삭제/일괄 수정
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const [bulkEditField, setBulkEditField] = useState(null); // 'content' | 'date' | 'category' | 'source' | null
  const enterSelection = (id) => { setSelectionMode(true); setSelectedIds(new Set([id])); setBulkMenuOpen(false); };
  const toggleSelect = (id) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelectedIds(next);
    if (next.size === 0) setSelectionMode(false); // 마지막 선택을 해제하면 수정 모드 종료
  };
  const exitSelection = () => { setSelectionMode(false); setSelectedIds(new Set()); setBulkMenuOpen(false); };
  // 달을 바꾸거나 검색을 열면 지금 보이는 목록 자체가 바뀌므로 선택 모드는 해제
  useEffect(() => { exitSelection(); }, [month, searchOpen]);
  const bulkDelete = async () => {
    if (!selectedIds.size) return;
    setBulkMenuOpen(false);
    if (!confirm(`선택한 ${selectedIds.size}건을 삭제할까요?`)) return;
    try {
      for (const id of selectedIds) {
        const t = txs.find((x) => x.id === id) || sResults.find((x) => x.id === id); // 검색 결과에서 고른 것 포함
        if (!t) continue;
        if (t.origin_type === 'payment') await db.deletePayment(t.origin_id);
        else if (t.origin_type === 'deposit') await db.deleteDeposit(t.origin_id);
        else if (t.origin_type === 'pooled_fund_transfer' && t.origin_id) await db.deletePooledFundTransfer(t.origin_id);
        else await db.deleteTransaction(t.id);
      }
      exitSelection();
      load();
      if (searchOpen && submittedQ != null) loadSearch();
    } catch (e) { alert(e.message); }
  };
  const applyBulkEdit = async (patch) => {
    const ids = [...selectedIds];
    const rowOf = (sid) => txs.find((x) => x.id === sid) || sResults.find((x) => x.id === sid);
    // 이체 → 수입: 원천은 입금 원천(입금 화폐·금액이 있으면 그 금액으로). 이체 → 지출: 출금 원천 그대로
    const toIncome = patch.type === 'income' ? ids.filter((sid) => rowOf(sid)?.type === 'transfer') : [];
    const rest = ids.filter((sid) => !toIncome.includes(sid));
    if (rest.length) await db.bulkUpdateTransactions(rest, patch);
    for (const sid of toIncome) {
      const t = rowOf(sid);
      const cur = t.to_currency && t.to_currency !== 'KRW' && t.to_amount != null ? t.to_currency : '';
      await db.bulkUpdateTransactions([sid], {
        ...patch, source_id: t.to_source_id ?? null, source_name: t.to_source_name || '',
        input_currency: cur, input_amount: cur ? Number(t.to_amount) : null,
        fx_rate: cur && Number(t.to_amount) ? Math.round((Number(t.amount) / Number(t.to_amount)) * 10000) / 10000 : null,
      });
    }
    setBulkEditField(null);
    exitSelection();
    load();
    if (searchOpen && submittedQ != null) loadSearch();
  };

  const load = useCallback(() => {
    setLoading(true);
    db.listLedger({ month, userId: user.id })
      .then(async (all) => {
        // 정산 맵(대상 지출별 정산액·정산 초과분)은 한 번 받아 두고, 합계는 필터 결과로 아래에서 계산
        const exList = all.filter((t) => t.type === 'expense');
        const map = await db.settlementsByTarget(exList.map((t) => t.id));
        const hasSettleIncome = all.some((t) => t.type === 'income' && isSettlementIncome(t));
        const excessMap = hasSettleIncome ? await db.settlementExcessByRow() : {};
        setSettleMaps({ map, excessMap });
        setTxs(all);
      })
      .catch(() => { setTxs([]); setSettleMaps({ map: {}, excessMap: {} }); })
      .finally(() => setLoading(false));
  }, [month, user.id]);

  useEffect(() => { load(); }, [load]);
  // 신용카드 대금 납부 자동 입력: 접속 시 이미 도래한 납부일 기록을 만들고, 새로 생겼으면 다시 불러옴
  useEffect(() => { db.generateMyCardBills().then((n) => { if (n > 0) load(); }).catch(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 검색 필터 옵션(전체 분류/원천)
  useEffect(() => {
    db.listCategories().then(setCatList).catch(() => {});
    db.listSources().then(({ tree }) => setSrcTree(tree)).catch(() => {});
  }, []);

  const loadSearch = useCallback(() => {
    setSLoading(true);
    db.searchTransactions({
      from: sRange.from || undefined, to: sRange.to || undefined, type: sType, userId: user.id,
    })
      .then(setSResults).catch(() => setSResults([])).finally(() => setSLoading(false));
  }, [sRange.from, sRange.to, sType, user.id]);

  useEffect(() => { if (searchOpen && submittedQ != null) loadSearch(); }, [searchOpen, submittedQ, loadSearch]);


  // 필터 모달의 분류 칩: 유형을 수입/지출로 고르면 그 유형의 분류만(같은 이름은 하나로)
  // 필터의 분류는 분류 id 로 고름 — 이름이 같은 다른 분류·소분류는 따로 체크(items: 소분류)
  const categoriesFor = useCallback((t) => catList
    .filter((c) => (t === 'income' || t === 'expense' || t === 'transfer') ? c.type === t : true)
    .map((c) => ({ key: c.id, type: c.type, name: c.name, emoji: c.emoji || '', items: (c.children || []).map((x) => ({ key: x.id, label: x.name })) })),
  [catList]);
  const catById = useMemo(() => new Map(flatCategories(catList).map((c) => [c.id, c])), [catList]);
  // 필터 창에는 모든 유형의 분류를 넘기고, 창 안에서 고른 탭(수입/지출/이체)의 분류만 보여 줌
  const filterCategories = useMemo(() => categoriesFor('all'), [categoriesFor]);
  // 분류 필터(고른 분류 id): 기록의 분류 id 로 비교, 분류 id 가 없는 기록(그룹 미러 등)만 같은 유형·이름으로
  const catMatch = (list, t) => {
    if (t.category_id != null && catById.has(t.category_id)) return list.includes(t.category_id);
    return list.some((id) => { const c = catById.get(id); return c && c.type === t.type && c.name === (t.category_name || ''); });
  };
  const searchFilterCategories = filterCategories;
  // 원천 필터도 원천 id 로 고름 — 다른 원천 그룹의 같은 이름 원천은 따로 체크
  const filterSourceGroups = useMemo(() => srcTree.map((t) => ({ key: t.id, name: t.name, items: (t.children || []).map((c) => ({ key: c.id, label: c.name })) })), [srcTree]);
  const srcById = useMemo(() => new Map(srcTree.flatMap((t) => [t, ...(t.children || [])]).map((x) => [x.id, x])), [srcTree]);
  // 기록의 원천 id(이체는 입금 원천, 온누리 가맹점은 차감된 디지털 온누리 원천도)로 비교.
  // 원천 id 없이 이름만 있는 기록(그룹 미러 등)만 고른 원천의 이름으로
  const srcMatch = (list, t) => {
    const ids = [t.source_id, t.type === 'transfer' ? t.to_source_id : null, t.onnuri_deduct_source_id].filter((v) => v != null);
    if (ids.some((id) => list.includes(id))) return true;
    if (t.source_id != null) return false;
    const names = new Set(list.map((id) => srcById.get(id)?.name).filter(Boolean));
    return names.has(t.source_name || '') || (t.type === 'transfer' && t.to_source_id == null && names.has(t.to_source_name || ''));
  };

  const monthActive = typeFilter !== 'all' || catFilter.length > 0 || srcFilter.length > 0;
  const searchActive = !!(sType !== 'all' || sCat.length || sSrc.length);
  const filterActive = searchOpen ? searchActive : monthActive;

  const filtered = useMemo(() => txs.filter((t) => {
    if (typeFilter !== 'all' && t.type !== typeFilter) return false;
    if (catFilter.length && !catMatch(catFilter, t)) return false;
    // 온누리 가맹점 지출은 디지털 온누리로 차감된 금액이 있으면 디지털 온누리 원천으로도 검색
    if (srcFilter.length && !srcMatch(srcFilter, t)) return false;
    return true;
  }), [txs, typeFilter, catFilter, srcFilter, catById, srcById]);
  // 상단 수입/지출/합계: 필터 결과 기준. "집계 포함" OFF 원천의 기록(·집계 제외 디지털 온누리 차감분)은 제외
  const summary = useMemo(() => {
    const { map, excessMap } = settleMaps;
    const list = countedRows(filtered, { ledger: true });
    // 정산 반영 금액(eff) → 같은 달 안의 정산 대상 남은 금액과 정산 초과분은 서로 상계(통계와 동일)
    const effRows = netSettlementEff(list.map((t) => ({
      ...t,
      eff: t.type === 'expense' ? Math.max(0, Number(t.amount) - (map[t.id] || 0))
        : t.type === 'income' ? (isSettlementIncome(t) ? (excessMap[t.id] || 0) : Number(t.amount)) : 0,
    })), map);
    return {
      expense: effRows.filter((t) => t.type === 'expense').reduce((x, t) => x + t.eff, 0),
      income: effRows.filter((t) => t.type === 'income').reduce((x, t) => x + t.eff, 0),
      // 정산 반영 OFF 용: 정산 상계 없이 수입/지출 원금 그대로
      grossIncome: list.filter((t) => t.type === 'income').reduce((x, t) => x + Number(t.amount), 0),
      grossExpense: list.filter((t) => t.type === 'expense').reduce((x, t) => x + Number(t.amount), 0),
    };
  }, [filtered, settleMaps]);
  const income = prefs.ledgerSettle ? summary.income : summary.grossIncome;
  const expense = prefs.ledgerSettle ? summary.expense : summary.grossExpense;
  // 상단(상단바+연월+요약카드)·하단(하단탭) 영역을 뺀 나머지 화면 정중앙에 빈 상태 문구 배치
  const isEmptyMonthList = !loading && view === 'list' && filtered.length === 0;

  // 검색 결과: 서버 구조 필터 + 화면 텍스트 필터
  const sFiltered = useMemo(() => {
    if (submittedQ == null) return [];
    const term = submittedQ.toLowerCase();
    return sResults.filter((t) => {
      if (sCat.length && !catMatch(sCat, t)) return false;
      if (sSrc.length && !srcMatch(sSrc, t)) return false;
      if (!term) return true;
      // 검색어는 내용·메모·세부 항목명(items[].name)만 비교(분류·원천은 필터로)
      const itemNames = Array.isArray(t.items) ? t.items.map((it) => it?.name) : [];
      return [t.content, t.memo, ...itemNames].filter(Boolean).join(' ').toLowerCase().includes(term);
    });
  }, [sResults, submittedQ, sCat, sSrc, catById, srcById]);
  // 검색 결과는 20건씩 보여 주고, 목록 끝(sentinel)이 보이면 20건 더
  const SEARCH_PAGE = 20;
  const [sVisible, setSVisible] = useState(SEARCH_PAGE);
  useEffect(() => { setSVisible(SEARCH_PAGE); }, [sResults, submittedQ, sCat, sSrc]);
  const sShown = useMemo(() => sFiltered.slice(0, sVisible), [sFiltered, sVisible]);
  const sMoreRef = useRef(null);
  useEffect(() => {
    const el = sMoreRef.current;
    if (!el || sVisible >= sFiltered.length) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setSVisible((v) => v + SEARCH_PAGE);
    }, { rootMargin: '200px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [sVisible, sFiltered.length, sLoading]);
  // 검색 결과 합계도 "집계 포함" OFF 원천 제외
  const sCounted = useMemo(() => countedRows(sFiltered, { ledger: true }), [sFiltered]);
  const sIncome = sCounted.filter((t) => t.type === 'income').reduce((s, t) => s + Number(t.amount), 0);
  const sExpense = sCounted.filter((t) => t.type === 'expense').reduce((s, t) => s + Number(t.amount), 0);
  const sTransfer = sCounted.filter((t) => t.type === 'transfer' || t.transfer_diff).reduce((s, t) => s + Number(t.transfer_diff ? t.tf_amount : t.amount), 0);

  
  // 검색창 열기: 탭한 순간 바로 포커스(모바일 키보드가 뜨도록) + 펼침 애니메이션 후 한 번 더
  const openSearch = () => { setSearchOpen(true); setSubmittedQ(null); setSResults([]); searchRef.current?.focus(); setTimeout(() => searchRef.current?.focus(), 260); };
  // 검색창 X: 검색 모드를 끄면서 검색 필터(기간·유형·분류·원천)도 처음 상태로 — 다시 열면 필터 해제 상태
  const closeSearch = () => {
    setSearchOpen(false); setShowSearchFilter(false); setQ(''); setSubmittedQ(null); setSResults([]);
    setSPeriod('all'); setSFrom(shiftDate(today(), -6)); setSTo(today());
    setSWeek(weekStartOf(today())); setSMonth(currentMonth()); setSYear(currentYear());
    setSType('all'); setSCat([]); setSSrc([]);
  };
  const onSearchIcon = () => { if (searchOpen) searchRef.current?.focus(); else openSearch(); };
  const onFilterClick = () => { if (searchOpen) setShowSearchFilter((v) => !v); else setShowFilter((v) => !v); };

  // 보이는 항목(개인 항목 + 내가 속한 그룹의 공유 항목)은 누가 등록했든 전부 수정/삭제 가능.
  const canEdit = () => true;
  const openEdit = (t) => {
    stashSearch();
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
      if (searchOpen && submittedQ != null) loadSearch();
    } catch (e) { alert(e.message); }
  };
  // 카드를 왼쪽으로 밀어 복사: 그 기록과 똑같은 내용(분류/원천/내용/항목/금액)으로 오늘 날짜의
  // 새 기록 화면을 띄운다(기록 수정 화면의 복사 버튼과 동일한 경로 재사용). 저장 전까지는
  // 실제로 생성되지 않고, 저장/닫기 시 가계부로 바로 돌아오도록 closeTo 를 함께 보낸다.
  const copyTx = (t) => {
    stashSearch();
    const snapshot = {
      type: t.type, amount: t.amount,
      category_id: t.category_id, category_name: t.category_name,
      category_emoji: t.category_emoji, category_color: t.category_color,
      source_id: t.source_id, source_name: t.source_name,
      to_source_id: t.to_source_id, to_source_name: t.to_source_name,
      content: t.content, memo: t.memo, items: t.items || null,
    };
    nav('/new', { state: { favorite: snapshot, toast: '복사되었습니다', closeTo: '/' } });
  };

  // ----- 캘린더 뷰 데이터 -----
  const [y, m] = month.split('-').map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const firstDow = new Date(y, m - 1, 1).getDay();
  // 일요일/공휴일은 "일" 헤더와 같은 색, 토요일은 "토" 헤더와 같은 색(토요일이 공휴일이면 공휴일 색 우선)
  const [holidaySet, setHolidaySet] = useState(new Set());
  useEffect(() => {
    const pad = (n) => String(n).padStart(2, '0');
    db.listHolidays(`${month}-01`, `${month}-${pad(daysInMonth)}`)
      .then((rows) => setHolidaySet(new Set(rows.map((r) => r.date))))
      .catch(() => setHolidaySet(new Set()));
  }, [month, daysInMonth]);
  const perDay = useMemo(() => {
    const map = {};
    for (const t of countedRows(filtered, { ledger: true })) { // "집계 포함" OFF 원천 제외
      if (t.type === 'transfer') continue; // 이체는 수입/지출 통계에 안 잡힘
      const d = Number(t.date.slice(8, 10));
      (map[d] ||= { income: 0, expense: 0 });
      map[d][t.type === 'income' ? 'income' : 'expense'] += Number(t.amount);
    }
    return map;
  }, [filtered]);
  const dayTxs = useMemo(() => (selDay ? filtered.filter((t) => Number(t.date.slice(8, 10)) === selDay) : []), [filtered, selDay]);

  const [yy, mm] = month.split('-');
  const label = `${yy} 년 ${Number(mm)} 월`;

  return (
    <div style={{ padding: '44px 0 12px' }}>
      {installmentDeleteEl}
      {/* 상단바 (가계부 · 검색 · 필터, 선택 모드일 때는 완전히 다른 구성) — 스크롤 무관 고정 */}
      {selectionMode ? (
        <div className="simple-topbar flat">
          <button aria-label="선택 모드 종료" className="tb-icon-btn" onClick={exitSelection}>
            <svg width="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
          </button>
          <div className="title">수정</div>
          <div className="topbar-right" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button aria-label="선택 항목 삭제" className="tb-icon-btn" onClick={bulkDelete}>
              <svg width="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" y1="11" x2="10" y2="17" /><line x1="14" y1="11" x2="14" y2="17" />
              </svg>
            </button>
            <div style={{ position: 'relative' }}>
              <button aria-label="선택 항목 일괄 수정" className="tb-icon-btn" onClick={() => setBulkMenuOpen((v) => !v)}>
                <svg width="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
                </svg>
              </button>
              {bulkMenuOpen && (
                <>
                  <div style={{ position: 'fixed', inset: 0, zIndex: 39 }} onClick={() => setBulkMenuOpen(false)} />
                  <div style={{
                    position: 'absolute', right: 0, top: '100%', marginTop: 6, zIndex: 40, minWidth: 148,
                    background: 'var(--k-bg-fff)', borderRadius: 14, boxShadow: '0 10px 28px rgb(var(--k-sh) / calc(.16 * var(--k-sha)))', overflow: 'hidden',
                  }}>
                    {[
                      ['content', '내용 일괄 수정'], ['date', '날짜 일괄 수정'],
                      ['category', '분류 일괄 수정'], ['source', '원천 일괄 수정'],
                    ].map(([key, label], i) => (
                      <button
                        key={key} type="button"
                        onClick={() => { setBulkMenuOpen(false); setBulkEditField(key); }}
                        style={{
                          display: 'block', width: '100%', textAlign: 'left', padding: '11px 14px', border: 'none',
                          borderTop: i === 0 ? 'none' : '1px solid var(--k-bd-f6f5f3)', background: 'transparent',
                          fontFamily: 'inherit', fontSize: 13.5, fontWeight: 600, color: 'var(--k-tx-191722)', cursor: 'pointer',
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="ledger-topbar">
          <div className="lt-title" style={{ opacity: searchOpen ? 0 : 1, transition: 'opacity 0.26s ease', pointerEvents: searchOpen ? 'none' : 'auto' }}>가계부</div>
          <button aria-label="필터" className={`lt-filter${filterActive ? ' on' : ''}`} onClick={onFilterClick}>
            <svg width="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="3 4 21 4 14 13 14 20 10 22 10 13 3 4" /></svg>
          </button>
          {/* 알림(검색 버튼 왼쪽) — 안 읽은 알림이 있으면 빨간 점. 검색창이 열리면 숨김 */}
          <button aria-label="알림" className="lt-bell" onClick={() => nav('/notifications')} style={{ opacity: searchOpen ? 0 : 1, pointerEvents: searchOpen ? 'none' : 'auto' }}>
            <svg width="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></svg>
            {unread > 0 && <span style={{ position: 'absolute', top: 9, right: 10, width: 7, height: 7, borderRadius: '50%', background: '#FF3B5C' }} />}
          </button>
          <div className={`lt-search${searchOpen ? ' open' : ''}`}>
            <button aria-label="검색" className="lt-search-icon" onClick={onSearchIcon}>
              <svg width="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><line x1="16.2" y1="16.2" x2="21" y2="21" /></svg>
            </button>
            <form onSubmit={(e) => { e.preventDefault(); submitSearch(); }} style={{ flex: 1, minWidth: 0, display: 'flex' }}>
              <input
                ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)}
                onFocus={() => setQFocused(true)} onBlur={() => setQFocused(false)}
                onKeyDown={(e) => { if (e.key === 'Escape') closeSearch(); }}
                type="search" enterKeyHint="search" autoComplete="off"
                placeholder="검색어 입력" tabIndex={searchOpen ? 0 : -1}
              />
            </form>
            {searchOpen && (
              <button aria-label="닫기" className="lt-search-close" onClick={closeSearch}>
                <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 6 L18 18 M18 6 L6 18" /></svg>
              </button>
            )}
          </div>
          {/* 검색어 자동완성: 기존에 작성한 "내용" 중 일치하는 항목(기록 페이지 내용 필드와 동일) */}
          {rankedQSuggestions.length > 0 && (
            <div style={{ position: 'absolute', top: 50, left: 16, right: 64 }}>
              <div style={{ position: 'relative' }}>
                <SuggestList items={rankedQSuggestions} query={q} onPick={submitSearch} />
              </div>
            </div>
          )}
        </div>
      )}

      {bulkEditField && (
        <BulkEditModal
          field={bulkEditField} count={selectedIds.size}
          selectedTypes={[...selectedIds].map((sid) => (txs.find((x) => x.id === sid) || sResults.find((x) => x.id === sid))?.type).filter(Boolean)}
          onClose={() => setBulkEditField(null)} onApply={applyBulkEdit}
        />
      )}

      {searchOpen ? (
        /* ===== 검색 모드 (전체 기간, 모든 카드) ===== */
        <>
          {/* 검색 필터: 가계부 필터와 같은 하단 모달 + 기간 설정 */}
          {showSearchFilter && (
            <LedgerFilterSheet
              categories={searchFilterCategories} sourceGroups={filterSourceGroups}
              filterType={sType} setFilterType={setSType}
              filterCats={sCat} setFilterCats={setSCat}
              filterSrcs={sSrc} setFilterSrcs={setSSrc}
              onClose={() => setShowSearchFilter(false)}
              // "적용하기": 검색어가 없어도 엔터 친 것처럼 바로 결과 표시(이미 결과가 있으면 필터만 반영)
              onApply={() => { setShowSearchFilter(false); if (submittedQ == null) setSubmittedQ(q.trim()); }}
            />
          )}

          {submittedQ != null && (
            <>
              {/* 연월 컨트롤 바: 기간 필터에 따라 전체(이동 비활성) / 주별·월별·연별(이동) / 기간 선택(날짜 범위).
                  수정(선택) 모드에서는 가계부와 같이 선택 개수 안내로 바뀜 */}
              <div style={{ marginTop: 3 }}>
                {selectionMode ? (
                  <div style={{ padding: '7px 2px 7px 8px', fontSize: 12, fontWeight: 400, color: 'var(--k-tx-a29ead)' }}>
                    {selectedIds.size} 건 선택되었습니다
                  </div>
                ) : sPeriod === 'range' ? (
                  <div style={{ height: 32, display: 'flex', alignItems: 'center', gap: 7, paddingLeft: 8 }}>
                    <DateField value={sFrom} onChange={(v) => { setSFrom(v); if (v > sTo) setSTo(v); }} />
                    <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-6c6779)' }}>~</span>
                    <DateField value={sTo} onChange={(v) => { setSTo(v); if (v < sFrom) setSFrom(v); }} />
                  </div>
                ) : sPeriod === 'all' ? (
                  <div style={{ height: 32, display: 'flex', alignItems: 'center', paddingLeft: 8 }}>
                    <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-191722)', letterSpacing: '-.2px' }}>전체 기간</span>
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <button aria-label="이전" onClick={() => moveSearchPeriod(-1)} style={roundBtn(32)}>
                      <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 6 9 12 15 18" /></svg>
                    </button>
                    <div style={{ position: 'relative', minWidth: sPeriod === 'month' ? 88 : 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-191722)', letterSpacing: '-.2px', whiteSpace: 'nowrap' }}>
                        {periodLabel(sPeriod, sAnchor)}
                      </span>
                      {sPeriod === 'month' && (
                        <input type="month" value={sMonth} aria-label="연월 선택" className="catmodal-date-input" onChange={(e) => { if (e.target.value) setSMonth(e.target.value); }} />
                      )}
                      {sPeriod === 'year' && (
                        <select value={sYear} aria-label="연도 선택" className="catmodal-date-input" onChange={(e) => setSYear(e.target.value)}>
                          {yearOptions.map((y) => <option key={y} value={y}>{y}</option>)}
                        </select>
                      )}
                    </div>
                    <button aria-label="다음" onClick={() => moveSearchPeriod(1)} style={roundBtn(32)}>
                      <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 6 15 12 9 18" /></svg>
                    </button>
                  </div>
                )}
              </div>

              {/* 수입/지출/이체 요약 카드 + 카드 위 우측의 기간 기준 셀렉트(전체/주별/월별/연별/기간 선택) */}
              <div style={{ position: 'relative', marginTop: 8 }}>
                <div style={{ position: 'absolute', right: 8, bottom: '100%', marginBottom: 8, zIndex: 3 }}>
                  <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 4, height: 28 }}>
                    <span style={{ fontSize: 12.25, fontWeight: 700, color: 'var(--k-tx-191722)', pointerEvents: 'none' }}>{SEARCH_PERIOD_OPTIONS[sPeriod]}</span>
                    <svg width="12" viewBox="0 0 24 24" fill="none" stroke="#8b8798" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none', pointerEvents: 'none' }}><polyline points="6 9 12 15 18 9" /></svg>
                    <select
                      value={sPeriod} onChange={(e) => setSPeriod(e.target.value)} aria-label="기간"
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, border: 'none', padding: 0, margin: 0, cursor: 'pointer' }}
                    >
                      {Object.entries(SEARCH_PERIOD_OPTIONS).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                    </select>
                  </span>
                </div>
                <div style={{ background: 'var(--k-bg-fff)', borderRadius: 20, padding: '16px 18px', boxShadow: '0 6px 20px rgb(var(--k-sh) / calc(.07 * var(--k-sha)))', display: 'flex', alignItems: 'center', textAlign: 'center' }}>
                  <div style={{ flex: 1 }}><div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--k-tx-9a96a5)' }}>수입</div><div style={{ marginTop: 4, fontSize: 15, fontWeight: 700, letterSpacing: '-.3px', whiteSpace: 'nowrap', color: '#2CDDB9' }}>{fmtP(sIncome)}</div></div>
                  <div style={{ width: 1, height: 30, background: 'var(--k-divider)' }} />
                  <div style={{ flex: 1 }}><div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--k-tx-9a96a5)' }}>지출</div><div style={{ marginTop: 4, fontSize: 15, fontWeight: 700, letterSpacing: '-.3px', whiteSpace: 'nowrap', color: '#FF4358' }}>{fmtP(sExpense)}</div></div>
                  <div style={{ width: 1, height: 30, background: 'var(--k-divider)' }} />
                  <div style={{ flex: 1 }}><div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--k-tx-9a96a5)' }}>이체</div><div style={{ marginTop: 4, fontSize: 15, fontWeight: 700, letterSpacing: '-.3px', whiteSpace: 'nowrap', color: 'var(--k-tx-4b4752)' }}>{fmtP(sTransfer)}</div></div>
                </div>
              </div>

              {sLoading ? (
                <Spinner />
              ) : (
                <>
                  <TransactionList
                    transactions={sShown} canEdit={canEdit} onEdit={openEdit} onDelete={remove} onCopy={copyTx} dateFormat="full"
                    emptyText="검색 결과가 없습니다." emptyCenter="notabs"
                    selectionMode={selectionMode} selectedIds={selectedIds} onToggleSelect={toggleSelect} onLongPress={enterSelection}
                  />
                  {/* 더 불러오기 지점 */}
                  {sVisible < sFiltered.length && <div ref={sMoreRef} style={{ height: 1 }} />}
                </>
              )}
            </>
          )}
        </>
      ) : (
        /* ===== 가계부 모드 (당월) ===== */
        <>
          {/* 월 이동 — 선택 모드에서는 지금 보는 달 대신 선택 개수 안내로 바뀜 */}
          {selectionMode ? (
            <div style={{ marginTop: 3, padding: '7px 2px 7px 8px', fontSize: 12, fontWeight: 400, color: 'var(--k-tx-a29ead)' }}>
              {selectedIds.size} 건 선택되었습니다
            </div>
          ) : (
            <div style={{ marginTop: 3, display: 'flex', alignItems: 'center', gap: 8 }}>
              <button aria-label="이전 달" onClick={() => { setMonth(shiftMonth(month, -1)); setSelDay(null); }} style={roundBtn(32)}>
                <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 6 9 12 15 18" /></svg>
              </button>
              {/* 가운데 연월 텍스트를 누르면 네이티브 월 선택기가 떠서 직접 고를 수 있음(텍스트는 숨긴 input 아래 그대로 보임) */}
              <div style={{ position: 'relative', minWidth: 88, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-191722)', letterSpacing: '-.2px' }}>{label}</span>
                <input
                  type="month" value={month} aria-label="연월 선택" className="catmodal-date-input"
                  onChange={(e) => { if (e.target.value) { setMonth(e.target.value); setSelDay(null); } }}
                />
              </div>
              <button aria-label="다음 달" onClick={() => { setMonth(shiftMonth(month, 1)); setSelDay(null); }} style={roundBtn(32)}>
                <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 6 15 12 9 18" /></svg>
              </button>
            </div>
          )}

          {/* 이 달 필터: 하단 모달 */}
          {showFilter && (
            <LedgerFilterSheet
              categories={filterCategories} sourceGroups={filterSourceGroups}
              filterType={typeFilter} setFilterType={setTypeFilter}
              filterCats={catFilter} setFilterCats={setCatFilter}
              filterSrcs={srcFilter} setFilterSrcs={setSrcFilter}
              onClose={() => setShowFilter(false)}
            />
          )}

          {/* 요약 카드 + 고양이/말풍선 (고양이 하단이 박스 상단에 딱 붙어 함께 이동) */}
          <div style={{ position: 'relative', marginTop: 8 }}>
            <div style={{ position: 'absolute', right: 8, bottom: '100%', marginBottom: 0, display: 'flex', alignItems: 'flex-end', gap: 3, zIndex: 3 }}>
              <button aria-label="뷰 전환" onClick={() => setView((v) => (v === 'list' ? 'calendar' : 'list'))}
                style={{ position: 'relative', width: 34, height: 26, borderRadius: 12, border: 'none', background: 'var(--k-bg-eceae7)', color: 'var(--k-tx-4a4640)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', padding: 0, flex: 'none', marginBottom: 12 }}>
                <svg width="8" height="7.5" viewBox="0 0 8 7.5" style={{ position: 'absolute', right: 3, bottom: -4.5, pointerEvents: 'none' }} aria-hidden="true"><path d="M1.1 0 Q-0.8 5.3 7.9 6.8 Q4.7 4.7 4.2 0 Z" fill="var(--k-bg-eceae7)" /></svg>
                {view === 'list' ? (
                  <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="16" rx="3" /><line x1="3" y1="10" x2="21" y2="10" /><line x1="8" y1="3" x2="8" y2="6" /><line x1="16" y1="3" x2="16" y2="6" /></svg>
                ) : (
                  <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" /><circle cx="4" cy="6" r="1.4" fill="currentColor" stroke="none" /><circle cx="4" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="4" cy="18" r="1.4" fill="currentColor" stroke="none" /></svg>
                )}
              </button>
              <CatMascot width={70} />
            </div>
            <div style={{ background: 'var(--k-bg-fff)', borderRadius: 20, padding: '16px 18px', boxShadow: '0 6px 20px rgb(var(--k-sh) / calc(.07 * var(--k-sha)))', display: 'flex', alignItems: 'center', textAlign: 'center' }}>
              <div style={{ flex: 1 }}><div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--k-tx-9a96a5)' }}>수입</div><div style={{ marginTop: 4, fontSize: 15, fontWeight: 700, letterSpacing: '-.3px', whiteSpace: 'nowrap', color: '#2CDDB9' }}>{fmtP(income)}</div></div>
              <div style={{ width: 1, height: 30, background: 'var(--k-divider)' }} />
              <div style={{ flex: 1 }}><div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--k-tx-9a96a5)' }}>지출</div><div style={{ marginTop: 4, fontSize: 15, fontWeight: 700, letterSpacing: '-.3px', whiteSpace: 'nowrap', color: '#FF4358' }}>{fmtP(expense)}</div></div>
              <div style={{ width: 1, height: 30, background: 'var(--k-divider)' }} />
              <div style={{ flex: 1 }}><div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--k-tx-9a96a5)' }}>합계</div><div style={{ marginTop: 4, fontSize: 15, fontWeight: 700, letterSpacing: '-.3px', whiteSpace: 'nowrap', color: 'var(--k-tx-191722)' }}>{fmtP(income - expense)}</div></div>
            </div>
          </div>

          <div style={isEmptyMonthList ? { minHeight: 'calc(100vh - 302px - env(safe-area-inset-bottom, 0px))', display: 'flex', flexDirection: 'column', justifyContent: 'center' } : undefined}>
            {loading ? (
              <Spinner />
            ) : view === 'calendar' ? (
              <>
                <div style={{ marginTop: 16, background: 'var(--k-bg-fff)', borderRadius: 20, padding: '14px 12px 12px', boxShadow: '0 4px 16px rgb(var(--k-sh) / calc(.05 * var(--k-sha)))' }}>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', textAlign: 'center', fontSize: 10.5, fontWeight: 700, color: 'var(--k-tx-a29ead)' }}>
                    <span style={{ color: '#e0607a' }}>일</span><span>월</span><span>화</span><span>수</span><span>목</span><span>금</span><span style={{ color: '#7b93c9' }}>토</span>
                  </div>
                  <div style={{ marginTop: 7, display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 2 }}>
                    {Array.from({ length: firstDow }).map((_, i) => <div key={`b${i}`} />)}
                    {Array.from({ length: daysInMonth }).map((_, i) => {
                      const day = i + 1;
                      const pd = perDay[day];
                      const sel = selDay === day;
                      const dow = (firstDow + i) % 7;
                      const isHoliday = holidaySet.has(`${month}-${String(day).padStart(2, '0')}`);
                      const dayColor = isHoliday || dow === 0 ? '#e0607a' : dow === 6 ? '#7b93c9' : (sel ? 'var(--k-tx-191722)' : 'var(--k-tx-6c6779)');
                      return (
                        <div key={day} onClick={() => setSelDay(sel ? null : day)}
                          style={{
                            minHeight: 54, borderRadius: 10, padding: '5px 2px 3px', textAlign: 'center', cursor: 'pointer',
                            background: sel ? '#FFF0DC' : 'transparent',
                          }}>
                          <div style={{ fontSize: 11, fontWeight: sel ? 800 : 600, color: dayColor }}>{day}</div>
                          {pd?.expense > 0 && <div style={{ marginTop: 2, fontSize: 8, fontWeight: 700, letterSpacing: '-.3px', color: '#FF4358' }}>-{fmtP(pd.expense)}</div>}
                          {pd?.income > 0 && <div style={{ fontSize: 8, fontWeight: 700, letterSpacing: '-.3px', color: '#2CDDB9' }}>+{fmtP(pd.income)}</div>}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div style={{ marginTop: 6 }}>
                  <TransactionList
                    transactions={selDay ? dayTxs : filtered} canEdit={canEdit} onEdit={openEdit} onDelete={remove} onCopy={copyTx} emptyText="기록이 없습니다."
                    selectionMode={selectionMode} selectedIds={selectedIds} onToggleSelect={toggleSelect} onLongPress={enterSelection}
                  />
                </div>
              </>
            ) : (
              <TransactionList
                transactions={filtered} canEdit={canEdit} onEdit={openEdit} onDelete={remove} onCopy={copyTx} emptyText="기록이 없습니다."
                selectionMode={selectionMode} selectedIds={selectedIds} onToggleSelect={toggleSelect} onLongPress={enterSelection}
              />
            )}
          </div>

          {!selectionMode && (
            <>
              {prefs.quickMenu === 'favorites' && (
                // 퀵 메뉴: 즐겨찾기 — 고르면 그 내용으로 채워진 새 기록 화면(닫으면 가계부로 바로 복귀)
                <button
                  type="button" className="fab-camera" aria-label="즐겨찾기"
                  onClick={() => nav('/favorites', { state: { returnTo: '/new', pickCloseTo: -1 } })}
                >
                  <svg width="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                  </svg>
                </button>
              )}
              {prefs.quickMenu === 'receipt' && (<>
                <input
                  ref={receiptInputRef} type="file" accept="image/*"
                  style={{ display: 'none' }} onChange={onReceiptPick}
                />
                <button
                  type="button" className="fab-camera" onClick={() => receiptInputRef.current?.click()}
                  disabled={receiptPicking} aria-label="영수증으로 기록"
                >
                  {receiptPicking ? (
                    <span style={{ width: 15, height: 15, border: '2px solid var(--k-bd-e4e2e6)', borderTopColor: '#6c6779', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
                  ) : (
                    <svg width="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                      <circle cx="12" cy="13" r="4" />
                    </svg>
                  )}
                </button>
              </>)}
              <button className="fab" onClick={() => nav('/new')} aria-label="추가">
                <svg width="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}
