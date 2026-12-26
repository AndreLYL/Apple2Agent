import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { AppError, invalid } from "../core/errors.js";
import { current, type Grant } from "./access.js";
import { snapshot } from "./index.js";
import { analyze } from "./analytics.js";
import { measures, supportsHours, type Measure } from "./measures.js";
import { distribution, pearson, sum } from "./math.js";
import type { Observation, Slice } from "./collect.js";
import type { IndexedDay, Metric, State } from "./types.js";

const date = z.iso.date().regex(/^[1-9]\d{3}-/);
const range = { from: date.optional(), to: date.optional() };
const dayLimit = 3660;
const granularities = ["hour", "day", "week", "month"] as const;
function definitions(ids: string[]) {
  // Bound schema size for clients with large grants. Validation remains grant-specific.
  const metric =
    ids.length <= 16
      ? z.enum(ids)
      : z
          .string()
          .max(96)
          .refine((id) => ids.includes(id))
          .describe("Authorized metric ID returned by health_metrics");
  return {
    health_metrics: z.strictObject({
      ...range,
      metrics: z.array(metric).min(1).max(24).optional(),
      include_empty: z.boolean().optional(),
    }),
    health_timeseries: z.strictObject({
      ...range,
      metric,
      interval: z.enum(granularities).optional(),
    }),
    health_statistics: z.strictObject({ ...range, metric }),
    health_compare: z.strictObject({
      metric,
      from: date,
      to: date,
      baseline_from: date.optional(),
      baseline_to: date.optional(),
    }),
    health_correlation: z.strictObject({
      ...range,
      metric_x: metric,
      metric_y: metric,
      lag_days: z.number().int().min(-31).max(31).optional(),
    }),
  };
}
type Schemas = ReturnType<typeof definitions>;
type Tool = keyof Schemas;
type Request = { [K in Tool]: { tool: K } & z.infer<Schemas[K]> }[Tool];
const descriptions: Record<Tool, string> = {
  health_metrics:
    "Discover authorized Health Archive metric IDs, units, aggregation basis and coverage. Defaults to 3660 days through today. Use metrics to filter up to 24 IDs. Omits unobserved types unless include_empty. Use this before analytics.",
  health_timeseries:
    "Authorized metric by day (default), ISO week, month or observed local hour. Use health_metrics first. Max 366 days for daily, 31 for hourly, 3660 otherwise. No hourly split of daily totals. Missing is unknown.",
  health_statistics:
    "Distribution of daily values including mean, range, median and percentiles. Equal weight per valid day. Check coverage, basis and flags. Up to 3660 days.",
  health_compare:
    "Compare mean daily values against a preceding nonoverlapping baseline. Supply explicit baseline_from and baseline_to for year-over-year, otherwise previous equal-length window. Completed days only.",
  health_correlation:
    "Descriptive Pearson r on paired daily values for metric_x and metric_y. Positive lag pairs X with a later Y within the requested dates. Completed days only. No causal or medical inferences.",
};
export function explorationTools(grant: Grant) {
  if (!grant.analytics) return [];
  const schemas = definitions(grant.analytics);
  return (Object.keys(schemas) as Tool[]).map((name) => ({
    name,
    schema: schemas[name],
    description: descriptions[name],
  }));
}
function parse(grant: Grant, name: string, input: unknown): Request {
  const def = explorationTools(grant).find((t) => t.name === name);
  if (!def)
    throw new AppError(
      "PERMISSION_DENIED",
      "Health analysis has not been authorized.",
    );
  const v = def.schema.safeParse(input);
  if (!v.success)
    invalid(
      "Choose granted metrics from health_metrics and check dates and fields.",
    );
  return { tool: def.name, ...v.data } as Request;
}
const pd = (d: string) => Temporal.PlainDate.from(d);
const shift = (s: string, n: number) => pd(s).add({ days: n }).toString();
const length = (from: string, to: string) => pd(to).since(pd(from)).days + 1;
function calendar(from: string, to: string) {
  const dates: string[] = [];
  for (let d = pd(from); d.toString() <= to; d = d.add({ days: 1 }))
    dates.push(d.toString());
  return dates;
}
function plan(q: Request, today: string) {
  const completed =
    q.tool === "health_compare" || q.tool === "health_correlation";
  const last = completed ? shift(today, -1) : today;
  const to = q.to ?? last;
  const interval =
    q.tool === "health_timeseries" ? (q.interval ?? "day") : undefined;
  const limit = interval === "hour" ? 31 : interval === "day" ? 366 : dayLimit;
  const from =
    q.from ??
    shift(
      to,
      1 - (q.tool === "health_metrics" ? dayLimit : Math.min(30, limit)),
    );
  if (from > to || to > last || length(from, to) > limit || from.length !== 10)
    invalid(
      "Check inclusive dates, completed-day requirements and range limits.",
    );
  let start = from,
    baselineTo: string | undefined;
  if (q.tool === "health_compare") {
    if (Boolean(q.baseline_from) !== Boolean(q.baseline_to))
      invalid("Supply both baseline dates or neither.");
    start = q.baseline_from ?? shift(from, -length(from, to));
    baselineTo = q.baseline_to ?? shift(from, -1);
    if (
      start > baselineTo ||
      baselineTo >= from ||
      length(start, to) > dayLimit ||
      start.length !== 10
    )
      invalid(
        "Baseline must precede the requested period. Combined span limited to 3660 days.",
      );
  }
  if (
    q.tool === "health_timeseries" &&
    interval === "hour" &&
    !supportsHours(measures.get(q.metric)!)
  )
    invalid(
      "This metric has no trustworthy hourly breakdown. Use day, week or month.",
    );
  if (
    q.tool === "health_correlation" &&
    q.metric_x === q.metric_y &&
    !q.lag_days
  )
    invalid("Choose distinct metrics or a nonzero lag.");
  return { from, to, start, interval, baselineTo };
}

