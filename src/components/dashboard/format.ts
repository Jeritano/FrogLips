/** A duration in ms, as short text: "0.42", "87" or "1.20s". */
export function fmtMs(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n < 1) return n.toFixed(2);
  if (n < 1000) return `${Math.round(n)}`;
  return `${(n / 1000).toFixed(2)}s`;
}

export function fmtInt(n: number): string {
  return n.toLocaleString();
}
