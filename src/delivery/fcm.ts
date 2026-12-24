import { JWT } from "google-auth-library";
import { z } from "zod";
import { config } from "../config.js";
import { asRecord } from "../lib/json.js";
import { httpJson } from "../lib/http.js";
import { vaultValue } from "../lib/vault.js";
import type { DeliveryRequest, DeliveryResult } from "./types.js";

const channel = z.enum(["preview", "production"]);
const deviceSchema = z.object({
  native_installation_id: z.uuid(),
  release_channel: channel,
});
const signalAction = z.object({
  kind: z.literal("signal_feedback"),
  request_id: z.uuidv4(),
  topic_id: z.string().regex(/^[1-9][0-9]{0,11}$/),
  release_channel: channel,
});
const deviceRecord = z.object({
  provider: z.literal("fcm"),
  firebase_installation_id: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  release_channel: channel,
  last_seen_at: z.string(),
});
const credentialsSchema = z.object({
  type: z.literal("service_account"),
  project_id: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/),
  client_email: z.email(),
  private_key: z.string().min(40),
});
type Channel = z.infer<typeof channel>;
const senderClients = new Map<Channel, { credentials: string; client: JWT }>();

export function fcmFeedbackData(input: DeliveryRequest) {
  const device = deviceSchema.parse(input.recipient.data);
  const action = signalAction.parse(asRecord(input.recipient.data)?.signal_feedback);
  if (action.release_channel !== device.release_channel) throw new Error("Native feedback channel mismatch.");
  return { device, action };
}

async function androidDevice(id: string, release: Channel) {
  const authorization = await vaultValue("secret/data/directus/platform-native-push-reader", "value");
  const query = new URLSearchParams({ fields: "provider,firebase_installation_id,release_channel,last_seen_at" });
  const response = await httpJson<{ data: unknown }>(
    `${config.directusBaseUrl}/items/platform_native_push_installations/${id}?${query}`,
    { headers: { authorization: `Bearer ${authorization}` }, timeoutMs: config.requestTimeoutMs },
  );
  const device = deviceRecord.safeParse(response.payload?.data);
  if (response.statusCode !== 200 || !device.success || device.data.release_channel !== release
    || !(Date.parse(device.data.last_seen_at) > Date.now() - 30 * 86400_000)) {
    throw new Error("Native device enrollment is unavailable.");
  }
  return device.data;
}

async function firebaseSender(release: Channel) {
  const value = await vaultValue(`secret/data/platform-notification-fcm-${release}-service-account`, "value");
  const credential = credentialsSchema.parse(JSON.parse(value));
  const previous = senderClients.get(release);
  if (previous?.credentials === value) return { client: previous.client, project: credential.project_id };
  const client = new JWT({
    email: credential.client_email,
    key: credential.private_key,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  senderClients.set(release, { credentials: value, client });
  return { client, project: credential.project_id };
}

export async function executeFcmDelivery(
  notificationRequestId: string, providerKey: string, input: DeliveryRequest,
): Promise<DeliveryResult> {
  const response = { channel: "mobile_push" as const, provider_key: providerKey };
  try {
    const { device, action } = fcmFeedbackData(input);
    const enrolled = await androidDevice(device.native_installation_id, device.release_channel);
    const sender = await firebaseSender(device.release_channel);
    const access = await sender.client.getAccessToken();
    if (!access.token) throw new Error("Firebase authorization is unavailable.");
    const result = await httpJson<{ name?: string; error?: { details?: Array<{ errorCode?: string }> } }>(
      `https://fcm.googleapis.com/v1/projects/${sender.project}/messages:send`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${access.token}` },
        body: {
          message: {
            fid: enrolled.firebase_installation_id,
            data: action,
            android: { priority: "HIGH", ttl: "900s" },
          },
        },
        timeoutMs: config.requestTimeoutMs,
      },
    );
    if (result.statusCode === 200 && result.payload?.name) {
      return { ...response, ok: true, status: "sent", provider_message_id: result.payload.name,
        response_json: { notification_request_id: notificationRequestId } };
    }
    const invalidDevice = Array.isArray(result.payload?.error?.details)
      && result.payload.error.details.some((detail) => detail?.errorCode === "UNREGISTERED");
    return { ...response, ok: false, status: "failed",
      response_json: { notification_request_id: notificationRequestId, fcm_status: result.statusCode },
      error_message: invalidDevice ? "Android device must enroll again." : "Firebase did not accept the Android notification." };
  } catch {
    return { ...response, ok: false, status: "failed",
      response_json: { notification_request_id: notificationRequestId },
      error_message: "The Android notification could not be delivered." };
  }
}
