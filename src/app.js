import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { NotFoundError, ValidationError } from "./repository.js";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

export function createApp({
  repository,
  adminToken,
  publicDirectory,
  appStoreVerifier = null,
  requireSignedAppStoreTransactions = process.env.NODE_ENV === "production"
}) {
  return http.createServer(async (request, response) => {
    applyHeaders(response);
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      return response.end();
    }

    try {
      const url = new URL(request.url, "http://localhost");
      const pathParts = url.pathname.split("/").filter(Boolean);

      if (request.method === "GET" && url.pathname === "/health") {
        return json(response, 200, { status: "ok", time: new Date().toISOString() });
      }
      if (request.method === "GET" && url.pathname === "/v1/categories") {
        return json(response, 200, { items: repository.categories() });
      }
      if (request.method === "GET" && url.pathname === "/v1/banks") {
        return json(response, 200, {
          items: repository.publicBanks({
            query: url.searchParams.get("query") || "",
            category: url.searchParams.get("category") || "",
            userID: currentUserID(request, url),
            includeCatalogDrafts: url.searchParams.get("includeCatalog") === "1"
          })
        });
      }
      if (request.method === "GET" && pathParts[0] === "v1" && pathParts[1] === "banks" && pathParts[2]) {
        const bank = repository.publicBank(
          pathParts[2],
          false,
          currentUserID(request, url),
          url.searchParams.get("includeCatalog") === "1"
        );
        if (!bank) throw new NotFoundError("bank not found");
        return json(response, 200, bank);
      }
      if (
        request.method === "POST" &&
        pathParts[0] === "v1" &&
        pathParts[1] === "banks" &&
        pathParts[3] === "purchase-simulation"
      ) {
        if (process.env.NODE_ENV === "production") {
          throw new ValidationError("purchase simulation is disabled in production");
        }
        const payload = await body(request);
        return json(response, 201, {
          entitlement: repository.grantBankEntitlement({
            userID: payload.userID || currentUserID(request, url),
            bankID: pathParts[2],
            provider: "development-simulated",
            reference: payload.purchaseReference
          })
        });
      }
      if (
        request.method === "POST" &&
        pathParts[0] === "v1" &&
        pathParts[1] === "banks" &&
        pathParts[3] === "app-store-purchases"
      ) {
        const payload = await body(request);
        const bank = repository.publicBank(
          pathParts[2],
          false,
          payload.userID || currentUserID(request, url)
        );
        if (!bank) throw new NotFoundError("published bank not found");
        const verifiedPurchase = appStoreVerifier
          ? await appStoreVerifier.verifyPurchase(payload, { productID: bank.appStoreProductID })
          : null;
        if (requireSignedAppStoreTransactions && !verifiedPurchase) {
          throw new ValidationError("App Store transaction verification is not configured");
        }
        return json(response, 201, {
          entitlement: repository.grantAppStoreEntitlement({
            userID: payload.userID || currentUserID(request, url),
            bankID: pathParts[2],
            productID: verifiedPurchase?.productID || payload.productID,
            transactionID: verifiedPurchase?.transactionID || payload.transactionID,
            originalTransactionID: verifiedPurchase?.originalTransactionID || payload.originalTransactionID
          })
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/practice-sessions") {
        return json(response, 201, repository.createPracticeSession(await body(request)));
      }
      if (
        request.method === "GET" &&
        pathParts[0] === "v1" &&
        pathParts[1] === "practice-sessions" &&
        pathParts[3] === "next"
      ) {
        return json(response, 200, repository.nextQuestion(pathParts[2]));
      }
      if (
        request.method === "POST" &&
        pathParts[0] === "v1" &&
        pathParts[1] === "practice-sessions" &&
        pathParts[3] === "answers"
      ) {
        return json(response, 200, repository.submitAnswer(pathParts[2], await body(request)));
      }
      if (request.method === "POST" && url.pathname === "/v1/content-reports") {
        return json(response, 201, repository.createReport(await body(request)));
      }
      if (request.method === "POST" && url.pathname === "/v1/app-store/notifications") {
        if (!appStoreVerifier) {
          throw new ValidationError("App Store notification verification is not configured");
        }
        const payload = await body(request);
        const notification = await appStoreVerifier.verifyNotification(payload.signedPayload);
        const signedTransactionInfo = notification.data?.signedTransactionInfo;
        let result = { handled: false };
        if (signedTransactionInfo && ["REFUND", "REVOKE"].includes(notification.notificationType)) {
          const transaction = await appStoreVerifier.decodeSignedTransaction(signedTransactionInfo);
          result = {
            handled: true,
            ...repository.revokeAppStoreEntitlement({
              productID: transaction.productId,
              transactionID: transaction.transactionId,
              originalTransactionID: transaction.originalTransactionId
            })
          };
        }
        return json(response, 200, result);
      }

      if (url.pathname.startsWith("/admin-api/")) {
        requireAdmin(request, adminToken);
        const actor = request.headers["x-admin-user"] || "admin";

        if (request.method === "GET" && url.pathname === "/admin-api/dashboard") {
          return json(response, 200, repository.adminDashboard());
        }
        if (request.method === "GET" && url.pathname === "/admin-api/licenses") {
          return json(response, 200, { items: repository.adminLicenses() });
        }
        if (request.method === "POST" && url.pathname === "/admin-api/licenses") {
          return json(response, 201, repository.createLicense(await body(request), actor));
        }
        if (request.method === "GET" && url.pathname === "/admin-api/banks") {
          return json(response, 200, { items: repository.adminBanks() });
        }
        if (request.method === "POST" && url.pathname === "/admin-api/banks") {
          return json(response, 201, repository.createBank(await body(request), actor));
        }
        if (request.method === "GET" && pathParts[1] === "banks" && pathParts[2]) {
          const bank = repository.adminBank(pathParts[2]);
          if (!bank) throw new NotFoundError("bank not found");
          return json(response, 200, bank);
        }
        if (
          request.method === "POST" &&
          pathParts[1] === "banks" &&
          pathParts[3] === "questions-import"
        ) {
          const payload = await body(request);
          return json(response, 201, repository.importQuestions(pathParts[2], payload.questions, actor));
        }
        if (request.method === "POST" && pathParts[1] === "banks" && pathParts[3] === "submit") {
          return json(response, 200, repository.submitBank(pathParts[2], actor));
        }
        if (request.method === "POST" && pathParts[1] === "banks" && pathParts[3] === "approve") {
          const payload = await body(request);
          return json(response, 200, repository.approveBank(pathParts[2], payload.note, actor));
        }
        if (request.method === "POST" && pathParts[1] === "banks" && pathParts[3] === "publish") {
          return json(response, 200, repository.publishBank(pathParts[2], actor));
        }
        if (request.method === "POST" && pathParts[1] === "banks" && pathParts[3] === "withdraw") {
          const payload = await body(request);
          return json(response, 200, repository.withdrawBank(pathParts[2], payload.note, actor));
        }
        if (request.method === "POST" && pathParts[1] === "questions" && pathParts[3] === "review") {
          const payload = await body(request);
          return json(
            response,
            200,
            repository.reviewQuestion(pathParts[2], Boolean(payload.approved), payload.note, actor)
          );
        }
      }

      return serveStatic(url.pathname, response, publicDirectory);
    } catch (error) {
      if (error instanceof ValidationError) return json(response, 400, { error: error.message });
      if (error instanceof NotFoundError) return json(response, 404, { error: error.message });
      if (error.message === "unauthorized") return json(response, 401, { error: "unauthorized" });
      if (error.message === "payload too large") return json(response, 413, { error: error.message });
      console.error(error);
      return json(response, 500, { error: "internal server error" });
    }
  });
}

function applyHeaders(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-User, X-User-ID");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
}

function currentUserID(request, url) {
  return request.headers["x-user-id"] || url.searchParams.get("userID") || "anonymous";
}

function requireAdmin(request, adminToken) {
  if (request.headers.authorization !== `Bearer ${adminToken}`) {
    throw new Error("unauthorized");
  }
}

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 5_000_000) throw new Error("payload too large");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function serveStatic(urlPath, response, publicDirectory) {
  const requestedPath = urlPath === "/" || urlPath === "/admin" ? "/index.html" : urlPath;
  const normalized = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(publicDirectory, normalized);
  if (!filePath.startsWith(publicDirectory)) throw new NotFoundError("not found");

  try {
    const content = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
    response.end(content);
  } catch {
    json(response, 404, { error: "not found" });
  }
}

function json(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}
