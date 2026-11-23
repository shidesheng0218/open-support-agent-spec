import { buildApp } from "./app.js";
import { runPreflightChecks } from "./preflight.js";

// Run preflight checks before any service initialization
runPreflightChecks();

const port = Number(process.env.PORT ?? 3001);
const app = await buildApp({ env: process.env });

try {
  await app.listen({ port, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
