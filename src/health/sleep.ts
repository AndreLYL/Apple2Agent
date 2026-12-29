import { Temporal } from "@js-temporal/polyfill";
import { mergeSpans, type Span } from "../services/availability.js";
import type { Projection, Sleep } from "./types.js";

// Descriptive grouping rules. Use elapsed seconds, including across DST.
const episodeGap = 90 * 60;
const mainMinimum = 120 * 60;
const agreement = 0.8;
const stages = ["asleepCore", "asleepDeep", "asleepREM"];

function seconds(spans: Span[]) {
  return spans.reduce((n, s) => n + s.end - s.start, 0);
}
function minutes(n: number) {
  return Math.round(n / 6) / 10;
}

interface Episode extends Span {
  asleep: number;
  spans: Span[];
}

// Input spans are already a non-overlapping union. Grouping gaps never
// contribute sleep minutes.
function episodes(spans: Span[]) {
  const result: Episode[] = [];
  for (const row of spans) {
    const last = result.at(-1);
    if (!last || row.start - last.end > episodeGap) {
      result.push({
        start: row.start,
        end: row.end,
        asleep: row.end - row.start,
        spans: [row],
      });
    } else {
      last.end = row.end;
      last.asleep += row.end - row.start;
      last.spans.push(row);
    }
  }
  return result;
}

function overlaps(a: Span, b: Span) {
  return a.start < b.end && b.start < a.end;
}
function within(rows: Span[], span: Span) {
  return rows
    .filter((r) => overlaps(r, span))
    .map((r) => ({
      start: Math.max(r.start, span.start),
      end: Math.min(r.end, span.end),
    }));
}

// Both inputs are sorted disjoint unions. Explicit awake intervals interrupt
// a coarse sleep record; they cannot silently overwrite a specific stage.
function subtract(input: Span[], masks: Span[]) {
  const result: Span[] = [];
  let i = 0;
  for (const { start, end } of input) {
    let at = start;
    while (i < masks.length && masks[i]!.end <= at) i++;
    for (let j = i; j < masks.length && masks[j]!.start < end; j++) {
      const mask = masks[j]!;
      if (mask.start > at) result.push({ start: at, end: mask.start });
      at = Math.max(at, mask.end);
    }
    if (at < end) result.push({ start: at, end });
  }
  return result;
}

function absent(reason: string) {
  return {
    reason,
    main_sleep_minutes: null,
    other_sleep_minutes: null,
    stage_minutes: null,
    awake_minutes: null,
    in_bed_minutes: null,
  };
}

interface Window extends Span {
  previousUncertain: boolean;
  nextUncertain: boolean;
}

