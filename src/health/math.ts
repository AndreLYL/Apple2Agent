export function sum(xs: number[]) {
  let n = 0,
    c = 0;
  for (const x of xs) {
    const t = n + x;
    c += Math.abs(n) >= Math.abs(x) ? n - t + x : x - t + n;
    n = t;
  }
  return n + c;
}
export function distribution(xs: number[]) {
  const sorted = xs.slice().sort((a, b) => a - b);
  function q(p: number) {
    const t = (sorted.length - 1) * p,
      lo = Math.floor(t),
      f = t - lo;
    if (!sorted.length) return null;
    return sorted[lo]! * (1 - f) + sorted[Math.ceil(t)]! * f;
  }
  return {
    count: xs.length,
    mean: xs.length ? sum(xs) / xs.length : null,
    min: sorted[0] ?? null,
    max: sorted.at(-1) ?? null,
    p05: q(0.05),
    p25: q(0.25),
    median: q(0.5),
    p75: q(0.75),
    p95: q(0.95),
  };
}
export function pearson(pairs: [number, number][]) {
  if (
    pairs.length < 2 ||
    pairs.every(([x]) => x === pairs[0]![0]) ||
    pairs.every(([, y]) => y === pairs[0]![1])
  )
    return null;
  const x = sum(pairs.map((p) => p[0])) / pairs.length,
    y = sum(pairs.map((p) => p[1])) / pairs.length;
  let xx = 0,
    xy = 0,
    yy = 0;
  for (const [a, b] of pairs) {
    xx += (a - x) ** 2;
    yy += (b - y) ** 2;
    xy += (a - x) * (b - y);
  }
  const r = xy / Math.sqrt(xx) / Math.sqrt(yy);
  return Number.isFinite(r) ? Math.min(1, Math.max(-1, r)) : null;
}
