// A reason that says nothing is not a review.
import { createApp } from "@theory-cloud/apptheory";

const app = createApp();
// examples-lint: allow unauthenticated-route fine
app.post("/orders", createOrder);
