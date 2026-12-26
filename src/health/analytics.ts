import { Temporal } from "@js-temporal/polyfill";
import { AppError, invalid } from "../core/errors.js";
import { sleepDay } from "./sleep.js";
import type {
  AnalysisInput,
  HealthQuery,
  Metric,
  Projection,
  Workout,
} from "./types.js";

const units = { steps: "count", active_energy: "kcal", walk_run_distance: "m" };
const basis = "healthkit_daily_total";

function dates(from: string, to: string) {
  const result: string[] = [];
  const end = Temporal.PlainDate.from(to);
  for (
    let d = Temporal.PlainDate.from(from);
    Temporal.PlainDate.compare(d, end) <= 0;
    d = d.add({ days: 1 })
  )
    result.push(d.toString());
  return result;
}

function integrity(days: string[], data: Map<string, Projection>) {
  const result = { paired_sha256: 0, embedded_counts: 0, summary_only: 0 };
  for (const d of days) {
    const entry = data.get(d);
    if (entry) result[entry.integrity ?? "paired_sha256"]++;
  }
  return result;
}

function trend(
  q: Extract<HealthQuery, { tool: "health_trends" }>,
  data: Map<string, Projection>,
) {
  const end = Temporal.PlainDate.from(q.end);
  const start = end.subtract({ days: q.period_days - 1 });
  const zones = new Set<string>();
  function window(from: string, to: string) {
    const days = dates(from, to);
    const missing: string[] = [];
    const gaps: string[] = [];
    let total = 0;
    let summaryOnly = 0;
    for (const day of days) {
      const p = data.get(day);
      const entry = p?.totals[q.metric];
      if (p?.gaps.includes(q.metric)) gaps.push(day);
      if (!entry) {
        missing.push(day);
        continue;
      }
      if (p?.integrity === "summary_only") summaryOnly++;
      zones.add(entry.zone);
      total += entry.value;
    }
    const n = days.length - missing.length;
    return {
      from,
      to,
      average: n && Number.isFinite(total) ? total / n : null,
      valid_days: n,
      summary_only_days: summaryOnly,
      total_days: days.length,
      missing_days: missing,
      detail_gap_days: gaps,
      integrity: integrity(days, data),
    };
  }
  const recent = window(start.toString(), q.end);
  const baseline = window(
    start.subtract({ days: q.baseline_days }).toString(),
    start.subtract({ days: 1 }).toString(),
  );
  let reason: string | null = null;
  let delta: number | null = null;
  let percent: number | null = null;
  if (
    recent.average === null ||
    baseline.average === null ||
    recent.valid_days * 2 < recent.total_days ||
    baseline.valid_days * 2 < baseline.total_days
  ) {
    reason = "insufficient_coverage";
  } else if (zones.size > 1) {
    reason = "mixed_time_zones";
  } else {
    delta = recent.average - baseline.average;
    if (baseline.average === 0) reason = "zero_baseline";
    else percent = (delta / baseline.average) * 100;
  }
  return {
    metric: q.metric,
    unit: units[q.metric],
    basis,
    time_zones: [...zones],
    recent,
    baseline,
    reason,
    absolute_change: delta,
    change_percent:
      percent !== null && Number.isFinite(percent)
        ? Number(percent.toFixed(1))
        : null,
  };
}

// Common HKWorkoutActivityType codes. Always return the numeric key, even for unknown sports.
const sports: Record<number, string> = {
  4: "badminton",
  6: "basketball",
  11: "cross_training",
  13: "cycling",
  16: "elliptical",
  20: "functional_strength_training",
  24: "hiking",
  35: "rowing",
  37: "running",
  46: "swimming",
  47: "table_tennis",
  50: "traditional_strength_training",
  52: "walking",
  57: "yoga",
  59: "core_training",
  63: "high_intensity_interval_training",
  3000: "other",
};

function overlappingDays(data: Map<string, Projection>) {
  const rows = Array.from(data, ([day, p]) =>
    p.workouts.map((w) => ({ day, start: w.start, end: w.end })),
  )
    .flat()
    .sort((a, b) => a.start - b.start);
  const conflicts = new Set<string>();
  let longest: (typeof rows)[number] | undefined;
  for (const row of rows) {
    if (longest && longest.end > row.start) {
      conflicts.add(longest.day);
      conflicts.add(row.day);
    }
    if (!longest || row.end > longest.end) longest = row;
  }
  return conflicts;
}

function workoutSummary(rows: Workout[]) {
  const groups = new Map<
    number,
    {
      activity: number;
      name: string | null;
      count: number;
      duration_seconds: number;
    }
  >();
  let duration = 0;
  for (const w of rows) {
    const group = groups.get(w.activity) ?? {
      activity: w.activity,
      name: sports[w.activity] ?? null,
      count: 0,
      duration_seconds: 0,
    };
    group.count++;
    group.duration_seconds += w.durationSeconds;
    groups.set(w.activity, group);
    duration += w.durationSeconds;
  }
  return {
    count: rows.length || null,
    duration_seconds: rows.length ? duration : null,
    by_activity: [...groups.values()].sort((a, b) => a.activity - b.activity),
  };
}

