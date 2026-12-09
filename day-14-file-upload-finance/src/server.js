import path from "node:path";
import { createApp } from "./app.js";
import { signToken } from "./auth.js";

const PORT = Number(process.env.PORT || 3014);
const STORAGE_ROOT = process.env.STORAGE_ROOT || path.resolve(process.cwd(), "storage");

const { server } = createApp({ storageRoot: STORAGE_ROOT });

server.listen(PORT, () => {
  const demoToken = signToken({ id: "user_alice", email: "alice@example.com" });
  console.log(`Personal Finance Upload Service listening on http://localhost:${PORT}`);
  console.log(`Isolated storage root: ${STORAGE_ROOT}`);
  console.log(`Demo Bearer token (user_alice): ${demoToken}`);
});
