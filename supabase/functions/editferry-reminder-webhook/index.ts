import { verifyReminderWebhook } from "../_shared/reminder-webhook.js";

const base = Deno.env.get("SUPABASE_URL")?.replace(/\/$/, "");
const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const secretKey: string | undefined = secretKeys.default;
const legacyKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const signingKey = Deno.env.get("EDITFERRY_REMINDER_SIGNING_SECRET");

type Delivery = {
  key: string;
  account: string;
  id: string;
  status: string;
  sequence: number;
};

const handle = signingKey && verifyReminderWebhook({
  webhookSecret: signingKey,
  async record(event: Delivery) {
    if (!base || !(secretKey || legacyKey)) {
      throw new Error("Missing webhook configuration.");
    }
    const headers = new Headers({ "content-type": "application/json" });
    headers.set("apikey", (secretKey || legacyKey)!);
    if (!secretKey) headers.set("authorization", "Bearer " + legacyKey);
    const result = await fetch(
      base + "/rest/v1/rpc/editferry_record_reminder_event",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          p_key: event.key,
          p_account: event.account,
          p_event: event.id,
          p_status: event.status,
          p_sequence: event.sequence,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      },
    );
    await result.body?.cancel();
    if (!result.ok) throw new Error("Could not record delivery.");
  },
});

export default {
  async fetch(request: Request) {
    if (!handle) return new Response(null, { status: 503 });
    try {
      return await handle(request);
    } catch {
      return new Response(null, { status: 503 });
    }
  },
};
