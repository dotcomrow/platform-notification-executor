import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";
import { buildApnsRequest, signApnsToken } from "../dist/delivery/apns.js";

const bundle = "systems.suncoast.internal";
const base = {
  channel: "mobile_push",
  recipient: { data: {
    apns_device_token: "ab".repeat(32),
    apns_bundle_id: bundle,
    apns_environment: "sandbox"
  } },
  message: {
    title: "New Signal feedback",
    body: "Reply from Internal.",
    data: { signal_feedback: { version: 1, topic_id: "42", release_channel: "preview" }, aps: { badge: -1 } }
  },
  options: { apns_category: "SUNCOAST_SIGNAL_FEEDBACK" },
  metadata: {}
};

test("builds an alert with an authorized bundle and the native action category", () => {
  const request = buildApnsRequest(base, [bundle]);
  const payload = JSON.parse(request.payload);
  assert.equal(request.origin, "https://api.sandbox.push.apple.com");
  assert.equal(request.headers["apns-topic"], bundle);
  assert.equal(request.headers["apns-push-type"], "alert");
  assert.deepEqual(payload.aps, {
    alert: { title: base.message.title, body: base.message.body },
    category: "SUNCOAST_SIGNAL_FEEDBACK"
  });
  assert.equal(payload.signal_feedback.release_channel, "preview");

  // Suncoast preview and the Apple transport environment are independent.
  const next = structuredClone(base);
  next.recipient.data.apns_environment = "production";
  assert.equal(buildApnsRequest(next, [bundle]).origin, "https://api.push.apple.com");
});

test("validates device addresses, allowed bundles, endpoints, and payload sizes", () => {
  assert.throws(() => buildApnsRequest(base, []), /bundle ID/);
  const next = structuredClone(base);
  next.recipient.data.apns_device_token = "../other-path";
  assert.throws(() => buildApnsRequest(next, [bundle]), /device token/);
  next.recipient.data.apns_device_token = base.recipient.data.apns_device_token;
  next.recipient.data.apns_environment = "https://not-an-apns-host.invalid";
  assert.throws(() => buildApnsRequest(next, [bundle]), /environment/);
  next.recipient.data.apns_environment = "sandbox";
  next.message.body = "💬".repeat(2_000);
  assert.throws(() => buildApnsRequest(next, [bundle]), /4096 bytes/);
});

test("signs Apple's ES256 provider token with the required JWT fields", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signingKey = privateKey.export({ format: "pem", type: "pkcs8" });
  const timestamp = 1_795_000_000_123;
  const [header, claims, signature] = signApnsToken("TEAMID0123", "KEYID01234", signingKey, timestamp).split(".");
  const readSegment = (value) => JSON.parse(Buffer.from(value, "base64url").toString());
  assert.deepEqual(readSegment(header), { alg: "ES256", kid: "KEYID01234" });
  assert.deepEqual(readSegment(claims), { iss: "TEAMID0123", iat: 1_795_000_000 });
  assert.equal(verify(
    "sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url")
  ), true);
});
