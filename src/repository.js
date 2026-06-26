import { createHash, randomUUID } from "node:crypto";

const now = () => new Date().toISOString();
const PRACTICE_SESSION_QUESTION_COUNT = 50;
const FREE_PREVIEW_QUESTION_COUNT = 20;
const QUESTION_TYPES = ["单选题", "多选题", "判断题"];
const parseJSON = (value, fallback = []) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

export class Repository {
  constructor(database) {
    this.database = database;
  }

  categories() {
    return this.database
      .prepare(`
        SELECT c.id, c.name, c.sort_order AS sortOrder, COUNT(b.id) AS bankCount
        FROM categories c
        LEFT JOIN banks b ON b.category_id = c.id AND b.status = 'published'
        GROUP BY c.id
        ORDER BY c.sort_order, c.name
      `)
      .all();
  }

  publicBanks({ query = "", category = "", userID = "anonymous", includeCatalogDrafts = false } = {}) {
    const conditions = [
      "b.status = 'published'",
      "l.status = 'active'",
      "l.license_type IN ('original', 'open')",
      "(l.valid_until IS NULL OR l.valid_until >= date('now'))",
      "NOT EXISTS (SELECT 1 FROM questions qx WHERE qx.bank_id = b.id AND qx.status != 'approved')"
    ];
    const parameters = [];

    if (query) {
      conditions.push("(b.title LIKE ? OR b.subtitle LIKE ? OR b.tags_json LIKE ?)");
      const term = `%${query}%`;
      parameters.push(term, term, term);
    }
    if (category) {
      conditions.push("b.category_id = ?");
      parameters.push(category);
    }

    const publishedBanks = this.database
      .prepare(`
        SELECT b.*, c.name AS category_name, COUNT(q.id) AS question_count
        FROM banks b
        JOIN categories c ON c.id = b.category_id
        JOIN licenses l ON l.id = b.license_id
        LEFT JOIN questions q ON q.bank_id = b.id AND q.status = 'approved'
        WHERE ${conditions.join(" AND ")}
        GROUP BY b.id
        ORDER BY b.published_at DESC, b.title
      `)
      .all(...parameters)
      .map((row) => this.withPurchaseState(mapBankSummary(row), userID));

    if (!includeCatalogDrafts) return publishedBanks;

    const draftConditions = [
      "b.status = 'draft'",
      "b.category_id = 'professional'",
      "b.tags_json LIKE '%待原创%'",
      "l.status = 'active'",
      "l.license_type IN ('original', 'open')"
    ];
    const draftParameters = [];
    if (query) {
      draftConditions.push("(b.title LIKE ? OR b.subtitle LIKE ? OR b.tags_json LIKE ?)");
      const term = `%${query}%`;
      draftParameters.push(term, term, term);
    }
    if (category) {
      draftConditions.push("b.category_id = ?");
      draftParameters.push(category);
    }

    const catalogDrafts = this.database
      .prepare(`
        SELECT b.*, c.name AS category_name, 0 AS question_count
        FROM banks b
        JOIN categories c ON c.id = b.category_id
        JOIN licenses l ON l.id = b.license_id
        WHERE ${draftConditions.join(" AND ")}
        ORDER BY b.title
      `)
      .all(...draftParameters)
      .map((row) => this.withPurchaseState(mapBankSummary(row), userID));

    return [...publishedBanks, ...catalogDrafts];
  }

