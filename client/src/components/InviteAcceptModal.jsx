import { useEffect, useState } from 'react';
import { leaderLabel } from '../lib/format.js';
import { db } from '../lib/db.js';
import { primarySettleSource } from '../lib/sourceFilter.js';
import { useNavigate } from 'react-router-dom';
import { saveFormDraft, takeFormDraft } from '../lib/formDraft.js';

const fieldStyle = { fontFamily: 'inherit', fontSize: 13.75, color: 'var(--k-tx-191722)', background: 'var(--k-bg-faf9f8)', border: '1.5px solid var(--k-bd-efeef2)', borderRadius: 14, padding: '14px 16px', outline: 'none', width: '100%', boxSizing: 'border-box' };

// 그룹 초대 수락 모달(알림 페이지·그룹 페이지 공용): 그룹 내 닉네임(총무/총대가 정한 이름이 기본)과
// 송금 수단(주 정산 수단 → 주 결제 수단이 기본)을 정하고 입장.
// const [openAccept, acceptEl] = useInviteAccept({ onAccepted: (memberId) => … })
// openAccept(memberId)
export function useInviteAccept({ onAccepted } = {}) {
  const [state, setState] = useState(null); // { memberId, groupName, nickname, sourceId }
  const [tree, setTree] = useState([]);
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();
  const open = async (memberId, keep = null) => {
    if (!memberId || busy) return;
    try {
      const [info, { tree: t, flat }] = await Promise.all([db.getGroupInviteInfo(memberId), db.listSources()]);
      // 공금 통장(총무 통장·멤버 사본)은 공금 그룹 안에서만 쓰므로 송금 수단 선택지에서 제외
      const isPool = (x) => !!(x.pool_group_id || x.pool_origin_id);
      setTree(t.map((g) => ({ ...g, children: (g.children || []).filter((c) => !isPool(c)) })));
      const ok = flat.filter((x) => !isPool(x));
      const primary = primarySettleSource(ok) || ok.find((x) => x.parent_id != null && x.is_primary_payment);
      setState({ memberId, groupName: info?.group_name || '', category: info?.category || '', nickname: info?.nickname || '', sourceId: primary ? String(primary.id) : '', ...(keep || {}) });
    } catch (e) { alert(e.message); }
  };
  // 송금 수단 "편집"(원천 관리)에 다녀오면 입력하던 닉네임·송금 수단 그대로 모달을 다시 띄움
  useEffect(() => {
    const d = takeFormDraft('inviteAccept');
    if (d?.memberId) open(d.memberId, { nickname: d.nickname, sourceId: d.sourceId });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const goEditSources = () => {
    saveFormDraft('inviteAccept', { memberId: state.memberId, nickname: state.nickname, sourceId: state.sourceId });
    setState(null);
    nav('/settings/sources');
  };
  const submit = async () => {
    const { memberId, nickname, sourceId } = state;
    if (!nickname.trim()) return alert('닉네임을 입력하세요.');
    if (!sourceId) return alert('송금 수단을 선택하세요.');
    setBusy(true);
    try {
      await db.acceptGroupInvite(memberId, nickname.trim(), sourceId);
      setState(null);
      onAccepted?.(memberId);
    } catch (e) { alert(e.message); }
    finally { setBusy(false); }
  };
  const el = state ? (
    <div className="catmodal-overlay" onClick={() => setState(null)}>
      <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--k-tx-191722)' }}>{state.groupName || '그룹'} 입장</div>
          <button aria-label="닫기" onClick={() => setState(null)} className="catmodal-icon-btn">
            <svg width="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
          </button>
        </div>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>닉네임</span>
          <input type="text" value={state.nickname} placeholder="그룹 내에서 보일 닉네임" onChange={(e) => setState((a) => ({ ...a, nickname: e.target.value }))} style={fieldStyle} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>송금 수단 <span style={{ color: '#FF3B5C' }}>*</span></span>
          {/* 입금 내역에서 내 쪽 원천으로 들어갈 수단(원천 그룹 아래 세부 항목) */}
          <span style={{ fontSize: 11, color: 'var(--k-tx-a29ead)', marginTop: -3 }}>{state.category === '공금' ? '공금 통장에 송금할 수단을 선택해 주세요' : '정산 시 송금할 수단을 선택해 주세요'}</span>
          <select value={state.sourceId} onChange={(e) => { if (e.target.value === '__edit__') { goEditSources(); return; } const v = e.target.value; setState((a) => ({ ...a, sourceId: v })); }} style={{ ...fieldStyle, color: state.sourceId ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)' }}>
            <option value="">송금 수단 선택</option>
            {tree.filter((t) => t.children?.length).map((t) => (
              <optgroup key={t.id} label={t.name}>
                {t.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </optgroup>
            ))}
            <option value="__edit__">편집</option>
          </select>
        </label>
        <button type="button" className="btn-ink-pill" style={{ marginTop: 0, height: 44, fontSize: 14 }} disabled={busy || !state.nickname.trim() || !state.sourceId} onClick={submit}>
          {busy ? '입장 중…' : '입장하기'}
        </button>
      </div>
    </div>
  ) : null;
  return [open, el, busy];
}

// 그룹 초대 수락/거절 모달(그룹 페이지 초대 카드·알림 페이지 초대장 공용): 그룹 이모지·그룹명·카테고리,
// 총무/총대 배지 + 그룹 닉네임(내 친구 목록에 있는 회원이면 친구 이름·아이디), 왼쪽 수락 / 오른쪽 거절.
// invite: { member_id, name, category, category_emoji, color, owner_nickname, owner_id }
export function InviteDecisionModal({ invite, busy, onAccept, onDecline, onClose }) {
  const [friends, setFriends] = useState([]);
  useEffect(() => { db.listFriends().then(setFriends).catch(() => {}); }, []);
  const f = friends.find((x) => x.friend_user_id && x.friend_user_id === invite.owner_id);
  const btn = (primary) => ({ flex: 1, height: 44, border: 'none', borderRadius: 999, fontFamily: 'inherit', fontWeight: 700, fontSize: 14, cursor: 'pointer', background: primary ? 'var(--k-bg-191722)' : 'var(--k-bg-f4f2f0)', color: primary ? 'var(--k-onink-fff)' : 'var(--k-tx-191722)' });
  return (
    <div className="catmodal-overlay" onClick={onClose}>
      <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ width: 48, height: 48, borderRadius: 14, background: invite.color || 'var(--k-bg-f4f2f0)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 22, flex: 'none' }}>{invite.category_emoji || '💸'}</span>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <span style={{ fontSize: 15, fontWeight: 800, color: 'var(--k-tx-191722)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{invite.name}</span>
              {invite.category && <span style={{ flex: 'none', fontSize: 10, fontWeight: 700, color: 'var(--k-tx-6c6779)', background: 'var(--k-bg-f4f2f0)', borderRadius: 999, padding: '2px 8px' }}>{invite.category}</span>}
            </div>
            {invite.owner_nickname && (
              <span style={{ fontSize: 12, color: 'var(--k-tx-6c6779)', lineHeight: 1.4, wordBreak: 'break-word' }}>
                <span style={{ fontSize: 9, fontWeight: 700, color: '#FF3B5C', background: 'linear-gradient(90deg,#FDE2E8,#FFE9D6)', borderRadius: 999, padding: '2px 7px', marginRight: 5, verticalAlign: 1 }}>{leaderLabel(invite.category)}</span>
                {invite.owner_nickname}
                {f && <span style={{ marginLeft: 5, fontSize: 10.5, color: 'var(--k-tx-b6b2c0)' }}>친구로 등록된 회원입니다 ({f.nickname}{f.friend?.username ? ` @${f.friend.username}` : ''})</span>}
              </span>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" disabled={busy} onClick={onAccept} style={btn(true)}>수락</button>
          <button type="button" disabled={busy} onClick={onDecline} style={btn(false)}>거절</button>
        </div>
      </div>
    </div>
  );
}
