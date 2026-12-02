// "편집"(원천 관리 등 설정 페이지)으로 잠깐 다녀올 때 작성 중이던 내용을 보관했다가 돌아오면 복원.
// 세션 저장소에 한 번만 꺼내 쓰는 값으로 둔다(꺼내면 지움).
export function saveFormDraft(key, value) {
  try { sessionStorage.setItem(`formdraft:${key}`, JSON.stringify(value)); } catch { /* 저장 불가 환경은 무시 */ }
}
export function takeFormDraft(key) {
  try {
    const raw = sessionStorage.getItem(`formdraft:${key}`);
    if (raw == null) return null;
    sessionStorage.removeItem(`formdraft:${key}`);
    return JSON.parse(raw);
  } catch { return null; }
}
export function peekFormDraft(key) {
  try { const raw = sessionStorage.getItem(`formdraft:${key}`); return raw == null ? null : JSON.parse(raw); } catch { return null; }
}
