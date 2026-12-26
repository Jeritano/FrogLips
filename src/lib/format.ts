/**
 * Shared display formatters. There are two byte families on purpose:
 * `fmtBytesDecimal` (base 1000) for model files, `fmtBytesBinary` (base 1024)
 * for logs, indexes and the database.
 */

/** Abbreviate a count: 1_500_000 → "1.5M", 2_400 → "2k". Falsy → "0". */
export function abbrev(n?: number): string {
  if (!n) return "0";
  if (n >= 1_000_000)
    return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(n);
}

/** Parameter count → HF-style pill ("7B", "1.5B", "405B"); null if sub-million. */
export function paramPill(n: number | null): string | null {
  if (n === null) return null;
  if (n >= 1_000_000_000) {
    const v = n / 1_000_000_000;
    return v >= 100
      ? `${Math.round(v)}B`
      : `${v.toFixed(v >= 10 ? 0 : 1).replace(/\.0$/, "")}B`;
  }
  if (n >= 1_000_000) return `${Math.round(n / 1_000_000)}M`;
  return null;
}

/** Relative time from an ISO timestamp ("today", "3 days ago", …). */
export function relTime(iso?: string): string | null {
  return relTimeEpoch(iso ? Date.parse(iso) / 1000 : undefined);
}

/** Relative time from a unix-epoch-seconds value. */
export function relTimeEpoch(epochSec?: number): string | null {
  if (!epochSec) return null;
  const day = Math.floor((Date.now() / 1000 - epochSec) / 86_400);
  if (day < 1) return "today";
  if (day < 30) return `${day} day${day === 1 ? "" : "s"} ago`;
  const mo = Math.floor(day / 30);
  // Days 360-364 count as 12 months: they are not yet a year.
  if (day < 365) return `${mo} month${mo === 1 ? "" : "s"} ago`;
  const yr = Math.floor(day / 365);
  return `${yr} year${yr === 1 ? "" : "s"} ago`;
}

/** Short age of a unix-milliseconds time ("just now", "5m ago", "2mo ago"). */
export function shortAge(ms: number): string {
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  if (day < 365) return `${Math.floor(day / 30)}mo ago`;
  return `${Math.floor(day / 365)}y ago`;
}

/** Base-1000 bytes for model file sizes: 0 → "—", else "1.2 GB"/"512 MB"/… */
export function fmtBytesDecimal(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(0)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(0)} KB`;
  if (bytes === 0) return "—";
  return `${bytes} B`;
}

/** Base-1024 bytes ("512 B", "1.5 KB", "2.30 MB"); `mbDigits` is the precision
 *  from MB up. */
export function fmtBytesBinary(n: number, mbDigits = 2): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(mbDigits)} MB`;
  return `${(n / 1024 ** 3).toFixed(mbDigits)} GB`;
}

/** Parenthesized base-1024 size for the model picker (" (3.5 GB)"); "" if 0. */
export function formatSizeParen(bytes: number): string {
  if (!bytes) return "";
  const units = ["KB", "MB", "GB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return ` (${v.toFixed(1)} ${units[i]})`;
}

/** Extract a GGUF quant tag (Q4_K_M, IQ3_XXS, F16, …) from a filename. */
export function parseGgufQuant(filename: string): string | null {
  const m = filename.match(/\b(IQ\d+_[A-Z]+|Q\d+_[A-Z0-9_]+|F16|F32|BF16)\b/i);
  return m ? m[1].toUpperCase() : null;
}
