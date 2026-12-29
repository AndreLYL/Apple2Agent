import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  writeFile,
  mkdir,
  rename,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { EventStore } from "../src/events/store.js";
import { AppleEvents } from "../src/events/service.js";
import { AppleWatchSources } from "../src/events/watch-sources.js";
import { ProcessNativeBridge } from "../src/core/native.js";
import { allCapabilities } from "../src/core/context.js";
import { fixture } from "./fixtures.js";
import type { WatchAdapter } from "../src/events/watches.js";
import { hash } from "../src/core/references.js";

const signal = new AbortController().signal;
function make(
  db: string,
  adapter: WatchAdapter,
  actor = "owner",
  consumer?: string,
) {
  let now = Date.parse("2026-12-10T06:00:00Z");
  const messages: { dest: string; body: any; accepted: boolean }[] = [];
  const fail = new Map<string, number>();
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const build = () =>
    new AppleEvents(
      new EventStore(db, actor, "fixture", consumer),
      {
        supports: () => false,
        authorize: async () => {},
        scan: async () => [],
      },
      ["test.example"],
      async (url, raw) => {
        const body = JSON.parse(raw);
        if (body.type === "verification")
          return {
            status: 200,
            body: JSON.stringify({ challenge: body.challenge }),
          };
        const n = fail.get(url.pathname) ?? 0;
        if (n) fail.set(url.pathname, n - 1);
        messages.push({ dest: url.pathname, body, accepted: n === 0 });
        return { status: n ? 503 : 202, body: "" };
      },
      () => now,
      adapter,
    );
  let svc = build();
  return {
    get svc() {
      return svc;
    },
    messages,
    fail,
    advance: (delta: number) => (now += delta),
    setTime: (s: string) => (now = Date.parse(s)),
    restart() {
      svc.close();
      svc = build();
    },
    async subscribe(name: string, id: string, path: string, filter: any = {}) {
      return svc.subscribe(
        {
          name,
          arguments: { watch_id: id, ...filter },
          delivery: {
            mode: "webhook",
            url: "https://test.example" + path,
            secret,
          },
        },
        signal,
      );
    },
    async watch(w: unknown) {
      return ((await svc.watches!.manage("add", w, signal)) as any)
        .watch_id as string;
    },
    tick: () => svc.tick(signal),
  };
}
async function folder(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "a2a-watch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test(
  "native Drive watch goes from a quiet baseline to two independent deliveries and revision-bound reads",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await folder(t),
      root = join(dir, "inputs");
    await mkdir(root);
    await writeFile(join(root, "history.md"), "old");
    await mkdir(join(root, "out"));
    await symlink(dir, join(root, "escape"));
    const f = fixture(),
      ctx = {
        ...f.ctx,
        capabilities: new Set(allCapabilities),
        grants: { drive_roots: [root] },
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
      dir,
    );
    const h = make(join(dir, "events.sqlite"), adapter);
    t.after(() => h.svc.close());
    const watch = await h.watch({
      source: "drive",
      root_id: f.refs.encode("drive-root", { path: root }),
      label: "Intake",
      recursive: true,
      extensions: ["md"],
      exclude: ["out"],
    });
    await h.subscribe("file.ready", watch, "/index");
    await h.subscribe("file.ready", watch, "/digest");
    await h.subscribe("file.added", watch, "/inventory");
    await writeFile(join(root, "out", "ignored.md"), "output");
    const path = join(root, "private.md");
    await writeFile(path, "a");
    await h.tick();
    assert.deepEqual(
      h.messages.map((m) => m.body.name),
      ["file.added"],
    );
    for (let i = 0; i < 10; i++) {
      await writeFile(path, "b" + i);
      h.advance(150);
      await h.tick();
    }
    h.fail.set("/digest", 2);
    h.advance(2100);
    await h.tick();
    const ready = h.messages.filter((m) => m.body.name === "file.ready");
    assert.equal(ready.length, 2);
    const data = ready[0]!.body.data;
    assert.equal(data.source_event_id, ready[1]!.body.data.source_event_id);
    assert.notEqual(ready[0]!.body.eventId, ready[1]!.body.eventId);
    assert.ok(!JSON.stringify(data).includes("private"));
    assert.equal(data.resource_sequence, 11);
    const read = () =>
      h.svc.watches!.read(
        data.resource_ref,
        data.revision,
        true,
        signal,
      ) as Promise<any>;
    assert.equal(
      Buffer.from((await read()).value.base64, "base64").toString(),
      "b9",
    );
    // iCloud attaches sync metadata after a file has already become readable.
    const { execFileSync } = await import("node:child_process");
    const countBeforeMetadata = h.messages.length;
    execFileSync("/usr/bin/xattr", [
      "-w",
      "com.apple2agent.acceptance",
      "updated",
      path,
    ]);
    assert.equal((await read()).status, "ok");
    await h.tick();
    assert.equal((await read()).status, "ok");
    assert.equal(h.messages.length, countBeforeMetadata);
    h.restart();
    for (const ms of [5001, 10001]) {
      h.advance(ms);
      await h.tick();
    }
    const attempts = h.messages.filter((m) => m.dest === "/digest");
    assert.deepEqual(
      attempts.map((m) => m.accepted),
      [false, false, true],
    );
    assert.equal(new Set(attempts.map((m) => m.body.eventId)).size, 1);
    await rename(path, join(root, "renamed.md"));
    await h.tick();
    assert.equal((await read()).status, "ok");
    await writeFile(join(root, ".replace"), "replacement");
    await rename(join(root, ".replace"), join(root, "renamed.md"));
    assert.equal((await read()).status, "stale_revision");
    await h.tick();
    h.advance(2400);
    await h.tick();
    const replacement = h.messages.at(-1)!.body.data;
    assert.equal(replacement.reason, "updated");
    assert.equal(replacement.resource_ref, data.resource_ref);
    const other = make(
      join(dir, "events.sqlite"),
      adapter,
      "separate-principal",
    );
    t.after(() => other.svc.close());
    assert.equal(other.svc.watches!.list(signal).length, 0);
    assert.equal(
      (
        await other.svc.watches!.read(
          replacement.resource_ref,
          replacement.revision,
          true,
          signal,
        )
      ).status,
      "unavailable",
    );
    await h.svc.watches!.manage("pause", watch, signal);
    assert.equal((await read()).status, "unavailable");
    await writeFile(join(root, "during.md"), "paused");
    await h.svc.watches!.manage("resume", watch, signal);
    const n = h.messages.length;
    await h.tick();
    h.advance(2500);
    await h.tick();
    assert.equal(h.messages.length, n);
    await rename(root, root + "-original");
    await mkdir(root);
    await writeFile(join(root, "other.md"), "not selected");
    assert.equal((await h.tick()).scan_failures, 1);
    assert.equal(h.svc.watches!.list(signal)[0]!.status, "restricted");
  },
);
test("one MailHub inbox contract handles three accounts, sender filtering, re-entry, failure isolation and namespace resets", async (t) => {
  const dir = await folder(t),
    records = new Map<string, string[]>(
      ["a", "b", "c"].map((k) => [k, ["history"]]),
    );
  const offline = new Set<string>();
  const incomplete = new Set<string>();
  const validity = new Map<string, string>();
  let observations = 0;
  const hub = {
    checkInbox() {},
    async inboxMembership(_: unknown, account: string, _folder: string) {
      observations++;
      if (offline.has(account)) throw Error("fixture offline");
      return {
        scope: validity.get(account) ?? "v1",
        complete: !incomplete.has(account),
        entries: records.get(account)!.map((key) => ({
          key,
          version: key,
          senders: [hash("ops@example.com")],
        })),
      };
    },
  };
  const app: any = {
    enabledModules: ["mail"],
    context: () => ({ capabilities: new Set(allCapabilities) }),
    tools: {},
  };
  const h = make(
    join(dir, "events.sqlite"),
    new AppleWatchSources(app, {} as any, {} as any, hub as any, dir),
  );
  t.after(() => h.svc.close());
  const ids = [];
  for (const account of records.keys()) {
    const w = await h.watch({
      source: "mail",
      label: account,
      account_id: account,
      folder_id: "inbox",
    });
    ids.push(w);
    await h.subscribe("mail.inbox_added", w, "/" + account);
  }
  await h.subscribe("mail.inbox_added", ids[0]!, "/matched", {
    from: "ops@example.com",
  });
  await h.subscribe("mail.inbox_added", ids[0]!, "/other", {
    from: "other@example.com",
  });
  const start = observations;
  offline.add("b");
  for (const values of records.values()) values.push("new-already-read");
  h.fail.set("/a", 1);
  assert.equal((await h.tick()).scan_failures, 1);
  assert.equal(observations - start, 3);
  assert.deepEqual(h.messages.map((m) => m.dest).sort(), [
    "/a",
    "/c",
    "/matched",
  ]);
  offline.clear();
  records.set("a", ["history"]);
  h.advance(6000);
  await h.tick();
  assert.equal(h.messages.filter((m) => m.dest === "/a").length, 2);
  assert.equal(h.messages.filter((m) => m.dest === "/b").length, 1);
  const watchStatus = (id: string) =>
    h.svc.watches!.list(signal).find((watch) => watch.watch_id === id)!;
  assert.equal(watchStatus(ids[1]!).last_gap?.reason, "source_unavailable");
  assert.equal(watchStatus(ids[0]!).last_gap, null);
  assert.equal(
    new Set(
      h.messages.filter((m) => m.dest === "/a").map((m) => m.body.eventId),
    ).size,
    1,
  );
  records.get("a")!.push("new-already-read");
  await h.tick();
  assert.equal(
    h.messages.filter((m) => m.dest === "/a" && m.accepted).length,
    2,
  );
  const n = h.messages.length;
  validity.set("a", "v2");
  records.set("a", ["backfill"]);
  await h.tick();
  await h.tick();
  assert.equal(h.messages.length, n);
  assert.ok(!h.svc.catalog().events.some((e) => e.name === "mail.received"));
  assert.equal(watchStatus(ids[0]!).last_gap?.reason, "source_identity_changed");
  h.restart();
  h.advance(120000);
  await h.tick();
  assert.equal(watchStatus(ids[1]!).last_gap?.reason, "observation_gap");
  assert.equal(h.messages.length, n);
  incomplete.add("b");
  assert.equal((await h.tick()).scan_failures, 1);
  offline.add("b");
  assert.equal((await h.tick()).scan_failures, 1);
  incomplete.clear();
  offline.clear();
  records.get("b")!.push("present-after-incomplete-checkpoint");
  await h.tick();
  assert.equal(watchStatus(ids[1]!).last_gap?.reason, "incomplete_checkpoint");
  assert.equal(h.messages.length, n);
});
test("notes coalesce edits, revoke a moved or locked note, and suppress baseline notes", async (t) => {
  const dir = await folder(t),
    f = fixture(),
    fld = f.refs.encode("notes-folder", { id: "test" });
  const rows: any[] = [{ id: "old", modified: "t0", folder_id: fld }];
  const ctx = {
    ...f.ctx,
    capabilities: new Set(allCapabilities),
    grants: { notes_folders: ["test"] },
  };
  const tool = (fn: (a: any) => unknown) => ({
    schema: { parse: (a: any) => a },
    run: (_: unknown, a: any) => fn(a),
  });
  const app: any = {
    enabledModules: ["notes"],
    context: () => ctx,
    modules: [
      {
        domain: "notes",
        readWatched: async (_: unknown, _folder: string, id: string) =>
          rows.find((r) => r.id === id),
      },
    ],
    tools: {
      notes_list_notes: tool(() => ({ complete: true, notes: rows })),
      notes_read_note: tool((a) => rows.find((r) => r.id === a.id)),
    },
  };
  const h = make(
    join(dir, "events.sqlite"),
    new AppleWatchSources(app, f.refs, {} as any, {} as any, dir),
  );
  t.after(() => h.svc.close());
  const w = await h.watch({ source: "notes", label: "Notes", folder_id: fld });
  await h.subscribe("note.added", w, "/n");
  await h.subscribe("note.updated", w, "/edit");
  const note = {
    id: "new",
    modified: "t1",
    folder_id: fld,
    locked: false,
    text: "sensitive",
  };
  rows.push(note);
  await h.tick();
  note.modified = "t2";
  h.advance(200);
  await h.tick();
  h.advance(2200);
  await h.tick();
  assert.deepEqual(
    h.messages.map((m) => m.body.name),
    ["note.added"],
  );
  const data = h.messages[0]!.body.data;
  assert.equal(
    (await h.svc.watches!.read(data.resource_ref, data.revision, true, signal))
      .status,
    "ok",
  );
  note.modified = "t3";
  await h.tick();
  h.advance(2000);
  await h.tick();
  assert.equal(h.messages.at(-1)!.body.name, "note.updated");
  const latest = h.messages.at(-1)!.body.data;
  note.locked = true;
  assert.equal(
    (
      await h.svc.watches!.read(
        latest.resource_ref,
        latest.revision,
        true,
        signal,
      )
    ).status,
    "unavailable",
  );
});

