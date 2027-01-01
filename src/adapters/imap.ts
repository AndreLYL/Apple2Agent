import { ImapFlow } from "imapflow";
import type { SearchObject, FetchMessageObject } from "imapflow";
import { simpleParser } from "mailparser";
import { convert } from "html-to-text";
import type { Config } from "../core/config.js";
import type { CredentialStore } from "../core/credentials.js";
import type { AccessContext } from "../core/context.js";
import { AppError, safeError } from "../core/errors.js";
export interface Folder {
  path: string;
  name: string;
  special_use?: string;
  selectable: boolean;
}
export interface MailRef {
  folder: string;
  uidvalidity: string;
  uid: number;
}
export interface MailSummary {
  ref: MailRef;
  subject: string;
  from: unknown;
  to: unknown;
  cc?: unknown;
  date?: string;
  unread: boolean;
}
export interface Message extends MailSummary {
  message_id?: string;
  body_text: string;
  truncated: boolean;
  attachments: { filename?: string; content_type: string; size: number }[];
  draft: boolean;
}
export type SearchReader = Pick<
  MailAdapter,
  "search" | "summaries" | "folders"
>;
export interface MailAdapter {
  searchSession?<T>(
    ctx: AccessContext,
    fn: (reader: SearchReader) => Promise<T>,
  ): Promise<T>;
  folders(ctx: AccessContext): Promise<Folder[]>;
  search(
    ctx: AccessContext,
    folder: string,
    query: SearchObject,
  ): Promise<{ uidvalidity: string; uids: number[] }>;
  summaries(
    ctx: AccessContext,
    folder: string,
    uidvalidity: string,
    uids: number[],
  ): Promise<MailSummary[]>;
  read(ctx: AccessContext, ref: MailRef, maxChars: number): Promise<Message>;
  append(ctx: AccessContext, folder: string, raw: Buffer): Promise<void>;
  find(
    ctx: AccessContext,
    folder: string,
    messageId: string,
  ): Promise<Message | undefined>;
}
export async function parseMessage(
  source: Buffer,
  maxChars: number,
  sourceTruncated = false,
) {
  const parsed = await simpleParser(source, {
    skipHtmlToText: true,
    skipTextToHtml: true,
    skipImageLinks: true,
  });
  const body =
    parsed.text ||
    (typeof parsed.html === "string"
      ? convert(parsed.html, {
          wordwrap: false,
          limits: { maxInputLength: 2 * 1024 * 1024 },
          selectors: [
            { selector: "img", format: "skip" },
            { selector: "a", options: { ignoreHref: true } },
          ],
        })
      : "");
  return {
    message_id: parsed.messageId,
    body_text: body.slice(0, maxChars),
    truncated: sourceTruncated || body.length > maxChars,
    attachments: parsed.attachments.map((a) => ({
      filename: a.filename,
      content_type: a.contentType,
      size: a.size,
    })),
  };
}
export function summary(
  message: FetchMessageObject,
  folder: string,
  uidvalidity: string,
): MailSummary {
  const date = message.envelope?.date;
  const parsedDate = date ? new Date(date) : undefined;
  return {
    ref: { folder, uidvalidity, uid: message.uid },
    subject: message.envelope?.subject ?? "",
    from: message.envelope?.from ?? [],
    to: message.envelope?.to ?? [],
    cc: message.envelope?.cc ?? [],
    date:
      parsedDate && !Number.isNaN(parsedDate.valueOf())
        ? parsedDate.toISOString()
        : undefined,
    unread: !message.flags?.has("\\Seen"),
  };
}
export class IMAPAdapter implements MailAdapter {
  constructor(
    protected config: Config,
    protected credentials: CredentialStore,
    protected makeClient: (
      options: ConstructorParameters<typeof ImapFlow>[0],
    ) => ImapFlow = (options) => new ImapFlow(options),
    private explicitlyConfiguredHost = false,
  ) {}
  protected async using<T>(
    ctx: AccessContext,
    fn: (client: ImapFlow) => Promise<T>,
    write = false,
  ): Promise<T> {
    if (!this.config.imap_username)
      throw new AppError(
        "NOT_CONFIGURED",
        "An iCloud mailbox has not been configured.",
        "Create/enable iCloud Mail, then configure its actual mailbox address.",
      );
    if (
      !this.explicitlyConfiguredHost &&
      !/^(?:[a-z0-9-]+\.)*(?:mail\.me\.com|mail\.icloud\.com(?:\.cn)?)$/i.test(
        this.config.imap_host,
      )
    )
      throw new AppError(
        "ENDPOINT_UNSUPPORTED",
        "IMAP host is not an allowed iCloud server.",
        "Use a verified iCloud IMAP endpoint.",
      );
    const password = await this.credentials.get(
      this.config.credential_ref,
      ctx.signal,
    );
    const client = this.makeClient({
      host: this.config.imap_host,
      port: 993,
      secure: true,
      auth: { user: this.config.imap_username, pass: password },
      logger: false,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
      disableAutoIdle: true,
    });
    client.on("error", () => {});
    const abort = () => client.close();
    ctx.signal.addEventListener("abort", abort, { once: true });
    let connected = false;
    try {
      ctx.signal.throwIfAborted();
      await client.connect();
      connected = true;
      return await fn(client);
    } catch (e) {
      const mapped = safeError(
        !write && ctx.signal.aborted ? ctx.signal.reason : e,
      );
      if (write && !connected) mapped.write_state = "failed_before_write";
      throw mapped;
    } finally {
      ctx.signal.removeEventListener("abort", abort);
      client.close();
    }
  }
  // Some providers omit specific messages from ENVELOPE responses even
  // though their UID, headers and source are readable. Rebuild only those
  // summaries, using the same read-only selection and the exact missing UIDs.
  protected async headerRows(client: ImapFlow, uids: number[]) {
    const wanted = new Set(uids);
    const headers = await client.fetchAll(
      uids.join(","),
      {
        headers: ["From", "To", "Cc", "Subject", "Date"],
        flags: true,
        size: true,
      },
      { uid: true },
    );
    const rows: FetchMessageObject[] = [];
    for (const item of headers) {
      if (!wanted.has(item.uid) || !item.headers) continue;
      const p = await simpleParser(item.headers, {
        skipHtmlToText: true,
        skipTextToHtml: true,
        skipImageLinks: true,
      });
      const addresses = (v: typeof p.to) =>
        v
          ? (Array.isArray(v) ? v : [v]).flatMap((f) =>
              f.value.map(({ name, address }) => ({ name, address })),
            )
          : [];
      rows.push({
        ...item,
        envelope: {
          date: p.date,
          subject: p.subject,
          from: addresses(p.from),
          to: addresses(p.to),
          cc: addresses(p.cc),
        },
      });
    }
    return rows;
  }
  protected validity(client: ImapFlow) {
    return client.mailbox ? String(client.mailbox.uidValidity) : "";
  }
  protected async mailbox<T>(
    ctx: AccessContext,
    folder: string,
    expected: string | undefined,
    fn: (client: ImapFlow, validity: string) => Promise<T>,
  ) {
    return this.using(ctx, (client) =>
      this.examine(client, folder, expected, fn),
    );
  }
  private async examine<T>(
    client: ImapFlow,
    folder: string,
    expected: string | undefined,
    fn: (client: ImapFlow, validity: string) => Promise<T>,
  ) {
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const validity = this.validity(client);
      if (!validity || (expected && validity !== expected))
        throw new AppError(
          "STALE_REFERENCE",
          "Mailbox UIDVALIDITY changed.",
          "Search again for a fresh message reference.",
        );
      return await fn(client, validity);
    } finally {
      lock.release();
    }
  }
  private async matchingUIDs(client: ImapFlow, query: SearchObject) {
    const search = async (conditions: SearchObject) => {
      const ids = await client.search(conditions, { uid: true });
      if (!Array.isArray(ids))
        throw new AppError(
          "NETWORK_ERROR",
          "IMAP could not complete the search.",
          "Narrow the query and retry.",
          true,
        );
      if (ids.length > 100000)
        throw new AppError(
          "CONTENT_TOO_LARGE",
          "Search matched more than 100,000 messages.",
          "Add a date, sender, or subject filter.",
        );
      return ids;
    };
    // QQ can silently OR several header conditions, return zero when combined
    // with BEFORE, or ignore TEXT. Never treat those responses as exact hits.
    const { from, subject, text, all, ...filters } = query;
    if (
      this.config.imap_host.toLowerCase() !== "imap.qq.com" ||
      !(from || subject || text)
    )
      return search(query);
    let matches: number[] | undefined;
    const intersect = (ids: Set<number>) => {
      matches =
        matches === undefined
          ? [...ids]
          : matches.filter((uid) => ids.has(uid));
    };
    if (Object.keys(filters).length) matches = await search(filters);
    if (from && matches?.length !== 0)
      intersect(new Set(await search({ from })));
    if (subject && matches?.length !== 0)
      intersect(new Set(await search({ subject })));
    if (text && matches?.length !== 0) {
      const any = new Set<number>();
      for (const q of [
        { subject: text },
        { from: text },
        { to: text },
        { body: text },
      ]) {
        for (const uid of await search(q)) any.add(uid);
        if (any.size > 100000)
          throw new AppError(
            "CONTENT_TOO_LARGE",
            "Text search exceeded the UID budget.",
            "Narrow the text query.",
          );
      }
      intersect(any);
    }
    return matches ?? [];
  }
  // One short-lived connection per query, including LIST, read-only folder
  // selections and any missing-UID retry. It is never shared across requests.
  async searchSession<T>(
    ctx: AccessContext,
    fn: (reader: SearchReader) => Promise<T>,
  ) {
    return this.using(ctx, (client) =>
      fn({
        folders: async () =>
          (await client.list()).map((f) => ({
            path: f.path,
            name: f.name,
            special_use: f.specialUse,
            selectable: ![...f.flags].some((flag) =>
              ["\\noselect", "\\nonexistent"].includes(flag.toLowerCase()),
            ),
          })),
        search: (_, folder, query) =>
          this.examine(
            client,
            folder,
            undefined,
            async (client, uidvalidity) => {
              const result = await this.matchingUIDs(client, query);
              return { uidvalidity, uids: result.sort((a, b) => b - a) };
            },
          ),
        summaries: async (_, folder, validity, uids) => {
          if (!uids.length) return [];
          return this.examine(client, folder, validity, async (client, uv) => {
            const messages = await client.fetchAll(
              uids.join(","),
              { envelope: true, flags: true },
              { uid: true },
            );
            const seen = new Set(
              messages.filter((m) => m.envelope).map((m) => m.uid),
            );
            const missing = uids.filter((uid) => !seen.has(uid));
            const resolved = missing.length
              ? [
                  ...messages.filter((m) => m.envelope),
                  ...(await this.headerRows(client, missing)),
                ]
              : messages;
            return resolved
              .map((m) => summary(m, folder, uv))
              .sort((a, b) => b.ref.uid - a.ref.uid);
          });
        },
      }),
    );
  }
  async folders(ctx: AccessContext) {
    return this.searchSession(ctx, (reader) => reader.folders(ctx));
  }
  async search(ctx: AccessContext, folder: string, query: SearchObject) {
    return this.searchSession(ctx, (reader) =>
      reader.search(ctx, folder, query),
    );
  }
  async summaries(
    ctx: AccessContext,
    folder: string,
    validity: string,
    uids: number[],
  ) {
    if (!uids.length) return [];
    return this.searchSession(ctx, (reader) =>
      reader.summaries(ctx, folder, validity, uids),
    );
  }
  async read(ctx: AccessContext, ref: MailRef, maxChars: number) {
    return this.mailbox(
      ctx,
      ref.folder,
      ref.uidvalidity,
      async (client, uv) => {
        const message = await client.fetchOne(
          ref.uid,
          {
            envelope: true,
            flags: true,
            size: true,
            source: { maxLength: 2 * 1024 * 1024 },
          },
          { uid: true },
        );
        if (!message || message.uid !== ref.uid || !message.source)
          throw new AppError(
            "NOT_FOUND",
            "The message is no longer available.",
            "Search again.",
          );
        const parsed = await parseMessage(
          message.source,
          maxChars,
          (message.size ?? 0) > message.source.length,
        );
        return {
          ...summary(message, ref.folder, uv),
          ...parsed,
          draft: message.flags?.has("\\Draft") ?? false,
        };
      },
    );
  }
  async append(ctx: AccessContext, folder: string, raw: Buffer) {
    await this.using(
      ctx,
      async (client) => {
        try {
          const result = await client.append(folder, raw, ["\\Draft"]);
          if (!result)
            throw new AppError(
              "PERMISSION_DENIED",
              "iCloud refused to save this draft.",
              "Check the configured Drafts folder.",
              false,
              "failed_before_write",
            );
        } catch (e) {
          if (e instanceof AppError) throw e;
          const code = (e as { serverResponseCode?: string })
            .serverResponseCode;
          if (
            code &&
            [
              "NOPERM",
              "OVERQUOTA",
              "APPENDLIMIT",
              "TRYCREATE",
              "CANNOT",
            ].includes(code)
          )
            throw new AppError(
              "PERMISSION_DENIED",
              "iCloud refused the draft append.",
              "Check folder permissions and quota.",
              false,
              "failed_before_write",
            );
          throw e;
        }
      },
      true,
    );
  }
  async find(ctx: AccessContext, folder: string, messageId: string) {
    const found = await this.search(ctx, folder, {
      header: { "Message-ID": messageId },
    });
    if (!found.uids.length) return undefined;
    if (found.uids.length !== 1)
      throw new AppError(
        "REQUEST_CONFLICT",
        "Multiple drafts share this operation Message-ID.",
        "Inspect the drafts manually; no further copy will be added.",
      );
    return this.read(
      ctx,
      { folder, uidvalidity: found.uidvalidity, uid: found.uids[0]! },
      100000,
    );
  }
}
