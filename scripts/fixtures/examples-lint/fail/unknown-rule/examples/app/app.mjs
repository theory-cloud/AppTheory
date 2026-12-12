// An annotation naming a rule the gate does not have is a typo, not an exemption.
import { createApp } from "@theory-cloud/apptheory";

const app = createApp();
// examples-lint: allow unauthenticated-route-typo the example needs an exemption for a rule that does not exist
app.post("/orders", createOrder);
