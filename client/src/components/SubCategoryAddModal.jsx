import { useState } from 'react';

// 소분류 추가 모달(분류 관리 카드의 +, 분류 수정 페이지의 +): 이름 칸 + "추가" 버튼만
// onAdd(name) 이 false 를 돌려주면(중복 등) 모달을 닫지 않음
export default function SubCategoryAddModal({ onAdd, onClose }) {
  const [name, setName] = useState('');
  const submit = async () => {
    const n = name.trim();
    if (!n) return;
    if ((await onAdd(n)) !== false) onClose();
  };
  return (
    <div className="catmodal-overlay" onClick={onClose}>
      <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--k-tx-191722)' }}>소분류 추가</div>
          <button aria-label="닫기" onClick={onClose} className="catmodal-icon-btn">
            <svg width="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
          </button>
        </div>
        <input
          type="text" placeholder="소분류 이름" value={name} autoFocus
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submit()}
          className="catmodal-name-input"
        />
        <button className="btn-ink-pill" style={{ marginTop: 0, height: 44, fontSize: 14 }} onClick={submit}>추가</button>
      </div>
    </div>
  );
}
