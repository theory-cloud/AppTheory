// The TT-4 defect shape: the route opts out of the chain that authorizes,
// rate-limits and envelopes every other request.
import { createApp } from "@theory-cloud/apptheory";

const app = createApp();
app.post("/users/{id}/accept", acceptInvitation, { skipMiddleware: true });
app.post("/users/{id}/revoke", revokeUser);
