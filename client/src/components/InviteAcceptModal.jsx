import { useState } from 'react';
import { db } from '../lib/db.js';
import { primarySettleSource } from '../lib/sourceFilter.js';

const fieldStyle = { fontFamily: 'inherit', fontSize: 13.75, color: 'var(--k-tx-191722)', background: 'var(--k-bg-faf9f8)', border: '1.5px solid var(--k-bd-efeef2)', borderRadius: 14, padding: '14px 16px', outline: 'none', width: '100%', boxSizing: 'border-box' };

// 그룹 초대 수락 모달(알림 페이지·그룹 페이지 공용): 그룹 내 닉네임(총무/총대가 정한 이름이 기본)과
// 출금 수단(주 정산 수단 → 주 결제 수단이 기본)을 정하고 입장.
// const [openAccept, acceptEl] = useInviteAccept({ onAccepted: (memberId) => … })
// openAccept(memberId)
export function useInviteAccept({ onAccepted } = {}) {
  const [state, setState] = useState(null); // { memberId, groupName, nickname, sourceId }
  const [tree, setTree] = useState([]);
  const [busy, setBusy] = useState(false);
  const open = async (memberId) => {
    if (!memberId || busy) return;
    try {
      const [info, { tree: t, flat }] = await Promise.all([db.getGroupInviteInfo(memberId), db.listSources()]);
      setTree(t);
      const primary = primarySettleSource(flat) || flat.find((x) => x.parent_id != null && x.is_primary_payment);
      setState({ memberId, groupName: info?.group_name || '', nickname: info?.nickname || '', sourceId: primary ? String(primary.id) : '' });
    } catch (e) { alert(e.message); }
  };
  const submit = async () => {
    const { memberId, nickname, sourceId } = state;
    if (!nickname.trim()) return alert('닉네임을 입력하세요.');
    if (!sourceId) return alert('출금 수단을 선택하세요.');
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
          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>출금 수단 <span style={{ color: '#FF3B5C' }}>*</span></span>
          {/* 입금 내역에서 내 쪽 원천으로 들어갈 수단(원천 그룹 아래 세부 항목) */}
          <select value={state.sourceId} onChange={(e) => setState((a) => ({ ...a, sourceId: e.target.value }))} style={{ ...fieldStyle, color: state.sourceId ? 'var(--k-tx-191722)' : 'var(--k-tx-a29ead)' }}>
            <option value="">출금 수단 선택</option>
            {tree.filter((t) => t.children?.length).map((t) => (
              <optgroup key={t.id} label={t.name}>
                {t.children.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </optgroup>
            ))}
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