function candidate(rows: Sleep[], zone: string, window: Window) {
  const flags: string[] = [];
  const stage = (name: string) =>
    mergeSpans(rows.filter((r) => r.stage === name));
  const awake = stage("awake");
  const fine = mergeSpans(rows.filter((r) => stages.includes(r.stage)));
  const coarse = stage("asleepUnspecified");
  const residual = subtract(coarse, awake);
  const sleeping = mergeSpans([...fine, ...residual]);
  const onDay = (s: Span) => s.end >= window.start && s.end < window.end;
  const group = episodes(sleeping)
    .filter(onDay)
    .filter((e) => {
      if (window.nextUncertain && window.end - e.end <= episodeGap) {
        flags.push("possible_continuation");
        return false;
      }
      return true;
    })
    .sort((a, b) => b.asleep - a.asleep);
  const primary = group[0];
  function reject(reason: string) {
    return {
      flags,
      report: absent(reason),
      primary: null,
      staged: false,
      zone,
    };
  }
  if (!primary) {
    if (flags.length) return reject("possible_continuation");
    if (coarse.some(onDay) && !residual.some(onDay) && !fine.some(onDay))
      return reject("awake_asleep_conflict");
    const inBed = mergeSpans(
      rows.filter((r) => r.stage === "inBed" && onDay(r)),
    );
    return {
      ...reject("no_asleep_episode"),
      report: {
        ...absent("no_asleep_episode"),
        in_bed_minutes: inBed.length ? minutes(seconds(inBed)) : null,
      },
    };
  }
  if (window.previousUncertain && primary.start - window.start <= episodeGap)
    flags.push("possible_earlier_sleep");
  const bounds = group.reduce(
    (span, e) => ({
      start: Math.min(span.start, e.start),
      end: Math.max(span.end, e.end),
    }),
    { start: primary.start, end: primary.end },
  );
  const detailed = within(fine, bounds);
  if (seconds(subtract(detailed, awake)) < seconds(detailed))
    return reject("awake_asleep_conflict");
  if (primary.asleep < mainMinimum) {
    return {
      ...reject("short_episodes_only"),
      report: {
        ...absent("short_episodes_only"),
        other_sleep_minutes: minutes(group.reduce((n, e) => n + e.asleep, 0)),
        time_zone: zone,
      },
    };
  }
  if (group[1]?.asleep === primary.asleep)
    return reject("ambiguous_main_sleep");

  const observedAwake = within(awake, primary);
  const inBed = stage("inBed").filter((r) => overlaps(r, primary));
  const unspecified = within(coarse, primary);
  // An awake interval can trim either edge of a coarse record. Preserve
  // the warning even when the overlap lies outside the resulting episode.
  const interrupted = coarse.filter((r) => overlaps(r, primary));
  const fineSeconds = seconds(within(fine, primary));
  const awakeSeconds = seconds(observedAwake);
  if (seconds(subtract(unspecified, fine)) < seconds(unspecified))
    flags.push("coarse_stage_overlap");
  if (seconds(subtract(interrupted, awake)) < seconds(interrupted))
    flags.push("awake_overrides_unspecified");

  // Union time remains usable when two precise labels disagree. Never
  // assign an overlapping minute to two stage subtotals.
  const parts = stages.map((s) => seconds(within(stage(s), primary)));
  const ambiguous = parts.reduce((n, v) => n + v, 0) - fineSeconds > 0.001;
  if (ambiguous) flags.push("stage_overlap");
  parts.push(Math.max(0, primary.asleep - fineSeconds));
  const width = primary.end - primary.start;
  const staged =
    !ambiguous &&
    fineSeconds >= agreement * primary.asleep &&
    fineSeconds + awakeSeconds >= agreement * width;
  const report = {
    reason: null,
    time_zone: zone,
    main_sleep_minutes: minutes(primary.asleep),
    other_sleep_minutes:
      group.length > 1
        ? minutes(group.slice(1).reduce((n, e) => n + e.asleep, 0))
        : null,
    awake_minutes: observedAwake.length ? minutes(awakeSeconds) : null,
    in_bed_minutes: inBed.length ? minutes(seconds(inBed)) : null,
    unclassified_minutes: minutes(
      Math.max(0, width - primary.asleep - awakeSeconds),
    ),
    stage_minutes: ambiguous
      ? null
      : Object.fromEntries(
          [...stages, "asleepUnspecified"].map((s, i) => [
            s,
            parts[i] ? minutes(parts[i]) : null,
          ]),
        ),
  };
  return { primary, report, staged, zone, flags };
}

function aligned(a: Episode, b: Episode) {
  return (
    Math.min(a.end, b.end) - Math.max(a.start, b.start) >=
      agreement * Math.max(a.end - a.start, b.end - b.start) &&
    a.asleep - seconds(subtract(a.spans, b.spans)) >=
      agreement * Math.min(a.asleep, b.asleep)
  );
}
function sameSpans(a: Span[], b: Span[]) {
  return (
    a.length === b.length &&
    a.every((r, i) => r.start === b[i]!.start && r.end === b[i]!.end)
  );
}

/** Build 7 assigns each stage to its local end day. Assemble each source
 * independently over adjacent days before choosing the wake day's evidence.
 * Only fixed labels, counts, times in minutes and validated zones leave here. */
