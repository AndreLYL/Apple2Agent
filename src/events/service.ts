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
  constructor(
    private store: EventStore,
    private source: EventSource,
    private hosts: readonly string[],
    private post: Post = postWebhook,
    private clock: () => number = Date.now,
  ) {}
  catalog() {
    return { events: definitions.filter((d) => this.source.supports(d.name)) };
  }
  async subscribe(input: unknown, signal: AbortSignal) {
    const p = startParams.parse(input),
      t = topic(p.name, p.arguments);
    if (!this.source.supports(t.name))
      throw new McpError(-32602, "Event outside this profile.");
    const url = approvedURL(p.delivery.url, this.hosts);
    signingKey(p.delivery.secret);
    await this.source.authorize(t, signal);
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
    if (!this.source.supports(t.name))
      throw new McpError(-32602, "Event permission changed.");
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
  private async process(s: Subscription, signal: AbortSignal) {
    const lease = randomUUID();
    if (!this.store.claim(s, lease, this.clock())) return;
    try {
      const t = topic(s.name, JSON.parse(s.args));
      if (!this.source.supports(t.name)) return;
      const dest = this.store.destination(s),
        url = approvedURL(dest.url, this.hosts);
      const at = this.clock();
      const candidates = await this.source.scan(
        t,
        s.started,
        at,
        AbortSignal.any([signal, AbortSignal.timeout(65000)]),
      );
      const observedAt = this.clock();
      const visible = this.store.record(s, lease, candidates, observedAt);
      for (const d of this.store.pending(s.id, observedAt)) {
        if (!visible.has(d.id)) continue;
        const now = this.clock();
        // Resume a slow batch on a fresh Apple scan so old schedules do not keep draining.
        if (now - observedAt >= 15000) return;
        if (
          !this.store.active(s, lease, now) ||
          !this.source.supports(t.name) ||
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
  async tick(signal: AbortSignal) {
    // Resource failures are isolated. Never dispatch old queued data after an unsuccessful scan.
    let failed = 0;
    for (const s of this.store.collect(this.clock())) {
      signal.throwIfAborted();
      try {
        await this.process(s, signal);
      } catch {
        signal.throwIfAborted();
        failed++;
      }
    }
    this.store.checked(this.clock(), failed);
    return { scan_failures: failed };
  }
  async run(signal: AbortSignal, assertCurrent: () => void) {
    while (!signal.aborted) {
      assertCurrent();
      const result = await this.tick(signal);
      if (result.scan_failures)
        process.stderr.write(JSON.stringify(result) + "\n");
      await sleep(15000, undefined, { signal });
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
