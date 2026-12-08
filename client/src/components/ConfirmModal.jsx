// 브라우저 기본 confirm() 대신 쓰는 앱 내 확인 모달(네/아니요 버튼).
// onCancel: 바깥(배경)을 눌렀을 때 — 지정하지 않으면 onNo(두 버튼이 모두 실행 동작일 때 따로 지정)
// messageStyle: 메시지 문단 스타일 덮어쓰기(여백·굵기 등)
export default function ConfirmModal({ message, onYes, onNo, onCancel, yesLabel = '네', noLabel = '아니요', messageStyle }) {
  return (
    <div className="catmodal-overlay" onClick={onCancel || onNo}>
      <div className="catmodal-sheet" onClick={(e) => e.stopPropagation()}>
        <p style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--k-tx-191722)', margin: '4px 2px 18px', whiteSpace: 'pre-line', ...messageStyle }}>{message}</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button" onClick={onNo}
            style={{ flex: 1, height: 42, border: 'none', borderRadius: 999, background: 'var(--k-bg-f4f2f0)', color: 'var(--k-tx-191722)', fontWeight: 700, fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}
          >
            {noLabel}
          </button>
          <button
            type="button" onClick={onYes}
            style={{ flex: 1, height: 42, border: 'none', borderRadius: 999, background: 'var(--k-bg-191722)', color: 'var(--k-onink-fff)', fontWeight: 700, fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}
          >
            {yesLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
