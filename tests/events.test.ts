import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHmac, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { fixture } from "./fixtures.js";
import { AppleEventSource } from "../src/events/apple-source.js";
import { AppleEvents } from "../src/events/service.js";
import { EventStore } from "../src/events/store.js";
import { HubState } from "../src/core/hub-state.js";
import { RemindersModule } from "../src/modules/reminders.js";
import { AdvancedCalendarService } from "../src/services/calendar-advanced.js";
import { createServer } from "../src/mcp/server.js";
import { makeEvent } from "../src/core/ical.js";
import type { Application } from "../src/app.js";
import type { Post } from "../src/events/webhook.js";

function setup(
  t: TestContext,
  route: (receiver: Post) => Post = (receiver) => receiver,
) {
  const f = fixture(),
    root = mkdtempSync(join(tmpdir(), "apple-events-")),
    db = join(root, "events.sqlite");
  const state = new HubState(":memory:"),
    calendar = new AdvancedCalendarService(
      f.cfg,
      f.cal,
      f.refs,
      f.operations,
      state,
      root,
    );
  const list = f.refs.encode("reminder-list", {
    id: "tasks",
    source: "account",
  });
  const rows: {
    id: string;
    list_id: string;
    source_id: string;
    completed_at: string;
  }[] = [];
  const native = {
    async call(_ctx: unknown, _helper: string, op: string, args: any) {
      assert.equal(op, "reminder_completions");
      assert.ok(args.grants.lists.includes(args.list_id));
      return {
        reminders: rows
          .filter(
            (r) =>
              r.list_id === args.list_id &&
              Date.parse(r.completed_at) >= args.since_ms &&
              Date.parse(r.completed_at) <= args.until_ms,
          )
          .map((r) => ({ ...r })),
      };
    },
  };
  const reminders = new RemindersModule(f.cfg, native as any, f.refs, state);
  const grant = { reminder_lists: ["tasks", "another"] };
  let now = Date.parse("2026-04-01T10:00:00Z");
  const app = {
    context: (signal: AbortSignal) => ({ ...f.ctx, grants: grant, signal }),
    calendar,
    enabledModules: ["calendar", "reminders"],
    tools: reminders.tools,
    eventsFor: () => service,
  } as unknown as Application;
  const source = new AppleEventSource(app, reminders);
  const sig = () => "whsec_" + randomBytes(32).toString("base64");
  const secret = sig(),
    keys = [secret],
    url = "https://receiver.example.com/event-fixture";
  const params = {
    name: "reminder.completed",
    arguments: { list_id: list },
    delivery: { mode: "webhook", url, secret },
  };
  const stop = { ...params, delivery: { mode: "webhook", url } };
  const received: {
    body: any;
    headers: Record<string, string>;
    raw: string;
  }[] = [];
  let challenges = 0;
  const response = { status: 204, badChallenge: false };
  const post: Post = async (dest, raw, headers) => {
    assert.equal(dest.href, url);
    const data = JSON.parse(raw);
    const digest = (key: string) =>
      "v1," +
      createHmac("sha256", Buffer.from(key.slice(6), "base64"))
        .update(
          [headers["webhook-id"], headers["webhook-timestamp"], raw].join("."),
        )
        .digest("base64");
    assert.ok(
      keys.some((key) =>
        headers["webhook-signature"]!.split(" ").includes(digest(key)),
      ),
    );
    if (data.type === "verification") {
      challenges++;
      return {
        status: 200,
        body: JSON.stringify({
          challenge: response.badChallenge ? "bad" : data.challenge,
        }),
      };
    }
    assert.equal(headers["webhook-id"], data.eventId);
    assert.ok(headers["X-MCP-Subscription-Id"]);
    received.push({ body: data, headers, raw });
    return { status: response.status, body: "" };
  };
  const open = () =>
    new AppleEvents(
      new EventStore(db, "owner", f.cfg.ref_key),
      source,
      ["receiver.example.com"],
      route(post),
      () => now,
    );
  let service = open();
  const signal = new AbortController().signal;
  const add = (id: string, list_id = "tasks", time = now) =>
    rows.push({
      id,
      list_id,
      source_id: "account",
      completed_at: new Date(time).toISOString(),
    });
  const advance = (ms: number) => {
    now += ms;
  };
  const restart = () => {
    service.close();
    service = open();
  };
  t.after(() => {
    service.close();
    state.close();
    f.operations.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    f,
    app,
    db,
    list,
    signal,
    params,
    stop,
    received,
    keys,
    sig,
    response,
    add,
    advance,
    restart,
    open,
    grant,
    get events() {
      return service;
    },
    get now() {
      return now;
    },
    get challenges() {
      return challenges;
    },
    tick: () => service.tick(signal),
  };
}
test("MCP discovery, challenge and owner-filtered completion reach the receiver without a client query", async (t) => {
  const s = setup(t),
    server = createServer(s.app, "all"),
    client = new Client({ name: "subscriber", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const send = a.send.bind(a);
  let advertised = false;
  a.send = async (m: any, o) => {
    if (m.result?.capabilities)
      advertised = Object.hasOwn(m.result.capabilities, "events");
    return send(m, o);
  };
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const request = (method: string, params: unknown = {}) =>
    client.request({ method, params } as any, z.looseObject({}));
  assert.equal(advertised, true);
  assert.deepEqual(
    (await request("events/list")).events.map((d: any) => d.name),
    ["reminder.completed", "calendar.upcoming"],
  );
  s.add("existing", "tasks", s.now - 1000);
  const sub = await request("events/subscribe", s.params);
  assert.equal((await request("events/subscribe", s.params)).id, sub.id);
  assert.equal(s.challenges, 1);
  await s.tick();
  assert.equal(s.received.length, 0);
  s.advance(15000);
  s.add("fixture");
  s.add("elsewhere", "another");
  await s.tick();
  await s.tick();
  assert.equal(s.received.length, 1);
  const body = s.received[0]!.body;
  assert.equal(body.name, "reminder.completed");
  assert.equal(body.data.list_id, s.list);
  assert.deepEqual(Object.keys(body.data).sort(), [
    "completed_at",
    "list_id",
    "observed_at",
    "reminder_id",
  ]);
  assert.equal(
    s.f.refs.decode<any>("reminder", body.data.reminder_id).id,
    "fixture",
  );
  await request("events/unsubscribe", s.stop);
  await request("events/unsubscribe", s.stop);
  s.add("after-cancel");
  await s.tick();
  assert.equal(s.received.length, 1);
});
test("restart retries immutable bytes, rotates signatures, isolates revoked and expired subscriptions", async (t) => {
  const s = setup(t);
  await s.events.subscribe({ ...s.params, ttlMs: 60000 }, s.signal);
  s.advance(1000);
  s.add("r1");
  s.response.status = 503;
  await s.tick();
  s.restart();
  const replacement = s.sig();
  s.keys.push(replacement);
  await s.events.subscribe(
    {
      ...s.params,
      ttlMs: 60000,
      delivery: { ...s.params.delivery, secret: replacement },
    },
    s.signal,
  );
  s.grant.reminder_lists = [];
  s.advance(6000);
  await s.tick();
  assert.equal(s.received.length, 1);
  s.grant.reminder_lists = ["tasks"];
  s.response.status = 204;
  await s.tick();
  assert.equal(s.received.length, 2);
  assert.equal(s.received[0]!.raw, s.received[1]!.raw);
  assert.notEqual(
    s.received[0]!.headers["webhook-timestamp"],
    s.received[1]!.headers["webhook-timestamp"],
  );
  assert.equal(
    s.received[1]!.headers["webhook-signature"]!.split(" ").length,
    2,
  );
  s.advance(65000);
  s.add("expired");
  await s.tick();
  assert.equal(s.received.length, 2);
  assert.equal(s.events.status().active_subscriptions, 0);
  assert.ok(!readFileSync(s.db).includes(Buffer.from(replacement)));
});
test("moved and cancelled calendar occurrences suppress stale deliveries; the new lead time emits once", async (t) => {
  const s = setup(t),
    cal = s.f.cfg.default_calendar_id!;
  const params = {
    ...s.params,
    name: "calendar.upcoming",
    arguments: { calendar_id: cal, lead_minutes: 5 },
  };
  await s.events.subscribe(params, s.signal);
  const object = "https://caldav.icloud.com/home/personal/fixture.ics";
  const start = s.now + 6 * 60000,
    iso = (n: number) => new Date(n).toISOString();
  const schedule = (time: number) => {
    s.f.cal.data.set(
      object,
      makeEvent(
        {
          title: "Private fixture",
          timezone: "UTC",
          start: iso(time),
          end: iso(time + 60000),
        },
        "demo",
        new Date(time),
        new Date(time + 60000),
      ),
    );
  };
  schedule(start);
  await s.tick();
  assert.equal(s.received.length, 0);
  s.advance(61000);
  s.response.status = 503;
  await s.tick();
  assert.equal(s.received.length, 1);
  s.advance(6000);
  schedule(start + 600000);
  await s.tick();
  assert.equal(s.received.length, 1);
  s.advance(600000);
  s.f.cal.data.clear();
  await s.tick();
  assert.equal(s.received.length, 1);
  schedule(start + 600000);
  s.response.status = 204;
  await s.tick();
  await s.tick();
  assert.equal(s.received.length, 2);
  assert.equal(s.received[1]!.body.data.start, iso(start + 600000));
  assert.notEqual(s.received[0]!.body.eventId, s.received[1]!.body.eventId);
  assert.ok(!s.received[1]!.raw.includes("Private fixture"));
});
test("untrusted registration is rejected before activation and permanent HTTP responses stop retries", async (t) => {
  const s = setup(t);
  await assert.rejects(
    s.events.subscribe(
      { ...s.params, arguments: { list_id: "ungranted" } },
      s.signal,
    ),
  );
  await assert.rejects(
    s.events.subscribe(
      {
        ...s.params,
        delivery: {
          ...s.params.delivery,
          url: "https://other.example.com/receiver",
        },
      },
      s.signal,
    ),
  );
  await assert.rejects(
    s.events.subscribe(
      { ...s.params, delivery: { ...s.params.delivery, secret: "whsec_Zg==" } },
      s.signal,
    ),
  );
  assert.equal(s.challenges, 0);
  s.response.badChallenge = true;
  await assert.rejects(s.events.subscribe(s.params, s.signal), {
    code: -32015,
  });
  assert.equal(s.events.status().active_subscriptions, 0);
  s.response.badChallenge = false;
  await s.events.subscribe(s.params, s.signal);
  s.advance(1000);
  s.response.status = 413;
  s.add("large");
  await s.tick();
  s.advance(60000);
  await s.tick();
  assert.equal(s.received.length, 1);
  assert.equal(s.events.status().deliveries[0]?.state, "failed");
  s.add("gone");
  s.response.status = 410;
  await s.tick();
  assert.equal(s.events.status().active_subscriptions, 0);
});
test("concurrent workers deliver one event and a withdrawn lease cannot send after a scan", async (t) => {
  const s = setup(t),
    other = s.open();
  t.after(() => other.close());
  await s.events.subscribe(s.params, s.signal);
  s.advance(1000);
  s.add("one");
  await Promise.all([s.tick(), other.tick(s.signal)]);
  assert.equal(s.received.length, 1);
  s.advance(15000);
  s.add("two");
  const scanning = s.tick();
  s.events.unsubscribe(s.stop);
  await scanning;
  assert.equal(s.received.length, 1);
});

test("a local TLS subscriber receives the signed challenge and a pushed completion over a socket", async (t) => {
  const { createServer: httpsServer, request } = await import("node:https");
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const tls = mkdtempSync(join(tmpdir(), "apple-event-tls-"));
  t.after(() => rmSync(tls, { recursive: true, force: true }));
  const key = join(tls, "server.key"),
    crt = join(tls, "server.crt"),
    conf = join(tls, "openssl.cnf");
  writeFileSync(
    conf,
    [
      "[req]",
      "prompt=no",
      "distinguished_name=dn",
      "x509_extensions=ext",
      "[dn]",
      "CN=receiver.example.com",
      "[ext]",
      "subjectAltName=DNS:receiver.example.com",
    ].join("\n"),
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-config",
      conf,
      "-keyout",
      key,
      "-out",
      crt,
    ],
    { stdio: "ignore" },
  );
  const cert = readFileSync(crt),
    signal = new AbortController().signal;
  let handle: Post;
  const server = httpsServer(
    { key: readFileSync(key), cert },
    async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const headers = {
          ...req.headers,
          "X-MCP-Subscription-Id": req.headers["x-mcp-subscription-id"],
        } as Record<string, string>;
        const reply = await handle(
          new URL(req.url!, "https://receiver.example.com"),
          Buffer.concat(chunks).toString(),
          headers,
          signal,
        );
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(reply.body);
      } catch {
        res.writeHead(400);
        res.end();
      }
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  // Only the fixture connector maps this approved test host to a loopback socket.
  const s = setup(t, (receiver) => {
    handle = receiver;
    return (url, body, headers, signal) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: address.port,
            servername: url.hostname,
            method: "POST",
            path: url.pathname,
            ca: cert,
            headers: { ...headers, host: url.host },
            signal,
            agent: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (b) => chunks.push(b));
            res.on("error", reject);
            res.on("end", () =>
              resolve({
                status: res.statusCode!,
                body: Buffer.concat(chunks).toString(),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body);
      });
  });
  await s.events.subscribe(s.params, s.signal);
  s.advance(1000);
  s.add("socket-fixture");
  await s.tick();
  assert.equal(s.received.length, 1);
  assert.equal(s.events.status().deliveries[0]?.state, "accepted");
});

test("the CLI advertises events when configured and a separate worker reports its first cycle", async (t) => {
  const { spawn, execFileSync } = await import("node:child_process");
  const { once } = await import("node:events");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { writeFileSync } = await import("node:fs");
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { config } = await import("./fixtures.js");
  const dir = mkdtempSync(join(tmpdir(), "apple-event-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "config.json"), JSON.stringify(config()), {
    mode: 0o600,
  });
  const env = {
    ...process.env,
    APPLE2AGENT_DATA_DIR: dir,
    NODE_NO_WARNINGS: "1",
  };
  const base = ["--import", "tsx", "src/cli.ts"];
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [...base, ...args], {
        env,
        encoding: "utf8",
      }),
    );
  async function catalog() {
    const c = new Client({ name: "isolated-cli", version: "1" });
    const stdio = new StdioClientTransport({
      command: process.execPath,
      args: [...base, "serve", "--profile", "readonly"],
      env: env as Record<string, string>,
      stderr: "pipe",
    });
    try {
      await c.connect(stdio);
      return await c.request(
        { method: "events/list" },
        z.object({ events: z.array(z.object({ name: z.string() })) }),
      );
    } finally {
      await c.close();
    }
  }
  await assert.rejects(catalog(), { code: -32601 });
  assert.equal(
    cli("events-configure", "receiver.example.com").events_enabled,
    true,
  );
  assert.deepEqual(
    (await catalog()).events.map((e) => e.name),
    ["calendar.upcoming"],
  );
  assert.equal(cli("events-status").last_cycle_at, null);
  const worker = spawn(process.execPath, [...base, "events-run"], {
    env,
    stdio: "ignore",
  });
  const ended = once(worker, "exit");
  try {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline && !cli("events-status").last_cycle_at)
      await delay(75);
    const status = cli("events-status");
    assert.ok(status.last_cycle_at);
    assert.equal(status.active_subscriptions, 0);
    assert.equal(status.last_cycle_scan_failures, 0);
  } finally {
    worker.kill("SIGTERM");
    await ended;
  }
  assert.equal(cli("events-configure", "--off").events_enabled, false);
  await assert.rejects(catalog(), { code: -32601 });
});

