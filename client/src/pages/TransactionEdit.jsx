import { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate, useSearchParams, useLocation, Navigate } from 'react-router-dom';
import { needsSettleSource } from './GroupDetail.jsx';
import { db } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { isSubscription, isSettlement, isPooledFund } from '../lib/format.js';
import TransactionForm from '../components/TransactionForm.jsx';
import { DepositForm, isLeftoverName } from './SubscriptionGroup.jsx';
import Spinner from '../components/Spinner.jsx';

// 항목 작성/수정 전용 화면 (하단 시트가 아닌 별도 화면).
// /new                         → 개인 항목 추가
// /new?group=ID                → 그룹 항목 추가
// /new?group=ID&kind=payment   → 그룹(구독) 결제 내역 추가 — 총대 개인 가계부 지출과 자동 동기화
// /new?group=ID&kind=deposit   → 그룹(구독) 입금 내역 추가 — 총대(수입)·멤버(지출) 가계부와 자동 동기화
// /new?group=ID&kind=pooled-expense → 공금 그룹 사용 내역 추가 — 참여 멤버 가계부에 지출로 미러링
// /new?group=ID&kind=pooled-transfer → 공금 그룹 이체 내역 추가 — 해당 멤버 본인 가계부에만 미러링
// /tx/:id                      → 기존 개인 항목 수정
// /tx/:id?group=ID&kind=payment → 기존 결제 내역 수정
// /tx/:id?group=ID&kind=deposit → 기존 입금 내역 수정
export default function TransactionEdit() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const groupId = params.get('group') ? Number(params.get('group')) : null;
  const kind = params.get('kind'); // 'payment' | 'deposit' | 'pooled-expense' | 'pooled-transfer' | null
  const isPayment = kind === 'payment';
  const isDeposit = kind === 'deposit';
  const isPooledExpense = kind === 'pooled-expense';
  const isPooledTransfer = kind === 'pooled-transfer';
  // 정산 그룹의 "결제 내역" 탭처럼, 그룹 일반 항목이지만 항상 지출로만 작성돼야 하는 경우
  // (일반 거래 저장 경로는 그대로 쓰고 수입/지출/이체 탭만 숨김 — isGroupKind 에는 포함하지 않음)
  const isGroupExpenseKind = kind === 'expense';
  // 그룹 컨텍스트가 있는 특수 kind 전체(그룹/멤버 정보를 먼저 불러와야 함)
  const isGroupKind = isPayment || isDeposit || isPooledExpense || isPooledTransfer;
  const nav = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const editing = !!id;
  const pendingRecurrence = location.state?.pendingRecurrence || null;
  // 정산 탭에서 "입금 완료" 처리 시 넘어오는 사전 입력값(멤버 고정 + 결제 건별 정산 행)
  const presetMemberId = location.state?.presetMemberId ?? null;
  const presetSettleRows = location.state?.presetSettleRows || null;
  // 가계부 페이지의 촬영 버튼으로 미리 고른 영수증 사진(이미 리사이즈된 base64) → 이 화면에서 자동 인식
  const autoReceiptBase64 = location.state?.autoReceiptBase64 || null;
  const autoReceiptMime = location.state?.autoReceiptMime || null;
  // 즐겨찾기 목록에서 고른 템플릿(신규 작성일 때만) — initial 과 동일한 모양이라 그대로 꽂아주면
  // TransactionForm 의 기존 초기화 로직이 그대로 채워준다(날짜는 담겨 있지 않아 오늘 날짜로 들어감).
  // 입금 내역(DepositForm)은 initial 이 있으면 수정 모드로 보므로 initial 대신 favoritePreset 으로 따로 넘긴다.
  // 즐겨찾기 행의 id/user_id/created_at 은 기록의 것이 아니므로 떼어 낸다(남아 있으면 폼이 수정 모드로
  // 오인해 같은 id 의 기록을 덮어쓸 수 있음).
  const stripFavMeta = (fav) => { if (!fav) return null; const { id: _id, user_id: _u, created_at: _c, ...rest } = fav; return rest; };
  const favoritePreset = (!editing && stripFavMeta(location.state?.favorite)) || null;

  const [initial, setInitial] = useState(isDeposit ? null : favoritePreset);
  // 즐겨찾기 선택/복사로 새 내비게이션이 생길 때마다(location.key 가 매번 새로 발급됨) initial 을
  // 명시적으로 다시 맞춰 준다 — 같은 컴포넌트 인스턴스가 재사용되는 경우에도 이전 화면(수정 중이던
  // 기존 기록)의 값이 남아있지 않고 항상 새로 받은 템플릿으로 덮어써지도록 하기 위함.
  useEffect(() => {
    if (!editing && !isDeposit && location.state?.favorite) setInitial(stripFavMeta(location.state.favorite));
  }, [location.key]);
  const [group, setGroup] = useState(null);
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(editing);
  const [error, setError] = useState('');
  const formRef = useRef(null);
  const [scanBusy, setScanBusy] = useState(false);
  // 정산 그룹의 일반 결제 내역(생성 시 URL의 group, 수정 시 기존 항목의 group_id)
  const effectiveGroupId = groupId || initial?.group_id || null;
  // 수정 화면(URL에 kind 없음)도 정산 그룹 결제 내역(그룹 지출)이면 지출 고정 — 탭 숨김
  const isGroupExpense = isGroupExpenseKind
    || (editing && !isGroupKind && !!initial?.group_id && initial?.type === 'expense' && isSettlement(group?.category));
  // 그룹 항목 수정 시 그룹 정보가 오기 전에 탭이 잠깐 보였다 사라지지 않도록 그룹 로딩까지 대기
  const waitingGroup = editing && !isGroupKind && !!initial?.group_id && group === null;
  const [initialSplit, setInitialSplit] = useState(undefined); // undefined=아직 조회 전, []=저장된 분담 없음(레거시)
  const [initialLinkedFee, setInitialLinkedFee] = useState(undefined); // undefined=아직 조회 전, null=연결된 수수료 없음

  // 입금 내역 전용 부가 데이터
  const [sub, setSub] = useState(null);
  // 구독 그룹 결제: 정기 결제 반복의 1회분(회차 자동 계산용)
  const [payUnit, setPayUnit] = useState(null);
  useEffect(() => {
    if (!isPayment || !groupId) return;
    db.listGroupRecurringSchedule(groupId).then((rs) => {
      const r = rs.find((x) => x.target === 'subscription_payment');
      if (r) setPayUnit({ amount: r.amount, input_currency: r.input_currency || '', input_amount: r.input_amount });
    }).catch(() => {});
  }, [isPayment, groupId]);
  // 그룹 결제/입금 신규 작성: 구독 설정(내용 기본값 등)이 도착한 뒤 폼을 띄워 기본값·포커스가 처음부터 맞게
  const [subLoaded, setSubLoaded] = useState(false);
  const [cats, setCats] = useState([]);
  const [incomeCats, setIncomeCats] = useState([]);
  const [sources, setSources] = useState({ tree: [], flat: [] });
  const [recentExpenses, setRecentExpenses] = useState([]);

  useEffect(() => {
    if (!isGroupKind || !groupId) return;
    db.getGroup(groupId).then(({ group, members }) => { setGroup(group); setMembers(members); }).catch(() => {});
  }, [isGroupKind, groupId]);

  // 정산 그룹의 일반 결제 내역(신규/수정 모두): 멤버 체크리스트/분담액 UI에 필요한 그룹·멤버 정보.
  // 신규는 URL의 group, 수정은 기존 항목이 로드된 뒤 그 group_id 로 가져온다.
  useEffect(() => {
    if (isGroupKind || !effectiveGroupId) return;
    db.getGroup(effectiveGroupId).then(({ group, members }) => { setGroup(group); setMembers(members); }).catch(() => setGroup(false));
  }, [isGroupKind, effectiveGroupId]);

  // 수정 화면: 이 결제 건에 이미 저장된 참여 멤버/분담액(없으면 이 기능 이전에 등록된 결제)
  useEffect(() => {
    if (isGroupKind || !editing || !id) return;
    db.listSettlementSplits([Number(id)]).then(setInitialSplit).catch(() => setInitialSplit([]));
  }, [isGroupKind, editing, id]);

  // 수정 화면: 공금 사용 내역에 이미 저장된 참여 멤버별 몫
  useEffect(() => {
    if (!isPooledExpense || !editing || !id) return;
    db.listPooledFundExpenseMembers([Number(id)])
      .then((rows) => setInitialSplit(rows.map((r) => ({ member_id: r.member_id, amount: r.amount }))))
      .catch(() => setInitialSplit([]));
  }, [isPooledExpense, editing, id]);

  useEffect(() => {
    if (!isGroupKind || !groupId) return;
    db.getGroupDepositSource(groupId).then(setSub).catch(() => {}).finally(() => setSubLoaded(true));
  }, [isGroupKind, groupId]);

  useEffect(() => {
    if (!isDeposit || !groupId || !group) return;
    db.listCategories('expense').then(setCats).catch(() => {});
    db.listCategories('income').then(setIncomeCats).catch(() => {});
    db.listSources().then(setSources).catch(() => {});
    // 정산 그룹은 결제 내역이 일반 거래(transactions)이므로 그룹 전체 거래에서 지출만 뽑아 정산 대상 후보로 사용
    if (isSettlement(group.category)) {
      db.listGroupTransactionsAll(groupId).then((rows) => setRecentExpenses(rows.filter((t) => t.type === 'expense'))).catch(() => {});
    } else {
      db.listGroupPaymentExpenses(groupId).then(setRecentExpenses).catch(() => {});
    }
  }, [isDeposit, groupId, group]);

  useEffect(() => {
    if (!editing) return;
    // 결제 내역은 결제자 가계부 미러 기록의 온누리 가맹점 여부도 함께
    const fetch = isPayment ? db.getPayment(id).then(async (pay) => ({ ...pay, onnuri: !!(await db.getTxOnnuri(pay.tx_id))?.onnuri }))
      : isDeposit ? db.getDeposit(id)
      : isPooledExpense ? db.getPooledFundExpense(id)
      : isPooledTransfer ? db.getPooledFundTransfer(id)
      : db.getTransaction(id);
    fetch
      .then((tx) => setInitial(
        isPayment ? { ...tx, type: 'expense' }
        : isPooledExpense ? { ...tx, type: tx.type === 'income' ? 'income' : 'expense' }
        // 공금 이체: 입금은 출금 수단(멤버 원천)→공금 통장, 출금은 공금 통장→입금 수단(멤버 원천). 공금 통장 쪽은 폼이 내 공금 통장으로 고정
        // 공금 이체: 입금 = 지출 폼, 출금 = 수입 폼(0138). 원천은 멤버 원천 ID(member_source_id) —
        // 다른 멤버의 기록이면 폼이 분류·원천을 숨김
        : isPooledTransfer ? {
          ...tx, type: tx.direction === 'out' ? 'income' : 'expense',
          source_id: tx.member_source_id, source_name: (tx.direction === 'out' ? tx.to_source_name : tx.from_source_name) || '',
          to_source_id: null, to_source_name: '',
        }
        : tx
      ))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [editing, id, isPayment, isDeposit, isPooledExpense, isPooledTransfer]);

  // 수정 화면: 이체 기록에 연결된 수수료 지출 기록(있으면)
  useEffect(() => {
    if (isGroupKind || !editing || !initial || initial.type !== 'transfer') return;
    db.getLinkedFee(initial.id).then((f) => setInitialLinkedFee(f || null)).catch(() => setInitialLinkedFee(null));
  }, [isGroupKind, editing, initial]);

  // 저장 후 이동: 원래 보던 페이지로 돌아감.
  // 닫기/저장 후 이전 화면으로. 앱 안에서 돌아갈 화면이 없으면(알림을 눌러 바로 열린 경우 등) 가계부로
  const back = (delta = location.state?.closeTo ?? -1) => {
    const idx = window.history.state?.idx ?? 0;
    if (typeof delta === 'number' && idx + delta < 0) nav('/', { replace: true });
    else nav(delta);
  };
  const done = () => back();
  // 전환(개인 ↔ 그룹, 그룹 → 다른 그룹)으로 열린 새 기록 화면: 저장되면 원래 기록을 지우고, 수정 화면을 건너뛰어 돌아감
  const convertFrom = !editing ? (location.state?.convertFrom || null) : null;
  const onConvertSaved = async () => {
    try {
      if (convertFrom.kind === 'payment') await db.deletePayment(convertFrom.id);
      else if (convertFrom.kind === 'pooled') await db.deletePooledFundExpense(convertFrom.id);
      else {
        if (convertFrom.linkedFeeId) await db.deleteLinkedFee(convertFrom.linkedFeeId);
        await db.deleteTransaction(convertFrom.id);
      }
    } catch (e) { alert(`새 기록은 저장됐지만 원래 기록을 지우지 못했습니다.\n${e.message}`); }
    back();
  };
  // 장바구니 품목 상세에서 "가계부 작성"으로 온 경우: 저장한 기록을 품목에 연결(구매 완료)하고 상세로 돌아감
  const cartId = !editing ? (location.state?.cartId || null) : null;
  const onCartSaved = async (saved) => {
    try { await db.markCartPurchased(cartId, saved?.id); } catch (e) { alert(e.message); }
    done();
  };

  // 순수 개인 기록(그룹과 무관) 삭제 — 이체면 연결된 수수료 지출도 함께 지움.
  const deleteTx = async (choice) => {
    if (initial?.type === 'transfer' && initialLinkedFee?.id) await db.deleteLinkedFee(initialLinkedFee.id);
    if (choice === 'all' && initial?.installment_total) await db.deleteInstallmentGroup(initial);
    else if (choice === 'after' && initial?.installment_total) await db.deleteInstallmentAfter(initial);
    else await db.deleteTransaction(initial.id);
    back();
  };

  // 결제 내역 저장은 subscription_payments 테이블을 사용(일반 거래와 별도)
  const savePayment = async (payload) => {
    const p = {
      date: payload.date, amount: payload.amount, periods: payload.periods,
      category_name: payload.category_name, category_emoji: payload.category_emoji,
      source_id: payload.source_id, source_name: payload.source_name,
      content: payload.content, memo: payload.memo,
      items: payload.items ?? null,
      input_currency: payload.input_currency || '', input_amount: payload.input_amount ?? null, fx_rate: payload.fx_rate ?? null,
      ...(payload.exclude_performance !== undefined ? { exclude_performance: payload.exclude_performance } : {}),
      recurrence: payload.recurrence, backfillPast: payload.backfillPast,
    };
    let txId;
    if (editing) { await db.updatePayment(id, p, user.id); txId = initial?.tx_id; await db.touchTx(txId); }
    else txId = (await db.createPayment(groupId, user.id, p))?.tx_id;
    // 온누리 가맹점: 결제자 가계부의 미러 지출 기록에 반영
    if (payload.onnuri !== undefined) await db.applyOnnuriToTx(txId, payload.onnuri, payload.amount);
  };

  // 입금 내역 저장은 subscription_deposits 테이블을 사용(RPC로 총대/멤버 미러 tx 동기화)
  const saveDeposit = async (p) => {
    if (editing) { await db.updateDeposit(id, p, user.id); await db.touchGroupRecord('deposit', id); }
    else await db.createDeposit({ ...p, group_id: groupId }, user.id);
  };

  // 공금 그룹 사용 내역 저장은 pooled_fund_expenses 테이블을 사용
  // (RPC로 참여 멤버 각자의 가계부에 지출로 미러링)
  const savePooledExpense = async (payload) => {
    const p = {
      group_id: groupId, date: payload.date, amount: payload.amount,
      content: payload.content, memo: payload.memo, items: payload.items,
      splits: payload.aggregateSplit || [], source_name: payload.source_name,
      type: pooledType, category_name: payload.category_name, category_emoji: payload.category_emoji,
    };
    let expenseId = id;
    if (editing) { await db.updatePooledFundExpense(id, p); await db.touchGroupRecord('pooled_expense', id); }
    else expenseId = await db.createPooledFundExpense(p);
    // 온누리 가맹점(공금 통장이 디지털 온누리 연결 카드일 때) — 참여 멤버 미러 지출에도 반영
    if (payload.onnuri !== undefined && expenseId) await db.setPooledExpenseOnnuri(Number(expenseId), payload.onnuri);
  };

  // 공금 그룹 이체 내역 저장은 pooled_fund_transfers 테이블을 사용. 기본값은 입력하는 본인이지만
  // 총무는 다른 멤버로 바꿔서 대신 입력할 수 있음(TransactionForm 의 멤버 선택 참고).
  const myGroupMember = members.find((m) => m.user_id === user.id);
  // 내 공금 통장(총무는 실제 통장, 멤버는 사본 — 0133) id·이름: 사용/이체 내역에서 공금 통장은 각자 정한 이름으로 보임
  const myPoolSourceId = (isPooledExpense || isPooledTransfer) ? (myGroupMember?.deposit_source_id ?? null) : null;
  const [myPoolName, setMyPoolName] = useState('');
  useEffect(() => {
    if (!myPoolSourceId) return;
    db.listSources().then(({ flat }) => setMyPoolName(flat.find((x) => x.id === myPoolSourceId)?.name || '')).catch(() => {});
  }, [myPoolSourceId]);
  // 이체 방향: 입금(멤버 → 공금 통장) / 출금(공금 통장 → 멤버)
  const [poolDirPick, setPoolDir] = useState(null);
  // 출금 정산 대상 기본값: 내가 공금 통장에 마지막으로 입금한 기록의 개인 가계부 지출(member_tx_id)
  const [lastInTxId, setLastInTxId] = useState(null);
  useEffect(() => {
    if (!isPooledTransfer || !groupId || !myGroupMember?.id) return;
    db.listPooledFundTransfers(groupId).then((rows) => {
      const last = rows.filter((r) => r.member_id === myGroupMember.id && r.direction !== 'out' && r.member_tx_id && String(r.id) !== String(id))
        .sort((a, b) => (a.date === b.date ? b.id - a.id : (a.date < b.date ? 1 : -1)))[0];
      setLastInTxId(last?.member_tx_id || null);
    }).catch(() => {});
  }, [isPooledTransfer, groupId, myGroupMember?.id]);
  const poolDir = poolDirPick || (initial?.direction === 'out' ? 'out' : 'in');
  // 공금 그룹 거래 내역: 수입/지출(기본 지출, 0136)
  // (탭을 누르기 전에는 기록 값 — 폼이 기록을 받는 첫 렌더부터 맞는 유형이 되도록)
  const [pooledTypePick, setPooledType] = useState(null);
  const pooledType = pooledTypePick || (initial?.type === 'income' ? 'income' : 'expense');
  const savePooledTransfer = async (payload) => {
    // 멤버 원천은 원천 ID 로(다른 멤버 대신 입력이면 null → 서버가 그 멤버의 송금 수단/기존 원천으로)
    const mid = Number(payload.source_id);
    const p = {
      date: payload.date, amount: payload.amount, content: payload.content, memo: payload.memo, direction: poolDir,
      member_source_id: Number.isFinite(mid) && mid > 0 ? mid : null,
      // 분류·항목(본인 기록만 서버가 반영 — 총무 대신 입력은 미러가 "공금"/"정산")
      category_name: payload.category_name || '', category_emoji: payload.category_emoji || '', items: payload.items || null,
      settlement_target_id: payload.settlement_target_id ?? null,
    };
    let transferId = id;
    if (editing) { await db.updatePooledFundTransfer(id, p); await db.touchGroupRecord('pooled_transfer', id); }
    else transferId = await db.createPooledFundTransfer({ group_id: groupId, member_id: Number(payload.transferMemberId), ...p });
    // 보조 화폐로 입력했으면(또는 수정하며 원화로 바꿨으면) 화폐 정보도 저장 — 개인 기록과 동일하게 복원되도록
    if (transferId && (payload.input_currency || editing)) {
      await db.setPooledFundTransferCurrency(transferId, payload.input_currency || '', payload.input_amount ?? null, payload.fx_rate ?? null);
    }
  };

  const isOwner = isGroupKind && group ? group.owner_id === user.id : false;
  const myMember = members.find((m) => m.user_id === user.id && m.role !== 'owner');
  const memberList = members.filter((m) => m.role !== 'owner');
  // 정산 그룹의 일반 결제 내역: 참여 멤버 체크리스트용(자투리 보관용 가상 멤버 '짤짤이'는 제외).
  // 초대를 아직 수락하지 않은 멤버도 정산 대상에는 포함한다(그룹 데이터를 보는 것과는 별개).
  // 공금 그룹의 사용 내역: 전체 멤버가 참여 대상(제외 없음)
  const settlementSplitMembers = isPooledExpense
    ? members
    : (!isGroupKind && isSettlement(group?.category))
      ? members.filter((m) => !isLeftoverName(m.nickname))
      : undefined;
  // 그룹 결제/입금/공금 내역 상단 배지: 그룹 이모지 배경색과 동일(무색이면 회색)
  const groupBadge = group ? { name: group.name, color: group.color || 'var(--k-tx-e4e2e6)' } : undefined;

  // 공금 그룹 이체 내역: 멤버 선택지(총무는 전체 멤버 중 대신 입력 가능, 일반 멤버는 본인만).
  // 기본값은 수정 중이면 기존 멤버, 신규면 입력하는 본인.
  const transferMembers = isPooledTransfer ? (isOwner ? members : (myGroupMember ? [myGroupMember] : [])) : undefined;
  const defaultTransferMemberId = isPooledTransfer ? (initial?.member_id || myGroupMember?.id) : undefined;

  // 상단바 버튼은 개인/그룹 기록 화면 모두 동일: 영수증으로 채우기 + (신규) 즐겨찾기 / (수정) 복사
  // 일반 멤버가 그룹 결제 내역을 열면 조회 전용(기록 상세): 입력·수정·삭제·복사·영수증 채우기 불가
  // 공동 총무(0121): 정산 그룹에서 본인이 결제자인 결제 내역은 입력·수정 가능
  const myRow = members.find((m) => m.user_id === user.id);
  const amCoLeader = !!myRow?.co_leader && myRow.role !== 'owner';
  const coLeaderOwn = amCoLeader && isGroupExpense && (!editing || (initial && Number(initial.payer_member_id) === myRow.id));
  // 공금 그룹 이체 내역: 총무·본인 외 멤버는 조회 전용
  const viewOnly = ((isPayment || isGroupExpense) && !!group && group.owner_id !== user.id && !coLeaderOwn)
    || (isPooledTransfer && editing && !!initial && !!group && group.owner_id !== user.id && Number(initial.member_id) !== Number(myGroupMember?.id))
    // 공금 거래 내역: 총무·공동 총무 외에는 조회 전용(0140)
    || (isPooledExpense && !!group && group.owner_id !== user.id && !amCoLeader);
  // 입금 내역(공동 총무가 있는 정산 그룹): 멤버 선택지·정산 대상
  const ownerRow = members.find((m) => m.role === 'owner');
  const hasCoLeaders = members.some((m) => m.co_leader && m.role !== 'owner');
  const depositMembers = isOwner
    ? ((hasCoLeaders && isSettlement(group?.category) && ownerRow) ? [ownerRow, ...memberList] : memberList)
    : amCoLeader ? members.filter((m) => m.id !== myRow?.id)
    : (myMember ? [myMember] : []);
  const depositTargets = amCoLeader && !isOwner ? recentExpenses.filter((t) => Number(t.payer_member_id) === myRow?.id) : recentExpenses;
  // 결제자 선택(공동 총무가 한 명이라도 있는 정산 그룹 결제 내역): 총무는 총무·공동 총무 중, 공동 총무는 본인만
  const coLeaders = members.filter((m) => m.co_leader && m.role !== 'owner').map((m) => ({ ...m, ...(settleInfo[m.id] || {}) }));
  const payerMembers = (isGroupExpense && isSettlement(group?.category) && coLeaders.length)
    ? (group?.owner_id === user.id ? [members.find((m) => m.role === 'owner'), ...coLeaders].filter(Boolean) : (myRow ? [myRow] : []))
    : undefined;
  // 영수증 채우기는 새 기록에서만(수정 화면은 그 자리에 전환 버튼)
  const showReceiptBtn = !viewOnly && !editing;
  const showFavoriteBtn = !editing && !viewOnly;
  const showCopyBtn = editing && !!initial && !viewOnly;
  // 전환: 개인 기록 ↔ 그룹 기록, 그룹 기록 → 다른 그룹. 입금 내역·공금 이체·미러 기록(그룹에서 반영된 개인 기록)은 제외
  const currentGroupId = isGroupKind ? groupId : (initial?.group_id || null);
  const showConvertBtn = editing && !!initial && !viewOnly && !isDeposit && !isPooledTransfer && !(!isGroupKind && initial?.origin_type);
  const [convertOpen, setConvertOpen] = useState(false);
  // 공동 총무별 정산 수단·온누리 정보(총무가 공동 총무 결제를 대신 입력할 때 원천 자동 지정)
  const [settleInfo, setSettleInfo] = useState({});
  useEffect(() => {
    const gidForInfo = isGroupExpense && group && isSettlement(group.category) ? group.id : null;
    if (!gidForInfo) return;
    db.groupCoLeaderSettleInfo(gidForInfo).then((rows) => setSettleInfo(Object.fromEntries(rows.map((r) => [r.member_id, r])))).catch(() => {});
  }, [isGroupExpense, group?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [convertGroups, setConvertGroups] = useState(null);
  const openConvert = () => {
    setConvertOpen(true);
    if (!convertGroups) db.listGroups(user.id).then(setConvertGroups).catch(() => setConvertGroups([]));
  };
  const todayStr = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  // 그룹 종류별 새 기록 경로 + 지출만 가능한지 + 내가 기록할 수 있는지
  const convertTarget = (g) => {
    const owner = g.owner_id === user.id;
    if (isSubscription(g.category)) return { path: `/new?group=${g.id}&kind=payment`, expenseOnly: true, allowed: owner };
    if (isSettlement(g.category)) return { path: `/new?group=${g.id}&kind=expense`, expenseOnly: true, allowed: owner };
    if (isPooledFund(g.category)) return { path: `/new?group=${g.id}&kind=pooled-expense`, expenseOnly: true, allowed: owner || !!g.my_co_leader };
    return { path: `/new?group=${g.id}`, expenseOnly: false, allowed: true };
  };
  const convertTo = (path) => {
    if (!initial) return;
    const snapshot = {
      type: initial.type, date: initial.date, amount: initial.amount,
      category_id: initial.category_id, category_name: initial.category_name,
      category_emoji: initial.category_emoji, category_color: initial.category_color,
      source_id: initial.source_id, source_name: initial.source_name,
      to_source_id: initial.to_source_id, to_source_name: initial.to_source_name,
      to_amount: initial.to_amount, to_currency: initial.to_currency,
      content: initial.content, memo: initial.memo, items: initial.items || null,
      input_currency: initial.input_currency, input_amount: initial.input_amount, fx_rate: initial.fx_rate,
      exclude_performance: initial.exclude_performance, onnuri: initial.onnuri,
    };
    const kindOf = isPayment ? 'payment' : isPooledExpense ? 'pooled' : 'tx';
    setConvertOpen(false);
    nav(path, { state: { favorite: snapshot, closeTo: -2, convertFrom: { kind: kindOf, id: initial.id, linkedFeeId: initialLinkedFee?.id || null } } });
  };
  // 즐겨찾기 목록에서 항목을 고르면 지금 보고 있는 이 기록 화면(그룹 결제/입금 등 URL 그대로)으로
  // 돌아와 채워지도록 현재 경로를 함께 넘긴다.
  const openFavorites = () => nav('/favorites', { state: { returnTo: location.pathname + location.search } });
  // 복사: 지금 보고 있는 기록과 같은 내용으로 같은 종류의 새 기록 화면을 오늘 날짜로 띄운다(즐겨찾기
  // 선택 때와 같은 location.state.favorite 경로 재사용 — 날짜가 안 담겨 있어 자동으로 오늘 날짜가 됨).
  // 저장 전까진 실제로 생성되지 않고, 저장/닫기 시 수정 화면을 건너뛰고 그 전 화면으로 돌아간다(-2).
  const copyToNew = () => {
    if (!initial) return;
    let snapshot;
    if (isDeposit) {
      // 입금 내역은 보는 사람 입장(총대=수입, 멤버=지출)의 분류/원천으로 옮기고, 멤버·회차도 함께 복사
      snapshot = isOwner ? {
        type: 'income', category_name: initial.leader_category_name, category_emoji: initial.leader_category_emoji,
        source_name: initial.deposit_source_name,
      } : {
        type: 'expense', category_name: initial.category_name, category_emoji: initial.category_emoji,
        source_name: initial.source_name,
      };
      snapshot = { ...snapshot, amount: initial.amount, content: initial.content, memo: initial.memo, member_id: initial.member_id, periods: initial.periods };
    } else {
      snapshot = {
        type: initial.type, amount: initial.amount,
        category_id: initial.category_id, category_name: initial.category_name,
        category_emoji: initial.category_emoji, category_color: initial.category_color,
        source_id: initial.source_id, source_name: initial.source_name,
        to_source_id: initial.to_source_id, to_source_name: initial.to_source_name,
        content: initial.content, memo: initial.memo, items: initial.items || null,
        periods: initial.periods, member_id: initial.member_id,
      };
    }
    // 같은 종류의 신규 작성 화면: 그룹 특수 kind 는 URL 그대로, 그룹 일반 항목은 그 그룹으로
    // (정산 그룹 결제 내역은 지출 고정), 개인 기록은 /new
    let path = '/new';
    if (isGroupKind || isGroupExpenseKind) path = `/new${location.search}`;
    else if (initial.group_id) path = `/new?group=${initial.group_id}${isSettlement(group?.category) ? '&kind=expense' : ''}`;
    nav(path, { state: { favorite: snapshot, toast: '복사되었습니다', closeTo: -2 } });
  };

  // 공동 총무인데 정산 수단을 아직 정하지 않았으면 그 그룹의 기록 대신 "내 정보"로
  if (group && needsSettleSource(group, myRow)) return <Navigate to={`/groups/${group.id}/me`} replace state={{ forceSettle: true }} />;

  return (
    <div style={{ padding: '44px 0 32px' }}>
      <div className="simple-topbar flat">
        <button className="tb-icon-btn" onClick={() => back()} aria-label="닫기">
          <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
        </button>
        <div className="title">{viewOnly ? '기록 상세' : editing ? '기록 수정' : '기록'}</div>
        {(showReceiptBtn || showFavoriteBtn || showCopyBtn || showConvertBtn) && (
          <div className="topbar-right" style={{ display: 'flex', gap: 8 }}>
            {showFavoriteBtn && (
              <button type="button" className="tb-icon-btn" onClick={openFavorites} aria-label="즐겨찾기">
                <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
              </button>
            )}
            {showCopyBtn && (
              <button type="button" className="tb-icon-btn" onClick={copyToNew} aria-label="복사">
                <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="9" width="13" height="13" rx="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
              </button>
            )}
            {showConvertBtn && (
              <button type="button" className="tb-icon-btn" onClick={openConvert} aria-label="전환">
                <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="17 1 21 5 17 9" /><path d="M3 11V9a4 4 0 0 1 4-4h14" />
                  <polyline points="7 23 3 19 7 15" /><path d="M21 13v2a4 4 0 0 1-4 4H3" />
                </svg>
              </button>
            )}
            {showReceiptBtn && (
              <button
                type="button" className="tb-icon-btn" disabled={scanBusy}
                onClick={() => formRef.current?.openReceiptPicker()} aria-label="영수증으로 채우기"
              >
                {scanBusy ? (
                  <span style={{ width: 13, height: 13, border: '2px solid var(--k-bd-d8d5d0)', borderTopColor: 'var(--k-bd-191722)', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
                ) : (
                  <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                )}
              </button>
            )}
          </div>
        )}
      </div>

      {convertOpen && (
        <div className="catmodal-overlay" onClick={() => setConvertOpen(false)}>
          <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--k-tx-191722)', textAlign: 'center', padding: '6px 0 2px' }}>어디로 전환할까요?</div>
            <div style={{ background: 'var(--k-bg-faf9f8)', borderRadius: 14, maxHeight: '50vh', overflowY: 'auto' }}>
              {(() => {
                const rows = [];
                if (currentGroupId) rows.push({ key: 'me', emoji: '👤', color: 'var(--k-bg-efeef2)', name: '개인 기록', sub: '내 가계부', path: '/new', ok: true });
                for (const g of convertGroups || []) {
                  if (g.id === currentGroupId) continue;
                  if (g.end_date && g.end_date < todayStr) continue; // 종료된 그룹 제외
                  const t = convertTarget(g);
                  if (!t.allowed) continue;
                  const ok = !t.expenseOnly || initial?.type === 'expense';
                  rows.push({ key: g.id, emoji: g.category_emoji || '💸', color: g.color || 'var(--k-bg-efeef2)', name: g.name, sub: ok ? g.category : `${g.category} · 지출 기록만 전환할 수 있어요`, path: t.path, ok });
                }
                if (convertGroups === null) return <div style={{ padding: 16, textAlign: 'center', fontSize: 12.5, color: 'var(--k-tx-a29ead)' }}>불러오는 중…</div>;
                if (!rows.length) return <div style={{ padding: 16, textAlign: 'center', fontSize: 12.5, color: 'var(--k-tx-a29ead)' }}>전환할 수 있는 곳이 없습니다.</div>;
                return rows.map((r, i) => (
                  <button
                    key={r.key} type="button" disabled={!r.ok} onClick={() => convertTo(r.path)}
                    style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', border: 'none', borderTop: i === 0 ? 'none' : '1px solid var(--k-divider)', background: 'transparent', fontFamily: 'inherit', textAlign: 'left', cursor: r.ok ? 'pointer' : 'default', opacity: r.ok ? 1 : 0.45 }}
                  >
                    <span style={{ width: 32, height: 32, flex: 'none', borderRadius: 10, background: r.color, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 15 }}>{r.emoji}</span>
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-tx-191722)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                      <span style={{ fontSize: 11, color: 'var(--k-tx-8b8798)' }}>{r.sub}</span>
                    </span>
                  </button>
                ));
              })()}
            </div>
          </div>
        </div>
      )}

      <div style={{ padding: '6px 0 0' }}>
        {(loading || waitingGroup || (isGroupKind && groupId && !subLoaded)) ? (
          <Spinner />
        ) : error ? (
          <div className="empty">{error}</div>
        ) : isDeposit ? (
          <DepositForm
            key={location.key}
            ref={formRef} onScanBusyChange={setScanBusy}
            favoritePreset={favoritePreset} autoToast={location.state?.toast}
            initial={initial} sub={sub} cats={cats} incomeCats={incomeCats} sources={sources}
            // 공동 총무가 있는 정산 그룹: 총무도 입금한 멤버로 고를 수 있고(공동 총무 결제를 정산), 공동 총무는
            // 본인 결제가 정산 대상인 입금을 다른 멤버(총무 포함) 이름으로 입력
            members={depositMembers} recentExpenses={depositTargets}
            isOwner={isOwner || amCoLeader} onSave={saveDeposit} onSaved={done}
            onDelete={editing ? (async () => { await db.deleteDeposit(initial.id); done(); }) : undefined}
            defaultCategoryName={isSettlement(group?.category) ? '정산' : '구독'}
            showPeriods={!isSettlement(group?.category)}
            groupName={group?.name || ''}
            groupBadge={groupBadge}
            presetMemberId={presetMemberId}
            presetSettleRows={presetSettleRows}
          />
        ) : (
          <TransactionForm
            key={location.key}
            ref={formRef} onScanBusyChange={setScanBusy}
            initial={initial} groupId={(isPayment || isPooledExpense || isPooledTransfer) ? null : groupId} onSaved={cartId ? onCartSaved : convertFrom ? onConvertSaved : done} onClose={() => back(-1)}
            // 장바구니 → 가계부 작성: 구매 예정일이 미정이면 날짜를 비워 두고 직접 고르게(금액은 비우면 0원)
            blankDate={!!cartId && !!location.state?.blankDate}
            fixedType={isPooledExpense ? pooledType : isPooledTransfer ? (poolDir === 'out' ? 'income' : 'expense') : (isPayment || isGroupExpense) ? 'expense' : undefined}
            allowPoolSources={isPooledExpense || isPooledTransfer}
            initialPendingRecurrence={pendingRecurrence}
            defaultCategoryName={isPayment ? (isSettlement(group?.category) ? '정산' : '구독') : undefined}
            // 구독 그룹 결제 내용 기본값 = 그룹명
            defaultContentTemplate={convertFrom ? undefined : (isPayment && !isSettlement(group?.category)) ? (group?.name || undefined) : isPooledTransfer ? `${group?.name || ''} ${poolDir === 'out' ? '출금' : '입금'}` : undefined}
            poolTransfer={isPooledTransfer ? {
              direction: poolDir, onDirection: setPoolDir, sourceId: myPoolSourceId, myMemberId: myGroupMember?.id, lastInTxId,
              personalView: new URLSearchParams(location.search).get('from') === 'ledger',
            } : undefined}
            typeTabs={isPooledExpense ? { value: pooledType, onChange: setPooledType } : undefined}
            // 공금 그룹 이체: 출금 원천 기본값 = 그룹에 지정한 내 출금 수단(총무는 "내 정보", 멤버는 수락 시 지정)
            // 지정한 출금 수단이 없으면 주 정산 수단('settle')
            defaultTransferFromId={isPooledTransfer ? (myGroupMember?.withdraw_source_id || 'settle') : undefined}
            fixedSourceName={isPooledExpense ? (myPoolName || sub?.deposit_source_name) : undefined}
            transferMembers={transferMembers}
            defaultTransferMemberId={defaultTransferMemberId}
            backfillTarget={isPayment ? { target: 'subscription_payment', group_id: groupId } : undefined}
            periodUnit={isPayment && isSubscription(group?.category) ? payUnit : null}
            onSubmit={isPooledExpense ? savePooledExpense : isPooledTransfer ? savePooledTransfer : (isPayment ? savePayment : undefined)}
            showPeriods={isPayment && isSubscription(group?.category)}
            qtyLabel={isPayment && isSubscription(group?.category) ? '회차' : '수량'}
            settlementMembers={settlementSplitMembers}
            initialSettlementSplit={editing ? initialSplit : undefined}
            initialLinkedFee={editing ? initialLinkedFee : undefined}
            groupBadge={(isPayment || effectiveGroupId) ? groupBadge : undefined}
            autoReceiptBase64={autoReceiptBase64}
            autoReceiptMime={autoReceiptMime}
            autoToast={location.state?.toast}
            onDelete={(!groupId && editing && !viewOnly) ? deleteTx : undefined}
            readOnly={viewOnly}
            payerMembers={payerMembers}
            defaultPayerId={myRow?.id}
          />
        )}
      </div>
    </div>
  );
}
