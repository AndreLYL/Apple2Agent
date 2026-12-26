import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { AppError, invalid } from "../core/errors.js";
import { current, type Grant } from "../health/access.js";
import { snapshot } from "../health/index.js";
import { explorationTools, explore } from "../health/explore.js";
import { analyze } from "../health/analytics.js";
import { activities, metrics, type HealthQuery } from "../health/types.js";

const date = z.iso.date().regex(/^(?:[1-9]\d{3})-/);
const range = { from: date.optional(), to: date.optional() };
const schemas = {
  health_status: z.strictObject(range),
  health_daily: z.strictObject({
    day: date,
    metrics: z.array(z.enum(metrics)).min(1).max(metrics.length).optional(),
  }),
  health_trends: z.strictObject({
    metric: z.enum(activities),
    end: date.optional(),
    period_days: z.number().int().min(1).max(366).optional(),
    baseline_days: z.number().int().min(1).max(366).optional(),
  }),
  health_sleep: z.strictObject(range),
  health_workouts: z.strictObject(range),
};
type Tool = keyof typeof schemas;
const descriptions: Record<Tool, string> = {
  health_status:
    "Check local scan and metric coverage. Inclusive from/to, up to 366 days; defaults to last 35 days including today. Report verified_days and summary_only_days separately. Missing never means zero or denied.",
  health_daily:
    "Read selected, locally authorized summaries for one archive day. Omit metrics for all authorized metrics. summary_only allows activity totals without verified detail. Today's data is partial.",
  health_trends:
    "Compare HealthKit merged daily totals for non-overlapping completed periods ending on end (default yesterday). Defaults to 7 vs previous 28 days. Report coverage, summary_only_days and time zones.",
  health_sleep:
    "Main sleep and other observed sleep in minutes, grouped by wake date. Inspect source selection and coverage flags. Requires verified detail. Inclusive from/to up to 93 days; defaults to 7 days including today.",
  health_workouts:
    "Recorded training by start day and activity, with duration in seconds. Missing is unknown. Inclusive from/to up to 93 days; defaults to 7 days including today.",
};

function denied(): never {
  throw new AppError(
    "PERMISSION_DENIED",
    "Health query outside the current grant.",
    "Use a locally enabled health tool and metric.",
  );
}

// Health has a dedicated local endpoint. Never merge its tools or capabilities
// into the legacy/all/readonly registry or pass account context as a grant.
function legacyTools(grant: Grant) {
  if (!grant.allowed.length) return [];
  const allowed = grant.allowed,
    activity = activities.filter((m) => allowed.includes(m));
  return (Object.keys(schemas) as Tool[]).flatMap((name) => {
    if (
      (name === "health_sleep" && !allowed.includes("sleep")) ||
      (name === "health_workouts" && !allowed.includes("workouts")) ||
      (name === "health_trends" && !activity.length)
    )
      return [];
    const schema =
      name === "health_daily"
        ? schemas.health_daily.extend({
            metrics: z
              .array(z.enum(allowed))
              .min(1)
              .max(allowed.length)
              .optional(),
          })
        : name === "health_trends"
          ? schemas.health_trends.extend({ metric: z.enum(activity) })
          : schemas[name];
    return [{ name, description: descriptions[name], schema }];
  });
}

export function healthTools(grant: Grant) {
  return [...legacyTools(grant), ...explorationTools(grant)];
}
function query(
  grant: Grant,
  name: string,
  input: unknown,
  today: Temporal.PlainDate,
): HealthQuery {
  const def = legacyTools(grant).find((t) => t.name === name);
  if (!def) denied();
  const parsed = def.schema.safeParse(input);
  if (!parsed.success)
    invalid("Check dates, fields, supported metrics and query limits.");
  const tool = def.name;
  switch (tool) {
    case "health_daily": {
      const { day, metrics } = schemas[tool].parse(parsed.data);
      if (day > today.toString()) invalid("Choose today or an earlier date.");
      return { tool, day, metrics: [...new Set(metrics ?? grant.allowed)] };
    }
    case "health_trends": {
      const {
        metric,
        end = today.subtract({ days: 1 }).toString(),
        period_days = 7,
        baseline_days = 28,
      } = schemas[tool].parse(parsed.data);
      if (end >= today.toString()) invalid("Trends require completed days.");
      return { tool, metric, end, period_days, baseline_days };
    }
    default: {
      const { from: start, to = today.toString() } = schemas[tool].parse(
        parsed.data,
      );
      const status = tool === "health_status";
      const end = Temporal.PlainDate.from(to);
      const from = start ?? end.subtract({ days: status ? 34 : 6 }).toString();
      if (
        to > today.toString() ||
        from > to ||
        end.since(from).days >= (status ? 366 : 93)
      )
        invalid(
          "Choose an ordered range within the tool limit ending no later than today.",
        );
      return { tool, from, to };
    }
  }
}

function bounds(q: HealthQuery): [string, string] {
  if (q.tool === "health_trends")
    return [
      Temporal.PlainDate.from(q.end)
        .subtract({ days: q.period_days + q.baseline_days - 1 })
        .toString(),
      q.end,
    ];
  const [from, to] =
    q.tool === "health_daily" ? [q.day, q.day] : [q.from, q.to];
  return [
    Temporal.PlainDate.from(from).subtract({ days: 1 }).toString(),
    Temporal.PlainDate.from(to).add({ days: 1 }).toString(),
  ];
}

export function healthQuery(
  dir: string,
  grant: Grant,
  name: string,
  input: unknown,
) {
  current(dir, grant);
  if (!Object.hasOwn(schemas, name)) return explore(dir, grant, name, input);
  if (name === "health_status" && !grant.allowed.length)
    return explore(dir, grant, "health_metrics", input);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = Temporal.Now.plainDateISO(timezone);
  const q = query(grant, name, input, today);
  const { days, meta } = snapshot(dir, grant, ...bounds(q));
  const result = analyze({
    days,
    allowed: grant.allowed,
    query: q,
    today: today.toString(),
    timezone,
  });
  current(dir, grant);
  return { ...result, index: meta };
}
