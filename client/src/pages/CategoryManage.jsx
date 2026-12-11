import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { db } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { useDragReorder } from '../lib/useDragReorder.js';
import PageHeader from '../components/PageHeader.jsx';
import { tileBg, DayCardRow } from '../components/TransactionList.jsx';
import SubCategoryAddModal from '../components/SubCategoryAddModal.jsx';

// 통계 페이지 원형 그래프 팔레트(Stats.jsx 의 PALETTE)를 흰색 85% 비율로 섞어 훨씬 연하게 만든 색.
export const PALETTE = ['#FFE9EF', '#FDF1E2', '#E6F0F9', '#EEECFC', '#DFFAF5', '#FFFBFB', '#FFF4F1', '#F0F8F6', '#F6F2FC', '#ECF4F9', '#FFF7E4', '#E9F8EB', '#FBEEF6'];

// 수입 "정산"은 정산 로직이 이름으로 찾는 분류라 항상 고정
export const IS_SETTLE = (c, type) => (c.type || type) === 'income' && c.name === '정산';
// 고정 항목(0079 locked): 삭제·이름 변경 불가. 관리자는 분류 기본값 관리에서 토글로 지정.
export const DUP_MSGS = ['동일한 이름의 분류가 존재합니다', '동일한 이름의 소분류가 존재합니다'];
// 토스트로 보여 줄 서버 오류(이름 중복 0147, 반복 항목에서 사용 중 0150)
export const IN_RULE_MSG = '반복 항목에서 사용 중이므로 삭제할 수 없습니다';
export const dupMsgOf = (e) => [...DUP_MSGS, IN_RULE_MSG].find((m) => (e?.message || '').includes(m));
// 소분류를 둘 수 없는 분류: 앱이 이름으로 찾는 수입 "정산"·지출 "결제 대금"(소분류를 고르면 정산·카드 대금 기능이 안 맞음).
// 그 밖의 고정 항목은 이름만 못 바꾸고 소분류는 회원이 자유롭게 추가·수정·삭제
export const NO_SUBS = (c, type) => IS_SETTLE(c, type) || ((c.type || type) === 'expense' && c.name === '결제 대금');
export const LOCKED = (c, type) => !!c.locked || IS_SETTLE(c, type);