  publicBank(id, includeAnswers = false, userID = "anonymous", includeCatalogDrafts = false) {
    const bank = this.database
      .prepare(`
        SELECT b.*, c.name AS category_name
        FROM banks b
        JOIN categories c ON c.id = b.category_id
        JOIN licenses l ON l.id = b.license_id
        WHERE b.id = ?
          AND b.status = 'published'
          AND l.status = 'active'
          AND l.license_type IN ('original', 'open')
          AND (l.valid_until IS NULL OR l.valid_until >= date('now'))
      `)
      .get(id);
    if (!bank && includeCatalogDrafts) {
      const draftBank = this.database
        .prepare(`
          SELECT b.*, c.name AS category_name
          FROM banks b
          JOIN categories c ON c.id = b.category_id
          JOIN licenses l ON l.id = b.license_id
          WHERE b.id = ?
            AND b.status = 'draft'
            AND b.category_id = 'professional'
            AND b.tags_json LIKE '%待原创%'
            AND l.status = 'active'
            AND l.license_type IN ('original', 'open')
        `)
        .get(id);
      if (!draftBank) return null;
      const summary = this.withPurchaseState(
        mapBankSummary({ ...draftBank, question_count: 0 }),
        userID
      );
      return { ...summary, questions: [] };
    }
    if (!bank) return null;

    const allQuestions = this.approvedQuestions(id);
    const summary = this.withPurchaseState(
      mapBankSummary({ ...bank, question_count: allQuestions.length }),
      userID
    );
    const questions = this.visibleQuestions(id, userID).map((question) =>
      mapQuestion(question, includeAnswers)
    );

    return { ...summary, questions };
  }

  withPurchaseState(bank, userID = "anonymous") {
    const unlocked = this.hasEntitlement(userID, bank.id);
    const freeQuestionLimit = previewLimit(bank.questionCount, bank.previewRatio);
    return {
      ...bank,
      totalQuestionCount: bank.questionCount,
      isUnlocked: unlocked,
      freeQuestionLimit,
      lockedQuestionCount: unlocked ? 0 : Math.max(bank.questionCount - freeQuestionLimit, 0)
    };
  }

  hasEntitlement(userID = "anonymous", bankID) {
    if (!userID || userID === "anonymous") return false;
    return Boolean(
      this.database
        .prepare("SELECT 1 FROM bank_entitlements WHERE user_id = ? AND bank_id = ?")
        .get(userID, bankID)
    );
  }

