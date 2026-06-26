import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createApp } from "../src/app.js";
import { createDatabase } from "../src/database.js";
import { Repository } from "../src/repository.js";

let database;
let server;
let baseURL;

before(async () => {
  database = createDatabase(":memory:");
  server = createApp({
    repository: new Repository(database),
    adminToken: "test-token",
    publicDirectory: new URL("../public", import.meta.url).pathname
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  database.close();
});

test("health and published catalog are public", async () => {
  const health = await fetch(`${baseURL}/health`).then((response) => response.json());
  assert.equal(health.status, "ok");

  const catalog = await fetch(`${baseURL}/v1/banks`).then((response) => response.json());
  assert.equal(catalog.items.length, 78);
  assert(catalog.items.some((item) => item.title === "平台原创合规示例题库"));
  assert(catalog.items.every((item) => item.tags.includes("原创")));
  assert(catalog.items.every((item) => item.priceCents === 6800));
  assert(catalog.items.every((item) => item.isUnlocked === false));
  assert(catalog.items.every((item) => item.appStoreProductID.startsWith("com.examvault.bank.")));
  assert(catalog.items.every((item) => item.questionCount >= 8));
});

test("vocational qualification banks are published with original practice questions", async () => {
  const catalog = await fetch(`${baseURL}/v1/banks`).then((response) => response.json());
  const teacher = catalog.items.find((item) => item.title === "教师资格");
  assert(teacher);
  assert.equal(teacher.questionCount, 80);
  assert.equal(teacher.freeQuestionLimit, 20);
  assert.equal(teacher.lockedQuestionCount, 60);

  const adminCatalog = await fetch(`${baseURL}/admin-api/banks`, {
    headers: { Authorization: "Bearer test-token" }
  }).then((response) => response.json());
  const vocationalBanks = adminCatalog.items.filter((item) =>
    item.tags.includes("职业资格") && item.tags.includes("原创")
  );
  assert.equal(vocationalBanks.length, 72);
  assert(vocationalBanks.some((item) => item.title === "教师资格"));
  assert(vocationalBanks.some((item) => item.title === "特种设备安全管理和作业人员"));
  assert(vocationalBanks.every((item) => item.status === "published"));
  assert(vocationalBanks.every((item) => item.questionCount === 80));
});

test("admin API rejects missing token", async () => {
  const response = await fetch(`${baseURL}/admin-api/dashboard`);
  assert.equal(response.status, 401);
});

test("practice answer is idempotent and does not expose answer before submit", async () => {
  const bank = await fetch(
    `${baseURL}/v1/banks/10000000-0000-4000-8000-000000000001`
  ).then((response) => response.json());
  assert.deepEqual(bank.questions[0].correctAnswers, []);
  assert.equal(bank.questions[0].explanation, "");

  const session = await fetch(`${baseURL}/v1/practice-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bankID: bank.id, userID: "test-user" })
  }).then((response) => response.json());

  const next = await fetch(`${baseURL}/v1/practice-sessions/${session.id}/next`)
    .then((response) => response.json());
  const payload = {
    questionID: next.question.id.toUpperCase(),
    selectedAnswers: ["B"],
    idempotencyKey: "answer-1"
  };

  const first = await fetch(`${baseURL}/v1/practice-sessions/${session.id.toUpperCase()}/answers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }).then((response) => response.json());
  const second = await fetch(`${baseURL}/v1/practice-sessions/${session.id.toUpperCase()}/answers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }).then((response) => response.json());

  assert.equal(first.isCorrect, true);
  assert.equal(first.recordID, second.recordID);
  assert.deepEqual(first.correctAnswers, ["B"]);
});

test("locked banks expose only the free preview until purchased", async () => {
  const bankID = "10000000-0000-4000-8000-000000000101";
  const headers = { "X-User-ID": "paywall-user" };

  const locked = await fetch(`${baseURL}/v1/banks/${bankID}`, { headers })
    .then((response) => response.json());
  assert(locked.questionCount >= 8);
  assert.equal(locked.freeQuestionLimit, 20);
  assert.equal(locked.lockedQuestionCount, Math.max(locked.questionCount - locked.freeQuestionLimit, 0));
  assert.equal(locked.isUnlocked, false);
  assert.equal(locked.questions.length, Math.min(locked.questionCount, 20));

  const session = await fetch(`${baseURL}/v1/practice-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ bankID, userID: "paywall-user" })
  }).then((response) => response.json());
  const first = await fetch(`${baseURL}/v1/practice-sessions/${session.id}/next`)
    .then((response) => response.json());
  assert.equal(first.total, Math.min(locked.questionCount, 20));

  await fetch(`${baseURL}/v1/practice-sessions/${session.id}/answers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      questionID: first.question.id,
      selectedAnswers: ["B"],
      idempotencyKey: "preview-answer-1"
    })
  });
  const finished = await fetch(`${baseURL}/v1/practice-sessions/${session.id}/next`)
    .then((response) => response.json());
  assert.equal(finished.finished, false);

  const purchase = await fetch(`${baseURL}/v1/banks/${bankID}/purchase-simulation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ userID: "paywall-user", purchaseReference: "iap-test-1" })
  }).then((response) => response.json());
  assert.equal(purchase.entitlement.amountCents, 6800);

  const unlocked = await fetch(`${baseURL}/v1/banks/${bankID}`, { headers })
    .then((response) => response.json());
  assert.equal(unlocked.isUnlocked, true);
  assert.equal(unlocked.lockedQuestionCount, 0);
  assert.equal(unlocked.questions.length, locked.questionCount);

  const unlockedSession = await fetch(`${baseURL}/v1/practice-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ bankID, userID: "paywall-user" })
  }).then((response) => response.json());
  const unlockedFirst = await fetch(`${baseURL}/v1/practice-sessions/${unlockedSession.id}/next`)
    .then((response) => response.json());
  assert.equal(unlockedFirst.total, Math.min(unlocked.questions.length, 50));

  const section = unlocked.questions[0].section;
  const sectionSession = await fetch(`${baseURL}/v1/practice-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ bankID, userID: "paywall-user", section })
  }).then((response) => response.json());
  const sectionFirst = await fetch(`${baseURL}/v1/practice-sessions/${sectionSession.id}/next`)
    .then((response) => response.json());
  assert.equal(sectionFirst.question.section, section);

  const trueFalseSession = await fetch(`${baseURL}/v1/practice-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ bankID, userID: "paywall-user", questionType: "判断题" })
  }).then((response) => response.json());
  const trueFalseFirst = await fetch(`${baseURL}/v1/practice-sessions/${trueFalseSession.id}/next`)
    .then((response) => response.json());
  assert(trueFalseFirst.total > 0);
  assert(trueFalseFirst.total <= 50);
  assert.equal(trueFalseFirst.question.type, "判断题");

  const multipleChoiceSession = await fetch(`${baseURL}/v1/practice-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ bankID, userID: "paywall-user", questionType: "多选题" })
  }).then((response) => response.json());
  const multipleChoiceFirst = await fetch(`${baseURL}/v1/practice-sessions/${multipleChoiceSession.id}/next`)
    .then((response) => response.json());
  assert(multipleChoiceFirst.total > 0);
  assert(multipleChoiceFirst.total <= 50);
  assert.equal(multipleChoiceFirst.question.type, "多选题");
});

