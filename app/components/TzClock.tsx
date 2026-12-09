"use client";

import { useEffect, useState } from "react";
import { TZ, useTz, tzClockString, tzDateLabel, tzDateLabelJa, type TzKey } from "../lib/tz";

// LA時間 / 日本時間 の切り替えスイッチ。選択はブラウザに記憶され、全画面に反映される。
export function TzSwitch({ className = "" }: { className?: string }) {
  const [tz, setTz] = useTz();
  return (
    <span
      className={`inline-flex bg-gray-100 dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-full p-0.5 ${className}`}
      role="group"
      aria-label="表示するタイムゾーン"
    >
      {(Object.keys(TZ) as TzKey[]).map((k) => (
        <button
          key={k}
          type="button"
          onClick={() => setTz(k)}
          aria-pressed={tz === k}
          className={`px-3 py-1 rounded-full text-xs transition ${
            tz === k
              ? "bg-black dark:bg-white text-white dark:text-black font-bold"
              : "text-gray-500 dark:text-gray-400 hover:text-black dark:hover:text-white"
          }`}
        >
          {TZ[k].label}
        </button>
      ))}
    </span>
  );
}

// 選択中のタイムゾーンの現在時刻をライブ表示する時計（切り替えスイッチ付き）
export default function TzClock({ className = "", size = "sm" }: { className?: string; size?: "sm" | "lg" }) {
  const [tz] = useTz();
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  if (!now) return null; // SSRとのhydration不一致を避ける

  if (size === "lg") {
    return (
      <span className={`inline-flex flex-col items-center gap-1.5 ${className}`}>
        <span className="inline-flex flex-col items-center" title={TZ[tz].label}>
          <span className="text-[10px] font-medium tracking-[0.25em] text-gray-400 dark:text-gray-500">
            {TZ[tz].clock}
          </span>
          <span className="text-2xl font-bold tabular-nums leading-tight text-black dark:text-white">
            {tzDateLabelJa(tz, now)} {tzClockString(tz, now)}
          </span>
        </span>
        <TzSwitch />
      </span>
    );
  }

  return (
    <span className={`inline-flex items-center gap-2 ${className}`}>
      <span
        className="inline-flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 tabular-nums"
        title={TZ[tz].label}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse"></span>
        {TZ[tz].short} {tzDateLabel(tz, now)} {tzClockString(tz, now)}
      </span>
      <TzSwitch />
    </span>
  );
}
