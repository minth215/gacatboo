// 분류 셀렉트의 선택지(0145): 소분류가 있는 대분류는 라벨(optgroup)만, 그 아래 소분류를 선택.
// 소분류가 없는 대분류는 그 자체를 선택. cats: 대분류 목록(children 포함) 또는 flatCategories 로 펼친 목록.
// value: 지금 값 — 소분류가 생기기 전에 대분류로 저장된 값이면 그 대분류도 선택지에 넣어 그대로 보이게
export default function CategoryOptions({ cats, value }) {
  return (cats || []).filter((c) => c.parent_id == null).map((c) => (c.children?.length ? (
    <optgroup key={c.id} label={`${c.emoji ? `${c.emoji} ` : ''}${c.name}`}>
      {String(value) === String(c.id) && <option value={c.id}>{c.name}</option>}
      {c.children.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
    </optgroup>
  ) : <option key={c.id} value={c.id}>{c.emoji ? `${c.emoji} ` : ''}{c.name}</option>));
}
