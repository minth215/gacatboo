import { useEffect, useState, useCallback } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { db } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { useDragReorder } from '../lib/useDragReorder.js';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';
import { tileBg, DayCardRow } from '../components/TransactionList.jsx';
import { CategoryFields, IS_SETTLE, LOCKED, DUP_MSGS, dupMsgOf } from './CategoryManage.jsx';

// 분류 수정 페이지(0145): 위쪽은 예전 수정 모달과 같은 분류 설정, 아래는 소분류 목록(추가·수정·삭제·순서)
//   · /settings/categories/:type/:id, 관리자 분류 기본값은 /admin/defaults/categories/:type/:id (admin)
//   · 고정 항목(수입 "정산" 등)은 소분류를 둘 수 없음(이름으로 찾는 분류라서)
export default function CategoryEdit({ admin = false }) {
  const { type, id } = useParams();
  const nav = useNavigate();
  const { user } = useAuth();
  const api = admin ? {
    list: (t) => db.listDefaultCategories(t),
    addSub: (name, parentId) => db.addDefaultCategory(type, name, '', '', false, parentId),
    update: (cid, patch) => db.updateDefaultCategory(cid, patch),
    remove: (cid) => db.deleteDefaultCategory(cid),
    reorder: (ids) => db.reorderDefaultCategories(ids),
  } : {
    list: (t) => db.listCategories(t),
    addSub: (name, parentId) => db.addCategory(user.id, type, name, '', '', parentId),
    update: (cid, patch) => db.updateCategory(cid, patch),
    remove: (cid) => db.deleteCategory(cid),
    reorder: (ids) => db.reorderCategories(ids),
  };
  const kind = { income: '수입', expense: '지출', transfer: '이체' }[type] || '';
  const [cat, setCat] = useState(undefined); // undefined=불러오는 중, null=없음
  const [editor, setEditor] = useState(null);
  const [subs, setSubs] = useState([]);
  const [subEditor, setSubEditor] = useState(null); // null | { id?, name }
  const [openId, setOpenId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [toastKey, setToastKey] = useState(0);
  const showToast = (m) => { setToast(m); setToastKey((k) => k + 1); };
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 2000); return () => clearTimeout(t); }, [toast, toastKey]);

  const load = useCallback(async (initEditor = false) => {
    try {
      const tops = await api.list(type);
      const c = tops.find((x) => String(x.id) === String(id)) || null;
      setCat(c);
      setSubs(c?.children || []);
      if (c && initEditor) {
        setEditor({ id: c.id, locked: LOCKED(c, type), settle: IS_SETTLE(c, type), name: c.name, emoji: c.emoji || '', color: c.color || tileBg(c.name) });
      }
    } catch (e) { alert(e.message); setCat(null); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, id, admin]);
  useEffect(() => { load(true); }, [load]);

  // 이름 입력 잠금: 사용자는 고정 항목, 관리자는 "정산"만
  const nameDisabled = !!editor && (admin ? editor.settle : editor.locked);
  // 소분류: 고정 항목이 아닐 때만
  const canHaveSubs = !!editor && !editor.settle && !(cat && LOCKED(cat, type));

  const save = async () => {
    const name = editor.name.trim();
    if (!name) return alert('분류 이름을 입력하세요.');
    if (busy) return;
    setBusy(true);
    try {
      // 같은 유형 안에 같은 이름의 분류는 안 됨(0147)
      if (!nameDisabled && name !== cat.name) {
        const tops = await api.list(type);
        if (tops.some((c) => c.name === name && c.id !== cat.id)) { showToast(DUP_MSGS[0]); setBusy(false); return; }
      }
      await api.update(editor.id, {
        ...(nameDisabled ? {} : { name }), emoji: editor.emoji, color: editor.color,
        ...(admin ? { locked: editor.settle || !!editor.locked } : {}),
      });
      nav(-1);
    } catch (e) { const m = dupMsgOf(e); if (m) showToast(m); else alert(e.message); setBusy(false); }
  };

  const saveSub = async () => {
    const name = subEditor.name.trim();
    if (!name) return;
    if (subs.some((x) => x.name === name && x.id !== subEditor.id)) return showToast('동일한 이름의 소분류가 존재합니다');
    try {
      if (subEditor.id) await api.update(subEditor.id, { name });
      else await api.addSub(name, cat.id);
      setSubEditor(null);
      load();
    } catch (e) { const m = dupMsgOf(e); if (m) showToast(m); else alert(e.message); }
  };
  const delSub = async (x) => {
    if (!confirm(`'${x.name}' 소분류를 삭제할까요?`)) return;
    try { await api.remove(x.id); setOpenId(null); load(); } catch (e) { alert(e.message); }
  };
  const { dragId, setRowRef, startDrag } = useDragReorder(subs, setSubs, async (ids) => {
    try { await api.reorder(ids); } catch (e) { alert(e.message); load(); }
  });

  if (cat === undefined || (cat && !editor)) return <Spinner />;
  if (!cat) return <div className="empty">분류를 찾을 수 없습니다.</div>;

  return (
    <div style={{ padding: '44px 0 24px' }}>
      <PageHeader title={`${kind} 분류 수정`} flat />

      <div className="catmodal-sheet" style={{ marginTop: 14, boxShadow: '0 4px 16px rgb(var(--k-sh) / calc(.05 * var(--k-sha)))' }}>
        <CategoryFields editor={editor} setEditor={setEditor} nameDisabled={nameDisabled} admin={admin} onEnter={save} autoFocus={false} />
        <button className="btn-ink-pill" style={{ marginTop: 4 }} disabled={busy} onClick={save}>{busy ? '저장 중…' : '저장'}</button>
      </div>

      {canHaveSubs && (
        <>
          <div style={{ margin: '24px 4px 8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>소분류</span>
            <button className="tb-icon-btn" onClick={() => setSubEditor({ name: '' })} aria-label="소분류 추가">
              <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
            </button>
          </div>
          {subs.length === 0 ? (
            <div className="tx-daycard">
              <div className="empty" style={{ padding: '18px 0' }}>등록된 소분류가 없습니다.</div>
            </div>
          ) : (
            <div className="tx-daygroup">
              {subs.map((x, i) => (
                <div key={x.id} ref={setRowRef(x.id)} className={dragId === x.id ? 'drag-lift' : ''}>
                  <DayCardRow
                    index={i} count={subs.length} clickable
                    isOpen={openId === x.id} onOpenChange={(o) => setOpenId(o ? x.id : null)}
                    onTap={() => setSubEditor({ id: x.id, name: x.name })} onDelete={() => delSub(x)}
                  >
                    <span style={{ flex: 1, minWidth: 0, fontSize: 13.75, fontWeight: 600, color: 'var(--k-tx-191722)', padding: '6px 0 6px 2px' }}>{x.name}</span>
                    <span
                      className="cat-drag-handle" aria-label="순서 변경"
                      onPointerDown={(e) => { e.stopPropagation(); startDrag(x.id)(e); }} onClick={(e) => e.stopPropagation()}
                      style={{ touchAction: 'none', cursor: dragId === x.id ? 'grabbing' : 'grab' }}
                    >
                      <svg width="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6" /><circle cx="9" cy="12" r="1.6" /><circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="6" r="1.6" /><circle cx="15" cy="12" r="1.6" /><circle cx="15" cy="18" r="1.6" /></svg>
                    </span>
                  </DayCardRow>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {toast && <div key={toastKey} className="settle-toast" style={{ zIndex: 70 }}>{toast}</div>}

      {subEditor && (
        <div className="catmodal-overlay" onClick={() => setSubEditor(null)}>
          <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--k-tx-191722)' }}>{subEditor.id ? '소분류 수정' : '소분류 추가'}</div>
              <button aria-label="닫기" onClick={() => setSubEditor(null)} className="catmodal-icon-btn">
                <svg width="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
              </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {/* 소분류는 대분류의 이모지·색 */}
              <div style={{ width: 52, height: 52, flex: 'none', borderRadius: 14, background: editor.color, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 22 }}>{editor.emoji}</div>
              <input
                type="text" placeholder="소분류 이름" value={subEditor.name} autoFocus
                onChange={(e) => setSubEditor({ ...subEditor, name: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && saveSub()}
                className="catmodal-name-input"
              />
            </div>
            <button className="btn-ink-pill" style={{ marginTop: 4 }} onClick={saveSub}>저장</button>
          </div>
        </div>
      )}
    </div>
  );
}
