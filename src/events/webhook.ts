import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request } from "node:https";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { isPublicAddress } from "../core/public-https.js";

export function approvedURL(raw: string, hosts: readonly string[]) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new McpError(-32602, "Invalid callback URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.port ||
    isIP(url.hostname) ||
    !hosts.includes(url.hostname)
  )
    throw new McpError(
      -32602,
      "Use an owner-approved HTTPS callback hostname.",
    );
  return url;
}
export function signingKey(secret: string) {
  const encoded = secret.slice(6),
    key = Buffer.from(encoded, "base64");
  if (
    !secret.startsWith("whsec_") ||
    encoded !== key.toString("base64") ||
    key.length < 24 ||
    key.length > 64
  )
    throw new McpError(-32602, "Invalid webhook signing key.");
  return key;
}
export type Post = (
  url: URL,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  expectEcho?: boolean,
) => Promise<{ status: number; body: string }>;
export const postWebhook: Post = async (
  url,
  body,
  headers,
  signal,
  expectEcho = false,
) => {
  signal.throwIfAborted();
  const addresses = await new Promise<import("node:dns").LookupAddress[]>(
    (resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      lookup(url.hostname, { all: true })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", aborted));
    },
  );
  signal.throwIfAborted();
  const pinned = addresses[0];
  if (!pinned || addresses.some((a) => !isPublicAddress(a.address)))
    throw new Error("Callback address unavailable.");
  return new Promise((resolve, reject) => {
    // Connect directly to the validated address. TLS and Host retain the approved hostname.
    const req = request(
      {
        hostname: pinned.address,
        port: 443,
        servername: url.hostname,
        method: "POST",
        path: url.pathname + url.search,
        headers: { ...headers, Host: url.host },
        agent: false,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (!expectEcho || status < 200 || status >= 300) {
          resolve({ status, body: "" });
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8192)
            req.destroy(new Error("Callback response too large."));
          else chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({ status, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
};
export function signedHeaders(
  id: string,
  sub: string,
  body: string,
  now: number,
  secrets: string[],
) {
  const timestamp = String(Math.floor(now / 1000));
  const signatures = secrets.map(
    (secret) =>
      "v1," +
      createHmac("sha256", signingKey(secret))
        .update(id + "." + timestamp + "." + body, "utf8")
        .digest("base64"),
  );
  return {
    "Content-Type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "),
    "X-MCP-Subscription-Id": sub,
  };
}
export async function verifyCallback(
  post: Post,
  url: URL,
  id: string,
  secret: string,
  now: number,
  signal: AbortSignal,
) {
  const challenge = randomBytes(32).toString("base64url"),
    body = JSON.stringify({ type: "verification", challenge });
  try {
    const headers = signedHeaders(randomUUID(), id, body, now, [secret]);
    const res = await post(
      url,
      body,
      headers,
      AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      true,
    );
    const echo = JSON.parse(res.body)?.challenge;
    if (
      res.status >= 200 &&
      res.status < 300 &&
      typeof echo === "string" &&
      Buffer.byteLength(echo) === challenge.length &&
      timingSafeEqual(Buffer.from(challenge), Buffer.from(echo))
    )
      return;
  } catch {
    /* Only a category may cross the MCP boundary. */
  }
  throw new McpError(-32015, "Callback verification failed.", {
    reason: "challenge_failed",
  });
}
