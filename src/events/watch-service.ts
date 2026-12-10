import type { WatchStore } from "./watch-store.js";
import {
  watchSpec,
  watchTopics,
  matchesFile,
  type WatchSpec,
  type WatchAdapter,
} from "./watches.js";
import type { WatchTopic } from "./contract.js";

export class WatchedEvents {
  constructor(
    private store: WatchStore,
    private adapter: WatchAdapter,
    private clock: () => number = Date.now,
  ) {}
  supports(name: keyof typeof watchTopics) {
    return this.store
      .headers()
      .some(
        (w) =>
          !w.paused &&
          w.spec.source === watchTopics[name] &&
          this.allowed(w.spec, new AbortController().signal),
      );
  }
  private allowed(w: WatchSpec, signal: AbortSignal) {
    return (
      this.adapter.supports(w.source) &&
      (this.adapter.authorized?.(w, signal) ?? true)
    );
  }
  list(signal: AbortSignal) {
    return this.store
      .all()
      .filter((w) => this.allowed(w.spec, signal))
      .map((w) => this.store.summary(w));
  }
  async manage(action: string, value: unknown, signal: AbortSignal) {
    if (action === "list") return { watches: this.list(signal) };
    if (this.store.consumer)
      throw Error("Watch changes require a trusted local command.");
    if (action === "grant" || action === "revoke") {
      const v = value as { watch_id: string; client: string };
      this.store.assign(v.watch_id, v.client, action === "grant");
      return { watch_id: v.watch_id, client: v.client, action };
    }
    if (action === "edit") {
      const input = value as { watch_id: string; spec: unknown };
      const w = this.store.get(input.watch_id);
      const spec = watchSpec.parse(input.spec);
      if (
        !w ||
        w.paused ||
        !this.allowed(spec, signal) ||
        spec.source !== w.spec.source
      )
        throw Error("Invalid watch edit.");
      const snap = await this.adapter.observe(spec, this.clock(), signal);
      this.store.edit(w, spec, snap, this.clock());
      return this.store.summary(this.store.get(w.id)!);
    }
    if (action === "add" || action === "preview") {
      const spec = watchSpec.parse(value);
      if (!this.allowed(spec, signal)) throw Error("Watch outside grant.");
      const snap = await this.adapter.observe(spec, this.clock(), signal);
      if (action === "preview")
        return {
          scope: spec,
          source: spec.source,
          label: spec.label,
          complete: snap.complete,
          matched: snap.entries.length,
          coverage: snap.coverage,
        };
      const id = this.store.create(spec, snap, this.clock());
      return this.store.summary(this.store.get(id)!);
    }
    if (
      typeof value !== "string" ||
      !["pause", "resume", "remove"].includes(action)
    )
      throw Error("Unknown watch command.");
    this.store.change(value, action as "pause" | "resume" | "remove");
    return { watch_id: value, action };
  }
  authorize(t: WatchTopic, signal: AbortSignal) {
    const w = this.store.get(t.arguments.watch_id);
    if (
      !w ||
      w.paused ||
      !w.initialized ||
      w.spec.source !== watchTopics[t.name] ||
      !this.allowed(w.spec, signal)
    )
      throw Error("Watch unavailable.");
    return w;
  }
  async startBoundary(t: WatchTopic, signal: AbortSignal) {
    const w = this.authorize(t, signal);
    const snap = await this.adapter.observe(w.spec, this.clock(), signal, w);
    if (!this.store.commit(w, snap, this.clock()))
      throw Error("Watch changed or scope incomplete. Retry subscription.");
  }
  async observe(signal: AbortSignal, only?: ReadonlySet<string>) {
    const scanned = new Set<string>();
    let failures = 0;
    for (const w of this.store.all()) {
      if (w.paused || (only && !only.has(w.id))) continue;
      signal.throwIfAborted();
      const lease = this.store.claim(w, this.clock());
      if (!lease) continue;
      try {
        if (!this.allowed(w.spec, signal)) throw Error("Grant changed.");
        const snap = await this.adapter.observe(
          w.spec,
          this.clock(),
          AbortSignal.any([signal, AbortSignal.timeout(65000)]),
          w,
        );
        if (this.store.commit(w, snap, this.clock())) scanned.add(w.id);
        else failures++;
      } catch {
        signal.throwIfAborted();
        this.store.degrade(w);
        failures++;
      } finally {
        this.store.release(w.id, lease);
      }
    }
    this.store.expire(this.clock());
    return { scanned, failures };
  }
  listen(signal: AbortSignal, notify: (id: string) => void) {
    const closers: (() => void)[] = [];
    for (const w of this.store.headers()) {
      if (w.paused || !this.allowed(w.spec, signal)) continue;
      try {
        const close = this.adapter.wake?.(w.spec, signal, () => notify(w.id));
        if (close) closers.push(close);
      } catch {
        /* Reconciliation also covers missing wake hints. */
      }
    }
    return () => {
      for (const close of closers) close();
    };
  }
  async read(
    ref: string,
    expected: string,
    content: boolean,
    signal: AbortSignal,
  ) {
    const found = this.store.lookup(ref);
    if (!found || !this.allowed(found.watch.spec, signal))
      return { status: "unavailable" };
    if (found.item.revision !== expected) return { status: "stale_revision" };
    const out = await this.adapter.read(
      found.watch.spec,
      found.watch.scope,
      found.item,
      content,
      signal,
    );
    const current = this.store.lookup(ref);
    if (!current || !this.allowed(current.watch.spec, signal))
      return { status: "unavailable" };
    if (current.item.revision !== expected) return { status: "stale_revision" };
    return out.status === "ok" ? { ...out, revision: expected } : out;
  }
  async eligible(
    t: WatchTopic,
    data: { resource_ref: string; revision: string },
    signal: AbortSignal,
  ) {
    const w = this.authorize(t, signal);
    if (t.name !== "file.ready" && t.name !== "contact.birthday_upcoming")
      return "yes";
    const item = w.resources.find((i) => i.ref === data.resource_ref);
    if (!item || item.revision !== data.revision) return "obsolete";
    if (
      t.name === "contact.birthday_upcoming" &&
      ((item.until ?? 0) <= this.clock() ||
        (item.due ?? Infinity) > this.clock())
    )
      return "obsolete";
    if (
      t.name === "file.ready" &&
      (!item.ready || !matchesFile(item.key, t.arguments.extensions ?? []))
    )
      return "obsolete";
    const result = await this.adapter.read(
      w.spec,
      w.scope,
      item,
      false,
      signal,
      t.name === "file.ready",
    );
    if (result.status === "stale_revision") return "wait";
    if (result.status !== "ok") return "wait";
    if (
      t.name === "file.ready" &&
      (result.value as { sync_state?: string })?.sync_state !== "local"
    )
      return "wait";
    return "yes";
  }
}
