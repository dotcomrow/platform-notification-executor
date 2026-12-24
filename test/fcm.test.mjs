import assert from "node:assert/strict";
import test from "node:test";
import { fcmFeedbackData } from "../dist/delivery/fcm.js";
import { deliveryProviderKey } from "../dist/delivery/provider-registry.js";

const request = {
  channel: "mobile_push", provider_key: "mobile_push",
  recipient: { data: {
    native_installation_id: "12345678-1234-4234-9234-123456789012",
    release_channel: "preview",
    signal_feedback: {
      kind: "signal_feedback", topic_id: "42",
      request_id: "abcd5678-1234-4234-9234-123456789012", release_channel: "preview",
    },
  } },
};

test("uses the Firebase provider for an opaque native installation without a token in the delivery", () => {
  assert.equal(deliveryProviderKey(request), "fcm:mobile_push");
  const apple = structuredClone(request);
  apple.recipient.data.native_push_provider = "apns";
  assert.equal(deliveryProviderKey(apple), "apns:mobile_push");
  assert.equal(fcmFeedbackData(request).action.topic_id, "42");
  assert.equal(deliveryProviderKey({ ...request, provider_key: "apns:mobile_push" }), "apns:mobile_push");
});

test("rejects mismatched channels and non-canonical action IDs", () => {
  const other = structuredClone(request);
  other.recipient.data.signal_feedback.release_channel = "production";
  assert.throws(() => fcmFeedbackData(other), /channel mismatch/);
  const malformed = structuredClone(request);
  malformed.recipient.data.signal_feedback.request_id = "not-a-request";
  assert.throws(() => fcmFeedbackData(malformed), /invalid/);
});
