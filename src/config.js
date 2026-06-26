import path from "node:path";
import { fileURLToPath } from "node:url";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const rootDirectory = path.resolve(currentDirectory, "..");

export const config = {
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || "0.0.0.0",
  adminToken: process.env.ADMIN_TOKEN || "change-me-before-production",
  databasePath:
    process.env.DATABASE_PATH ||
    path.resolve(rootDirectory, "data/exam-vault.sqlite"),
  publicDirectory: path.resolve(rootDirectory, "public"),
  appStore: {
    bundleID: process.env.APP_BUNDLE_ID || "com.jianweiwu.examvault",
    appAppleID: process.env.APP_APPLE_ID ? Number(process.env.APP_APPLE_ID) : undefined,
    environment: process.env.APP_STORE_ENVIRONMENT || "Sandbox",
    enableOnlineChecks: process.env.APP_STORE_ENABLE_ONLINE_CHECKS !== "false",
    rootCertificatePaths: (process.env.APPLE_ROOT_CA_PATHS || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    requireSignedTransactions:
      process.env.REQUIRE_SIGNED_APP_STORE_TRANSACTIONS === "true" ||
      process.env.NODE_ENV === "production"
  }
};
