import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { ImapFlow } from "imapflow";
import { IMAPAdapter } from "../src/adapters/imap.js";
import { config } from "./fixtures.js";
import { allCapabilities } from "../src/core/context.js";

test("real ImapFlow protocol: EXAMINE, BODY.PEEK, Draft APPEND, UID search and stale references", async () => {
  const raw = Buffer.from(
    "From: sender@example.com\r\nTo: recipient@example.com\r\nSubject: Fixture\r\nMessage-ID: <fixture@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello fixture\r\n",
  );
  const messages = new Map<number, Buffer>([[1, raw]]);
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  let uidValidity = "11";
  let appends = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN UIDPLUS] fixture\r\n");
    let buffer = Buffer.alloc(0);
    let literal: { tag: string; size: number } | undefined;
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        if (literal) {
          if (buffer.length < literal.size + 2) return;
          const content = buffer.subarray(0, literal.size);
          buffer = buffer.subarray(literal.size + 2);
          appends++;
          messages.set(2, content);
          socket.write(
            `${literal.tag} OK [APPENDUID ${uidValidity} 2] appended\r\n`,
          );
          literal = undefined;
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString();
        buffer = buffer.subarray(end + 2);
        if (!line) continue;
        const [tag, ...parts] = line.split(" ");
        const command = parts.join(" ");
        commands.push(
          command.replace(/AUTHENTICATE.*/, "AUTHENTICATE [fixture]"),
        );
        const done = (body = "") =>
          socket.write(body + `${tag} OK completed\r\n`);
        if (command.startsWith("CAPABILITY"))
          done("* CAPABILITY IMAP4rev1 AUTH=PLAIN UIDPLUS\r\n");
        else if (
          command.startsWith("AUTHENTICATE") ||
          command.startsWith("LOGIN")
        )
          done();
        else if (command === 'LIST "" ""')
          done('* LIST (\\Noselect) "/" ""\r\n');
        else if (command.startsWith("LIST"))
          done(
            '* LIST (\\Inbox) "/" "INBOX"\r\n* LIST (\\NoSelect \\HasChildren) "/" "Group"\r\n* LIST (\\Drafts) "/" "Drafts"\r\n',
          );
        else if (command.startsWith("EXAMINE") || command.startsWith("SELECT"))
          done(
            `* FLAGS (\\Seen \\Draft)\r\n* ${messages.size} EXISTS\r\n* OK [UIDVALIDITY ${uidValidity}] valid\r\n* OK [UIDNEXT 3] next\r\n`,
          );
        else if (command.startsWith("UID SEARCH"))
          done(
            `* SEARCH ${command.includes("HEADER") ? (messages.has(2) ? "2" : "") : [...messages.keys()].join(" ")}\r\n`,
          );
        else if (command.startsWith("UID FETCH")) {
          const uid = Number(parts[2]);
          const content = messages.get(uid);
          if (!content) {
            done();
            continue;
          }
          const flags = uid === 2 ? "\\Draft" : "";
          const envelope =
            '("Fri, 13 Nov 2026 12:00:00 +0000" "Fixture" ((NIL NIL "sender" "example.com")) ((NIL NIL "sender" "example.com")) NIL ((NIL NIL "recipient" "example.com")) NIL NIL NIL "<fixture@example.com>")';
          socket.write(
            `* 1 FETCH (UID ${uid} FLAGS (${flags}) RFC822.SIZE ${content.length} ENVELOPE ${envelope} BODY[] {${content.length}}\r\n`,
          );
          socket.write(content);
          done(")\r\n");
        } else if (command.startsWith("APPEND")) {
          const match = /\{(\d+)\}$/.exec(command);
          assert.ok(match);
          assert.match(command, /\\Draft/);
          literal = { tag: tag!, size: Number(match[1]) };
          socket.write("+ ready for literal\r\n");
        } else if (command.startsWith("LOGOUT")) {
          socket.end(`* BYE\r\n${tag} OK logout\r\n`);
        } else if (command.startsWith("NOOP") || command.startsWith("CLOSE"))
          done();
        else socket.write(`${tag} BAD unsupported fixture command\r\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const cfg = config();
  const ctx = {
    ...cfg,
    actor_id: "wire-test",
    capabilities: new Set(allCapabilities),
    signal: AbortSignal.timeout(10000),
  };
  const adapter = new IMAPAdapter(
    cfg,
    { get: async () => "fixture" },
    (options) => {
      assert.equal(options.secure, true);
      assert.equal(options.logger, false);
      return new ImapFlow({
        ...options,
        host: "127.0.0.1",
        port,
        secure: false,
        doSTARTTLS: false,
        auth: { user: "fixture", pass: "fixture" },
      });
    },
  );
  try {
    assert.equal(
      (await adapter.folders(ctx)).find((f) => f.special_use === "\\Drafts")
        ?.path,
      "Drafts",
    );
    assert.equal(
      (await adapter.folders(ctx)).find((f) => f.path === "Group")?.selectable,
      false,
    );
    const found = await adapter.search(ctx, "INBOX", { all: true });
    assert.deepEqual(found.uids, [1]);
    const message = await adapter.read(
      ctx,
      { folder: "INBOX", uid: 1, uidvalidity: "11" },
      200,
    );
    assert.match(message.body_text, /hello fixture/);
    assert.equal(message.unread, true);
    await adapter.append(ctx, "Drafts", raw);
    assert.equal(appends, 1);
    const draft = await adapter.find(ctx, "Drafts", "<fixture@example.com>");
    assert.equal(draft?.draft, true);
    assert.equal(draft?.ref.uid, 2);
    uidValidity = "12";
    await assert.rejects(
      adapter.read(ctx, { folder: "INBOX", uid: 1, uidvalidity: "11" }, 200),
      { code: "STALE_REFERENCE" },
    );
    assert.ok(commands.some((c) => c.startsWith("EXAMINE")));
    assert.ok(commands.some((c) => c.includes("BODY.PEEK[")));
    assert.ok(!commands.some((c) => /STORE|EXPUNGE|MOVE/.test(c)));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("regular display and writes share a revision, oversized mail can only be previewed", async () => {
  const { AdvancedIMAPAdapter } =
    await import("../src/adapters/imap-advanced.js");
  const raw = Buffer.from(
    "Subject: Test\r\nContent-Type: text/plain\r\n\r\nPreview",
  );
  let size = raw.length,
    uid = 9;
  let calls = 0;
  const fake = {
    on() {},
    async connect() {
      calls++;
    },
    close() {},
    mailbox: { uidValidity: 7n },
    async getMailboxLock(path: string, opts: { readOnly: boolean }) {
      assert.equal(path, "INBOX");
      assert.equal(opts.readOnly, true);
      return { release() {} };
    },
    async fetchOne(_uid: number, q: any) {
      if (q.source) return { uid, source: raw };
      return {
        uid,
        size,
        envelope: { subject: "Test" },
        flags: new Set(),
        modseq: 3n,
      };
    },
  };
  const cfg = config(),
    ctx = {
      ...cfg,
      actor_id: "test",
      capabilities: new Set(allCapabilities),
      signal: AbortSignal.timeout(5000),
    };
  const adapter = new AdvancedIMAPAdapter(
    cfg,
    { get: async () => "fixture" },
    () => fake as any,
  );
  const ref = { folder: "INBOX", uidvalidity: "7", uid: 9 };
  const message = await adapter.display(ctx, ref);
  assert.equal(calls, 1);
  assert.equal(message.truncated, false);
  assert.equal(message.revision, (await adapter.raw(ctx, ref)).revision);
  size = 9 * 1024 * 1024;
  const big = await adapter.display(ctx, ref);
  assert.match(big.body_text, /Preview/);
  assert.equal(big.truncated, true);
  assert.equal(big.revision, undefined);
  await assert.rejects(adapter.raw(ctx, ref), { code: "CONTENT_TOO_LARGE" });
  uid = 10;
  await assert.rejects(adapter.display(ctx, ref), { code: "NOT_FOUND" });
});

test("missing ENVELOPE falls back to selected headers for the same UID and keeps partial reads read-only", async () => {
  const { AdvancedIMAPAdapter } =
    await import("../src/adapters/imap-advanced.js");
  const headers = Buffer.from(
    "From: First <first@example.com>\nTo: second@example.com\nSubject: Recovered\nDate: Sat, 08 Feb 2020 07:06:05 +0000\n\n",
  );
  const source = Buffer.concat([headers, Buffer.from("Only body")]);
  const attempts: string[] = [];
  const fake = {
    on() {},
    async connect() {},
    close() {},
    mailbox: { uidValidity: 7n },
    async getMailboxLock() {
      return { release() {} };
    },
    async fetchOne(uid: number, q: any) {
      if (q.envelope) return false;
      return { uid, source };
    },
    async fetchAll(set: string, q: any) {
      if (q.envelope)
        return [{ uid: 3, envelope: { subject: "normal" }, flags: new Set() }];
      attempts.push(set);
      assert.ok(!q.source);
      assert.deepEqual(q.headers, ["From", "To", "Cc", "Subject", "Date"]);
      return [8, 2].map((uid) => ({
        uid,
        headers,
        size: source.length + 1,
        flags: new Set(),
      }));
    },
  };
  const cfg = config(),
    ctx = {
      ...cfg,
      actor_id: "test",
      capabilities: new Set(allCapabilities),
      signal: AbortSignal.timeout(5000),
    };
  const adapter = new AdvancedIMAPAdapter(
    cfg,
    { get: async () => "fixture" },
    () => fake as any,
  );
  const list = await adapter.summaries(ctx, "INBOX", "7", [3, 2]);
  assert.deepEqual(
    list.map((r) => r.ref.uid),
    [3, 2],
  );
  assert.deepEqual(attempts, ["2"]);
  assert.equal(list[1]!.subject, "Recovered");
  assert.equal(list[1]!.date, "2020-02-08T07:06:05.000Z");
  const ref = { folder: "INBOX", uidvalidity: "7", uid: 2 };
  const display = await adapter.display(ctx, ref);
  assert.match(display.body_text, /Only body/);
  assert.equal(display.revision, undefined);
  assert.equal(display.truncated, true);
  assert.equal(display.revision_unavailable, "INCOMPLETE_DATA");
  await assert.rejects(adapter.raw(ctx, ref), { code: "INCOMPLETE_DATA" });
});

test("QQ intersects separate search conditions and never sends an ignored TEXT condition", async () => {
  const calls: any[] = [];
  const fake = {
    on() {},
    async connect() {},
    close() {},
    mailbox: { uidValidity: 7n },
    async getMailboxLock() {
      return { release() {} };
    },
    async search(q: any) {
      calls.push(q);
      if (q.before) return [1, 2, 3, 4];
      if (q.from === "person") return [2, 3, 4, 5];
      if (q.subject === "word") return [1, 2, 4];
      if (q.subject === "token") return [2, 5];
      if (q.to === "token") return [3];
      if (q.from === "token") return [1];
      if (q.body === "token") return [2, 4];
      return [];
    },
  };
  const cfg = { ...config(), imap_host: "imap.qq.com" },
    ctx = {
      ...cfg,
      actor_id: "test",
      capabilities: new Set(allCapabilities),
      signal: AbortSignal.timeout(5000),
    };
  const adapter = new IMAPAdapter(
    cfg,
    { get: async () => "fixture" },
    () => fake as any,
    true,
  );
  const result = await adapter.search(ctx, "INBOX", {
    all: true,
    before: "2026-02-01",
    seen: false,
    from: "person",
    subject: "word",
    text: "token",
  });
  assert.deepEqual(result.uids, [4, 2]);
  assert.deepEqual(calls, [
    { before: "2026-02-01", seen: false },
    { from: "person" },
    { subject: "word" },
    { subject: "token" },
    { from: "token" },
    { to: "token" },
    { body: "token" },
  ]);
  assert.deepEqual(
    (await adapter.search(ctx, "INBOX", { text: "absent" })).uids,
    [],
  );
  assert.deepEqual(
    (await adapter.search(ctx, "INBOX", { text: "token" })).uids,
    [5, 4, 3, 2, 1],
  );
  calls.length = 0;
  const other = new IMAPAdapter(
    { ...cfg, imap_host: "imap.example.org" },
    { get: async () => "fixture" },
    () => fake as any,
    true,
  );
  await other.search(ctx, "INBOX", {
    all: true,
    subject: "word",
    text: "token",
  });
  assert.deepEqual(calls, [{ all: true, subject: "word", text: "token" }]);
});
