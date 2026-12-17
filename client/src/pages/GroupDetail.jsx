import { useEffect, useState, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams, Navigate } from 'react-router-dom';
import { db } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { isSubscription, isPooledFund, leaderLabel } from '../lib/format.js';
import TransactionList from '../components/TransactionList.jsx';
import MembersPanel from '../components/MembersPanel.jsx';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';
import SubscriptionGroup, { DepositsTab, SettlementTab } from './SubscriptionGroup.jsx';
import PooledFundGroup from './PooledFundGroup.jsx';

// 공동 총무(정산 그룹)인데 정산 수단을 아직 정하지 않았는지
export const needsSettleSource = (group, me) => !!group && group.category === '정산' && !!me && me.role !== 'owner' && !!me.co_leader && !me.pending && !me.settle_source_id;

export default function GroupDetail() {
  const { id } = useParams();
  const gid = Number(id);
  const nav = useNavigate();
  const { user } = useAuth();
  const [group, setGroup] = useState(null);
  const [members, setMembers] = useState([]);
  const [gearOpen, setGearOpen] = useState(false); // 총무/총대 톱니바퀴 드롭다운

  const loadGroup = useCallback(() => {
    db.getGroup(gid).then(({ group, members }) => { setGroup(group); setMembers(members); })
      .catch((e) => { alert(e.message); nav('/groups'); });
  }, [gid, nav]);
  useEffect(() => { loadGroup(); }, [loadGroup]);

  if (!group) return <Spinner />;

  // 공동 총무로 지정됐는데 정산 수단이 없으면: 그룹의 다른 메뉴 대신 "내 정보"에서 먼저 지정
  const meRow = members.find((m) => m.user_id === user.id);
  if (needsSettleSource(group, meRow)) return <Navigate to={`/groups/${gid}/me`} replace state={{ forceSettle: true }} />;

  const isOwner = group.owner_id === user.id;
  const myMember = members.find((m) => m.user_id === user.id && !m.pending);
  const leaderName = leaderLabel(group.category);

  const header = (
    <PageHeader title={group.name} flat right={(isOwner || myMember) && (
      // 총무/총대: "내 정보 / 그룹 정보" 드롭다운, 일반 멤버: 바로 내 멤버 정보 수정(닉네임·출금 수단·탈퇴)
      <div style={{ position: 'relative' }}>
      <button className="tb-icon-btn" onClick={() => (isOwner ? setGearOpen((v) => !v) : nav(`/groups/${gid}/me`))} aria-label={isOwner ? '설정 메뉴' : '내 정보'}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      {isOwner && gearOpen && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 40 }} onClick={() => setGearOpen(false)} />
          <div style={{ position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 41, minWidth: 120, background: 'var(--k-bg-fff)', borderRadius: 14, boxShadow: '0 8px 24px rgb(var(--k-sh) / calc(.16 * var(--k-sha)))', padding: 6 }}>
            {[['내 정보', `/groups/${gid}/me`], ['그룹 정보', `/groups/${gid}/edit`]].map(([label, to]) => (
              <button
                key={to} type="button" onClick={() => { setGearOpen(false); nav(to); }}
                style={{ display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'transparent', borderRadius: 10, padding: '10px 12px', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 600, color: 'var(--k-tx-191722)', cursor: 'pointer' }}
              >{label}</button>
            ))}
          </div>
        </>
      )}
      </div>
    )} />
  );

  if (isSubscription(group.category)) {
    return (
      <SubscriptionGroup
        gid={gid} group={group} members={members} isOwner={isOwner} leaderName={leaderName}
        header={header} reloadMembers={loadGroup}
      />
    );
  }

  if (isPooledFund(group.category)) {
    return (
      <PooledFundGroup
        gid={gid} group={group} members={members} isOwner={isOwner} leaderName={leaderName}
        header={header} reloadMembers={loadGroup} userId={user.id}
      />
    );
  }

  // 그 밖의 그룹은 정산 그룹(그룹은 정산·구독·공금 세 가지)
  return <SettlementGroup gid={gid} group={group} members={members} isOwner={isOwner} leaderName={leaderName} header={header} nav={nav} user={user} reloadMembers={loadGroup} />;
}

