import { useState, useEffect, useCallback } from 'react';
import FxAmount from '../components/FxAmount.jsx';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { db, flatCategories } from '../lib/db.js';
import { fmtNum, monthPillLabel } from '../lib/format.js';
import MembersPanel from '../components/MembersPanel.jsx';
import { formatDate, DayCardRow, tileBg } from '../components/TransactionList.jsx';
import { groupByMonthThenDate } from './SubscriptionGroup.jsx';

// 이체 내역 타일: 입금/출금 고정 이모지·배경
const TF_TILE = { in: { emoji: '📥', bg: '#E5FBF6' }, out: { emoji: '📤', bg: '#FDE8EE' } };

// 공금 그룹 상세 페이지: 공금 관리 / 사용 내역 / 이체 내역 / 멤버
export default function PooledFundGroup({ gid, group, members, isOwner, leaderName, header, reloadMembers, userId }) {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') || 'manage';
  const setTab = useCallback((t) => {
    const next = new URLSearchParams(params);
    next.set('tab', t);
    setParams(next, { replace: true });
  }, [params, setParams]);

  const [expenses, setExpenses] = useState([]);
  const [expenseMembers, setExpenseMembers] = useState([]);
  const [transfers, setTransfers] = useState([]);
  const [openId, setOpenId] = useState(null); // 이체/거래 내역: 한 번에 하나의 카드만 밀려 있도록
  // 거래 내역 타일·원천: 보는 사람 본인의 분류 설정(이모지·색)과 본인이 정한 공금 통장 이름
  const [cats, setCats] = useState([]);
  const [myPoolName, setMyPoolName] = useState('');
  const myPoolId = members.find((m) => m.user_id === userId)?.deposit_source_id ?? null;
  useEffect(() => { db.listCategories().then((tops) => setCats(flatCategories(tops))).catch(() => {}); }, []);
  useEffect(() => {
    if (!myPoolId) return;
    db.listSources().then(({ flat }) => setMyPoolName(flat.find((x) => x.id === myPoolId)?.name || '')).catch(() => {});
  }, [myPoolId]);

  const loadExpenses = useCallback(() => {
    db.listPooledFundExpenses(gid).then((rows) => {
      setExpenses(rows);
      db.listPooledFundExpenseMembers(rows.map((r) => r.id)).then(setExpenseMembers).catch(() => setExpenseMembers([]));
    }).catch(() => setExpenses([]));
  }, [gid]);
  const loadTransfers = useCallback(() => {
    db.listPooledFundTransfers(gid).then(setTransfers).catch(() => setTransfers([]));
  }, [gid]);
  useEffect(() => { loadExpenses(); }, [loadExpenses]);
  useEffect(() => { loadTransfers(); }, [loadTransfers]);

  // 이체: 입금(+)·출금(-, 공금 통장에서 멤버에게 돌려준 돈)
  const signed = (t) => (t.direction === 'out' ? -1 : 1) * Number(t.amount);
  const totalTransferred = transfers.reduce((s, t) => s + signed(t), 0);
  // 거래 내역: 지출(공금 사용)·수입(이체 외 공금 수익, 0136)
  const isIncome = (e) => e.type === 'income';
  const incomeIds = new Set(expenses.filter(isIncome).map((e) => e.id));
  const totalIncome = expenses.filter(isIncome).reduce((s, e) => s + Number(e.amount), 0);
  const totalUsed = expenses.filter((e) => !isIncome(e)).reduce((s, e) => s + Number(e.amount), 0);
  const totalFund = totalTransferred + totalIncome;
  const remaining = totalFund - totalUsed;

  const memberStats = members.map((m) => {
    const transferred = transfers.filter((t) => t.member_id === m.id).reduce((s, t) => s + signed(t), 0);
    const mine = expenseMembers.filter((x) => x.member_id === m.id);
    const used = mine.filter((x) => !incomeIds.has(x.expense_id)).reduce((s, x) => s + Number(x.amount), 0);
    const income = mine.filter((x) => incomeIds.has(x.expense_id)).reduce((s, x) => s + Number(x.amount), 0);
    const mt = transfers.filter((t) => t.member_id === m.id);
    const depositIn = mt.filter((t) => t.direction !== 'out').reduce((s, t) => s + Number(t.amount), 0);
    const withdrawOut = mt.filter((t) => t.direction === 'out').reduce((s, t) => s + Number(t.amount), 0);
    return { ...m, transferred, used, income, depositIn, withdrawOut, remaining: transferred + income - used };
  });

  const myMemberId = members.find((m) => m.user_id === userId)?.id;
  // 거래 내역은 총무·공동 총무만 입력·수정·삭제(0140)
  const canWriteExp = isOwner || members.some((m) => m.user_id === userId && m.co_leader && m.role !== 'owner');
  const mineT = (t) => myMemberId != null && t.member_id === myMemberId;
  const removeExpense = async (e) => {
    if (!confirm('이 거래 내역을 삭제할까요?')) return;
    try { await db.deletePooledFundExpense(e.id); loadExpenses(); } catch (err) { alert(err.message); }
  };
  const removeTransfer = async (t) => {
    if (!confirm('이 이체 내역을 삭제할까요?')) return;
    try { await db.deletePooledFundTransfer(t.id); loadTransfers(); } catch (err) { alert(err.message); }
  };

  return (
    <div style={{ padding: '88px 0 12px' }}>
      {header}

      <div className="underline-tabs">
        <button className={tab === 'manage' ? 'active' : ''} onClick={() => setTab('manage')}>공금 관리</button>
        <button className={tab === 'expenses' ? 'active' : ''} onClick={() => setTab('expenses')}>거래 내역</button>
        <button className={tab === 'transfers' ? 'active' : ''} onClick={() => setTab('transfers')}>이체 내역</button>
        <button className={tab === 'members' ? 'active' : ''} onClick={() => setTab('members')}>멤버</button>
      </div>

      {tab === 'manage' && (
        <div style={{ paddingTop: 14 }}>
          <div className="summary-card">
            <div className="col"><div className="lbl">총 금액</div><div className="val income">{fmtNum(totalFund)}</div></div>
            <div className="divider" />
            <div className="col"><div className="lbl">사용 금액</div><div className="val expense">{fmtNum(totalUsed)}</div></div>
            <div className="divider" />
            <div className="col"><div className="lbl">잔여 금액</div><div className="val">{fmtNum(remaining)}</div></div>
          </div>
          {memberStats.length === 0 ? <div className="empty">멤버가 없습니다.</div> : memberStats.map((m) => (
            <div key={m.id} className="tx-daycard" style={{ borderRadius: 16, padding: '14px 16px', marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-191722)' }}>{m.nickname}</span>
                  {m.role === 'owner' && <span style={{ fontSize: 9, fontWeight: 700, color: '#FF3B5C', background: 'linear-gradient(90deg,#FDE2E8,#FFE9D6)', borderRadius: 999, padding: '2px 7px' }}>{leaderName}</span>}
                  {m.role !== 'owner' && m.co_leader && <span style={{ fontSize: 9, fontWeight: 700, color: '#FF3B5C', background: 'linear-gradient(90deg,#FDE2E8,#FFE9D6)', borderRadius: 999, padding: '2px 7px', whiteSpace: 'nowrap' }}>공동 {leaderName}</span>}
                  {m.role !== 'owner' && !m.is_account && <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--k-tx-8b8798)', background: 'var(--k-bg-f4f2f0)', borderRadius: 999, padding: '2px 6px' }}>외부</span>}
                </div>
                <span style={{ fontSize: 13.25, fontWeight: 700, color: 'var(--k-tx-191722)' }}>{fmtNum(m.remaining)}</span>
              </div>
              <div style={{ marginTop: 6, fontSize: 10.75, color: 'var(--k-tx-a29ead)' }}>
                {/* 그 멤버의 공금 통장 입금·출금 합계 */}
                {fmtNum(m.depositIn)} 원 입금{' · '}{fmtNum(m.withdrawOut)} 원 출금
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'expenses' && (
        <>
          {expenses.length === 0 ? <div className="empty empty-center-notabs">거래 내역이 없습니다.</div> : groupByMonthThenDate(expenses).map(([mo, dateGroups]) => (
            <div key={mo}>
              <div className="month-pill-wrap" style={{ margin: '16px 0 8px' }}><span className="month-pill">{monthPillLabel(mo)}</span></div>
              {dateGroups.map(([date, items]) => {
                const net = items.reduce((sum, e) => sum + (isIncome(e) ? 1 : -1) * Number(e.amount), 0);
                return (
                  <div key={date}>
                    <div style={{ margin: '18px 0 9px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 16px 0 8px' }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>{formatDate(date)}</span>
                      <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--k-tx-8b8798)' }}>{net < 0 ? '-' : '+'}{fmtNum(Math.abs(net))}</span>
                    </div>
                    <div className="tx-daygroup">
                      {items.map((e, i) => {
                        const inc = isIncome(e);
                        const catName = e.category_name || '';
                        const ownCat = cats.find((c) => c.type === (inc ? 'income' : 'expense') && c.name === catName);
                        const emoji = ownCat?.emoji || e.category_emoji || '';
                        return (
                          <DayCardRow
                            key={e.id} index={i} count={items.length}
                            isOpen={openId === `e${e.id}`} onOpenChange={(open) => setOpenId(open ? `e${e.id}` : null)}
                            clickable onTap={() => nav(`/tx/${e.id}?group=${gid}&kind=pooled-expense`)}
                            onDelete={canWriteExp ? () => removeExpense(e) : undefined}
                          >
                            <span className="tx-tile" style={{ background: ownCat?.color || (emoji ? tileBg(catName) : 'var(--k-bg-f2f1f5)') }}>{emoji || (inc ? '💰' : '💸')}</span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div className="tx-row-title"><span className="ttext">{e.content || catName || (inc ? '공금 수입' : '공금 사용')}</span></div>
                              {/* 분류 · 원천(공금 통장 — 내가 정한 이름) */}
                              <div className="tx-row-sub">{[catName || (inc ? '수입' : '지출'), myPoolName].filter(Boolean).join(' · ')}</div>
                            </div>
                            <FxAmount row={e} sign={inc ? '+' : '-'} color={inc ? 'var(--income)' : 'var(--expense)'} />
                          </DayCardRow>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
          {canWriteExp && (
          <button className="fab" onClick={() => nav(`/new?group=${gid}&kind=pooled-expense`)} aria-label="추가">
            <svg width="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          </button>
          )}
        </>
      )}

      {tab === 'transfers' && (
        <>
          {transfers.length === 0 ? <div className="empty empty-center-notabs">이체 내역이 없습니다.</div> : groupByMonthThenDate(transfers).map(([mo, dateGroups]) => (
            <div key={mo}>
              <div className="month-pill-wrap" style={{ margin: '16px 0 8px' }}><span className="month-pill">{monthPillLabel(mo)}</span></div>
              {dateGroups.map(([date, items]) => {
                const net = items.reduce((sum, t) => sum + signed(t), 0);
                return (
                  <div key={date}>
                    <div style={{ margin: '18px 0 9px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 16px 0 8px' }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>{formatDate(date)}</span>
                      <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--k-tx-8b8798)' }}>{net < 0 ? '-' : '+'}{fmtNum(Math.abs(net))}</span>
                    </div>
                    <div className="tx-daygroup">
                      {items.map((t, i) => {
                        const out = t.direction === 'out';
                        const tile = TF_TILE[out ? 'out' : 'in'];
                        const label = out ? '출금' : '입금';
                        // 입/출금 원천(멤버 개인 원천)은 본인 기록에서만
                        const own = mineT(t);
                        const srcName = own ? (out ? t.to_source_name : t.from_source_name) : '';
                        return (
                          <DayCardRow
                            key={t.id} index={i} count={items.length}
                            isOpen={openId === t.id} onOpenChange={(open) => setOpenId(open ? t.id : null)}
                            clickable onTap={() => nav(`/tx/${t.id}?group=${gid}&kind=pooled-transfer`)}
                            onDelete={(isOwner || own) ? () => removeTransfer(t) : undefined}
                          >
                            <span className="tx-tile" style={{ background: tile.bg }}>{tile.emoji}</span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div className="tx-row-title">
                                <span className="ttext">{t.content || label} - {t.member?.nickname || '멤버'}</span>
                              </div>
                              <div className="tx-row-sub">{[label, srcName].filter(Boolean).join(' · ')}</div>
                            </div>
                            <FxAmount row={t} sign={out ? '-' : '+'} color={out ? 'var(--expense)' : 'var(--income)'} />
                          </DayCardRow>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
          <button className="fab" onClick={() => nav(`/new?group=${gid}&kind=pooled-transfer`)} aria-label="추가">
            <svg width="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          </button>
        </>
      )}

      {tab === 'members' && (
        <MembersPanel groupId={gid} members={members} isOwner={isOwner} leaderName={leaderName} onReload={reloadMembers} />
      )}
    </div>
  );
}
