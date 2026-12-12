// A mutating route with the guard on the registration: nothing to exempt.
import { RequireAuth } from "@theory-cloud/apptheory";
import { router } from "./shared";

router.addLambdaIntegration("/orders/{id}", ["PUT", "DELETE"], ordersFn, { authorizer: staffAuthorizer });
router.post("/orders", createOrder, RequireAuth());