test("app store purchase confirmation grants a matching bank entitlement", async () => {
  const bankID = "10000000-0000-4000-8000-000000000102";
  const headers = { "Content-Type": "application/json", "X-User-ID": "storekit-user" };
  const locked = await fetch(`${baseURL}/v1/banks/${bankID}`, { headers })
    .then((response) => response.json());

  const mismatch = await fetch(`${baseURL}/v1/banks/${bankID}/app-store-purchases`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      userID: "storekit-user",
      productID: "com.examvault.bank.wrong",
      transactionID: "1001",
      originalTransactionID: "1001"
    })
  });
  assert.equal(mismatch.status, 400);

  const purchase = await fetch(`${baseURL}/v1/banks/${bankID}/app-store-purchases`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      userID: "storekit-user",
      productID: locked.appStoreProductID,
      transactionID: "1002",
      originalTransactionID: "1002"
    })
  }).then((response) => response.json());
  assert.equal(purchase.entitlement.purchaseProvider, "app-store");

  const unlocked = await fetch(`${baseURL}/v1/banks/${bankID}`, { headers })
    .then((response) => response.json());
  assert.equal(unlocked.isUnlocked, true);
  assert.equal(unlocked.questions.length, locked.questionCount);
});

test("publishing requires approved questions and valid license", async () => {
  const headers = {
    Authorization: "Bearer test-token",
    "Content-Type": "application/json"
  };
  const bank = await fetch(`${baseURL}/admin-api/banks`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: "测试题库",
      subtitle: "发布流程测试",
      categoryID: "professional",
      licenseID: "license-original-demo",
      tags: ["测试"]
    })
  }).then((response) => response.json());

  await fetch(`${baseURL}/admin-api/banks/${bank.id}/questions-import`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      questions: [{
        type: "判断题",
        stem: "授权与审核均是正式发布的必要步骤。",
        options: [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
        correctAnswers: ["A"],
        explanation: "内容合规需要可核验的授权和审核记录。",
        difficulty: 1,
        source: "原创测试",
        section: "发布审核",
        knowledgePoint: "授权记录",
        sourceType: "original",
        sourceReference: "internal://test/original"
      }]
    })
  });

  await fetch(`${baseURL}/admin-api/banks/${bank.id}/submit`, { method: "POST", headers });
  const detail = await fetch(`${baseURL}/admin-api/banks/${bank.id}`, { headers })
    .then((response) => response.json());

  const earlyPublish = await fetch(`${baseURL}/admin-api/banks/${bank.id}/publish`, {
    method: "POST", headers
  });
  assert.equal(earlyPublish.status, 400);

  await fetch(`${baseURL}/admin-api/questions/${detail.questions[0].id}/review`, {
    method: "POST",
    headers,
    body: JSON.stringify({ approved: true })
  });
  await fetch(`${baseURL}/admin-api/banks/${bank.id}/approve`, {
    method: "POST",
    headers,
    body: JSON.stringify({ note: "通过" })
  });
  const published = await fetch(`${baseURL}/admin-api/banks/${bank.id}/publish`, {
    method: "POST", headers
  }).then((response) => response.json());

  assert.equal(published.status, "published");
});