test("two bound clients share source events, while assignments control discovery, reads, and pending subscriptions", async (t) => {
  const dir = await folder(t),
    db = join(dir, "events.sqlite");
  let entries: { key: string; version: string }[] = [];
  const adapter: WatchAdapter = {
    supports: (s) => s === "mail",
    observe: async () => ({ scope: "inbox", complete: true, entries }),
    read: async () => ({ status: "ok", value: {} }),
  };
  const owner = make(db, adapter),
    a = make(db, adapter, "owner", "dot"),
    b = make(db, adapter, "owner", "archive");
  t.after(() => {
    owner.svc.close();
    a.svc.close();
    b.svc.close();
  });
  const w = await owner.watch({
    source: "mail",
    label: "inbox",
    account_id: "generic",
    folder_id: "inbox",
  });
  const manage = (op: string, client: string) =>
    owner.svc.watches!.manage(op, { watch_id: w, client }, signal);
  assert.deepEqual(a.svc.catalog().events, []);
  await assert.rejects(a.subscribe("mail.inbox_added", w, "/same"));
  await manage("grant", "dot");
  await manage("grant", "archive");
  const left = await a.subscribe("mail.inbox_added", w, "/same");
  const right = await b.subscribe("mail.inbox_added", w, "/same");
  assert.notEqual(left.id, right.id);
  entries = [{ key: "mail1", version: "v1" }];
  await owner.tick();
  const [first, second] = owner.messages;
  assert.equal(
    first!.body.data.source_event_id,
    second!.body.data.source_event_id,
  );
  assert.equal((a.svc.watches!.list(signal)[0] as any).subscriptions.length, 1);
  const read = (svc: typeof a) =>
    svc.svc.watches!.read(
      first!.body.data.resource_ref,
      first!.body.data.revision,
      true,
      signal,
    );
  assert.equal((await read(a)).status, "ok");
  await manage("revoke", "dot");
  assert.equal((await read(a)).status, "unavailable");
  assert.equal((await read(b)).status, "ok");
  assert.deepEqual(a.svc.watches!.list(signal), []);
  entries.push({ key: "mail2", version: "v2" });
  await owner.tick();
  assert.equal(owner.messages.length, 3);
});

