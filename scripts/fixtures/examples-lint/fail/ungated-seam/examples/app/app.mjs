// The AT-1 defect: the seam is a public route and nothing gates it.
import { createApp } from "@theory-cloud/apptheory";

const app = createApp();
app.get("/_state", (ctx) => ctx.json({ families: [] }));
app.post("/_state/seed", (ctx) => ctx.json({ seeded: true }));
