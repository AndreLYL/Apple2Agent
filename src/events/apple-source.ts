import type { Application } from "../app.js";
import type { AccessContext, Domain } from "../core/context.js";
import type { RemindersModule } from "../modules/reminders.js";
import {
  day,
  type EventName,
  type EventSource,
  type LegacyTopic,
  type Occurrence,
  type Topic,
} from "./contract.js";

interface Handler {
  domain: Domain;
  authorize(ctx: AccessContext, t: Topic): void | Promise<void>;
  scan(
    ctx: AccessContext,
    t: Topic,
    since: number,
    now: number,
  ): Promise<Occurrence[]>;
}
type ArgsByName = { [T in LegacyTopic as T["name"]]: T["arguments"] };
function handler<N extends keyof ArgsByName>(
  name: N,
  domain: Domain,
  authorize: (ctx: AccessContext, args: ArgsByName[N]) => void | Promise<void>,
  scan: (
    ctx: AccessContext,
    args: ArgsByName[N],
    since: number,
    now: number,
  ) => Promise<Occurrence[]>,
): [EventName, Handler] {
  function args(t: Topic) {
    if (t.name !== name) throw Error("Event source mismatch.");
    return t.arguments as ArgsByName[N];
  }
  return [
    name,
    {
      domain,
      authorize: (ctx, t) => authorize(ctx, args(t)),
      scan: (ctx, t, since, now) => scan(ctx, args(t), since, now),
    },
  ];
}
export class AppleEventSource implements EventSource {
  private handlers: Map<EventName, Handler>;
  constructor(
    private app: Application,
    reminders: RemindersModule,
  ) {
    this.handlers = new Map([
      handler(
        "reminder.completed",
        "reminders",
        (ctx, { list_id }) => {
          reminders.checkEventList(ctx, list_id);
        },
        async (ctx, { list_id }, since, now) => {
          const rows = await reminders.completions(
            ctx,
            list_id,
            Math.max(since, now - 7 * day),
            now,
          );
          return rows.map((r) => ({
            entity: r.id,
            timestamp: Date.parse(r.completed_at),
            validUntil: Date.parse(r.completed_at) + 7 * day,
            data: { reminder_id: r.id, list_id, completed_at: r.completed_at },
          }));
        },
      ),
      handler(
        "calendar.upcoming",
        "calendar",
        async (ctx, { calendar_id }) => {
          const { calendars } = await app.calendar.list(ctx);
          if (!calendars.some((c) => c.calendar_id === calendar_id))
            throw Error("Calendar unavailable.");
        },
        async (ctx, { calendar_id, lead_minutes }, _since, now) => {
          const lead = lead_minutes * 60000;
          const rows = await app.calendar.triggerWindow(
            ctx,
            calendar_id,
            new Date(now),
            new Date(now + lead + 1000),
          );
          return rows
            .filter(
              (r) =>
                !r.all_day &&
                r.status?.toUpperCase() !== "CANCELLED" &&
                Date.parse(r.start) > now,
            )
            .map((r) => ({
              entity: r.event_id,
              timestamp: Date.parse(r.start) - lead,
              validUntil: Date.parse(r.start),
              data: {
                event_id: r.event_id,
                calendar_id,
                start: new Date(r.start).toISOString(),
                lead_minutes,
              },
            }));
        },
      ),
    ]);
  }
  supports(name: EventName) {
    const h = this.handlers.get(name);
    return (
      !!h &&
      this.app.enabledModules.includes(h.domain) &&
      this.app
        .context(new AbortController().signal)
        .capabilities.has(`${h.domain}:read`)
    );
  }
  private get(t: Topic) {
    const h = this.handlers.get(t.name);
    if (!h) throw Error("Unknown event source.");
    return h;
  }
  async authorize(t: Topic, signal: AbortSignal) {
    await this.get(t).authorize(this.app.context(signal), t);
  }
  scan(t: Topic, since: number, now: number, signal: AbortSignal) {
    return this.get(t).scan(this.app.context(signal), t, since, now);
  }
}
