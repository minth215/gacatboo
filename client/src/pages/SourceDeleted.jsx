import { useEffect, useState, useCallback } from 'react';
import { db } from '../lib/db.js';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';
import { DayCardRow } from '../components/TransactionList.jsx';

const TYPE_LABEL = { credit: '신용카드', check: '체크카드', onnuri: '디지털 온누리' };
const kstDate = (ts) => {
  const d = new Date(new Date(ts).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  return d.replaceAll('-', '.');
};

const DUP_MSGS = ['동일 그룹에 동일한 이름의 원천이 존재합니다', '동일한 이름의 원천 그룹이 존재합니다', '반복 항목에서 사용 중이므로 삭제할 수 없습니다'];

// 삭제된 원천(0142): 원천 관리 맨 아래 "삭제된 원천"에서 이동.
// 누르면 복원(기존 설정 그대로), 왼쪽으로 밀면 휴지통 — 완전 삭제
export default function SourceDeleted() {
  const [list, setList] = useState(null);
  const [openId, setOpenId] = useState(null); // 한 번에 하나의 카드만 밀려 있도록
  const [toast, setToast] = useState('');
  const [toastKey, setToastKey] = useState(0);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 2000); return () => clearTimeout(t); }, [toast, toastKey]);
  const load = useCallback(() => db.listDeletedSources().then(setList).catch((e) => { alert(e.message); setList([]); }), []);
  useEffect(() => { load(); }, [load]);

  const restore = async (s) => {
    if (!confirm('복원하시겠습니까?')) return;
    try { await db.restoreSource(s.id); load(); } catch (e) {
      // 같은 원천 그룹에 같은 이름의 원천(0143), 같은 이름의 원천 그룹(0144)이 있으면 복원 불가
      const m = DUP_MSGS.find((x) => (e.message || '').includes(x));
      if (m) { setToast(m); setToastKey((k) => k + 1); } else alert(e.message);
    }
  };
  const purge = async (s) => {
    const msg = s.parent_id == null && s.child_count
      ? `'${s.name}' 및 하위 원천을 완전히 삭제할까요? 삭제하면 복원할 수 없습니다.`
      : `'${s.name}'을(를) 완전히 삭제할까요? 삭제하면 복원할 수 없습니다.`;
    if (!confirm(msg)) return;
    try { await db.purgeSource(s.id); setOpenId(null); load(); } catch (e) {
      const m = DUP_MSGS.find((x) => (e.message || '').includes(x));
      if (m) { setToast(m); setToastKey((k) => k + 1); } else alert(e.message);
    }
  };

  return (
    <div style={{ padding: '44px 0 12px' }}>
      <PageHeader title="삭제된 원천" flat />
      {list == null ? <Spinner /> : list.length === 0 ? (
        <div className="empty empty-center-notabs">삭제된 원천이 없습니다.</div>
      ) : (
        <div className="tx-daygroup" style={{ marginTop: 4 }}>
          {list.map((s, i) => {
            const isGroup = s.parent_id == null;
            const sub = isGroup
              ? ['원천 그룹', TYPE_LABEL[s.group_type], s.child_count ? `원천 ${s.child_count}개 포함` : ''].filter(Boolean).join(' · ')
              : [s.parent_name, s.parent_deleted ? '(삭제된 그룹)' : ''].filter(Boolean).join(' ');
            return (
              <DayCardRow
                key={s.id} index={i} count={list.length} clickable
                isOpen={openId === s.id} onOpenChange={(open) => setOpenId(open ? s.id : null)}
                onTap={() => restore(s)} onDelete={() => purge(s)}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="tx-row-title"><span className="ttext">{s.name}</span></div>
                  <div className="tx-row-sub">{sub || '—'}</div>
                </div>
                <span style={{ flex: 'none', fontSize: 11, color: 'var(--k-tx-a29ead)' }}>{kstDate(s.deleted_at)} 삭제</span>
              </DayCardRow>
            );
          })}
        </div>
      )}
      {toast && <div key={toastKey} className="settle-toast">{toast}</div>}
    </div>
  );
}
