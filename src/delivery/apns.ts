import { createPrivateKey, sign } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";
import { config } from "../config.js";
import { asRecord, asString } from "../lib/json.js";
import { vaultValue } from "../lib/vault.js";
import type { DeliveryRequest, DeliveryResult } from "./types.js";

const origins = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com"
};
const tokenLifetimeMs = 40 * 60_000;
const credentialsPattern = /^[A-Z0-9]{10}$/;
const connections = new Map<string, ClientHttp2Session>();
let providerToken: { value: string; expiresAt: number } | undefined;
let tokenRefresh: Promise<string> | undefined;

export function signApnsToken(teamId: string, keyId: string, privateKey: string, now: number): string {
  if (!credentialsPattern.test(teamId) || !credentialsPattern.test(keyId)) {
    throw new Error("The APNs team ID and key ID must be configured.");
  }
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("The APNs signing key must use P-256.");
  }
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ iss: teamId, iat: Math.floor(now / 1_000) })).toString("base64url");
  const value = `${header}.${claims}`;
  return `${value}.${sign("sha256", Buffer.from(value), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function authorization(): Promise<string> {
  if (providerToken && providerToken.expiresAt > Date.now()) return providerToken.value;
  tokenRefresh ??= (async () => {
    const key = await vaultValue(config.apnsPrivateKeyVaultPath, "value");
    const now = Date.now();
    const value = signApnsToken(config.apnsTeamId, config.apnsKeyId, key, now);
    providerToken = { value, expiresAt: now + tokenLifetimeMs };
    return value;
  })().finally(() => { tokenRefresh = undefined; });
  return tokenRefresh;
}

export function buildApnsRequest(input: DeliveryRequest, allowedBundleIds: string[]) {
  const recipient = asRecord(input.recipient.data) ?? input.recipient;
  const token = asString(recipient.apns_device_token);
  const bundleId = asString(recipient.apns_bundle_id);
  const environment = asString(recipient.apns_environment);
  if (!/^(?:[a-fA-F0-9]{2}){16,256}$/.test(token)) throw new Error("An APNs device token is required.");
  if (!allowedBundleIds.includes(bundleId)) throw new Error("The APNs bundle ID is not configured for delivery.");
  if (environment !== "sandbox" && environment !== "production") throw new Error("The APNs environment is required.");

  const title = input.message.title || input.message.subject || "";
  const body = input.message.body || input.message.text || "";
  if (!title.trim() && !body.trim()) throw new Error("APNs delivery requires visible notification text.");
  const category = asString(input.options.apns_category);
  if (category && !/^[A-Za-z0-9_-]{1,80}$/.test(category)) throw new Error("Invalid APNs notification category.");
  const payload = JSON.stringify({
    ...input.message.data,
    aps: { alert: { title, body }, ...(category ? { category } : {}) }
  });
  if (Buffer.byteLength(payload) > 4_096) throw new Error("The APNs payload exceeds 4096 bytes.");

  return {
    origin: origins[environment],
    headers: {
      ":method": "POST",
      ":path": `/3/device/${token}`,
      "apns-topic": bundleId,
      "apns-push-type": "alert",
      "content-type": "application/json"
    },
    payload
  };
}

function connectionFor(origin: string): ClientHttp2Session {
  const cached = connections.get(origin);
  if (cached && !cached.closed && !cached.destroyed) return cached;
  const connection = connect(origin, { minVersion: "TLSv1.2" });
  connections.set(origin, connection);
  const forget = () => {
    if (connections.get(origin) === connection) connections.delete(origin);
  };
  connection.once("goaway", forget);
  connection.once("close", forget);
  connection.on("error", forget);
  connection.setTimeout(300_000, () => connection.close());
  return connection;
}

function dispatch(request: ReturnType<typeof buildApnsRequest>, bearer: string): Promise<{
  status: number;
  id: string;
  reason: string;
}> {
  return new Promise((resolve, reject) => {
    const stream = connectionFor(request.origin).request({ ...request.headers, authorization: `bearer ${bearer}` });
    const deadline = setTimeout(() => stream.destroy(new Error("APNs delivery timed out.")), config.requestTimeoutMs);
    let status = 0;
    let id = "";
    let response = "";
    stream.once("response", (headers) => {
      status = Number(headers[":status"]);
      id = typeof headers["apns-id"] === "string" ? headers["apns-id"] : "";
    });
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      if (response.length < 2_048) response += chunk.slice(0, 2_048 - response.length);
    });
    stream.once("error", reject);
    stream.once("close", () => {
      clearTimeout(deadline);
      reject(new Error("APNs closed the request before completing delivery."));
    });
    stream.once("end", () => {
      let reason = "";
      try {
        const value = asString(asRecord(JSON.parse(response))?.reason);
        if (/^[A-Za-z]{1,64}$/.test(value)) reason = value;
      } catch {
        // APNs success responses have no body.
      }
      resolve({ status, id, reason });
    });
    stream.end(request.payload);
  });
}

export async function executeApnsDelivery(
  notificationRequestId: string, providerKey: string, input: DeliveryRequest
): Promise<DeliveryResult> {
  const base = { channel: input.channel, provider_key: providerKey };
  let request: ReturnType<typeof buildApnsRequest>;
  try {
    request = buildApnsRequest(input, config.apnsBundleIds);
  } catch (error) {
    return {
      ...base, ok: false, status: "failed", response_json: { notification_request_id: notificationRequestId },
      error_message: error instanceof Error ? error.message : "Invalid APNs request."
    };
  }

  try {
    const result = await dispatch(request, await authorization());
    const ok = result.status === 200;
    return {
      ...base, ok, status: ok ? "sent" : "failed", provider_message_id: result.id || undefined,
      response_json: { notification_request_id: notificationRequestId, apns_status: result.status, reason: result.reason || undefined },
      ...(ok ? {} : { error_message: `APNs rejected the notification (HTTP ${result.status}).` })
    };
  } catch {
    return {
      ...base, ok: false, status: "failed", response_json: { notification_request_id: notificationRequestId },
      error_message: "APNs credentials are unavailable or the delivery connection failed."
    };
  }
}