  grantBankEntitlement({
    userID,
    bankID,
    provider = "development-simulated",
    reference = randomUUID()
  }) {
    required(userID, "userID");
    const bank = this.publicBank(bankID, false, userID);
    if (!bank) throw new NotFoundError("published bank not found");

    const existing = this.database
      .prepare("SELECT * FROM bank_entitlements WHERE user_id = ? AND bank_id = ?")
      .get(userID, bankID);
    if (existing) return mapEntitlement(existing);

    const id = randomUUID();
    this.database
      .prepare(`
        INSERT INTO bank_entitlements (
          id, user_id, bank_id, purchase_provider, purchase_reference,
          amount_cents, currency, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, userID, bankID, provider, reference, bank.priceCents, bank.currency, now());

    return mapEntitlement(
      this.database.prepare("SELECT * FROM bank_entitlements WHERE id = ?").get(id)
    );
  }

  grantAppStoreEntitlement({
    userID,
    bankID,
    productID,
    transactionID,
    originalTransactionID
  }) {
    required(userID, "userID");
    required(productID, "productID");
    required(transactionID, "transactionID");
    const bank = this.publicBank(bankID, false, userID);
    if (!bank) throw new NotFoundError("published bank not found");
    if (bank.appStoreProductID !== productID) {
      throw new ValidationError("productID does not match bank");
    }

    return this.grantBankEntitlement({
      userID,
      bankID,
      provider: "app-store",
      reference: `app-store:${userID}:${originalTransactionID || transactionID}`
    });
  }

  revokeAppStoreEntitlement({ productID, transactionID, originalTransactionID }) {
    required(productID, "productID");
    const bank = this.database
      .prepare("SELECT id FROM banks WHERE app_store_product_id = ?")
      .get(productID);
    if (!bank) throw new NotFoundError("bank not found for productID");

    const referenceID = originalTransactionID || transactionID;
    required(referenceID, "transactionID");
    const result = this.database
      .prepare(`
        DELETE FROM bank_entitlements
        WHERE bank_id = ?
          AND purchase_provider = 'app-store'
          AND purchase_reference LIKE ?
      `)
      .run(bank.id, `%:${referenceID}`);

    return { revokedCount: result.changes };
  }

  approvedQuestions(bankID) {
    return this.database
      .prepare(`
        SELECT * FROM questions
        WHERE bank_id = ? AND status = 'approved'
        ORDER BY created_at, CASE WHEN id LIKE '20000000-%' THEN 0 ELSE 1 END, id
      `)
      .all(bankID);
  }

  visibleQuestions(bankID, userID = "anonymous") {
    const questions = this.approvedQuestions(bankID);
    if (this.hasEntitlement(userID, bankID)) return questions;
    const bank = this.database.prepare("SELECT preview_ratio FROM banks WHERE id = ?").get(bankID);
    return questions.slice(0, previewLimit(questions.length, Number(bank?.preview_ratio ?? 0.1)));
  }

  adminDashboard() {
    const count = (table, where = "1 = 1") =>
      this.database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).get().count;

    return {
      banks: count("banks"),
      publishedBanks: count("banks", "status = 'published'"),
      reviewBanks: count("banks", "status = 'in_review'"),
      questions: count("questions"),
      reviewQuestions: count("questions", "status = 'in_review'"),
      activeLicenses: count(
        "licenses",
        "status = 'active' AND license_type IN ('original', 'open') AND (valid_until IS NULL OR valid_until >= date('now'))"
      ),
      openReports: count("content_reports", "status = 'open'")
    };
  }

  adminLicenses() {
    return this.database.prepare("SELECT * FROM licenses ORDER BY created_at DESC").all();
  }

  createLicense(input, actor) {
    const id = input.id || randomUUID();
    const timestamp = now();
    const licenseType = required(input.licenseType, "licenseType");
    if (!["original", "open"].includes(licenseType)) {
      throw new ValidationError("only original or open-license content is allowed");
    }
    this.database
      .prepare(`
        INSERT INTO licenses (
          id, partner_name, license_type, reference_number, scope, territories,
          valid_from, valid_until, evidence_uri, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        required(input.partnerName, "partnerName"),
        licenseType,
        required(input.referenceNumber, "referenceNumber"),
        required(input.scope, "scope"),
        input.territories || "CN",
        required(input.validFrom, "validFrom"),
        input.validUntil || null,
        required(input.evidenceURI, "evidenceURI"),
        input.status || "draft",
        timestamp,
        timestamp
      );
    this.audit(actor, "create", "license", id, input);
    return this.database.prepare("SELECT * FROM licenses WHERE id = ?").get(id);
  }

  adminBanks() {
    return this.database
      .prepare(`
        SELECT b.*, c.name AS category_name, l.partner_name, l.license_type,
          COUNT(q.id) AS question_count,
          SUM(CASE WHEN q.status = 'approved' THEN 1 ELSE 0 END) AS approved_question_count
        FROM banks b
        JOIN categories c ON c.id = b.category_id
        JOIN licenses l ON l.id = b.license_id
        LEFT JOIN questions q ON q.bank_id = b.id
        GROUP BY b.id
        ORDER BY b.updated_at DESC
      `)
      .all()
      .map(mapAdminBank);
  }

  createBank(input, actor) {
    const id = input.id || randomUUID();
    const timestamp = now();
    const license = this.database
      .prepare("SELECT id, license_type FROM licenses WHERE id = ?")
      .get(required(input.licenseID, "licenseID"));
    if (!license || !["original", "open"].includes(license.license_type)) {
      throw new ValidationError("bank must use an original or open-license source");
    }
    this.database
      .prepare(`
        INSERT INTO banks (
          id, title, subtitle, category_id, tags_json, license_id, status,
          is_official, version, app_store_product_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, 1, ?, ?, ?)
      `)
      .run(
        id,
        required(input.title, "title"),
        required(input.subtitle, "subtitle"),
        required(input.categoryID, "categoryID"),
        JSON.stringify(input.tags || []),
        license.id,
        input.isOfficial ? 1 : 0,
        input.appStoreProductID || productIDForBank(id),
        timestamp,
        timestamp
      );
    this.audit(actor, "create", "bank", id, input);
    return this.adminBank(id);
  }

  adminBank(id) {
    const bank = this.adminBanks().find((item) => item.id === id);
    if (!bank) return null;
    const questions = this.database
      .prepare("SELECT * FROM questions WHERE bank_id = ? ORDER BY created_at, id")
      .all(id)
      .map((question) => mapQuestion(question, true));
    return { ...bank, questions };
  }

  importQuestions(bankID, questions, actor) {
    if (!Array.isArray(questions) || questions.length === 0) {
      throw new ValidationError("questions must be a non-empty array");
    }
    if (!this.database.prepare("SELECT id FROM banks WHERE id = ?").get(bankID)) {
      throw new NotFoundError("bank not found");
    }

    const insert = this.database.prepare(`
      INSERT INTO questions (
        id, bank_id, type, stem, options_json, answers_json, explanation,
        difficulty, source, section, knowledge_point, source_type, source_reference,
        content_fingerprint, status, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?)
    `);
    const timestamp = now();
    const existingQuestions = this.database
      .prepare("SELECT stem, content_fingerprint FROM questions WHERE bank_id = ?")
      .all(bankID);
    const seenFingerprints = new Set(existingQuestions.map((item) => item.content_fingerprint).filter(Boolean));
    const seenStems = existingQuestions.map((item) => item.stem);
    this.database.exec("BEGIN");
    try {
      const items = questions;
      for (const item of items) {
        validateQuestion(item);
        const fingerprint = questionFingerprint(item.stem);
        if (seenFingerprints.has(fingerprint) || hasNearDuplicate(item.stem, seenStems)) {
          throw new ValidationError(`duplicate or highly similar question: ${item.stem}`);
        }
        insert.run(
          item.id || randomUUID(),
          bankID,
          item.type,
          item.stem,
          JSON.stringify(item.options),
          JSON.stringify(item.correctAnswers),
          item.explanation,
          item.difficulty || 1,
          item.source,
          item.section,
          item.knowledgePoint,
          item.sourceType,
          item.sourceReference || "",
          fingerprint,
          timestamp,
          timestamp
        );
        seenFingerprints.add(fingerprint);
        seenStems.push(item.stem);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    this.audit(actor, "import", "bank", bankID, { count: questions.length });
    return this.adminBank(bankID);
  }

  submitBank(id, actor) {
    const bank = this.adminBank(id);
    if (!bank) throw new NotFoundError("bank not found");
    if (bank.questions.length === 0) throw new ValidationError("bank has no questions");

    this.database.exec("BEGIN");
    try {
      this.database
        .prepare("UPDATE banks SET status = 'in_review', updated_at = ? WHERE id = ?")
        .run(now(), id);
      this.database
        .prepare("UPDATE questions SET status = 'in_review', updated_at = ? WHERE bank_id = ? AND status = 'draft'")
        .run(now(), id);
      this.audit(actor, "submit_review", "bank", id, {});
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    return this.adminBank(id);
  }

  reviewQuestion(id, approved, note, actor) {
    const status = approved ? "approved" : "rejected";
    const result = this.database
      .prepare(`
        UPDATE questions
        SET status = ?, reviewer_note = ?, updated_at = ?
        WHERE id = ? AND status IN ('in_review', 'rejected')
      `)
      .run(status, note || "", now(), id);
    if (result.changes === 0) throw new ValidationError("question is not reviewable");
    this.audit(actor, approved ? "approve" : "reject", "question", id, { note });
    return this.database.prepare("SELECT * FROM questions WHERE id = ?").get(id);
  }

  approveBank(id, note, actor) {
    const bank = this.adminBank(id);
    if (!bank) throw new NotFoundError("bank not found");
    if (bank.status !== "in_review") throw new ValidationError("bank is not in review");
    if (bank.questions.some((question) => question.status !== "approved")) {
      throw new ValidationError("all questions must be approved first");
    }
    this.database
      .prepare("UPDATE banks SET status = 'approved', review_note = ?, updated_at = ? WHERE id = ?")
      .run(note || "", now(), id);
    this.audit(actor, "approve", "bank", id, { note });
    return this.adminBank(id);
  }

  publishBank(id, actor) {
    const bank = this.adminBank(id);
    if (!bank) throw new NotFoundError("bank not found");
    if (bank.status !== "approved") throw new ValidationError("bank must be approved before publishing");

    const license = this.database
      .prepare(`
        SELECT * FROM licenses
        WHERE id = ? AND status = 'active'
          AND license_type IN ('original', 'open')
          AND valid_from <= date('now')
          AND (valid_until IS NULL OR valid_until >= date('now'))
      `)
      .get(bank.licenseID);
    if (!license) throw new ValidationError("bank license is not currently valid");

    const timestamp = now();
    this.database
      .prepare(`
        UPDATE banks
        SET status = 'published', published_at = ?, updated_at = ?, version = version + 1
        WHERE id = ?
      `)
      .run(timestamp, timestamp, id);
    this.audit(actor, "publish", "bank", id, {});
    return this.adminBank(id);
  }

  withdrawBank(id, note, actor) {
    const result = this.database
      .prepare("UPDATE banks SET status = 'withdrawn', review_note = ?, updated_at = ? WHERE id = ?")
      .run(note || "", now(), id);
    if (result.changes === 0) throw new NotFoundError("bank not found");
    this.audit(actor, "withdraw", "bank", id, { note });
    return this.adminBank(id);
  }

  createPracticeSession({ userID, bankID, mode = "sequence", questionType = "", section = "", knowledgePoint = "" }) {
    const owner = userID || "anonymous";
    if (!this.publicBank(bankID, false, owner)) throw new NotFoundError("published bank not found");
    const visibleQuestions = this.visibleQuestions(bankID, owner);
    const filteredQuestions = filterPracticeQuestions(visibleQuestions, { questionType, section, knowledgePoint });
    const sessionQuestions = selectSessionQuestions(filteredQuestions, mode);
    const id = randomUUID();
    this.database
      .prepare(`
        INSERT INTO practice_sessions (id, user_id, bank_id, mode, question_ids_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(id, owner, bankID, mode, JSON.stringify(sessionQuestions.map((question) => question.id)), now());
    return {
      id,
      userID: owner,
      bankID,
      mode,
      questionType: questionType || null,
      section: section || null,
      knowledgePoint: knowledgePoint || null,
      status: "active",
      total: sessionQuestions.length
    };
  }

  nextQuestion(sessionID) {
    const session = this.database
      .prepare("SELECT * FROM practice_sessions WHERE id = ? COLLATE NOCASE AND status = 'active'")
      .get(sessionID);
    if (!session) throw new NotFoundError("active session not found");
    const questions = this.sessionQuestions(session);
    const question = questions[session.current_index];
    if (!question) return { finished: true };
    return {
      finished: false,
      index: session.current_index,
      total: questions.length,
      question: mapQuestion(question, false)
    };
  }

  submitAnswer(sessionID, input) {
    const session = this.database
      .prepare("SELECT * FROM practice_sessions WHERE id = ? COLLATE NOCASE AND status = 'active'")
      .get(sessionID);
    if (!session) throw new NotFoundError("active session not found");
    const question = this.database
      .prepare("SELECT * FROM questions WHERE id = ? COLLATE NOCASE AND bank_id = ? AND status = 'approved'")
      .get(required(input.questionID, "questionID"), session.bank_id);
    if (!question) throw new NotFoundError("question not found in session");
    const allowedQuestionIDs = new Set(this.sessionQuestions(session).map((item) => item.id));
    if (!allowedQuestionIDs.has(question.id)) {
      throw new ValidationError("question is locked for this bank");
    }

    const selected = [...new Set(input.selectedAnswers || [])].sort();
    const correctAnswers = parseJSON(question.answers_json).sort();
    const isCorrect = JSON.stringify(selected) === JSON.stringify(correctAnswers);
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");

    const existing = this.database
      .prepare("SELECT * FROM answer_records WHERE idempotency_key = ?")
      .get(idempotencyKey);
    if (existing) {
      return answerResult(existing, question);
    }

    const answerID = randomUUID();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database
        .prepare(`
          INSERT INTO answer_records (
            id, idempotency_key, session_id, question_id, selected_json, is_correct, answered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          answerID,
          idempotencyKey,
          session.id,
          question.id,
          JSON.stringify(selected),
          isCorrect ? 1 : 0,
          now()
        );
      this.database
        .prepare(`
          UPDATE practice_sessions
          SET current_index = current_index + 1,
              correct_count = correct_count + ?
          WHERE id = ?
        `)
        .run(isCorrect ? 1 : 0, session.id);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }

    const record = this.database.prepare("SELECT * FROM answer_records WHERE id = ?").get(answerID);
    return answerResult(record, question);
  }

  sessionQuestions(session) {
    const ids = parseJSON(session.question_ids_json, []);
    if (ids.length === 0) return selectSessionQuestions(this.visibleQuestions(session.bank_id, session.user_id), session.mode);
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.database
      .prepare(`
        SELECT * FROM questions
        WHERE id IN (${placeholders}) AND bank_id = ? AND status = 'approved'
      `)
      .all(...ids, session.bank_id);
    const byID = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
    return ids.map((id) => byID.get(String(id).toLowerCase())).filter(Boolean);
  }

  createReport(input) {
    const id = randomUUID();
    this.database
      .prepare(`
        INSERT INTO content_reports (id, user_id, question_id, reason, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.userID || "anonymous",
        required(input.questionID, "questionID"),
        required(input.reason, "reason"),
        input.detail || "",
        now()
      );
    return { id, status: "open" };
  }

  audit(actor, action, entityType, entityID, detail) {
    this.database
      .prepare(`
        INSERT INTO audit_logs (actor, action, entity_type, entity_id, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(actor, action, entityType, entityID, JSON.stringify(detail || {}), now());
  }
}

function mapBankSummary(row) {
  return {
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    category: row.category_name,
    categoryID: row.category_id,
    tags: parseJSON(row.tags_json),
    questionCount: Number(row.question_count || 0),
    updatedAt: row.updated_at,
    isOfficial: Boolean(row.is_official),
    version: row.version,
    priceCents: Number(row.price_cents || 6800),
    currency: row.currency || "CNY",
    previewRatio: Number(row.preview_ratio || 0.1),
    appStoreProductID: row.app_store_product_id || productIDForBank(row.id)
  };
}

function mapAdminBank(row) {
  return {
    ...mapBankSummary(row),
    licenseID: row.license_id,
    licensePartner: row.partner_name,
    licenseType: row.license_type,
    status: row.status,
    reviewNote: row.review_note,
    approvedQuestionCount: Number(row.approved_question_count || 0),
    publishedAt: row.published_at
  };
}

function mapQuestion(row, includeAnswers) {
  const question = {
    id: row.id,
    type: row.type,
    stem: row.stem,
    options: parseJSON(row.options_json),
    explanation: includeAnswers ? row.explanation : "",
    correctAnswers: includeAnswers ? parseJSON(row.answers_json) : [],
    difficulty: row.difficulty,
    source: row.source,
    section: row.section || "综合练习",
    knowledgePoint: row.knowledge_point || "综合知识点",
    sourceType: row.source_type || "original",
    sourceReference: row.source_reference || "",
    status: row.status,
    revision: row.revision,
    reviewerNote: row.reviewer_note
  };
  return question;
}

function answerResult(record, question) {
  return {
    recordID: record.id,
    questionID: question.id,
    isCorrect: Boolean(record.is_correct),
    correctAnswers: parseJSON(question.answers_json),
    explanation: question.explanation,
    source: question.source
  };
}

function mapEntitlement(row) {
  return {
    id: row.id,
    userID: row.user_id,
    bankID: row.bank_id,
    purchaseProvider: row.purchase_provider,
    purchaseReference: row.purchase_reference,
    amountCents: Number(row.amount_cents),
    currency: row.currency,
    createdAt: row.created_at
  };
}

function previewLimit(questionCount, ratio = 0.1) {
  if (questionCount <= 0) return 0;
  return Math.min(questionCount, FREE_PREVIEW_QUESTION_COUNT);
}

function selectSessionQuestions(questions, mode = "sequence") {
  const items = mode === "random" ? [...questions].sort(() => Math.random() - 0.5) : questions;
  return items.slice(0, PRACTICE_SESSION_QUESTION_COUNT);
}

function filterPracticeQuestions(questions, { questionType = "", section = "", knowledgePoint = "" } = {}) {
  if (!QUESTION_TYPES.includes(questionType)) {
    if (questionType) throw new ValidationError("unsupported question type");
  }
  return questions.filter((question) => {
    const typeMatches = !questionType || question.type === questionType;
    const sectionMatches = !section || question.section === section;
    const knowledgeMatches = !knowledgePoint || question.knowledge_point === knowledgePoint;
    return typeMatches && sectionMatches && knowledgeMatches;
  });
}

function productIDForBank(bankID) {
  return `com.examvault.bank.${String(bankID).replaceAll("-", "")}`;
}

function validateQuestion(question) {
  required(question.type, "type");
  required(question.stem, "stem");
  required(question.explanation, "explanation");
  required(question.source, "source");
  required(question.section, "section");
  required(question.knowledgePoint, "knowledgePoint");
  required(question.sourceType, "sourceType");
  assertAllowedSource(question.source);
  if (!["original", "open", "licensed"].includes(question.sourceType)) {
    throw new ValidationError("unsupported sourceType");
  }
  if (!QUESTION_TYPES.includes(question.type)) {
    throw new ValidationError("unsupported question type");
  }
  if (!Array.isArray(question.options) || question.options.length < 2) {
    throw new ValidationError("question must contain at least two options");
  }
  if (!Array.isArray(question.correctAnswers) || question.correctAnswers.length === 0) {
    throw new ValidationError("question must contain correctAnswers");
  }
  const optionIDs = new Set(question.options.map((option) => option.id));
  if (question.correctAnswers.some((answer) => !optionIDs.has(answer))) {
    throw new ValidationError("correctAnswers must reference existing option ids");
  }
}

function questionFingerprint(stem) {
  return createHash("sha256").update(normalizeStem(stem)).digest("hex");
}

function normalizeStem(stem) {
  return String(stem)
    .toLowerCase()
    .replace(/原创第\s*\d+\s*题[:：]?/g, "")
    .replace(/[，。！？、；：“”"'()\[\]{}<>《》\s]/g, "")
    .trim();
}

function hasNearDuplicate(stem, existingStems) {
  const normalized = normalizeStem(stem);
  return existingStems.some((existing) => {
    const other = normalizeStem(existing);
    if (!other) return false;
    if (normalized === other) return true;
    return similarity(normalized, other) >= 0.9;
  });
}

function similarity(left, right) {
  if (!left || !right) return 0;
  const leftSet = new Set([...left]);
  const rightSet = new Set([...right]);
  const intersection = [...leftSet].filter((item) => rightSet.has(item)).length;
  const union = new Set([...leftSet, ...rightSet]).size;
  return union === 0 ? 0 : intersection / union;
}

function assertAllowedSource(source) {
  const bannedTerms = [
    "真题",
    "历年",
    "官方题库",
    "官方模拟",
    "内部",
    "出版",
    "教辅",
    "教材配套",
    "培训机构",
    "网校",
    "公众号",
    "小程序",
    "合同编号",
    "授权批次"
  ];
  const matched = bannedTerms.find((term) => String(source).includes(term));
  if (matched) {
    throw new ValidationError(`source contains disallowed term: ${matched}`);
  }
}

function required(value, name) {
  if (value === undefined || value === null || value === "") {
    throw new ValidationError(`${name} is required`);
  }
  return value;
}

export class ValidationError extends Error {}
export class NotFoundError extends Error {}