export function sleepDay(day: string, data: Map<string, Projection>) {
  const date = Temporal.PlainDate.from(day);
  const prev = date.subtract({ days: 1 }).toString();
  const next = date.add({ days: 1 });
  const following = next.toString();
  const days = [prev, day, following];
  const available = (d: string) =>
    data.has(d) && data.get(d)?.integrity !== "summary_only";
  const flags: string[] = [];
  if (!available(prev)) flags.push("previous_day_unverified");
  if (!available(following)) flags.push("following_day_unverified");
  if (days.some((d) => data.get(d)?.gaps.includes("sleep")))
    flags.push("detail_gaps");

  const groups = new Map<string, Sleep[]>();
  for (const row of data.get(day)?.sleep ?? [])
    if (!groups.has(row.source)) groups.set(row.source, []);
  for (const d of days.filter(available))
    for (const row of data.get(d)?.sleep ?? [])
      groups.get(row.source)?.push(row);
  const source_count = groups.size;
  if (source_count > 1) flags.push("multiple_sources");
  function unresolved(reason: string) {
    return {
      ...absent(reason),
      source_selection: "unresolved",
      source_count,
      flags,
    };
  }
  if (data.get(day)?.gaps.includes("sleep")) return unresolved("detail_gaps");
  if (!source_count) return unresolved("no_asleep_episode");

  const windows = new Map<string, Window>();
  function bounds(zone: string) {
    if (!windows.has(zone))
      windows.set(zone, {
        start: date.toZonedDateTime(zone).epochMilliseconds / 1000,
        end: next.toZonedDateTime(zone).epochMilliseconds / 1000,
        previousUncertain:
          !available(prev) || data.get(prev)!.gaps.includes("sleep"),
        nextUncertain:
          !available(following) || data.get(following)!.gaps.includes("sleep"),
      });
    return windows.get(zone)!;
  }
  const candidates = [];
  for (const rows of groups.values()) {
    const zone =
      rows.find((r) => r.stage.startsWith("asleep"))?.zone ?? rows[0]!.zone;
    if (rows.some((r) => r.zone !== zone))
      return unresolved("source_or_zone_conflict");
    candidates.push(candidate(rows, zone, bounds(zone)));
  }
  const valid = candidates.filter((c) => c.primary !== null);
  if (!valid.length) {
    const observations = candidates.filter(
      (c) => c.report.reason !== "no_asleep_episode",
    );
    const only =
      observations.length === 1
        ? observations[0]
        : source_count === 1
          ? candidates[0]
          : undefined;
    if (!only)
      return unresolved(
        observations.length ? "source_or_zone_conflict" : "no_asleep_episode",
      );
    return {
      ...only.report,
      flags: [...flags, ...only.flags],
      source_count,
      source_selection: "unresolved",
    };
  }
  if (
    candidates.some(
      (c) =>
        c.report.reason === "awake_asleep_conflict" ||
        c.report.reason === "ambiguous_main_sleep",
    )
  )
    return unresolved("source_or_zone_conflict");

  // A specific staged account may supersede a coarse description of the
  // same night. Equally strong accounts must agree on the actual intervals.
  const staged = valid.filter((c) => c.staged);
  const peers = staged.length ? staged : valid;
  const pick = peers[0]!;
  if (valid.some((c) => !sameSpans(c.primary.spans, pick.primary.spans)))
    flags.push("source_timing_disagreement");
  if (
    valid.some(
      (c) => c.zone !== pick.zone || !aligned(c.primary, pick.primary),
    ) ||
    peers.some((c) => !sameSpans(c.primary.spans, pick.primary.spans))
  )
    return unresolved("source_or_zone_conflict");

  // Never break ties by provider name or input order. For equivalent
  // sleep timelines publish only mutually agreed auxiliary observations.
  function agreed<K extends keyof typeof pick.report>(key: K) {
    const value = pick.report[key];
    if (
      peers.some((c) => JSON.stringify(c.report[key]) !== JSON.stringify(value))
    ) {
      flags.push("auxiliary_disagreement");
      return null;
    }
    return value;
  }
  const report = {
    ...pick.report,
    in_bed_minutes: agreed("in_bed_minutes"),
    awake_minutes: agreed("awake_minutes"),
    other_sleep_minutes: agreed("other_sleep_minutes"),
    stage_minutes: agreed("stage_minutes"),
    unclassified_minutes: agreed("unclassified_minutes"),
  };
  const source_selection =
    source_count === 1
      ? "single_source"
      : valid.length === 1
        ? "only_main_source"
        : peers.length === valid.length
          ? "corroborated"
          : "staged_consensus";
  return {
    ...report,
    source_count,
    source_selection,
    flags: [...new Set([...flags, ...peers.flatMap((c) => c.flags)])].sort(),
  };
}
