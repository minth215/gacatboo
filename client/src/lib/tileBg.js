// 분류명 → 부드러운 타일 배경 (시안의 파스텔 톤)
export const TILE_BG = ['#fff1e6', '#eef1fb', '#e8f6ee', '#fde8ee', '#f3ecff', '#e7f5fb', '#fdf3e0'];
export const tileBg = (key) => {
  const s = key || '';
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return TILE_BG[h % TILE_BG.length];
};