type Row = {
  day: string;
  state: State | "not_indexed";
  value: number | null;
  obs?: Observation;
};
function usable(row: Row): row is Row & { value: number } {
  return row.value !== null;
}
function zones(rows: Row[]) {
  return [
    ...new Set(rows.filter(usable).flatMap((r) => r.obs?.zones ?? [])),
  ].sort();
}
function flags(rows: Row[]) {
  return [...new Set(rows.flatMap((r) => r.obs?.flags ?? []))].sort();
}
function coverage(rows: Row[]) {
  const valid = rows.filter(usable);
  return {
    total_days: rows.length,
    valid_days: valid.length,
    missing_days: rows.length - valid.length,
    verified_days: rows.filter((r) => r.state === "verified").length,
    summary_only_days: rows.filter((r) => r.state === "summary_only").length,
    valid_summary_only_days: valid.filter((r) => r.state === "summary_only")
      .length,
    time_zones: zones(valid),
    flags: flags(rows),
  };
}
function describe(m: Measure) {
  return {
    metric: m.id,
    archive_type: m.key,
    name: m.name,
    unit: m.unit,
    basis: m.basis,
    hourly: supportsHours(m),
  };
}
function summarize(m: Measure, rows: Row[]) {
  const values = rows.filter(usable).map((r) => r.value);
  const additive = [
    "healthkit_daily_total",
    "observed_sum",
    "category_count",
    "record_count",
    "workout_duration_seconds",
  ].includes(m.basis);
  const bounds = rows
    .filter(usable)
    .flatMap((r) => (r.obs?.distribution ? [r.obs.distribution] : []));
  return {
    from: rows[0]!.day,
    to: rows.at(-1)!.day,
    ...coverage(rows),
    daily_values: distribution(values),
    observed_total: additive && values.length ? sum(values) : null,
    ...(bounds.length
      ? {
          sample_min: Math.min(...bounds.map((b) => b.min!)),
          sample_max: Math.max(...bounds.map((b) => b.max!)),
        }
      : {}),
  };
}