test("commercial sources and disallowed imported sources are rejected", async () => {
  const headers = {
    Authorization: "Bearer test-token",
    "Content-Type": "application/json"
  };

  const commercial = await fetch(`${baseURL}/admin-api/licenses`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      partnerName: "商业题库供应商",
      licenseType: "commercial",
      referenceNumber: "COMMERCIAL-001",
      scope: "商业授权题库",
      validFrom: "2026-01-01",
      evidenceURI: "internal://blocked/commercial"
    })
  });
  assert.equal(commercial.status, 400);

  const bank = await fetch(`${baseURL}/admin-api/banks`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: "来源校验测试",
      subtitle: "禁止导入高风险来源",
      categoryID: "professional",
      licenseID: "license-original-demo",
      tags: ["原创"]
    })
  }).then((response) => response.json());

  const imported = await fetch(`${baseURL}/admin-api/banks/${bank.id}/questions-import`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      questions: [{
        type: "判断题",
        stem: "这是一个来源校验题。",
        options: [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
        correctAnswers: ["A"],
        explanation: "测试导入来源校验。",
        difficulty: 1,
        source: "历年真题",
        section: "来源审核",
        knowledgePoint: "禁止来源",
        sourceType: "original",
        sourceReference: "internal://test/blocked"
      }]
    })
  });
  assert.equal(imported.status, 400);
});

test("question import rejects duplicate or highly similar stems", async () => {
  const headers = {
    Authorization: "Bearer test-token",
    "Content-Type": "application/json"
  };
  const bank = await fetch(`${baseURL}/admin-api/banks`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: "重复检测测试",
      subtitle: "导入题干去重",
      categoryID: "professional",
      licenseID: "license-original-demo",
      tags: ["原创"]
    })
  }).then((response) => response.json());

  const question = {
    type: "判断题",
    stem: "上线前应核验题目来源并保留审核记录。",
    options: [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
    correctAnswers: ["A"],
    explanation: "来源和审核记录是正式发布的基础。",
    difficulty: 1,
    source: "原创测试",
    section: "来源审核",
    knowledgePoint: "审核记录",
    sourceType: "original",
    sourceReference: "internal://test/dedupe"
  };

  const first = await fetch(`${baseURL}/admin-api/banks/${bank.id}/questions-import`, {
    method: "POST",
    headers,
    body: JSON.stringify({ questions: [question] })
  });
  assert.equal(first.status, 201);

  const duplicate = await fetch(`${baseURL}/admin-api/banks/${bank.id}/questions-import`, {
    method: "POST",
    headers,
    body: JSON.stringify({ questions: [{ ...question, stem: "上线前应核验题目来源，并保留审核记录。" }] })
  });
  assert.equal(duplicate.status, 400);
});
