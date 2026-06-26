import { readFileSync } from "node:fs";
import { Environment, SignedDataVerifier } from "@apple/app-store-server-library";
import { ValidationError } from "./repository.js";

const ENVIRONMENTS = new Map([
  ["sandbox", Environment.SANDBOX],
  ["production", Environment.PRODUCTION],
  ["xcode", Environment.XCODE],
  ["localtesting", Environment.LOCAL_TESTING]
]);

export class AppStoreTransactionVerifier {
  constructor({
    bundleID,
    appAppleID,
    environment = "Sandbox",
    rootCertificatePaths = [],
    enableOnlineChecks = true
  }) {
    const normalizedEnvironment = ENVIRONMENTS.get(String(environment).toLowerCase());
    if (!normalizedEnvironment) {
      throw new Error(`unsupported APP_STORE_ENVIRONMENT: ${environment}`);
    }
    if (!bundleID) throw new Error("APP_BUNDLE_ID is required");
    if (normalizedEnvironment === Environment.PRODUCTION && !appAppleID) {
      throw new Error("APP_APPLE_ID is required for Production App Store verification");
    }
    if (rootCertificatePaths.length === 0) {
      throw new Error("APPLE_ROOT_CA_PATHS must include Apple root certificate paths");
    }

    const rootCertificates = rootCertificatePaths.map((certificatePath) =>
      readFileSync(certificatePath)
    );
    this.verifier = new SignedDataVerifier(
      rootCertificates,
      enableOnlineChecks,
      normalizedEnvironment,
      bundleID,
      appAppleID
    );
  }

  async verifyPurchase(payload, expected) {
    if (!payload.signedTransactionInfo) {
      throw new ValidationError("signedTransactionInfo is required");
    }

    let transaction;
    try {
      transaction = await this.verifier.verifyAndDecodeTransaction(payload.signedTransactionInfo);
    } catch {
      throw new ValidationError("invalid App Store transaction signature");
    }

    const productID = transaction.productId;
    const transactionID = transaction.transactionId;
    const originalTransactionID = transaction.originalTransactionId;
    if (productID !== expected.productID) {
      throw new ValidationError("productID does not match signed transaction");
    }
    if (payload.productID && payload.productID !== productID) {
      throw new ValidationError("productID does not match request");
    }
    if (payload.transactionID && payload.transactionID !== transactionID) {
      throw new ValidationError("transactionID does not match signed transaction");
    }
    if (payload.originalTransactionID && payload.originalTransactionID !== originalTransactionID) {
      throw new ValidationError("originalTransactionID does not match signed transaction");
    }
    if (transaction.revocationDate) {
      throw new ValidationError("App Store transaction has been revoked");
    }

    return {
      productID,
      transactionID,
      originalTransactionID,
      signedTransactionInfo: payload.signedTransactionInfo,
      environment: transaction.environment
    };
  }

  async decodeSignedTransaction(signedTransactionInfo) {
    try {
      return await this.verifier.verifyAndDecodeTransaction(signedTransactionInfo);
    } catch {
      throw new ValidationError("invalid App Store transaction signature");
    }
  }

  async verifyNotification(signedPayload) {
    if (!signedPayload) throw new ValidationError("signedPayload is required");
    try {
      return await this.verifier.verifyAndDecodeNotification(signedPayload);
    } catch {
      throw new ValidationError("invalid App Store notification signature");
    }
  }
}

export function createAppStoreVerifier(appStoreConfig) {
  if (!appStoreConfig?.requireSignedTransactions) return null;
  return new AppStoreTransactionVerifier(appStoreConfig);
}
