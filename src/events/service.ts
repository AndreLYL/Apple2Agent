import { isWatchName } from "./watches.js";
import type { WatchAdapter } from "./watches.js";
import { WatchedEvents } from "./watch-service.js";
import type { WatchTopic, Topic, EventName } from "./contract.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  McpError,
  type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  definitions,
  day,
  startParams,
  stopParams,
  topic,
  type EventSource,
} from "./contract.js";
import { EventStore, type Destination, type Subscription } from "./store.js";
import {
  approvedURL,
  postWebhook,
  signedHeaders,
  signingKey,
  verifyCallback,
  type Post,
} from "./webhook.js";

export class AppleEvents {
  readonly watches?: WatchedEvents;
  constructor(
    private store: EventStore,
    private source: EventSource,
    private hosts: readonly string[],
    private post: Post = postWebhook,
    private clock: () => number = Date.now,
    adapter?: WatchAdapter,
  ) {
    if (adapter)
      this.watches = new WatchedEvents(store.watches, adapter, clock);
  }
  private supports(name: EventName) {
    return isWatchName(name)
      ? !!this.watches?.supports(name)
      : !this.store.consumer && this.source.supports(name);
  }
  private authorize(t: Topic, signal: AbortSignal) {
    if ("watch_id" in t.arguments) {
      if (!this.watches) throw Error("Watch unavailable.");
      this.watches.authorize(t as WatchTopic, signal);
      return;
    }
    return this.source.authorize(t, signal);
  }
  catalog() {
    return { events: definitions.filter((d) => this.supports(d.name)) };
  }
  async subscribe(input: unknown, signal: AbortSignal) {
    const p = startParams.parse(input),
      t = topic(p.name, p.arguments);
    if (!this.supports(t.name))
      throw new McpError(-32602, "Event outside this profile.");
    const url = approvedURL(p.delivery.url, this.hosts);
    signingKey(p.delivery.secret);
    await this.authorize(t, signal);
    const id = this.store.identity(t, url.href);
    const old = this.store.get(id);
    const now = this.clock();
    const previous =
      old && old.expires > now ? this.store.destination(old) : undefined;
    const secret = p.delivery.secret;
    const proof = this.store.callbackProof(url.href, secret);
    const verify = proof.until <= now;
    if (verify) await verifyCallback(this.post, url, id, secret, now, signal);
    signal.throwIfAborted();
    if (!this.supports(t.name))
      throw new McpError(-32602, "Event permission changed.");
    if (isWatchName(t.name) && !previous)
      await this.watches!.startBoundary(t as WatchTopic, signal);
    if (isWatchName(t.name)) this.watches!.authorize(t as WatchTopic, signal);
    const activated = this.clock();
    const destination: Destination = {
      url: url.href,
      secret,
    };
    if (previous && previous.secret !== secret) {
      destination.previous = previous.secret;
      destination.rotateUntil = activated + 300000;
    } else if (previous?.rotateUntil && previous.rotateUntil > activated) {
      destination.previous = previous.previous;
      destination.rotateUntil = previous.rotateUntil;
    }
    const expires = activated + Math.min(7 * day, p.ttlMs ?? day);
    if (verify) proof.until = activated + 3600000;
    this.store.save(
      id,
      t,
      destination,
      activated,
      expires,
      proof,
      old?.version,
    );
    return {
      id,
      refreshBefore: new Date(expires).toISOString(),
      cursor: null,
      truncated: false,
    };
  }
  unsubscribe(input: unknown) {
    const p = stopParams.parse(input),
      t = topic(p.name, p.arguments);
    const url = approvedURL(p.delivery.url, this.hosts);
    this.store.remove(this.store.identity(t, url.href));
    return {};
  }
  private async process(
    s: Subscription,
    signal: AbortSignal,
    scanned: ReadonlySet<string>,
  ) {
    const lease = randomUUID();
    if (!this.store.claim(s, lease, this.clock())) return;
    try {
      const t = topic(s.name, JSON.parse(s.args));
      if (!this.supports(t.name)) return;
      const dest = this.store.destination(s),
        url = approvedURL(dest.url, this.hosts);
      const at = this.clock();
      const watch = isWatchName(t.name) ? (t as WatchTopic) : undefined;
      if (watch && !scanned.has(watch.arguments.watch_id)) return;
      const candidates = watch
        ? []
        : await this.source.scan(
            t,
            s.started,
            at,
            AbortSignal.any([signal, AbortSignal.timeout(65000)]),
          );
      const observedAt = this.clock();
      const visible = watch
        ? undefined
        : this.store.record(s, lease, candidates, observedAt);
      for (const d of this.store.pending(s.id, observedAt)) {
        if (visible && !visible.has(d.id)) continue;
        if (watch) {
          const data = JSON.parse(d.body).data;
          const eligible = await this.watches!.eligible(watch, data, signal);
          if (eligible === "obsolete") this.store.supersede(d.id, s.id);
          if (eligible !== "yes") continue;
          this.watches!.authorize(watch, signal);
          if (!this.store.queued(d.id, s.id)) continue;
        }
        const now = this.clock();
        // Resume a slow batch on a fresh Apple scan so old schedules do not keep draining.
        if (now - observedAt >= 15000) return;
        if (
          !this.store.active(s, lease, now) ||
          !this.supports(t.name) ||
          signal.aborted
        )
          return;
        if (d.valid_until <= now) continue;
        const keys = [dest.secret];
        if (dest.previous && (dest.rotateUntil ?? 0) > now)
          keys.push(dest.previous);
        const headers = signedHeaders(d.id, s.id, d.body, now, keys);
        let status = 0;
        try {
          status = (
            await this.post(
              url,
              d.body,
              headers,
              AbortSignal.any([signal, AbortSignal.timeout(10000)]),
            )
          ).status;
        } catch {
          signal.throwIfAborted();
        }
        this.store.finish(s, lease, d, status, this.clock());
        if (status === 410) return;
      }
    } finally {
      this.store.release(s.id, lease);
    }
  }
  async tick(signal: AbortSignal, only?: ReadonlySet<string>) {
    // Resource failures are isolated. Never dispatch old queued data after an unsuccessful scan.
    const result = await this.watches?.observe(signal, only);
    let failed = result?.failures ?? 0;
    for (const s of this.store.collect(this.clock())) {
      signal.throwIfAborted();
      try {
        if (only && !isWatchName(s.name)) continue;
        await this.process(s, signal, result?.scanned ?? new Set());
      } catch {
        signal.throwIfAborted();
        failed++;
      }
    }
    this.store.checked(this.clock(), failed);
    return { scan_failures: failed };
  }
  async run(signal: AbortSignal, assertCurrent: () => void) {
    const dirty = new Set<string>();
    let nextFull = 0;
    while (!signal.aborted) {
      assertCurrent();
      let wake: () => void = () => {};
      const notified = new Promise<void>((resolve) => {
        wake = resolve;
      });
      const stop = this.watches?.listen(signal, (id) => {
        dirty.add(id);
        wake();
      });
      try {
        const full = this.clock() >= nextFull;
        for (const p of this.store.watches.settling())
          if (p.due <= this.clock()) dirty.add(p.id);
        const batch = full ? undefined : new Set(dirty);
        dirty.clear();
        if (full) nextFull = this.clock() + 15000;
        const result = await this.tick(signal, batch);
        if (result.scan_failures)
          process.stderr.write(JSON.stringify(result) + "\n");
        const nextDue = this.store.watches
          .settling()
          .reduce(
            (at, p) => Math.min(at, Math.max(this.clock() + 100, p.due)),
            nextFull,
          );
        const wait = new AbortController();
        try {
          await Promise.race([
            notified,
            sleep(Math.max(0, nextDue - this.clock()), undefined, {
              signal: AbortSignal.any([signal, wait.signal]),
            }),
          ]);
        } finally {
          wait.abort();
        }
        if (dirty.size) await sleep(250, undefined, { signal });
      } finally {
        stop?.();
      }
    }
  }
  status() {
    return this.store.status(this.clock());
  }
  close() {
    this.store.close();
  }
}

