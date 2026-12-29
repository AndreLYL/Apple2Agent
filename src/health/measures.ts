import { archiveCatalog } from "./pair-catalog.js";
import { activities } from "./types.js";

export type Basis =
  | "healthkit_daily_total"
  | "main_sleep_minutes"
  | "workout_duration_seconds"
  | "sample_mean"
  | "observed_sum"
  | "category_count"
  | "record_count"
  | "field_mean"
  | "activity_ring";
export interface Measure {
  id: string;
  key: string;
  name: string;
  unit: string;
  basis: Basis;
  field?: string;
}

// Only the three HealthKit totals are reconciled across devices. Other
// cumulative quantities are observed contributions within a single source.
const cumulative = new Set(
  `AppleExerciseTime AppleMoveTime AppleStandTime BasalEnergyBurned
DistanceCrossCountrySkiing DistanceCycling DistanceDownhillSnowSports DistancePaddleSports
DistanceRowing DistanceSkatingSports DistanceSwimming DistanceWheelchair FlightsClimbed NikeFuel PushCount
SwimmingStrokeCount InsulinDelivery NumberOfAlcoholicBeverages NumberOfTimesFallen TimeInDaylight InhalerUsage`.split(
    /\s+/,
  ),
);
function measure(
  key: string,
  id: string,
  name: string,
  kind: string,
  unit: string,
): Measure {
  const base = { key, id, name };
  if ((activities as readonly string[]).includes(id))
    return { ...base, unit, basis: "healthkit_daily_total" };
  if (id === "sleep")
    return { ...base, unit: "min", basis: "main_sleep_minutes" };
  if (id === "workouts")
    return { ...base, unit: "s", basis: "workout_duration_seconds" };
  if (kind === "Q")
    return {
      ...base,
      unit,
      basis:
        cumulative.has(key) || key.startsWith("Dietary")
          ? "observed_sum"
          : "sample_mean",
    };
  if (kind === "C")
    return { ...base, unit: "records", basis: "category_count" };
  if (key === "GAD7" || key === "PHQ9")
    return { ...base, unit: "score", field: "score", basis: "field_mean" };
  if (key === "StateOfMind")
    return { ...base, unit: "valence", field: "valence", basis: "field_mean" };
  return { ...base, unit: "records", basis: "record_count" };
}
const definitions = archiveCatalog.map(([, key, id, name, kind, unit]) =>
  measure(key, id, name, kind, unit),
);
for (const [id, field, unit, name] of [
  ["ring_active_energy", "activeKcal", "kcal", "活动环能量"],
  ["ring_exercise", "exerciseMin", "min", "锻炼环时间"],
  ["ring_stand", "standHours", "h", "站立环小时数"],
  ["ring_move", "moveMin", "min", "活动环时间"],
  ["ring_energy_goal", "activeKcalGoal", "kcal", "活动环目标"],
  ["ring_exercise_goal", "exerciseMinGoal", "min", "锻炼环目标"],
  ["ring_stand_goal", "standHoursGoal", "h", "站立环目标"],
] as const)
  definitions.push({
    key: "ActivitySummary",
    id,
    name,
    field,
    unit,
    basis: "activity_ring",
  });
definitions.push(
  {
    id: "ecg_average_heart_rate",
    key: "Electrocardiogram",
    basis: "field_mean",
    field: "averageBPM",
    name: "心电图平均心率",
    unit: "count/min",
  },
  {
    id: "heartbeat_count",
    key: "HeartbeatSeries",
    basis: "observed_sum",
    field: "beatCount",
    name: "心跳序列记录的搏动数",
    unit: "count",
  },
  {
    id: "route_point_count",
    key: "WorkoutRoute",
    basis: "observed_sum",
    field: "locationCount",
    name: "训练路线点数",
    unit: "count",
  },
);
export const measures = new Map(definitions.map((m) => [m.id, m]));
export const measureIds = [...measures.keys()];

export const supportsHours = (m: Measure) =>
  ![
    "healthkit_daily_total",
    "activity_ring",
    "main_sleep_minutes",
    "workout_duration_seconds",
  ].includes(m.basis);
export function selection(ids: string[]) {
  const byKey = new Map<string, Measure[]>();
  for (const id of ids) {
    const m = measures.get(id)!;
    if (!byKey.has(m.key)) byKey.set(m.key, []);
    byKey.get(m.key)!.push(m);
  }
  return byKey;
}
