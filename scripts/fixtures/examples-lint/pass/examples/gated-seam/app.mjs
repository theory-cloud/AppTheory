// The shape every test seam must have: mounted only behind a seam flag, and every
// route on it demands a credential that the source actually compares.
import { createApp } from "@theory-cloud/apptheory";
import { timingSafeEqual } from "node:crypto";

const app = createApp();
const seamsEnabled = process.env.EXAMPLE_TEST_SEAMS === "1";
const adminToken = process.env.EXAMPLE_ADMIN_TOKEN ?? "";

function requireAdmin(handler) {
  return (ctx) => {
    const presented = Buffer.from(String(ctx.request.headers.authorization ?? ""));
    if (adminToken === "" || timingSafeEqual(presented, Buffer.from(`Bearer ${adminToken}`)) === false) {
      return { status: 401, body: { error: { code: "admin_required" } } };
    }
    return handler(ctx);
  };
}

if (seamsEnabled && adminToken !== "") {
  app.get("/_state", requireAdmin((ctx) => ctx.json({ families: [] })));
  app.post("/_state/seed", requireAdmin((ctx) => ctx.json({ seeded: true })));
}

app.get("/health", (ctx) => ctx.text("ok"));