test("a persisted subscription continues after its MCP session closes", async (t) => {
  const s = setup(t);
  const server = createServer(s.app, "all");
  const client = new Client({ name: "temporary-subscriber", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    await client.request(
      { method: "events/subscribe", params: s.params },
      z.object({ id: z.string() }),
    );
  } finally {
    await client.close();
    await server.close();
  }
  const worker = s.open();
  t.after(() => worker.close());
  s.advance(15000);
  s.add("after-disconnect");
  assert.deepEqual(await worker.tick(s.signal), { scan_failures: 0 });
  assert.equal(s.received.length, 1);
  assert.equal(
    s.f.refs.decode<any>("reminder", s.received[0]!.body.data.reminder_id).id,
    "after-disconnect",
  );
});

test("verification is cached per owner, callback and key across independent filters", async (t) => {
  const s = setup(t);
  const first = await s.events.subscribe(s.params, s.signal);
  const second = await s.events.subscribe(
    {
      ...s.params,
      arguments: {
        list_id: s.f.refs.encode("reminder-list", {
          id: "another",
          source: "account",
        }),
      },
    },
    s.signal,
  );
  assert.notEqual(first.id, second.id);
  assert.equal(s.challenges, 1);
  s.advance(3600001);
  await s.events.subscribe(s.params, s.signal);
  assert.equal(s.challenges, 2);
});
