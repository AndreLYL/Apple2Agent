import { z } from "zod";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

const reference = z.string().min(1).max(16384);
const reminderArgs = z.object({ list_id: reference }).strict();
const calendarArgs = z
  .object({
    calendar_id: reference,
    lead_minutes: z.number().int().min(1).max(1440),
  })
  .strict();
const instant = z.iso.datetime({ offset: true });
const meta = z.record(z.string(), z.unknown()).optional();
const delivery = z
  .object({ mode: z.literal("webhook"), url: z.string().min(1).max(4096) })
  .strict();
export const stopParams = z
  .object({ name: z.string(), arguments: z.unknown(), delivery, _meta: meta })
  .strict();
export const startParams = stopParams.extend({
  delivery: delivery.extend({
    secret: z
      .string()
      .regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
      .max(100),
  }),
  cursor: z.null().optional(),
  ttlMs: z.number().int().positive().safe().nullable().optional(),
});
export type Topic =
  | { name: "reminder.completed"; arguments: z.infer<typeof reminderArgs> }
  | { name: "calendar.upcoming"; arguments: z.infer<typeof calendarArgs> };
export type EventName = Topic["name"];
export function topic(name: string, args: unknown): Topic {
  if (name === "reminder.completed")
    return { name, arguments: reminderArgs.parse(args) };
  if (name === "calendar.upcoming")
    return { name, arguments: calendarArgs.parse(args) };
  throw new McpError(-32602, "Unknown event name.");
}
function definition(
  name: EventName,
  description: string,
  args: z.ZodObject,
  data: z.ZodObject,
) {
  return {
    name,
    description,
    delivery: ["webhook"],
    inputSchema: z.toJSONSchema(args),
    payloadSchema: z.toJSONSchema(data),
  };
}
export const definitions = [
  definition(
    "reminder.completed",
    "A reminder in the selected list was completed.",
    reminderArgs,
    z
      .object({
        list_id: reference,
        reminder_id: reference,
        completed_at: instant,
        observed_at: instant,
      })
      .strict(),
  ),
  definition(
    "calendar.upcoming",
    "A timed event in the selected calendar reached its lead time.",
    calendarArgs,
    z
      .object({
        calendar_id: reference,
        event_id: reference,
        start: instant,
        lead_minutes: z.number().int(),
        observed_at: instant,
      })
      .strict(),
  ),
];
export const day = 86400000;
export interface Occurrence {
  entity: string;
  timestamp: number;
  validUntil: number;
  data: Record<string, string | number>;
}
export interface EventSource {
  supports(name: EventName): boolean;
  authorize(topic: Topic, signal: AbortSignal): Promise<void>;
  scan(
    topic: Topic,
    since: number,
    now: number,
    signal: AbortSignal,
  ): Promise<Occurrence[]>;
}
