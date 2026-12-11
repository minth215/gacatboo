import { useEffect, useState, useCallback, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { db } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { useDragReorder } from '../lib/useDragReorder.js';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';
import { tileBg, DayCardRow } from '../components/TransactionList.jsx';
import { CategoryFields, IS_SETTLE, LOCKED, DUP_MSGS, dupMsgOf } from './CategoryManage.jsx';
import SubCategoryAddModal from '../components/SubCategoryAddModal.jsx';

// 분류 수정 페이지(0145): 위쪽은 분류 설정(이모지·이름·색), 아래는 소분류 목록(추가·이름 바로 수정·삭제·순서).
// 분류와 소분류 변경은 화면 맨 아래 "저장"을 눌러야 한 번에 반영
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
  // 소분류 작업본: { id(새 항목은 'new-n'), name, orig(원래 이름), isNew } — "저장"을 눌러야 반영
  const [subs, setSubs] = useState([]);
  const [removedIds, setRemovedIds] = useState([]);
  const [addOpen, setAddOpen] = useState(false);
  const inputRefs = useRef({});
  // 이름 입력은 카드를 눌러 포커스된 동안만 터치를 받음 — 평소엔 카드 전체가 스와이프(삭제)·탭을 받도록
  const [editingId, setEditingId] = useState(null);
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
      setSubs((c?.children || []).map((x) => ({ id: x.id, name: x.name, orig: x.name })));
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
    const names = subs.map((x) => (x.name.trim() || x.orig || ''));
    if (names.some((n, i) => n && names.indexOf(n) !== i)) return showToast(DUP_MSGS[1]);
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
      // 소분류: 삭제 → 이름 변경 → 추가 → 순서(목록 순서대로)
      for (const rid of removedIds) await api.remove(rid);
      const ids = [];
      for (const x of subs) {
        const n = x.name.trim() || x.orig;
        if (x.isNew) { if (n) ids.push((await api.addSub(n, cat.id)).id); }
        else { if (n !== x.orig) await api.update(x.id, { name: n }); ids.push(x.id); }
      }
      if (ids.length) await api.reorder(ids);
      nav(-1);
    } catch (e) { const m = dupMsgOf(e); if (m) showToast(m); else alert(e.message); setBusy(false); }
  };

  // 소분류 추가(모달): 목록 맨 뒤에, 저장 전까지는 작업본에만
  const addSub = (n) => {
    if (subs.some((x) => (x.name.trim() || x.orig) === n)) { showToast(DUP_MSGS[1]); return false; }
    setSubs((list) => [...list, { id: `new-${Date.now()}`, name: n, orig: '', isNew: true }]);
    return true;
  };
  const delSub = (x) => {
    if (!confirm(`'${x.name.trim() || x.orig}' 소분류를 삭제할까요?`)) return;
    if (!x.isNew) setRemovedIds((r) => [...r, x.id]);
    setSubs((list) => list.filter((y) => y.id !== x.id));
    setOpenId(null);
  };
  const renameSub = (x, name) => setSubs((list) => list.map((y) => (y.id === x.id ? { ...y, name } : y)));
  const { dragId, setRowRef, startDrag } = useDragReorder(subs, setSubs, () => {});

  if (cat === undefined || (cat && !editor)) return <Spinner />;
  if (!cat) return <div className="empty">분류를 찾을 수 없습니다.</div>;

  return (
    <div style={{ padding: '44px 0 calc(110px + env(safe-area-inset-bottom))' }}>
      <PageHeader title={`${kind} 분류 수정`} flat />

      {/* 분류 설정(흰 박스 없이) */}
      <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 18 }}>
        <CategoryFields editor={editor} setEditor={setEditor} nameDisabled={nameDisabled} admin={admin} onEnter={save} autoFocus={false} compactPalette />
      </div>

      {canHaveSubs && (
        <>
          <div style={{ margin: '26px 4px 8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--k-tx-191722)' }}>소분류</span>
            <button className="row-icon-btn" onClick={() => setAddOpen(true)} aria-label="소분류 추가">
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
                    onTap={() => inputRefs.current[x.id]?.focus()} onDelete={() => delSub(x)}
                  >
                    {/* 이름은 카드 안에서 바로 수정(테두리·높이 변화 없음). 비우면 원래 이름이 placeholder,
                        빈 채로 벗어나면 원래 이름으로 */}
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', padding: '6px 0 6px 2px' }}>
                      <input
                        ref={(el) => { inputRefs.current[x.id] = el; }}
                        type="text" value={x.name} placeholder={x.orig || '소분류 이름'}
                        onChange={(e) => renameSub(x, e.target.value)}
                        onFocus={() => setEditingId(x.id)}
                        onBlur={() => { setEditingId(null); if (!x.name.trim()) renameSub(x, x.orig || ''); }}
                        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                        onClick={(e) => e.stopPropagation()}
                        style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', padding: 0, margin: 0, fontFamily: 'inherit', fontSize: 13.75, fontWeight: 600, lineHeight: '19px', height: 19, color: 'var(--k-tx-191722)', borderRadius: 0, WebkitAppearance: 'none', appearance: 'none', pointerEvents: editingId === x.id ? 'auto' : 'none' }}
                      />
                    </span>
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
      {addOpen && <SubCategoryAddModal onAdd={addSub} onClose={() => setAddOpen(false)} />}

      {/* 저장: 화면 맨 아래 고정 */}
      <div style={{ position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 30, background: 'var(--bg)', padding: '10px 16px calc(30px + env(safe-area-inset-bottom))' }}>
        <div style={{ maxWidth: 688, margin: '0 auto' }}>
          <button className="btn-ink-pill" style={{ marginTop: 0, height: 50, fontSize: 14.5 }} disabled={busy} onClick={save}>{busy ? '저장 중…' : '저장'}</button>
        </div>
      </div>
    </div>
  );
}