test("birthdays use the watch time zone, suppress duplicates, and revalidate a changed contact before retry", async (t) => {
  const dir = await folder(t),
    f = fixture(),
    book = "https://example.test/book/",
    id = f.refs.encode("addressbook", book);
  let revision = "v1";
  const queries: string[] = [];
  const tool = (fn: (a: any) => unknown) => ({
    schema: { parse: (a: any) => a },
    run: (_: unknown, a: any) => fn(a),
  });
  const ctx = {
    ...f.ctx,
    capabilities: new Set(allCapabilities),
    grants: { addressbooks: [book] },
  };
  const app: any = {
    enabledModules: ["contacts"],
    context: () => ctx,
    tools: {
      contacts_list_birthdays: tool(({ from }) => {
        queries.push(from);
        return {
          complete: true,
          birthdays:
            from === "2027-01-01"
              ? [{ id: "contact1", revision, next_birthday: from }]
              : [],
        };
      }),
      contacts_get_contact: tool(() => ({ id: "contact1", revision })),
    },
  };
  const h = make(
    join(dir, "events.sqlite"),
    new AppleWatchSources(app, f.refs, {} as any, {} as any, dir),
  );
  t.after(() => h.svc.close());
  h.setTime("2026-12-30T23:59:00Z");
  const w = await h.watch({
    source: "contacts",
    label: "birthdays",
    addressbook_id: id,
    lead_days: 1,
    time_zone: "Asia/Tokyo",
    local_time: "09:00",
  });
  await h.subscribe("contact.birthday_upcoming", w, "/birthday");
  h.fail.set("/birthday", 1);
  h.advance(60000);
  await h.tick();
  assert.equal(h.messages.length, 1);
  assert.equal(queries.at(-1), "2027-01-01");
  revision = "v2";
  h.advance(6000);
  await h.tick();
  assert.equal(h.messages.length, 1);
  ctx.grants.addressbooks = [];
  assert.equal(h.svc.watches!.list(signal).length, 0);
});

