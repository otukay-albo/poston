// タイムゾーンの変換まわりの、画面に依存しない部分。
// サーバー側（API）からも読み込めるよう、React を使うもの（tz.ts）から切り離してある。

export type TzKey = "LA" | "JST";

export const TZ: Record<TzKey, { id: string; label: string; short: string; clock: string }> = {
  LA: { id: "America/Los_Angeles", label: "LA時間", short: "LA", clock: "LOS ANGELES" },
  JST: { id: "Asia/Tokyo", label: "日本時間", short: "日本", clock: "TOKYO" },
};


export const pad = (n: number) => String(n).padStart(2, "0");

export function parts(tz: TzKey, date: Date = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ[tz].id,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return {
    year: Number(g("year")),
    month: Number(g("month")) - 1, // 0-11
    day: Number(g("day")),
    hour: g("hour"),
    minute: g("minute"),
    second: g("second"),
  };
}


// ある瞬間において、そのタイムゾーンがUTCから何ミリ秒ずれているか
function offsetAt(tz: TzKey, instant: number): number {
  const p = parts(tz, new Date(instant));
  const shown = Date.UTC(p.year, p.month, p.day, Number(p.hour), Number(p.minute), Number(p.second));
  return instant - shown;
}

// 「そのタイムゾーンでの日付＋時刻」を、実際のUTC時刻（ISO文字列）に変換する。
// 夏時間の切替当日は1回目の概算でオフセットが1時間ずれることがあるため、求めた時刻で測り直す。
export function zonedToUTC(date: string, time: string, tz: TzKey): string {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const asUTC = Date.UTC(y, m - 1, d, hh, mm, 0);
  const guess = asUTC + offsetAt(tz, asUTC);
  return new Date(asUTC + offsetAt(tz, guess)).toISOString();
}
