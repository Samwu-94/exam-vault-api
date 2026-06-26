import { createApp } from "./app.js";
import { createAppStoreVerifier } from "./app-store-verifier.js";
import { config } from "./config.js";
import { createDatabase } from "./database.js";
import { Repository } from "./repository.js";

const database = createDatabase(config.databasePath);
const repository = new Repository(database);
const appStoreVerifier = createAppStoreVerifier(config.appStore);
const server = createApp({
  repository,
  adminToken: config.adminToken,
  publicDirectory: config.publicDirectory,
  appStoreVerifier,
  requireSignedAppStoreTransactions: config.appStore.requireSignedTransactions
});

server.listen(config.port, config.host, () => {
  console.log(`Exam Vault API: http://localhost:${config.port}`);
  console.log(`Content CMS:    http://localhost:${config.port}/admin`);
  if (config.adminToken === "change-me-before-production") {
    console.warn("Warning: using development ADMIN_TOKEN");
  }
  if (!config.appStore.requireSignedTransactions) {
    console.warn("Warning: App Store signed transaction verification is disabled");
  }
});

function shutdown() {
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
