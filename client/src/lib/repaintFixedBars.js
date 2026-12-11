// iOS(WebKit): 고정 상단바·탭바가 화면 중간 같은 예전 위치에 그려진 채 남는 문제 — 한 번 강제로 다시 그림
const FIXED_BARS = '.simple-topbar, .ledger-topbar, .underline-tabs, .bottomnav';
let repaintRaf = 0;
export function repaintFixedBars() {
  cancelAnimationFrame(repaintRaf);
  repaintRaf = requestAnimationFrame(() => {
    document.querySelectorAll(FIXED_BARS).forEach((el) => {
      const prev = el.style.display;
      el.style.display = 'none';
      void el.offsetHeight; // 강제 레이아웃
      el.style.display = prev;
    });
  });
}