// Retain only aggregate statistics. Quantiles of two distributions cannot be
// reconstructed from their quantiles; never average them or expose an estimate.
function mergeSamples(a: Slice | undefined, b: Slice): Slice {
  if (!a?.samples) return b;
  const samples = a.samples + b.samples;
  const value = (a.value! * a.samples + b.value! * b.samples) / samples;
  return {
    samples,
    value,
    distribution: {
      count: samples,
      mean: value,
      min: Math.min(a.distribution!.min!, b.distribution!.min!),
      max: Math.max(a.distribution!.max!, b.distribution!.max!),
      p05: null,
      p25: null,
      median: null,
      p75: null,
      p95: null,
    },
  };
}
function carryOver(
  entries: Map<string, Observation>,
  states: Map<string, State>,
  hourly: boolean,
) {
  // Adjacent days are loaded even for a one-day query. Dropping or rejecting
  // either file immediately removes its contributions from both views.
  for (const [day, source] of entries) {
    const spill = source.spill;
    if (!spill) continue;
    const hours = Object.entries(source.hours ?? {}).filter(([key]) =>
      key.startsWith(spill.day + "T"),
    );
    for (const [k] of hours) delete source.hours![k];
    if (states.get(day) !== "verified" || states.get(spill.day) !== "verified")
      continue;
    let target = entries.get(spill.day);
    if (!target) {
      target = {
        records: 0,
        samples: 0,
        value: null,
        zones: source.zones,
        flags: [],
        sources: source.sources,
      };
      entries.set(spill.day, target);
    } else {
      if (
        target.value === null &&
        target.flags.some(
          (f) =>
            f !== "cross_day_series" &&
            f !== "multiple_sources" &&
            f !== "source_unknown",
        )
      )
        continue;
      const zones = [...new Set([...target.zones, ...source.zones])];
      if (zones.length !== 1) {
        target.flags.push("mixed_time_zones");
        target.value = null;
        target.samples = 0;
        delete target.distribution;
        delete target.hours;
        continue;
      }
      target.sources = null;
    }
    Object.assign(target, mergeSamples(target, spill.summary));
    if (hourly) {
      const buckets = (target.hours ??= {});
      for (const [k, v] of hours) buckets[k] = mergeSamples(buckets[k], v);
    }
    target.flags.push("includes_previous_series");
  }
}
function series(
  m: Measure,
  rows: Row[],
  interval: (typeof granularities)[number],
) {
  if (interval === "day")
    return rows.map(({ day, state, value, obs }) => ({
      day,
      state,
      value,
      flags: obs?.flags ?? [],
      time_zones: obs?.zones ?? [],
      source_count: obs?.sources ?? null,
      records: state === "verified" && obs ? obs.records : null,
      samples: obs?.samples ?? 0,
      distribution: obs?.distribution,
      categories: obs?.categories,
    }));
  if (interval === "hour")
    return rows.flatMap(({ day, state, obs }) =>
      Object.entries(obs?.hours ?? {})
        .sort(([a], [b]) => Date.parse(a) - Date.parse(b))
        .map(([hour, v]) => ({
          day,
          hour,
          state,
          ...v,
          flags: obs!.flags,
          time_zones: obs!.zones,
        })),
    );
  const periods = new Map<string, Row[]>();
  for (const row of rows) {
    const key =
      interval === "week"
        ? shift(row.day, 1 - pd(row.day).dayOfWeek)
        : row.day.slice(0, 7);
    if (!periods.has(key)) periods.set(key, []);
    periods.get(key)!.push(row);
  }
  return [...periods].map(([period, values]) => ({
    period,
    ...summarize(m, values),
  }));
}

// Share the original verified sleep and workout logic, including adjacent
// days, midnight grouping, cross-source arbitration and overlap rejection.
function derived(
  metric: "sleep" | "workouts",
  rows: Map<string, Observation>,
  days: IndexedDay[],
  allowed: Metric[],
  from: string,
  to: string,
  today: string,
  timezone: string,
) {
  const q = metric === "sleep" ? "health_sleep" : "health_workouts";
  const result = analyze({
    days,
    allowed,
    query: { tool: q, from, to },
    today,
    timezone,
  });
  for (const r of result.days as {
    day: string;
    main_sleep_minutes?: number;
    duration_seconds?: number;
    time_zone?: string;
    time_zones?: string[];
    reason?: string;
    flags?: string[];
  }[]) {
    const obs = rows.get(r.day);
    if (!obs) continue;
    obs.value =
      (metric === "sleep" ? r.main_sleep_minutes : r.duration_seconds) ?? null;
    obs.samples = obs.value === null ? 0 : 1;
    if (r.time_zone) obs.zones = [r.time_zone];
    if (r.time_zones) obs.zones = r.time_zones;
    obs.flags = [
      ...new Set([
        ...obs.flags,
        ...(r.flags ?? []),
        ...(r.reason ? [r.reason] : []),
      ]),
    ];
  }
}
function correlation(a: Row[], b: Row[], lag: number) {
  const pairs: [number, number][] = [];
  const paired: Row[] = [];
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i + lag];
    if (!y || !usable(x) || !usable(y)) continue;
    paired.push(x, y);
    pairs.push([x.value, y.value]);
  }
  const possible = Math.max(0, a.length - Math.abs(lag));
  const r = pearson(pairs);
  const reason =
    pairs.length < 7
      ? "insufficient_pairs"
      : pairs.length * 2 < possible
        ? "insufficient_coverage"
        : zones(paired).length > 1
          ? "mixed_time_zones"
          : r === null
            ? "constant_series"
            : null;
  return {
    lag_days: lag,
    possible_pairs: possible,
    paired_days: pairs.length,
    summary_only_pairs: pairs.filter(
      (_, i) =>
        paired[2 * i]!.state === "summary_only" ||
        paired[2 * i + 1]!.state === "summary_only",
    ).length,
    pearson_r: reason ? null : r,
    reason,
    causal_inference: false,
  };
}

