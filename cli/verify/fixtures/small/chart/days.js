const rain = [4, 0, 7, 2, 9, 1, 5];
export function heights(days) {
  const shown = rain.slice(0, days), most = Math.max(...shown);
  return shown.map((mm) => mm / most);
}
export const sum = (days) => rain.slice(0, days).reduce((n, mm) => n + mm, 0);
