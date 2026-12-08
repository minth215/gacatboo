import { useEffect, useState, useCallback } from 'react';
import { db } from '../lib/db.js';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';

const TYPE_LABEL = { credit: '신용카드', check: '체크카드', onnuri: '디지털 온누리' };
const kstDate = (ts) => {
  const d = new Date(new Date(ts).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  return d.replaceAll('-', '.');
};

// 삭제된 원천(0142): 원천 관리 맨 아래 "삭제된 원천"에서 이동. 누르면 복원(기존 설정 그대로)
export default function SourceDeleted() {
  const [list, setList] = useState(null);
  const load = useCallback(() => db.listDeletedSources().then(setList).catch((e) => { alert(e.message); setList([]); }), []);
  useEffect(() => { load(); }, [load]);

  const restore = async (s) => {
    if (!confirm('복원하시겠습니까?')) return;
    try { await db.restoreSource(s.id); load(); } catch (e) { alert(e.message); }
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
              <div
                key={s.id} className="tx-row" onClick={() => restore(s)}
                style={{ cursor: 'pointer', borderTop: i > 0 ? '1px solid var(--k-divider)' : 'none', background: 'var(--k-bg-fff)', borderRadius: list.length === 1 ? 20 : i === 0 ? '20px 20px 0 0' : (i === list.length - 1 ? '0 0 20px 20px' : 0), boxShadow: '0 4px 16px rgb(var(--k-sh) / calc(.05 * var(--k-sha)))' }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="tx-row-title"><span className="ttext">{s.name}</span></div>
                  <div className="tx-row-sub">{sub || '—'}</div>
                </div>
                <span style={{ flex: 'none', fontSize: 11, color: 'var(--k-tx-a29ead)' }}>{kstDate(s.deleted_at)} 삭제</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
