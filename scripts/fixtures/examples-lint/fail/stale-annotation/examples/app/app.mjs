// The exemption outlived its cause: the route below it is authorized, so the
// annotation now hides nothing and must be removed.
import { createApp, RequireAuth } from "@theory-cloud/apptheory";

const app = createApp();
// examples-lint: allow unauthenticated-route this route used to be anonymous before the guard was attached
app.post("/orders", createOrder, RequireAuth());
