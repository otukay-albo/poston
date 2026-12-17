import { useEffect, useState } from "react";
import { TZ, pad, parts, type TzKey } from "./tzCore";

// 変換の部分は tzCore.ts に分けた。これまでどおり、ここからも読み込める
export { TZ, zonedToUTC } from "./tzCore";
export type { TzKey } from "./tzCore";
import { zonedToUTC } from "./tzCore";

// 表示・入力に使うタイムゾーン（LA時間 / 日本時間）の切り替え。
// 人によってLA時間で投稿を考える人と日本時間で見る人がいるため、利用者ごと（ブラウザごと）に選べる。
// 予約時刻はUTCで保存しているので、切り替えても登録済みの予約がずれることはない。

const KEY = "poston_tz";
const EVENT = "poston-tz-change";

export function getTz(): TzKey {
  if (typeof window === "undefined") return "LA";
  try {
    return localStorage.getItem(KEY) === "JST" ? "JST" : "LA";
  } catch {
    return "LA";
  }
}

export function setTz(tz: TzKey): void {
  try {
    localStorage.setItem(KEY, tz);
  } catch {
    /* 保存できなくても、この画面内では切り替わる */
  }
  window.dispatchEvent(new Event(EVENT));
}

// 選択中のタイムゾーン。どの画面で切り替えても、開いている全コンポーネントに反映される。
export function useTz(): [TzKey, (tz: TzKey) => void] {
  const [tz, set] = useState<TzKey>("LA");
  useEffect(() => {
    const sync = () => set(getTz());
    sync();
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return [tz, setTz];
}

// そのタイムゾーンでの「今日」
export function tzToday(tz: TzKey): { year: number; month: number; day: number } {
  const { year, month, day } = parts(tz);
  return { year, month, day };
}

// 予約フォームの初期値（そのタイムゾーンの現在日時）
export function tzDefaultDateTime(tz: TzKey): { date: string; time: string } {
  const { year, month, day, hour, minute } = parts(tz);
  return { date: `${year}-${pad(month + 1)}-${pad(day)}`, time: `${hour}:${minute}` };
}

// 時計表示 HH:MM:SS
export function tzClockString(tz: TzKey, date: Date = new Date()): string {
  const { hour, minute, second } = parts(tz, date);
  return `${hour}:${minute}:${second}`;
}

// 日付ラベル（例: Mon, Jul 17）
export function tzDateLabel(tz: TzKey, date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: TZ[tz].id,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(date);
}

// 日本語の日付ラベル（例: 7/19(日)）
export function tzDateLabelJa(tz: TzKey, date: Date = new Date()): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: TZ[tz].id,
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).format(date);
}

// UTCの時刻（ISO文字列）を、そのタイムゾーンでの日付・時刻に変換する
export function utcToZoned(iso: string, tz: TzKey): { date: string; time: string } {
  const p = parts(tz, new Date(iso));
  return { date: `${p.year}-${pad(p.month + 1)}-${pad(p.day)}`, time: `${p.hour}:${p.minute}` };
}

// 日付・時刻を、あるタイムゾーンでの表記から別のタイムゾーンでの表記へ移す（同じ瞬間を指したまま）
export function convertZoned(date: string, time: string, from: TzKey, to: TzKey): { date: string; time: string } {
  if (from === to || !date || !time) return { date, time };
  return utcToZoned(zonedToUTC(date, time, from), to);
}

// その瞬間の「時」（0〜23）。投稿時間帯の分析に使う
export function hourInTz(iso: string, tz: TzKey): number | null {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return Number(parts(tz, d).hour);
}