export function registerEvents(server: McpServer, events: AppleEvents) {
  if (events.watches) {
    const wrap = (value: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value) }],
    });
    server.registerTool(
      "events_list_watches",
      {
        description: "List watches available to this connection.",
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true },
      },
      async (_, extra) => wrap({ watches: events.watches!.list(extra.signal) }),
    );
    server.registerTool(
      "events_read_resource",
      {
        description: "Read a watched resource at an expected revision.",
        inputSchema: z
          .object({
            resource_ref: z.uuid(),
            expected_revision: z.uuid(),
            representation: z.enum(["metadata", "content"]),
          })
          .strict(),
        annotations: { readOnlyHint: true },
      },
      async (a, extra) =>
        wrap(
          await events.watches!.read(
            a.resource_ref,
            a.expected_revision,
            a.representation === "content",
            extra.signal,
          ),
        ),
    );
  }
  const capabilities: ServerCapabilities & { events: Record<string, never> } = {
    events: {},
  };
  server.server.registerCapabilities(capabilities);
  // The SDK's built-in request union predates MCP Events. Keep these as protocol methods.
  const params = z.unknown();
  server.server.setRequestHandler(
    z.object({
      method: z.literal("events/list"),
      params: z
        .object({
          cursor: z.null().optional(),
          _meta: z.unknown().optional(),
        })
        .strict()
        .optional(),
    }),
    async () => events.catalog(),
  );
  const guard = async <T>(fn: () => Promise<T> | T) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof McpError) throw e;
      if (e instanceof z.ZodError)
        throw new McpError(-32602, "Invalid event parameters.");
      throw new McpError(
        -32000,
        "Event operation unavailable. Check the current resource grant or retry.",
      );
    }
  };
  server.server.setRequestHandler(
    z.object({ method: z.literal("events/subscribe"), params }),
    (req, extra) => guard(() => events.subscribe(req.params, extra.signal)),
  );
  server.server.setRequestHandler(
    z.object({ method: z.literal("events/unsubscribe"), params }),
    (req) => guard(() => events.unsubscribe(req.params)),
  );
}