// admin=true: 관리자 > 기타 관리 > 분류 기본값 관리(새 가입자에게 만들어 줄 분류). 수입/지출 탭으로 전환.
export default function CategoryManage({ admin = false }) {
  const params = useParams(); // income | expense
  const nav = useNavigate();
  // 관리자 수입/지출 탭: 수정 페이지에 다녀와도 유지
  const [adminType, setAdminTypeState] = useState(() => { try { return sessionStorage.getItem('gacatboo.adminCatType') || 'expense'; } catch { return 'expense'; } });
  const setAdminType = (t) => { setAdminTypeState(t); try { sessionStorage.setItem('gacatboo.adminCatType', t); } catch { /* 무시 */ } };
  // 사용자: 분류 관리 한 페이지에서 수입/지출/이체 탭(기본 지출, 주소의 :type 으로 탭 유지)
  const type = admin ? adminType : (params.type || 'expense');
  const setUserType = (t) => nav(`/settings/categories/${t}`, { replace: true });
  const setTab = admin ? setAdminType : setUserType;
  const { user } = useAuth();
  const api = admin ? {
    list: (t) => db.listDefaultCategories(t),
    add: (t, name, emoji, color, locked) => db.addDefaultCategory(t, name, emoji, color, locked),
    update: (id, patch) => db.updateDefaultCategory(id, patch),
    remove: (id) => db.deleteDefaultCategory(id),
    reorder: (ids) => db.reorderDefaultCategories(ids),
    addSub: (t, name, parentId) => db.addDefaultCategory(t, name, '', '', false, parentId),
  } : {
    list: (t) => db.listCategories(t),
    add: (t, name, emoji, color) => db.addCategory(user.id, t, name, emoji, color),
    update: (id, patch) => db.updateCategory(id, patch),
    remove: (id) => db.deleteCategory(id),
    reorder: (ids) => db.reorderCategories(ids),
    addSub: (t, name, parentId) => db.addCategory(user.id, t, name, '', '', parentId),
  };
  // 카드의 +: 수정 페이지로 가지 않고 바로 소분류 추가(맨 뒤에)
  const [subAddFor, setSubAddFor] = useState(null);
  const addSubTo = async (name) => {
    const c = subAddFor;
    if ((c.children || []).some((x) => x.name === name)) { showToast(DUP_MSGS[1]); return false; }
    try { await api.addSub(type, name, c.id); load(); return true; } catch (e) {
      const m = dupMsgOf(e); if (m) showToast(m); else alert(e.message);
      return false;
    }
  };
  const [categories, setCategories] = useState([]);
  const [editor, setEditor] = useState(null); // null | {id?, name, emoji, color}
  const [openId, setOpenId] = useState(null); // 스와이프로 열린 카드(하나만)
  const [toast, setToast] = useState('');
  const [toastKey, setToastKey] = useState(0);
  const showToast = (m) => { setToast(m); setToastKey((k) => k + 1); setOpenId(null); };
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 2000); return () => clearTimeout(t); }, [toast, toastKey]);

  const kind = { income: '수입', expense: '지출', transfer: '이체' }[type];
  const valid = type === 'income' || type === 'expense' || type === 'transfer';

  const load = useCallback(() => {
    if (!valid) return;
    api.list(type).then(setCategories).catch((e) => alert(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, valid, admin]);
  useEffect(() => { load(); }, [load]);

  // editor.locked: 고정 항목 여부(관리자: 토글로 변경, 사용자: 이름 수정 불가)
  // editor.settle: 수입 "정산"(항상 고정, 관리자도 이름·고정 해제 불가)
  const openAdd = () => setEditor({ name: '', emoji: '💰', color: PALETTE[0], locked: false, settle: false });
  // 분류 카드를 누르면 수정 페이지(상단 분류 설정 + 소분류 목록, 0145)
  const openEdit = (c) => nav(admin ? `/admin/defaults/categories/${type}/${c.id}` : `/settings/categories/${type}/${c.id}`);
  // 이름 입력 잠금: 사용자는 고정 항목, 관리자는 "정산"만
  const nameDisabled = !!editor?.id && (admin ? editor.settle : editor.locked);
  const closeModal = () => setEditor(null);

  const save = async () => {
    const name = editor.name.trim();
    if (!name) return closeModal();
    // 같은 유형(수입/지출/이체) 안에 같은 이름의 분류는 만들 수 없음(0147)
    if (categories.some((c) => c.name === name && c.id !== editor.id)) return showToast(DUP_MSGS[0]);
    try {
      if (editor.id) {
        await api.update(editor.id, {
          ...(nameDisabled ? {} : { name }), emoji: editor.emoji, color: editor.color,
          ...(admin ? { locked: editor.settle || !!editor.locked } : {}),
        });
      } else await api.add(type, name, editor.emoji, editor.color, admin && !!editor.locked);
      closeModal(); load();
    } catch (e) { const m = dupMsgOf(e); if (m) showToast(m); else alert(e.message); }
  };
  const del = async (c) => {
    if (!confirm(`'${c.name}'${c.children?.length ? ' 및 소분류' : ''} 분류를 삭제할까요?`)) return;
    try { await api.remove(c.id); setOpenId(null); load(); } catch (e) { const m = dupMsgOf(e); if (m) showToast(m); else alert(e.message); }
  };

  const { dragId, setRowRef, startDrag } = useDragReorder(categories, setCategories, async (ids) => {
    try { await api.reorder(ids); } catch (e) { alert(e.message); load(); }
  });

  if (!valid) return <div className="empty">잘못된 접근입니다.</div>;

  return (
    <div style={{ padding: '44px 0 12px' }}>
      <PageHeader title={admin ? '분류 기본값 관리' : '분류 관리'} flat right={
        <button className="tb-icon-btn" onClick={openAdd} aria-label="추가">
          <svg width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
        </button>
      } />

      {(
        // 수입/지출/이체 탭
        <div style={{ marginTop: 8, marginBottom: 12, display: 'flex', background: 'var(--k-bg-f4f2f0)', borderRadius: 999, padding: 4 }}>
          {[['income', '수입'], ['expense', '지출'], ['transfer', '이체']].map(([t, label]) => (
            <button key={t} type="button" onClick={() => setTab(t)} style={{
              flex: 1, border: 'none', borderRadius: 999, padding: '11px 0', fontFamily: 'inherit', fontSize: 13.25, fontWeight: 700, cursor: 'pointer',
              background: type === t ? 'var(--k-bg-fff)' : 'transparent', color: type === t ? 'var(--k-tx-191722)' : 'var(--k-tx-8b8798)',
            }}>{label}</button>
          ))}
        </div>
      )}

      {categories.length === 0 ? (
        <div className="tx-daycard">
          <div className="empty" style={{ padding: '20px 0' }}>분류가 없습니다.</div>
        </div>
      ) : (
        // 카드를 누르면 수정, 왼쪽으로 밀면 삭제(수입 "정산"은 삭제 불가 — 빗금 버튼 + 토스트)
        <div className="tx-daygroup">
          {categories.map((c, i) => {
            const locked = LOCKED(c, type);
            return (
              <div key={c.id} ref={setRowRef(c.id)} className={dragId === c.id ? 'drag-lift' : ''}>
                <DayCardRow
                  index={i} count={categories.length} clickable
                  isOpen={openId === c.id} onOpenChange={(o) => setOpenId(o ? c.id : null)}
                  onTap={() => openEdit(c)}
                  onDelete={locked ? () => showToast(admin && !IS_SETTLE(c, type) ? '고정 항목은 삭제할 수 없습니다' : `${c.name} 분류는 삭제할 수 없습니다`) : () => del(c)} deleteBlocked={locked}
                >
                  <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
                    <span style={{ width: 38, height: 38, borderRadius: 12, background: c.color || tileBg(c.name), display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 16.5, flex: 'none' }}>{c.emoji}</span>
                    {/* 소분류가 있으면 두 줄: 분류 이름 + 회색 가는 글씨로 소분류 */}
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{ fontSize: 13.75, fontWeight: 600, color: 'var(--k-tx-191722)' }}>{c.name}</span>
                      {c.children?.length > 0 && (
                        <span style={{ fontSize: 11.5, fontWeight: 400, color: 'var(--k-tx-a29ead)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {c.children.map((x) => x.name).join(', ')}
                        </span>
                      )}
                    </span>
                    {!NO_SUBS(c, type) && (
                      <button
                        className="row-icon-btn" aria-label="소분류 추가"
                        onClick={(e) => { e.stopPropagation(); setSubAddFor(c); }}
                        // 핸들과 같은 색, 핸들 쪽 간격은 좁게
                        style={{ width: 26, height: 26, color: 'var(--k-tx-c7c3cc)', marginRight: -10 }}
                      >
                        <svg width="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
                      </button>
                    )}
                    <span
                      className="cat-drag-handle" aria-label="순서 변경"
                      onPointerDown={(e) => { e.stopPropagation(); startDrag(c.id)(e); }} onClick={(e) => e.stopPropagation()}
                      style={{ touchAction: 'none', cursor: dragId === c.id ? 'grabbing' : 'grab' }}
                    >
                      <svg width="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6" /><circle cx="9" cy="12" r="1.6" /><circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="6" r="1.6" /><circle cx="15" cy="12" r="1.6" /><circle cx="15" cy="18" r="1.6" /></svg>
                    </span>
                  </div>
                </DayCardRow>
              </div>
            );
          })}
        </div>
      )}

      {toast && <div key={toastKey} className="settle-toast" style={{ zIndex: 70 }}>{toast}</div>}
      {subAddFor && <SubCategoryAddModal onAdd={addSubTo} onClose={() => setSubAddFor(null)} />}

      {editor && (
        <div className="catmodal-overlay" onClick={closeModal}>
          <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--k-tx-191722)' }}>{editor.id ? `${kind} 분류 수정` : `${kind} 분류 추가`}</div>
              <button aria-label="닫기" onClick={closeModal} className="catmodal-icon-btn">
                <svg width="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
              </button>
            </div>

            <CategoryFields editor={editor} setEditor={setEditor} nameDisabled={nameDisabled} admin={admin} onEnter={save} />

            <button className="btn-ink-pill" style={{ marginTop: 4 }} onClick={save}>저장</button>
          </div>
        </div>
      )}
    </div>
  );
}

// 분류 설정 입력(이모지·이름·색·관리자 고정 항목) — 분류 추가 모달과 분류 수정 페이지(CategoryEdit) 공용
// compactPalette: 색 팔레트를 작은 원 한 줄(좌우 스크롤)로 — 분류 수정 페이지
export function CategoryFields({ editor, setEditor, nameDisabled, admin, onEnter, autoFocus = true, compactPalette = false }) {
  const sw1 = compactPalette ? { width: 30, height: 30, flex: 'none', aspectRatio: 'auto' } : null;
  // 한 줄 팔레트: 뒤(또는 앞)에 색이 더 있으면 그쪽 끝을 점점 옅게(그라데이션) — 더 넘길 수 있다는 표시
  const palRef = useRef(null);
  const [palEdge, setPalEdge] = useState({ start: true, end: false });
  const updatePalEdge = () => {
    const el = palRef.current;
    if (!el) return;
    setPalEdge({ start: el.scrollLeft <= 2, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 2 });
  };
  useEffect(() => {
    if (!compactPalette) return undefined;
    updatePalEdge();
    window.addEventListener('resize', updatePalEdge);
    return () => window.removeEventListener('resize', updatePalEdge);
  }, [compactPalette]);
  const fade = `linear-gradient(to right, ${palEdge.start ? '#000' : 'transparent'} 0, #000 ${palEdge.start ? '0' : '36px'}, #000 calc(100% - ${palEdge.end ? '0px' : '48px'}), ${palEdge.end ? '#000' : 'transparent'} 100%)`;
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ position: 'relative', width: 52, height: 52, flex: 'none' }}>
          <div style={{ position: 'absolute', inset: 0, borderRadius: 14, background: editor.color, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 22, pointerEvents: 'none' }}>{editor.emoji}</div>
          <input
            type="text" value={editor.emoji} maxLength={2} autoFocus={autoFocus}
            onChange={(e) => setEditor({ ...editor, emoji: [...e.target.value].slice(-1).join('') })}
            className="catmodal-emoji-input"
          />
        </div>
        <input
          type="text" placeholder="분류 이름" value={editor.name} onChange={(e) => setEditor({ ...editor, name: e.target.value })} disabled={nameDisabled}
          onKeyDown={(e) => e.key === 'Enter' && onEnter?.()}
          className="catmodal-name-input"
        />
      </div>

      <div
        ref={compactPalette ? palRef : undefined} onScroll={compactPalette ? updatePalEdge : undefined}
        className={compactPalette ? 'no-scrollbar' : undefined}
        style={compactPalette
          ? { display: 'flex', gap: 8, overflowX: 'auto', padding: 4, margin: -4, WebkitOverflowScrolling: 'touch', WebkitMaskImage: fade, maskImage: fade }
          : { display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: '10px 8px' }}
      >
        {PALETTE.map((sw) => (
          <button
            type="button" key={sw} aria-label={sw} onClick={() => setEditor({ ...editor, color: sw })}
            className="catmodal-swatch"
            style={{ ...sw1, background: sw, border: editor.color === sw ? '2px solid var(--k-bd-191722)' : '1.5px solid var(--k-bd-e4e2e6)', boxShadow: editor.color === sw ? '0 0 0 3px var(--k-bd-efeef2)' : 'none' }}
          />
        ))}
        <label className="catmodal-swatch catmodal-custom-swatch" style={sw1 || undefined}>
          <input type="color" value={editor.color} onChange={(e) => setEditor({ ...editor, color: e.target.value })} style={{ position: 'absolute', inset: -4, width: 'calc(100% + 8px)', height: 'calc(100% + 8px)', cursor: 'pointer', opacity: 0 }} />
          <svg width="13" viewBox="0 0 24 24" fill="none" stroke="#a29ead" strokeWidth="2.4" strokeLinecap="round" style={{ pointerEvents: 'none' }}><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
        </label>
      </div>

      {admin && (
        // 고정 항목 토글(삭제·이름 변경 불가 항목). "정산"은 항상 고정.
        <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, cursor: editor.settle ? 'default' : 'pointer' }}>
          <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--k-tx-191722)' }}>고정 항목</span>
            <span style={{ fontSize: 11, color: 'var(--k-tx-a29ead)' }}>회원이 삭제하거나 이름을 바꿀 수 없어요</span>
          </span>
          <button
            type="button" role="switch" aria-checked={!!editor.locked} aria-label="고정 항목" disabled={editor.settle}
            className={`ios-toggle${editor.locked ? ' on' : ''}`} onClick={() => setEditor({ ...editor, locked: !editor.locked })}
            style={editor.settle ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
          ><span className="ios-toggle-knob" /></button>
        </label>
      )}

    </>
  );
}
