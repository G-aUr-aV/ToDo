// Projects get a stable colour from their id; nothing extra is stored.
const hues = [
  "#e8664a",
  "#0f9688",
  "#7a68e8",
  "#3f9f5c",
  "#c47812",
  "#3a86d8",
  "#d4558c",
  "#8b8f24",
];
export function projectColor(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return hues[h % hues.length];
}