function requested(q: HealthQuery, allowed: Metric[]): Metric[] {
  switch (q.tool) {
    case "health_status":
      return allowed;
    case "health_daily":
      return q.metrics;
    case "health_trends":
      return [q.metric];
    case "health_sleep":
      return ["sleep"];
    case "health_workouts":
      return ["workouts"];
  }
}

export function analyze(input: AnalysisInput): Record<string, unknown> {
  const { query: q, allowed, today, timezone } = input;
  const selected = requested(q, allowed);
  if (!selected.length || selected.some((m) => !allowed.includes(m)))
    throw new AppError(
      "PERMISSION_DENIED",
      "Health metric not enabled.",
      "Choose an enabled metric.",
    );
  // A standalone header can contribute to activity totals only. Keep it out
  // of the detail map, even when it is a neighbor of a verified night.
  const data = new Map<string, Projection>();
  const details = new Map<string, Projection>();
  const states = new Map(input.days.map((d) => [d.day, d.state]));
  for (const { day, state, data: p } of input.days) {
    if (!p) continue;
    if (state === "verified" && p.integrity !== "summary_only") {
      details.set(day, p);
      data.set(day, p);
    } else if (state === "summary_only" && p.integrity === "summary_only") {
      data.set(day, p);
    }
  }
  const info = { tool: q.tool, timezone, history_complete: null };
  if (q.tool === "health_trends") {
    if (q.end >= today) invalid("Trends require completed days.");
    return { ...info, ...trend(q, data) };
  }
  const from = q.tool === "health_daily" ? q.day : q.from;
  const to = q.tool === "health_daily" ? q.day : q.to;
  const period = dates(from, to);
  const range = {
    ...info,
    from,
    to,
    includes_today: from <= today && to >= today,
    integrity: integrity(period, data),
  };
  const state = (day: string) => states.get(day) ?? "not_indexed";
  const overlaps = selected.includes("workouts")
    ? overlappingDays(details)
    : new Set<string>();
  function workouts(day: string) {
    const p = details.get(day);
    let reason: string | null = null;
    if (!p) reason = "not_verified";
    else if (overlaps.has(day)) reason = "workout_overlap";
    else if (p.gaps.includes("workouts")) reason = "detail_gaps";
    else if (!p.workouts.length) reason = "no_observation";
    const rows = p && !reason ? p.workouts : [];
    return {
      rows,
      summary: {
        reason,
        time_zones: [...new Set(rows.map((w) => w.zone))],
        ...workoutSummary(rows),
      },
    };
  }
  function sleep(day: string) {
    if (!details.has(day))
      return { reason: "not_verified", main_sleep_minutes: null };
    return sleepDay(day, details);
  }
  function metric(day: string, m: Metric) {
    if (m === "sleep") return sleep(day);
    if (m === "workouts") return workouts(day).summary;
    const p = data.get(day);
    const entry = p?.totals[m];
    const gap = p?.gaps.includes(m) ?? false;
    let reason: string | null = null;
    if (!p) reason = "not_verified";
    else if (!entry) reason = gap ? "total_unavailable" : "no_observation";
    return {
      value: entry?.value ?? null,
      unit: units[m],
      basis,
      time_zone: entry?.zone ?? null,
      integrity: p ? (p.integrity ?? "paired_sha256") : null,
      detail_gaps: gap,
      reason,
    };
  }
  switch (q.tool) {
    case "health_daily":
      return {
        ...range,
        day: q.day,
        state: state(q.day),
        metrics: Object.fromEntries(selected.map((m) => [m, metric(q.day, m)])),
      };
    case "health_status": {
      const counts: Record<string, number> = {};
      for (const day of period)
        counts[state(day)] = (counts[state(day)] ?? 0) + 1;
      const metrics = Object.fromEntries(
        selected.map((m) => {
          const missing: string[] = [];
          let latest: string | null = null;
          let summaryOnly = 0;
          for (const day of period) {
            if (metric(day, m).reason) missing.push(day);
            else {
              latest = day;
              if (state(day) === "summary_only") summaryOnly++;
            }
          }
          return [
            m,
            {
              valid_days: period.length - missing.length,
              summary_only_days: summaryOnly,
              latest_day: latest,
              missing_days: missing,
            },
          ];
        }),
      );
      return {
        ...range,
        total_days: period.length,
        verified_days: counts.verified ?? 0,
        summary_only_days: counts.summary_only ?? 0,
        states: counts,
        metrics,
      };
    }
    case "health_sleep": {
      const days = period.map((day) => ({
        day,
        state: state(day),
        ...sleep(day),
      }));
      const main = days.flatMap((d) => d.main_sleep_minutes ?? []);
      return {
        ...range,
        basis: "archive_wake_day",
        valid_days: main.length,
        average_main_sleep_minutes: main.length
          ? Math.round(
              (main.reduce((sum, x) => sum + x, 0) * 10) / main.length,
            ) / 10
          : null,
        days,
      };
    }
    case "health_workouts": {
      const rows: Workout[] = [];
      let valid = 0;
      const days = period.map((day) => {
        const w = workouts(day);
        if (w.rows.length) valid++;
        for (const row of w.rows) rows.push(row);
        return { day, state: state(day), ...w.summary };
      });
      return {
        ...range,
        basis: "archive_start_day",
        valid_days: valid,
        ...workoutSummary(rows),
        days,
      };
    }
  }
}
