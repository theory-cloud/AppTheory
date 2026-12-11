// An anonymous mutation with no exemption and no guard.
import { createApp } from "@theory-cloud/apptheory";

const app = createApp();
app.put("/inventory/{id}", updateInventory);
app.delete("/inventory/{id}", deleteInventory);