test("MailHub uses mailbox UIDs and UIDVALIDITY across providers and survives native discovery failure", async (t) => {
  const { MailModule } = await import("../src/modules/mail.js");
  const { MailHub, HubApprovals } = await import("../src/modules/mail-hub.js");
  const { HubState } = await import("../src/core/hub-state.js");
  const f = fixture(),
    state = new HubState(":memory:");
  t.after(() => state.close());
  const key = async () => randomBytes(32),
    approvals = new HubApprovals(state, f.cfg, key);
  let validity = "1",
    seen = false;
  const uids = [3];
  const imap: any = {
    search: async () => ({ uidvalidity: validity, uids: [...uids] }),
    folders: async () => [{ path: "INBOX" }],
    summaries: async (
      _: unknown,
      folder: string,
      uidvalidity: string,
      ids: number[],
    ) =>
      ids.map((uid) => ({
        ref: { folder, uidvalidity, uid },
        from: [{ address: "ops@example.com" }],
        unread: !seen,
      })),
  };
  const native: any = {
    call: async () => {
      throw Error("Mac Mail offline");
    },
  };
  const primary = new MailModule(
    f.cfg,
    imap,
    {} as any,
    native,
    f.refs,
    state,
    approvals,
  );
  const hub = new MailHub(
    f.cfg,
    primary,
    {} as any,
    native,
    state,
    approvals,
    key,
  );
  const ctx = {
    ...f.ctx,
    capabilities: new Set(allCapabilities),
    grants: { mail_accounts: ["icloud:primary", "test-native"] },
    signal,
  };
  const accounts = await hub.tools.mail_list_accounts!.run(ctx, {});
  assert.equal(accounts.unavailable_sources, 1);
  assert.equal(accounts.accounts.length, 1);
  const account = accounts.accounts[0].mail_account_id,
    folder = (
      await hub.tools.mail_list_folders!.run(ctx, { account_id: account })
    ).folders[0].folder_id;
  const before = await hub.inboxMembership(ctx, account, folder);
  seen = true;
  uids.push(4);
  const after = await hub.inboxMembership(ctx, account, folder, {
    scope: before.scope,
    keys: new Set(before.entries.map((i: any) => i.key)),
  });
  assert.equal(after.entries[0]!.key, before.entries[0]!.key);
  assert.deepEqual(after.entries[1]!.senders, [hash("ops@example.com")]);
  validity = "2";
  assert.notEqual(
    (await hub.inboxMembership(ctx, account, folder)).entries[0]!.key,
    before.entries[0]!.key,
  );
  ctx.grants.mail_accounts = [];
  await assert.rejects(hub.inboxMembership(ctx, account, folder));
});
test("placeholder materialization and eviction preserve a file generation, and A to B to A advances it twice", async () => {
  const { reconcile, watchSpec } = await import("../src/events/watches.js");
  let w: any = {
    spec: watchSpec.parse({ source: "drive", root_id: "root", label: "files" }),
    initialized: true,
    scope: "scope",
    resources: [],
  };
  let now = 10000;
  const step = (version: string, local: boolean) => {
    now += 2100;
    const out = reconcile(
      w,
      {
        complete: true,
        scope: w.scope,
        entries: [{ key: "a.md", version, local, ready: local }],
      },
      now,
    );
    w = { ...w, resources: out.items };
    return out.facts.map((f) => f.name);
  };
  assert.deepEqual(step("stub", false), ["file.added"]);
  assert.deepEqual(step("A", true), []);
  assert.deepEqual(step("A", true), ["file.ready"]);
  const initial = w.resources[0].revision;
  assert.deepEqual(step("stub", false), []);
  assert.deepEqual(step("A", true), []);
  assert.deepEqual(step("A", true), []);
  assert.equal(w.resources[0].revision, initial);
  for (const version of ["B", "A"]) {
    assert.deepEqual(step(version, true), ["file.updated"]);
    assert.deepEqual(step(version, true), ["file.ready"]);
  }
  assert.equal(w.resources[0].sequence, 3);
  assert.notEqual(w.resources[0].revision, initial);
});

