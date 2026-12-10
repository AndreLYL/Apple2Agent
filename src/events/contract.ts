import { z } from "zod";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

import {
  watchTopics,
  isWatchName,
  watchArgs,
  mailArgs,
  fileArgs,
  type WatchName,
} from "./watches.js";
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
export type LegacyTopic =
  | { name: "reminder.completed"; arguments: z.infer<typeof reminderArgs> }
  | { name: "calendar.upcoming"; arguments: z.infer<typeof calendarArgs> };
export type WatchTopic = {
  name: WatchName;
  arguments: z.infer<typeof fileArgs> & z.infer<typeof mailArgs>;
};
export type Topic = LegacyTopic | WatchTopic;
export type EventName = Topic["name"];
export function topic(name: string, args: unknown): Topic {
  if (name === "reminder.completed")
    return { name, arguments: reminderArgs.parse(args) };
  if (name === "calendar.upcoming")
    return { name, arguments: calendarArgs.parse(args) };
  if (isWatchName(name))
    return {
      name,
      arguments: (name.startsWith("file.")
        ? fileArgs
        : name === "mail.inbox_added"
          ? mailArgs
          : watchArgs
      ).parse(args),
    };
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
  ...Object.entries(watchTopics).map(([key, source]) =>
    definition(
      key as WatchName,
      {
        "file.ready": "A stable local file version is available to read.",
        "file.added": "A file entered the watched directory.",
        "file.updated": "A watched file version changed.",
        "note.added": "A new note stabilized in the watched folder.",
        "note.updated": "A watched note edit stabilized.",
        "mail.inbox_added": "A message entered the selected inbox.",
        "contact.birthday_upcoming":
          "A watched birthday reached its configured local reminder time.",
      }[key]!,
      source === "drive" ? fileArgs : source === "mail" ? mailArgs : watchArgs,
      z
        .object({
          schema_version: z.literal(1),
          source_event_id: z.uuid(),
          watch_id: z.uuid(),
          resource_ref: z.uuid(),
          revision: z.uuid(),
          resource_sequence: z.number().int().positive(),
          observed_at: instant,
          reason: z.enum(["added", "updated", "entered_inbox", "birthday"]),
          availability: z.enum(["local", "unavailable"]).optional(),
        })
        .strict(),
    ),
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