export function explore(
  dir: string,
  grant: Grant,
  name: string,
  input: unknown,
) {
  current(dir, grant);
  const q = parse(grant, name, input);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
    today = Temporal.Now.plainDateISO(timezone).toString();
  const { from, to, start, interval, baselineTo } = plan(q, today);
  const ids =
    q.tool === "health_metrics"
      ? q.metrics
        ? [...new Set(q.metrics)]
        : grant.analytics!
      : q.tool === "health_correlation"
        ? [...new Set([q.metric_x, q.metric_y])]
        : [q.metric];
  const { days, observations, meta } = snapshot(
    dir,
    grant,
    shift(start, -1),
    shift(to, 1),
    { ids, hourly: interval === "hour" },
  );
  const info = {
    tool: q.tool,
    from,
    to,
    timezone,
    includes_today: to === today,
    history_complete: null,
    index: meta,
  };
  if (meta.state !== "scanned") return { ...info, reason: "scan_not_complete" };
  const states = new Map(days.map((d) => [d.day, d.state]));
  for (const [id, rows] of observations) {
    if (measures.get(id)!.basis === "sample_mean")
      carryOver(rows, states, interval === "hour");
  }
  const dates = calendar(start, to);
  function values(id: string) {
    const entries = observations.get(id)!;
    if (id === "sleep" || id === "workouts")
      derived(id, entries, days, grant.allowed, start, to, today, timezone);
    return dates.map((day) => {
      const obs = entries.get(day);
      return {
        day,
        state: states.get(day) ?? "not_indexed",
        value: obs?.value ?? null,
        obs,
      } as Row;
    });
  }
  function compute() {
    if (q.tool === "health_metrics") {
      const list = ids.flatMap((id) => {
        const entries = observations.get(id)!;
        if (!entries.size && !q.include_empty) return [];
        const rows = values(id);
        const present = rows.filter((r) => r.obs);
        if (!present.length && !q.include_empty) return [];
        const valid = rows.filter(usable);
        return [
          {
            ...describe(measures.get(id)!),
            observed_days: present.length,
            valid_days: valid.length,
            verified_observation_days: present.filter(
              (r) => r.state === "verified",
            ).length,
            summary_only_days: present.filter((r) => r.state === "summary_only")
              .length,
            valid_summary_only_days: valid.filter(
              (r) => r.state === "summary_only",
            ).length,
            first_valid: valid.at(0)?.day ?? null,
            last_valid: valid.at(-1)?.day ?? null,
            flags: flags(present),
          },
        ];
      });
      const range = dates.map((d) => states.get(d));
      return {
        ...info,
        verified_days: range.filter((v) => v === "verified").length,
        summary_only_days: range.filter((v) => v === "summary_only").length,
        authorized_metrics: grant.analytics!.length,
        observed_types: new Set(
          list.filter((m) => m.observed_days).map((m) => m.archive_type),
        ).size,
        metrics: list,
      };
    }
    if (q.tool === "health_correlation") {
      const a = values(q.metric_x),
        b = values(q.metric_y);
      return {
        ...info,
        x: { ...describe(measures.get(q.metric_x)!), ...coverage(a) },
        y: { ...describe(measures.get(q.metric_y)!), ...coverage(b) },
        ...correlation(a, b, q.lag_days ?? 0),
      };
    }
    const m = measures.get(q.metric)!,
      all = values(q.metric),
      rows = all.filter((r) => r.day >= from);
    const detail = { ...info, ...describe(m) };
    if (q.tool === "health_timeseries")
      return {
        ...detail,
        ...coverage(rows),
        interval,
        points: series(m, rows, interval!),
      };
    const currentPeriod = summarize(m, rows);
    if (q.tool === "health_statistics") return { ...detail, ...currentPeriod };
    const baseline = summarize(
      m,
      all.filter((r) => r.day <= baselineTo!),
    );
    const x = currentPeriod.daily_values.mean,
      y = baseline.daily_values.mean;
    const reason =
      x === null ||
      y === null ||
      [currentPeriod, baseline].some((p) => p.valid_days * 2 < p.total_days)
        ? "insufficient_coverage"
        : new Set([...currentPeriod.time_zones, ...baseline.time_zones]).size >
            1
          ? "mixed_time_zones"
          : null;
    const delta = reason ? null : x! - y!;
    const pct =
      delta !== null && y !== null && y > 0 ? (100 * delta) / y : null;
    return {
      ...detail,
      period: currentPeriod,
      baseline,
      absolute_change: delta,
      change_percent: pct !== null && Number.isFinite(pct) ? pct : null,
      reason:
        reason ??
        (y === 0 ? "zero_baseline" : y! < 0 ? "negative_baseline" : null),
    };
  }
  const output = compute();
  current(dir, grant);
  return output;
}