test("scope edits baseline newly included files and invalidate references to excluded directories", async (t) => {
  const dir = await folder(t);
  let files = ["one.md", "sub/history.md"];
  const adapter: WatchAdapter = {
    supports: (s) => s === "drive",
    observe: async (w) => ({
      scope: "root",
      complete: true,
      entries: files
        .filter(
          (key) => w.source === "drive" && (w.recursive || !key.includes("/")),
        )
        .map((key) => ({ key, version: key, ready: true, local: true })),
    }),
    read: async () => ({ status: "ok", value: { sync_state: "local" } }),
  };
  const h = make(join(dir, "events.sqlite"), adapter);
  t.after(() => h.svc.close());
  const config = {
    source: "drive",
    label: "scope",
    root_id: "root",
    recursive: false,
  };
  const w = await h.watch(config);
  await h.subscribe("file.added", w, "/scope");
  const edit = (recursive: boolean) =>
    h.svc.watches!.manage(
      "edit",
      { watch_id: w, spec: { ...config, recursive } },
      signal,
    );
  await edit(true);
  await h.tick();
  assert.equal(h.messages.length, 0);
  files.push("sub/after.md");
  await h.tick();
  assert.equal(h.messages.length, 1);
  const d = h.messages[0]!.body.data;
  await edit(false);
  assert.equal(
    (await h.svc.watches!.read(d.resource_ref, d.revision, true, signal))
      .status,
    "unavailable",
  );
});

