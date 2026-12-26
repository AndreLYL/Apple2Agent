export const activities = [
  "steps",
  "active_energy",
  "walk_run_distance",
] as const;
export const metrics = [...activities, "sleep", "workouts"] as const;
export type Activity = (typeof activities)[number];
export type Metric = (typeof metrics)[number];
export interface Interval {
  start: number;
  end: number; // Unix seconds
  source: string; // opaque local digest, never expose
  zone: string;
}
export interface Sleep extends Interval {
  stage: string;
}
export interface Workout extends Interval {
  activity: number;
  durationSeconds: number;
}
export interface Projection {
  integrity?: "embedded_counts" | "summary_only";
  totals: Partial<Record<Activity, { value: number; zone: string }>>;
  sleep: Sleep[];
  workouts: Workout[];
  gaps: Metric[];
}
export type State =
  | "verified"
  | "summary_only"
  | "pending"
  | "not_downloaded"
  | "invalid"
  | "changed"
  | "conflict"
  | "unavailable";
export interface IndexedDay {
  day: string;
  state: State;
  data?: Projection; // verified pairs or eligible activity summaries
}
export interface Pair {
  observations?: Record<string, import("./collect.js").Observation>;
  data: Projection;
  ids: string[]; // opaque SHA-256 of metric + UUID for authorized metrics only
}
export type HealthQuery =
  | { tool: "health_status"; from: string; to: string }
  | { tool: "health_daily"; day: string; metrics: Metric[] }
  | {
      tool: "health_trends";
      metric: Activity;
      end: string;
      period_days: number;
      baseline_days: number;
    }
  | { tool: "health_sleep"; from: string; to: string }
  | { tool: "health_workouts"; from: string; to: string };
export interface AnalysisInput {
  days: IndexedDay[]; // ascending, missing days not included. include adjacent days for sleep and workout grouping
  allowed: Metric[];
  today: string;
  timezone: string;
  query: HealthQuery;
}
