import { Temporal } from "@js-temporal/polyfill";
import { selection, supportsHours, type Measure } from "./measures.js";
import { distribution, sum } from "./math.js";
import type { Projection } from "./types.js";

type Fields = Record<string, unknown>;
type Bucket = { values: number[]; codes: Map<number, number> };
function bucket(): Bucket {
  return { values: [], codes: new Map() };
}
export interface Slice {
  value: number | null;
  samples: number;
  distribution?: ReturnType<typeof distribution>;
  categories?: Record<string, number>;
}
export interface Observation extends Slice {
  records: number;
  sources: number | null;
  spill?: { day: string; summary: Slice };
  zones: string[];
  flags: string[];
  hours?: Record<string, Slice>;
}

const number = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1e20;
const clocks = new Map<string, Intl.DateTimeFormat>();
// The UTC offset keeps the two 01:00 buckets distinct on a fall-back day.
function clock(zone: string, unix: number) {
  let fmt = clocks.get(zone);
  if (!fmt) {
    if (clocks.size >= 128) clocks.clear();
    fmt = new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      timeZone: zone,
      timeZoneName: "longOffset",
    });
    clocks.set(zone, fmt);
  }
  const parts = Object.fromEntries(
    fmt.formatToParts(Math.floor(unix * 1000)).map((x) => [x.type, x.value]),
  );
  return (
    parts.year +
    "-" +
    parts.month +
    "-" +
    parts.day +
    "T" +
    parts.hour +
    ":00" +
    (parts.timeZoneName!.slice(3) || "+00:00")
  );
}
function aggregate(m: Measure, b: Bucket): Slice {
  const samples = b.values.length;
  if (!samples) return { samples, value: null };
  if (m.basis === "category_count")
    return { value: samples, samples, categories: Object.fromEntries(b.codes) };
  if (m.basis === "record_count") return { value: samples, samples };
  const stats = distribution(b.values);
  return {
    value: m.basis === "observed_sum" ? sum(b.values) : stats.mean,
    samples,
    distribution: stats,
  };
}
class Accumulator {
  all = bucket();
  overflow = bucket();
  next?: string;
  hours = new Map<string, Bucket>();
  flags = new Set<string>();
  sources = new Set<string>();
  zones = new Set<string>();
  records = 0;
  reject = false;
  constructor(
    readonly m: Measure,
    readonly day: string,
  ) {}
  fail(code: string) {
    this.flags.add(code);
    this.reject = true;
  }
  add(row: Fields, zone: string | undefined) {
    const m = this.m;
    this.records++;
    if (zone) this.zones.add(zone);
    const source = row.sourceBundle;
    if (typeof source === "string" && source) this.sources.add(source);
    else this.flags.add("source_unknown");
    if (
      [
        "main_sleep_minutes",
        "workout_duration_seconds",
        "healthkit_daily_total",
      ].includes(m.basis)
    )
      return;
    if (!zone) return this.fail("missing_time_zone");
    const push = (val: number, t: number, category?: number) => {
      const key = clock(zone, t);
      let target = this.all;
      if (!key.startsWith(this.day + "T")) {
        this.next ??= Temporal.PlainDate.from(this.day)
          .add({ days: 1 })
          .toString();
        if (m.basis !== "sample_mean" || !key.startsWith(this.next + "T"))
          return this.fail("unsupported_span");
        this.flags.add("cross_day_series");
        target = this.overflow;
      }
      if (!this.hours.has(key)) this.hours.set(key, bucket());
      for (const b of [target, this.hours.get(key)!]) {
        b.values.push(val);
        if (category !== undefined)
          b.codes.set(category, (b.codes.get(category) ?? 0) + 1);
      }
    };
    const start = row.startUnix as number;
    if (m.basis === "record_count") return push(1, start);
    if (m.basis === "category_count") {
      const c = row.category;
      if (!number(c) || !Number.isSafeInteger(c) || Math.abs(c) > 10000)
        return this.fail("invalid_category");
      return push(1, start, c);
    }
    if (m.field) {
      const v = row[m.field];
      if (!number(v)) return this.fail("unavailable_field");
      if (m.basis === "activity_ring" && this.records > 1)
        return this.fail("duplicate_ring");
      return push(v, start);
    }
    if (row.unit !== m.unit) return this.fail("unit_mismatch");
    if (Array.isArray(row.gaps) && row.gaps.length)
      return this.fail("detail_gaps");
    if (!number(row.value)) return this.fail("invalid_value");
    const n = row.seriesCount === undefined ? 1 : row.seriesCount;
    const children = row.series_startUnix_endUnix_value;
    if (!number(n) || !Number.isSafeInteger(n) || n < 1 || n > 250000)
      return this.fail("invalid_series_count");
    if (n === 1 && children === undefined) return push(row.value, start);
    if (!Array.isArray(children) || children.length !== n)
      return this.fail("incomplete_series");
    for (const item of children) {
      if (
        !Array.isArray(item) ||
        item.length !== 3 ||
        !item.every(number) ||
        item[0]! < start - 0.001 ||
        item[0]! > item[1]! ||
        item[1]! > (row.endUnix as number) + 0.001
      )
        return this.fail("invalid_series");
      push(item[2]!, item[0]!);
    }
  }
  finish(p: Projection): Observation {
    const { m } = this;
    const out: Observation = {
      value: null,
      samples: 0,
      records: this.records,
      sources: this.sources.size,
      zones: [...this.zones],
      flags: [],
    };
    if (this.sources.size > 1) this.flags.add("multiple_sources");
    if (m.basis === "healthkit_daily_total") {
      const total = p.totals[m.id as keyof Projection["totals"]];
      if (total) {
        out.value = total.value;
        out.zones = [total.zone];
        out.samples = 1;
      } else this.flags.add("total_unavailable");
    } else if (p.integrity === "summary_only")
      this.flags.add("detail_not_verified");
    else if (
      m.basis !== "main_sleep_minutes" &&
      m.basis !== "workout_duration_seconds"
    ) {
      if (this.zones.size > 1) this.fail("mixed_time_zones");
      if (
        m.basis === "observed_sum" &&
        (this.sources.size !== 1 || this.flags.has("source_unknown"))
      )
        this.fail("ambiguous_sum");
      if (!this.reject) {
        Object.assign(out, aggregate(m, this.all));
        if (this.next && this.overflow.values.length)
          out.spill = { day: this.next, summary: aggregate(m, this.overflow) };
        if (supportsHours(m))
          out.hours = Object.fromEntries(
            [...this.hours].map(([hour, b]) => [hour, aggregate(m, b)]),
          );
      }
    }
    out.flags = [...this.flags];
    return out;
  }
}
export function collect(day: string, ids: string[]) {
  const wanted = selection(ids),
    byKey = new Map<string, Accumulator[]>();
  return {
    declare(key: string, item: Fields) {
      const ms = wanted.get(key);
      if (!ms) return;
      const list = ms.map((m) => new Accumulator(m, day));
      byKey.set(key, list);
      for (const a of list) {
        if (
          !a.m.field &&
          ["sample_mean", "observed_sum"].includes(a.m.basis) &&
          item.unit !== undefined &&
          item.unit !== a.m.unit
        )
          a.fail("unit_mismatch");
        if (Array.isArray(item.gaps) && item.gaps.length) {
          if (["sample_mean", "observed_sum"].includes(a.m.basis) && !a.m.field)
            a.fail("detail_gaps");
          else a.flags.add("detail_gaps");
        }
      }
    },
    add(key: string, row: Fields, zone: string | undefined) {
      const list = byKey.get(key);
      if (!list) return false;
      for (const a of list) a.add(row, zone);
      return true;
    },
    finish(p: Projection) {
      return Object.fromEntries(
        [...byKey.values()].flatMap((list) =>
          list.map((a) => [a.m.id, a.finish(p)]),
        ),
      );
    },
  };
}
