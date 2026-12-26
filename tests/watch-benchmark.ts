// Run separately on macOS after npm run build. All files and event state are temporary.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture } from "./fixtures.js";
import { allCapabilities } from "../src/core/context.js";
import { ProcessNativeBridge } from "../src/core/native.js";
import { AppleWatchSources } from "../src/events/watch-sources.js";
import { EventStore } from "../src/events/store.js";
import { AppleEvents } from "../src/events/service.js";

const temp = await mkdtemp(join(tmpdir(), "apple-watch-bench-")),
  f = fixture();
async function batch(root: string, start: number, end: number) {
  for (let i = start; i < end; i += 64)
    await Promise.all(
      Array.from({ length: Math.min(64, end - i) }, (_, j) =>
        writeFile(join(root, `${i + j}.md`), "sample"),
      ),
    );
}
const root = join(temp, "large"),
  burst = join(temp, "burst");
const ctx = {
  ...f.ctx,
  capabilities: new Set(allCapabilities),
  grants: { drive_roots: [root, burst] },
};
const app: any = {
  context: (signal: AbortSignal) => ({ ...ctx, signal }),
  enabledModules: ["drive"],
};
const adapter = new AppleWatchSources(
  app,
  f.refs,
  new ProcessNativeBridge(),
  {} as any,
  temp,
);
const signal = new AbortController().signal;
const accepted = new Map<string, number>();
const service = new AppleEvents(
  new EventStore(join(temp, "events.sqlite"), "fixture", "fixture"),
  { supports: () => false, authorize: async () => {}, scan: async () => [] },
  ["test.example"],
  async (_, raw) => {
    const body = JSON.parse(raw);
    if (body.type === "verification")
      return {
        status: 200,
        body: JSON.stringify({ challenge: body.challenge }),
      };
    accepted.set(body.data.resource_ref, performance.now());
    return { status: 204, body: "" };
  },
  Date.now,
  adapter,
);
const add = (root: string) =>
  service.watches!.manage(
    "add",
    {
      source: "drive",
      label: "benchmark",
      root_id: f.refs.encode("drive-root", { path: root }),
    },
    signal,
  ) as Promise<any>;
try {
  await mkdir(root);
  await mkdir(burst);
  let previous = 0;
  for (const count of [1000, 10000]) {
    await batch(root, previous, count);
    previous = count;
    const begin = performance.now(),
      cpu = process.cpuUsage(),
      before = process.memoryUsage().rss;
    const watch = await add(root);
    assert.equal(watch.observed_resources, count);
    const cost = process.cpuUsage(cpu);
    console.log(
      JSON.stringify({
        files: count,
        baseline_ms: Math.round(performance.now() - begin),
        worker_cpu_ms: Math.round((cost.user + cost.system) / 1000),
        worker_rss_change_mib: Math.round(
          (process.memoryUsage().rss - before) / 1048576,
        ),
      }),
    );
    await service.watches!.manage("remove", watch.watch_id, signal);
  }
  const w = await add(burst),
    stop = new AbortController();
  await service.subscribe(
    {
      name: "file.ready",
      arguments: { watch_id: w.watch_id },
      delivery: {
        mode: "webhook",
        url: "https://test.example/benchmark",
        secret: "whsec_" + randomBytes(32).toString("base64"),
      },
    },
    signal,
  );
  const running = service
    .run(stop.signal, () => {})
    .catch((e) => {
      if (!stop.signal.aborted) throw e;
    });
  try {
    await sleep(150);
    const epoch = performance.now();
    await batch(burst, 0, 100);
    while (accepted.size < 100 && performance.now() - epoch < 60000)
      await sleep(50);
    assert.equal(accepted.size, 100);
    const latencies = [...accepted.values()]
      .map((v) => Math.round(v - epoch))
      .sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        files: 100,
        from_batch_start_to_callback_ms: {
          p50: latencies[49],
          p95: latencies[94],
        },
      }),
    );
  } finally {
    stop.abort();
    await running;
  }
} finally {
  service.close();
  await rm(temp, { recursive: true, force: true });
}
