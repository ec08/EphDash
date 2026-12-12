// Eph Dash: notify
// Called by a Supabase Database Webhook each time a row is added to public.notifications.
// Emails it and/or pushes it to the person's devices, depending on what they chose in their profile.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   SITE_URL                             your live site, e.g. https://ephdash.netlify.app
//   WEBHOOK_SECRET                       any long random string; the webhook sends it in the x-webhook-secret header
//   For email:  BREVO_API_KEY, EMAIL_FROM (the sender address you verified in Brevo)
//   For push:   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (from tools/vapid-keys.html), VAPID_SUBJECT (mailto:you@williams.edu)
// SUPABASE_URL and the server key are provided automatically.

import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const env = (k: string) => Deno.env.get(k) ?? "";
// Server key: the legacy service_role key if the project still has it, otherwise the new secret key.
function serverKey() {
  if (env("SUPABASE_SERVICE_ROLE_KEY")) return env("SUPABASE_SERVICE_ROLE_KEY");
  try {
    const keys = JSON.parse(env("SUPABASE_SECRET_KEYS") || "{}");
    return keys.default || Object.values(keys)[0] || "";
  } catch { return env("SUPABASE_SECRET_KEYS"); }
}
const sb = createClient(env("SUPABASE_URL"), serverKey(), { auth: { persistSession: false } });
const pushReady = !!(env("VAPID_PUBLIC_KEY") && env("VAPID_PRIVATE_KEY"));
if (pushReady) webpush.setVapidDetails(env("VAPID_SUBJECT") || "mailto:noreply@example.com", env("VAPID_PUBLIC_KEY"), env("VAPID_PRIVATE_KEY"));

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

type Note = { id: number; user_id: string; title: string; body: string; url: string; kind?: string };

async function sendEmail(to: string, n: Note) {
  const link = env("SITE_URL").replace(/\/$/, "") + "/" + (n.url || "");
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:480px">
    <p style="font-size:18px;font-weight:700;margin:0 0 6px">${esc(n.title)}</p>
    <p style="margin:0 0 16px">${esc(n.body)}</p>
    <p><a href="${esc(link)}" style="background:#500082;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700">Open in Eph Dash</a></p>
    <p style="color:#888;font-size:12px;margin-top:24px">You get these because email updates are on in your Eph Dash profile. Turn them off there anytime.</p></div>`;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env("BREVO_API_KEY"), "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { name: "Eph Dash", email: env("EMAIL_FROM") },
      to: [{ email: to }],
      subject: n.title,
      htmlContent: html,
      textContent: `${n.title}\n\n${n.body}\n\nOpen in Eph Dash: ${link}`,
    }),
  });
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${await res.text()}`);
}

async function sendPush(userId: string, n: Note) {
  const { data: subs } = await sb.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", userId);
  const payload = JSON.stringify({ title: n.title, body: n.body, url: n.url, tag: n.url || `moo-${n.id}` });
  let sent = 0;
  await Promise.all((subs ?? []).map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload,
        { TTL: 60 * 60 * 6, urgency: "high" });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      // 404/410: notifications were turned off or the app was removed on that device; forget it.
      if (code === 404 || code === 410) await sb.from("push_subscriptions").delete().eq("id", s.id);
      else console.error("push failed", code, (e as Error).message);
    }
  }));
  return sent;
}

Deno.serve(async (req) => {
  // Only the database webhook knows this secret, so nobody else can send notifications.
  if (!env("WEBHOOK_SECRET") || req.headers.get("x-webhook-secret") !== env("WEBHOOK_SECRET")) {
    return new Response("Forbidden", { status: 403 });
  }
  const { type, table, record } = await req.json();
  if (type !== "INSERT" || table !== "notifications" || !record?.user_id) return new Response("Ignored");
  const n = record as Note;

  const { data: who, error } = await sb.from("profiles").select("email, notify_email, notify_push").eq("id", n.user_id).single();
  if (error || !who) return new Response("No profile", { status: 200 });

  const result: Record<string, unknown> = {};
  // Only "update" notifications are emailed. "minor" (play-by-play) and "chat" are push-only.
  if (who.notify_email && (n.kind ?? "update") === "update" && env("BREVO_API_KEY")) {
    try { await sendEmail(who.email, n); result.email = "sent"; }
    catch (e) { console.error((e as Error).message); result.email = "failed"; }
  }
  if (who.notify_push && pushReady) result.push = await sendPush(n.user_id, n);

  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});