test(
  "trusted CLI assigns a Drive watch and the bound stdio server exposes only its two resource tools",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await folder(t),
      f = fixture(),
      root = join(dir, "intake");
    await mkdir(root);
    const { execFileSync } = await import("node:child_process");
    const { Client } =
      await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } =
      await import("@modelcontextprotocol/sdk/client/stdio.js");
    const { z } = await import("zod");
    f.cfg.hub = { enabled_modules: ["drive"], drive_roots: [root] };
    await writeFile(join(dir, "config.json"), JSON.stringify(f.cfg), {
      mode: 0o600,
    });
    const env = {
      ...process.env,
      APPLE2AGENT_DATA_DIR: dir,
      NODE_NO_WARNINGS: "1",
    } as Record<string, string>;
    const base = ["--import", "tsx", "src/cli.ts"];
    const cli = (...args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [...base, ...args], {
          env,
          encoding: "utf8",
        }),
      );
    cli("events-configure", "test.example");
    const spec = JSON.stringify({
      source: "drive",
      label: "intake",
      root_id: f.refs.encode("drive-root", { path: root }),
    });
    assert.equal(cli("events-watch", "preview", spec).complete, true);
    const { watch_id } = cli("events-watch", "add", spec);
    cli("events-watch", "grant", watch_id, "dot");
    const c = new Client({ name: "fixture", version: "1" });
    await c.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...base, "serve", "--watch-client", "dot"],
        env,
        stderr: "ignore",
      }),
    );
    try {
      assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), [
        "events_list_watches",
        "events_read_resource",
      ]);
      const catalog = () =>
        c.request(
          { method: "events/list", params: {} },
          z.object({ events: z.array(z.object({ name: z.string() })) }),
        );
      assert.deepEqual((await catalog()).events.map((e) => e.name).sort(), [
        "file.added",
        "file.ready",
        "file.updated",
      ]);
      cli("events-watch", "revoke", watch_id, "dot");
      assert.deepEqual((await catalog()).events, []);
    } finally {
      await c.close();
    }
  },
);

