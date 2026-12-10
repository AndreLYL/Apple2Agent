import type { Application } from "../app.js";
import type { RemindersModule } from "../modules/reminders.js";
import type { EventName, EventSource, Occurrence, Topic } from "./contract.js";
import { day } from "./contract.js";
export class AppleEventSource implements EventSource {
  constructor(
    private app: Application,
    private reminders: RemindersModule,
  ) {}
  supports(name: EventName) {
    const domain = name === "calendar.upcoming" ? "calendar" : "reminders";
    return (
      this.app.enabledModules.includes(domain) &&
      this.app
        .context(new AbortController().signal)
        .capabilities.has(
          domain === "calendar" ? "calendar:read" : "reminders:read",
        )
    );
  }
  async authorize(t: Topic, signal: AbortSignal) {
    const ctx = this.app.context(signal);
    if (t.name === "reminder.completed") {
      this.reminders.checkEventList(ctx, t.arguments.list_id);
    } else {
      const { calendars } = await this.app.calendar.list(ctx);
      if (!calendars.some((c) => c.calendar_id === t.arguments.calendar_id))
        throw new Error("Calendar unavailable.");
    }
  }
  async scan(
    t: Topic,
    since: number,
    now: number,
    signal: AbortSignal,
  ): Promise<Occurrence[]> {
    const ctx = this.app.context(signal);
    if (t.name === "reminder.completed") {
      // Overlap across polls handles delayed iCloud sync and sleep; the outbox deduplicates by completion.
      const list = t.arguments.list_id;
      const rows = await this.reminders.completions(
        ctx,
        list,
        Math.max(since, now - 7 * day),
        now,
      );
      return rows.map((r) => ({
        entity: r.id,
        timestamp: Date.parse(r.completed_at),
        validUntil: Date.parse(r.completed_at) + 7 * day,
        data: {
          reminder_id: r.id,
          list_id: list,
          completed_at: r.completed_at,
        },
      }));
    }
    const { calendar_id, lead_minutes } = t.arguments;
    const lead = lead_minutes * 60000;
    const rows = await this.app.calendar.triggerWindow(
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
  }
}
