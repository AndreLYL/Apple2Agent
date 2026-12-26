import { Temporal } from "@js-temporal/polyfill";
import { mergeSpans, type Span } from "../services/availability.js";
import type { Projection, Sleep } from "./types.js";

// Descriptive grouping heuristics. Use elapsed seconds (including on DST nights).
const episodeGap = 90 * 60;
const mainMinimum = 120 * 60;

function seconds(spans: Span[]) {
  return spans.reduce((n, s) => n + s.end - s.start, 0);
}
function minutes(n: number) {
  return Math.round(n / 6) / 10;
}

interface Episode extends Span {
  wakeDay: string;
  asleep: number;
  source: string;
  zone: string;
  conflict: boolean;
}

function episodes(rows: (Sleep & { day: string })[]) {
  const result: Episode[] = [];
  for (const row of rows
    .filter((r) => r.stage.startsWith("asleep") && r.end > r.start)
    .sort((a, b) => a.start - b.start)) {
    const last = result.at(-1);
    if (!last || row.start - last.end > episodeGap) {
      result.push({
        wakeDay: row.day,
        start: row.start,
        end: row.end,
        source: row.source,
        zone: row.zone,
        asleep: row.end - row.start,
        conflict: false,
      });
      continue;
    }
    last.conflict ||= last.source !== row.source || last.zone !== row.zone;
    // Add only new asleep time, never time spent in the gap.
    if (row.end > last.end) {
      last.asleep += row.end - Math.max(last.end, row.start);
      last.end = row.end;
      last.wakeDay = row.day;
    }
  }
  return result;
}

function overlaps(a: Span, b: Span) {
  return a.start < b.end && b.start < a.end;
}

function contradictory(spans: Span[], others: Span[]) {
  let i = 0;
  for (const a of spans) {
    while (others[i] && others[i]!.end <= a.start) i++;
    if (others[i] && overlaps(a, others[i]!)) return true;
  }
  return false;
}

/** Build 7 files group each sleep interval by its end. Resolve episodes across
 * adjacent files before selecting the requested wake date. */
export function sleepDay(day: string, data: Map<string, Projection>) {
  const date = Temporal.PlainDate.from(day);
  const prev = date.subtract({ days: 1 }).toString();
  const next = date.add({ days: 1 }).toString();
  const rows = [prev, day, next].flatMap((d) =>
    (data.get(d)?.sleep ?? []).map((r) => ({ ...r, day: d })),
  );
  const group = episodes(rows)
    .filter((e) => e.wakeDay === day)
    .sort((a, b) => b.asleep - a.asleep);
  const main = group[0];
  const flags: string[] = [];
  if (!data.has(prev)) flags.push("previous_day_unverified");
  if (!data.has(next)) flags.push("following_day_unverified");
  if ([prev, day, next].some((d) => data.get(d)?.gaps.includes("sleep")))
    flags.push("detail_gaps");
  const absent = (reason: string) => ({
    reason,
    main_sleep_minutes: null,
    other_sleep_minutes: null,
    awake_minutes: null,
    in_bed_minutes: null,
    flags,
  });
  if (data.get(day)?.gaps.includes("sleep")) return absent("detail_gaps");
  if (!main) {
    const inBed = mergeSpans(
      rows.filter((r) => r.day === day && r.stage === "inBed"),
    );
    return {
      ...absent("no_asleep_episode"),
      in_bed_minutes: inBed.length ? minutes(seconds(inBed)) : null,
    };
  }
  if (group.some((e) => e.conflict || e.zone !== main.zone))
    return absent("source_or_zone_conflict");
  // If we cannot determine which day owns a late segment, do not count
  // the segment as an afternoon nap or increase the known night's total.
  const midnight =
    date.add({ days: 1 }).toZonedDateTime(main.zone).epochMilliseconds / 1000;
  const unresolved = (e: Episode) =>
    !data.has(next) && midnight - e.end <= episodeGap;
  if (group.some(unresolved)) flags.push("possible_continuation");
  const known = group.filter((e) => !unresolved(e));
  const primary = known[0];
  if (!primary) return absent("possible_continuation");
  if (primary.asleep < mainMinimum)
    return {
      ...absent("short_episodes_only"),
      other_sleep_minutes: minutes(known.reduce((n, e) => n + e.asleep, 0)),
      time_zone: primary.zone,
    };
  if (known[1]?.asleep === primary.asleep)
    return absent("ambiguous_main_sleep");
  const related = rows.filter((r) => overlaps(r, primary));
  const asleep = mergeSpans(
    related.filter((r) => r.stage.startsWith("asleep")),
  );
  const awake = mergeSpans(
    related
      .filter((r) => r.stage === "awake")
      .map((r) => ({
        start: Math.max(r.start, primary.start),
        end: Math.min(r.end, primary.end),
      })),
  );
  if (contradictory(asleep, awake)) return absent("awake_asleep_conflict");
  const inBed = mergeSpans(related.filter((r) => r.stage === "inBed"));
  const stages = ["asleepCore", "asleepDeep", "asleepREM", "asleepUnspecified"];
  const parts = stages.map((s) =>
    seconds(mergeSpans(related.filter((r) => r.stage === s))),
  );
  // Two different labels can overlap. The asleep union remains usable, but
  // displaying ambiguous stage totals would allocate the same minute twice.
  const ambiguous = parts.reduce((n, v) => n + v, 0) - primary.asleep > 0.001;
  if (ambiguous) flags.push("stage_overlap");
  return {
    reason: null,
    stage_minutes: ambiguous
      ? null
      : Object.fromEntries(
          stages.map((s, i) => [s, parts[i] ? minutes(parts[i]) : null]),
        ),
    time_zone: primary.zone,
    flags,
    main_sleep_minutes: minutes(primary.asleep),
    other_sleep_minutes:
      known.length > 1
        ? minutes(known.slice(1).reduce((n, e) => n + e.asleep, 0))
        : null,
    awake_minutes: awake.length ? minutes(seconds(awake)) : null,
    in_bed_minutes: inBed.length ? minutes(seconds(inBed)) : null,
    unclassified_minutes: minutes(
      primary.end - primary.start - primary.asleep - seconds(awake),
    ),
  };
}