test("content digests disambiguate ctime changes and legacy roots must match the same observed directory", async () => {
  const { reconcile, watchSpec } = await import("../src/events/watches.js");
  const spec = watchSpec.parse({
    source: "drive",
    root_id: "root",
    label: "fixture",
  });
  const old = {
    key: "doc",
    version: "same-mtime-and-size",
    digest: "original",
    guard: "g1",
    local: true,
    ready: true,
    announced: true,
    changed: 1000,
    sequence: 1,
    reason: "added" as const,
    ref: "file",
    revision: "r1",
  };
  const watch = {
    id: "w",
    spec,
    initialized: true,
    paused: false,
    scope: "old-root",
    version: "w1",
    resources: [old],
    checked: 1000,
    health: "active",
  };
  const fresh = {
    scope: "new-format",
    legacyScope: "old-root",
    entries: [{ ...old, guard: "g2" }],
    complete: true,
  };
  assert.equal(reconcile(watch, fresh, 2000).facts.length, 0);
  const changed = reconcile(
    watch,
    { ...fresh, entries: [{ ...old, guard: "g2", digest: "different" }] },
    2000,
  );
  assert.deepEqual(
    changed.facts.map((e) => e.name),
    ["file.updated"],
  );
  assert.equal(changed.items[0]?.sequence, 2);
  assert.throws(() =>
    reconcile(watch, { ...fresh, legacyScope: "other-directory" }, 2000),
  );
});

test("Mac Mail watches handle absent RFC Message-ID and verify local receipt identity on reads", async () => {
  const { runInNewContext } = await import("node:vm");
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../native/automation/bridge.js", import.meta.url),
    "utf8",
  );
  const time = new Date("2026-01-02T01:00:00Z");
  const msg = {
    id: () => 17,
    messageId: () => null,
    sender: () => "sender@example.com",
    dateReceived: () => time,
    subject: () => "test",
    readStatus: () => false,
    flaggedStatus: () => false,
  };
  const messages = {
    length: 1,
    id: () => [17],
    sender: () => [msg.sender()],
    dateReceived: () => [time],
    byId: () => msg,
  };
  const box = { messages, name: () => "Inbox" };
  const account = { id: () => "acct", mailboxes: { byName: () => box } };
  const mail = runInNewContext(source + "\nmail", {
    ObjC: { import() {} },
    Application: () => ({ accounts: { byId: () => account } }),
  });
  const input = {
    account_id: "acct",
    folder: "Inbox",
    grants: { accounts: ["acct"] },
  };
  const snapshot = mail("inbox_members", input);
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.items[0].received, time.toISOString());
  assert.equal(
    mail("watch_head", {
      ...input,
      id: "17",
      expected_received: time.toISOString(),
    }).subject,
    "test",
  );
  assert.throws(() =>
    mail("watch_head", { ...input, id: "17", expected_received: "other" }),
  );
  assert.throws(() => mail("head", { ...input, id: "17" }));
});