// ---------- 정산 그룹 (정산 현황 / 결제 내역 / 입금 내역 / 멤버) ----------
function SettlementGroup({ gid, group, members, isOwner, leaderName, header, nav, user, reloadMembers }) {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') || 'settlement';
  const setTab = useCallback((t) => {
    const next = new URLSearchParams(params);
    next.set('tab', t);
    setParams(next, { replace: true });
  }, [params, setParams]);
  const [allTxs, setAllTxs] = useState([]);
  const [deposits, setDeposits] = useState([]);
  const [sub, setSub] = useState(null);

  const myMember = members.find((m) => m.user_id === user.id && m.role !== 'owner');
  // 공동 총무(0121): 본인이 결제자인 결제 내역 입력·수정·삭제
  const amCoLeader = !!myMember?.co_leader;
  const canLead = isOwner || amCoLeader;

  const loadTxs = useCallback(() => {
    db.listGroupTransactionsAll(gid).then(setAllTxs).catch(() => setAllTxs([]));
  }, [gid]);
  const loadDep = useCallback(() => {
    db.listDeposits(gid).then(setDeposits).catch(() => setDeposits([]));
  }, [gid]);
  useEffect(() => { loadTxs(); }, [loadTxs]);
  useEffect(() => { loadDep(); }, [loadDep]);
  useEffect(() => {
    db.getGroupDepositSource(gid).then(setSub).catch(() => setSub(null));
  }, [gid]);

  const canEdit = () => true;
  const removeTx = async (t) => {
    if (!confirm('이 항목을 삭제할까요?')) return;
    try { await db.deleteTransaction(t.id); loadTxs(); } catch (e) { alert(e.message); }
  };
  const paidTxs = allTxs.filter((t) => t.type === 'expense');

  return (
    <div style={{ padding: '88px 0 12px' }}>
      {header}

      <div className="underline-tabs">
        <button className={tab === 'settlement' ? 'active' : ''} onClick={() => setTab('settlement')}>정산 현황</button>
        <button className={tab === 'ledger' ? 'active' : ''} onClick={() => setTab('ledger')}>결제 내역</button>
        <button className={tab === 'deposits' ? 'active' : ''} onClick={() => setTab('deposits')}>입금 내역</button>
        <button className={tab === 'members' ? 'active' : ''} onClick={() => setTab('members')}>멤버</button>
      </div>

      {tab === 'ledger' && (
        <>
          {/* 정산 그룹 결제 내역: 일반 멤버는 조회만(삭제·추가 불가, 원천 숨김, 눌러서 기록 상세) */}
          <TransactionList
            transactions={allTxs} canEdit={canEdit} onEdit={(t) => nav(`/tx/${t.id}`)}
            onDelete={isOwner ? removeTx : amCoLeader ? ((t) => (Number(t.payer_member_id) === myMember.id ? removeTx(t) : alert('본인이 결제한 내역만 삭제할 수 있어요.'))) : undefined}
            hideSource={!isOwner}
            groupByMonth groupTint={false} emptyText="결제 내역이 없습니다." emptyCenter
          />
          {canLead && (
          <button className="fab" onClick={() => nav(`/new?group=${gid}&kind=expense`)} aria-label="추가">
            <svg width="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          </button>
          )}
        </>
      )}

      {tab === 'deposits' && (
        <DepositsTab gid={gid} deposits={deposits} isOwner={isOwner} myMember={myMember} loadDep={loadDep} nav={nav} showPeriods={false} emptyCenter coLeader={amCoLeader} />
      )}

      {tab === 'settlement' && (
        <SettlementTab
          gid={gid} group={group} members={members} isOwner={isOwner} userId={user.id}
          payments={paidTxs} deposits={deposits} reloadMembers={reloadMembers} loadDep={loadDep} sub={sub}
        />
      )}

      {tab === 'members' && (
        <MembersPanel groupId={gid} members={members} isOwner={isOwner} leaderName={leaderName} onReload={reloadMembers} />
      )}
    </div>
  );
}
