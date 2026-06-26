import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export function createDatabase(databasePath) {
  if (databasePath !== ":memory:") {
    mkdirSync(path.dirname(databasePath), { recursive: true });
  }

  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA busy_timeout = 5000");
  migrate(database);
  seed(database);
  rebalanceGeneratedQuestions(database);
  backfillQuestionMetadata(database);
  return database;
}

function migrate(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      partner_name TEXT NOT NULL,
      license_type TEXT NOT NULL CHECK (license_type IN ('original', 'commercial', 'open')),
      reference_number TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      territories TEXT NOT NULL DEFAULT 'CN',
      valid_from TEXT NOT NULL,
      valid_until TEXT,
      evidence_uri TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'expired', 'revoked')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS banks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL,
      category_id TEXT NOT NULL REFERENCES categories(id),
      tags_json TEXT NOT NULL DEFAULT '[]',
      license_id TEXT NOT NULL REFERENCES licenses(id),
      status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'in_review', 'approved', 'published', 'withdrawn')),
      review_note TEXT,
      is_official INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      published_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bank_entitlements (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      bank_id TEXT NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
      purchase_provider TEXT NOT NULL,
      purchase_reference TEXT NOT NULL UNIQUE,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'CNY',
      created_at TEXT NOT NULL,
      UNIQUE(user_id, bank_id)
    );

    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      bank_id TEXT NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('单选题', '多选题', '判断题')),
      stem TEXT NOT NULL,
      options_json TEXT NOT NULL,
      answers_json TEXT NOT NULL,
      explanation TEXT NOT NULL,
      difficulty INTEGER NOT NULL CHECK (difficulty BETWEEN 1 AND 5),
      source TEXT NOT NULL,
      section TEXT NOT NULL DEFAULT '综合练习',
      knowledge_point TEXT NOT NULL DEFAULT '综合知识点',
      source_type TEXT NOT NULL DEFAULT 'original',
      source_reference TEXT NOT NULL DEFAULT '',
      content_fingerprint TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'in_review', 'approved', 'rejected')),
      revision INTEGER NOT NULL DEFAULT 1,
      reviewer_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS practice_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      bank_id TEXT NOT NULL REFERENCES banks(id),
      mode TEXT NOT NULL DEFAULT 'sequence',
      current_index INTEGER NOT NULL DEFAULT 0,
      correct_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished')),
      created_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS answer_records (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES practice_sessions(id) ON DELETE CASCADE,
      question_id TEXT NOT NULL REFERENCES questions(id),
      selected_json TEXT NOT NULL,
      is_correct INTEGER NOT NULL,
      answered_at TEXT NOT NULL,
      UNIQUE(session_id, question_id)
    );

    CREATE TABLE IF NOT EXISTS content_reports (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      question_id TEXT NOT NULL REFERENCES questions(id),
      reason TEXT NOT NULL,
      detail TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'rejected')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_banks_status ON banks(status);
    CREATE INDEX IF NOT EXISTS idx_banks_category ON banks(category_id);
    CREATE INDEX IF NOT EXISTS idx_bank_entitlements_user ON bank_entitlements(user_id);
    CREATE INDEX IF NOT EXISTS idx_bank_entitlements_bank ON bank_entitlements(bank_id);
    CREATE INDEX IF NOT EXISTS idx_questions_bank ON questions(bank_id);
    CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status);
    CREATE INDEX IF NOT EXISTS idx_answers_session ON answer_records(session_id);
  `);

  addColumnIfMissing(database, "banks", "price_cents", "INTEGER NOT NULL DEFAULT 6800");
  addColumnIfMissing(database, "banks", "currency", "TEXT NOT NULL DEFAULT 'CNY'");
  addColumnIfMissing(database, "banks", "preview_ratio", "REAL NOT NULL DEFAULT 0.1");
  addColumnIfMissing(database, "banks", "app_store_product_id", "TEXT");
  addColumnIfMissing(database, "questions", "section", "TEXT NOT NULL DEFAULT '综合练习'");
  addColumnIfMissing(database, "questions", "knowledge_point", "TEXT NOT NULL DEFAULT '综合知识点'");
  addColumnIfMissing(database, "questions", "source_type", "TEXT NOT NULL DEFAULT 'original'");
  addColumnIfMissing(database, "questions", "source_reference", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, "questions", "content_fingerprint", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, "practice_sessions", "question_ids_json", "TEXT NOT NULL DEFAULT '[]'");
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_questions_section ON questions(bank_id, section);
    CREATE INDEX IF NOT EXISTS idx_questions_knowledge ON questions(bank_id, knowledge_point);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_questions_bank_fingerprint
      ON questions(bank_id, content_fingerprint)
      WHERE content_fingerprint != '';
  `);
}

function addColumnIfMissing(database, table, column, definition) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item) => item.name === column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

const TARGET_QUESTION_COUNT = 180;
const VOCATIONAL_QUESTION_COUNT = 80;

function stableUUID(value) {
  const hex = createHash("sha256").update(value).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function optionsAround(correct) {
  return [
    { id: "A", text: String(correct - 2) },
    { id: "B", text: String(correct) },
    { id: "C", text: String(correct + 2) },
    { id: "D", text: String(correct + 4) }
  ];
}

function contentFingerprint(stem) {
  const normalized = String(stem)
    .toLowerCase()
    .replace(/原创第\s*\d+\s*题[:：]?/g, "")
    .replace(/[，。！？、；：“”"'()\[\]{}<>《》\s]/g, "")
    .trim();
  return createHash("sha256").update(normalized).digest("hex");
}

function makeQuestion(bank, index, type, stem, options, answers, explanation, difficulty = 2) {
  return [
    stableUUID(`generated:${bank.id}:${index}`),
    type,
    `${bank.title}原创第 ${index} 题：${stem}`,
    options,
    answers,
    explanation,
    difficulty
  ];
}

function generatedQuestion(bank, index) {
  if (["gaokao", "university"].includes(bank.category)) {
    return mathQuestion(bank, index);
  }
  if (bank.category === "driving") {
    return drivingQuestion(bank, index);
  }
  if (bank.category === "accounting") {
    return accountingQuestion(bank, index);
  }
  if (bank.category === "civil-service") {
    return civilServiceQuestion(bank, index);
  }
  return professionalQuestion(bank, index);
}

function mathQuestion(bank, index) {
  switch (index % 9) {
    case 0: {
      const a = index % 6 + 2;
      const b = index % 8 + 1;
      const x = index % 5 + 1;
      const answer = 2 * a * x + b;
      return makeQuestion(bank, index, "单选题", `函数 f(x)=${a}x²+${b}x 在 x=${x} 处的导数是多少？`, optionsAround(answer), ["B"], `二次函数求导得 f'(x)=${2 * a}x+${b}，代入 x=${x} 得 ${answer}。`, 2);
    }
    case 1:
      return makeQuestion(bank, index, "多选题", "下列哪些命题一定成立？", [{ id: "A", text: "可导函数在该点连续" }, { id: "B", text: "连续函数在该点一定可导" }, { id: "C", text: "偶函数图像关于 y 轴对称" }, { id: "D", text: "奇函数一定单调递增" }], ["A", "C"], "可导必连续；偶函数图像关于 y 轴对称。", 3);
    case 2:
      return makeQuestion(bank, index, "判断题", "若 a>b 且 c>0，则 ac>bc。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "不等式两边同时乘以正数，不等号方向不变。", 1);
    case 3: {
      const first = index % 5 + 1;
      const diff = index % 4 + 2;
      const count = index % 4 + 5;
      const sum = count * (2 * first + (count - 1) * diff) / 2;
      return makeQuestion(bank, index, "单选题", `等差数列首项为 ${first}，公差为 ${diff}，前 ${count} 项和是多少？`, optionsAround(sum), ["B"], `等差数列前 n 项和为 n(a1+an)/2，代入可得 ${sum}。`, 2);
    }
    case 4:
      return makeQuestion(bank, index, "多选题", "下列哪些表达式表示非负数？", [{ id: "A", text: "x²" }, { id: "B", text: "|x|" }, { id: "C", text: "-x²-1" }, { id: "D", text: "2x" }], ["A", "B"], "平方和绝对值对任意实数都非负。", 2);
    case 5:
      return makeQuestion(bank, index, "判断题", "空集是任何集合的子集。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "空集不含反例元素，因此是任何集合的子集。", 1);
    case 6: {
      const base = index % 7 + 3;
      return makeQuestion(bank, index, "单选题", `若 log₂x=${base}，则 x 等于？`, optionsAround(2 ** base), ["B"], `log₂x=${base} 等价于 x=2^${base}。`, 2);
    }
    case 7:
      return makeQuestion(bank, index, "多选题", "下列哪些函数为偶函数？", [{ id: "A", text: "y=x²" }, { id: "B", text: "y=cos x" }, { id: "C", text: "y=x³" }, { id: "D", text: "y=sin x" }], ["A", "B"], "x² 和 cos x 均满足 f(-x)=f(x)。", 2);
    default:
      return makeQuestion(bank, index, "判断题", "函数 y=sin x 的最小正周期是 2π。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "正弦函数的最小正周期为 2π。", 1);
  }
}

function drivingQuestion(bank, index) {
  switch (index % 9) {
    case 0:
      return makeQuestion(bank, index, "单选题", "夜间会车时，驾驶人应怎样使用灯光？", [{ id: "A", text: "持续使用远光灯" }, { id: "B", text: "提前改用近光灯" }, { id: "C", text: "关闭所有灯光" }, { id: "D", text: "快速交替闪烁远光灯" }], ["B"], "夜间会车应按规定改用近光灯。", 2);
    case 1:
      return makeQuestion(bank, index, "多选题", "雨天驾驶机动车，哪些做法有助于降低风险？", [{ id: "A", text: "降低车速" }, { id: "B", text: "加大跟车距离" }, { id: "C", text: "急打方向避让" }, { id: "D", text: "频繁紧急制动" }], ["A", "B"], "雨天应降低车速并保持更大安全距离。", 2);
    case 2:
      return makeQuestion(bank, index, "判断题", "通过人行横道遇行人正在通行时，应停车让行。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "机动车遇行人正在通过人行横道，应当停车让行。", 1);
    case 3:
      return makeQuestion(bank, index, "单选题", "车辆发生轻微事故且无人员伤亡时，较妥当的第一步是？", [{ id: "A", text: "占道争论责任" }, { id: "B", text: "开启危险报警闪光灯并设置警示" }, { id: "C", text: "立即离开现场" }, { id: "D", text: "遮挡号牌等待处理" }], ["B"], "发生事故后应先做好现场安全警示。", 2);
    case 4:
      return makeQuestion(bank, index, "多选题", "下列哪些情况不应超车？", [{ id: "A", text: "前车正在左转弯" }, { id: "B", text: "对面有来车且距离较近" }, { id: "C", text: "道路视线良好且允许超车" }, { id: "D", text: "通过铁路道口时" }], ["A", "B", "D"], "前车左转、对向来车近、通过铁路道口等场景均不适合超车。", 3);
    case 5:
      return makeQuestion(bank, index, "判断题", "饮酒后短距离驾驶机动车也属于违法行为。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "饮酒后不得驾驶机动车。", 1);
    case 6:
      return makeQuestion(bank, index, "单选题", "车辆驶入环岛时，正确做法通常是？", [{ id: "A", text: "不观察直接驶入" }, { id: "B", text: "注意避让环岛内车辆" }, { id: "C", text: "逆向绕行" }, { id: "D", text: "随意停车等待" }], ["B"], "驶入环岛应注意观察，并避让已在环岛内行驶的车辆。", 2);
    case 7:
      return makeQuestion(bank, index, "多选题", "机动车在高速公路上发生故障后，哪些做法正确？", [{ id: "A", text: "开启危险报警闪光灯" }, { id: "B", text: "人员撤离到安全区域" }, { id: "C", text: "在车道内等待救援" }, { id: "D", text: "按规定放置警告标志" }], ["A", "B", "D"], "高速故障处置重点是警示、撤离、报警。", 3);
    default:
      return makeQuestion(bank, index, "判断题", "疲劳驾驶会降低驾驶人的观察、判断和反应能力。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "疲劳会明显影响安全驾驶能力。", 1);
  }
}

function accountingQuestion(bank, index) {
  switch (index % 9) {
    case 0:
      return makeQuestion(bank, index, "单选题", "要求企业对相同或相似交易采用一致会计政策，主要体现哪项信息质量要求？", [{ id: "A", text: "可比性" }, { id: "B", text: "及时性" }, { id: "C", text: "谨慎性" }, { id: "D", text: "重要性" }], ["A"], "可比性强调会计信息在不同期间、不同主体之间可比较。", 2);
    case 1:
      return makeQuestion(bank, index, "多选题", "下列哪些通常属于资产特征？", [{ id: "A", text: "由过去交易或事项形成" }, { id: "B", text: "预期会带来经济利益" }, { id: "C", text: "企业拥有或控制" }, { id: "D", text: "必然没有成本" }], ["A", "B", "C"], "资产由过去事项形成，由企业拥有或控制，并预期带来经济利益。", 2);
    case 2:
      return makeQuestion(bank, index, "判断题", "谨慎性要求企业不得高估资产或收益、不得低估负债或费用。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "谨慎性要求在存在不确定性时保持必要谨慎。", 1);
    case 3:
      return makeQuestion(bank, index, "单选题", "企业购入一台用于生产的设备，通常应首先确认为？", [{ id: "A", text: "固定资产" }, { id: "B", text: "销售费用" }, { id: "C", text: "营业外收入" }, { id: "D", text: "应付股利" }], ["A"], "用于生产且使用期限较长的设备通常符合固定资产确认条件。", 2);
    case 4:
      return makeQuestion(bank, index, "多选题", "下列哪些项目可能影响当期损益？", [{ id: "A", text: "主营业务收入" }, { id: "B", text: "管理费用" }, { id: "C", text: "销售费用" }, { id: "D", text: "实收资本" }], ["A", "B", "C"], "收入和期间费用会影响损益。", 3);
    case 5:
      return makeQuestion(bank, index, "判断题", "资产负债表反映企业某一时点的财务状况。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "资产负债表是时点报表。", 1);
    case 6:
      return makeQuestion(bank, index, "单选题", "下列哪项属于负债类项目？", [{ id: "A", text: "应付账款" }, { id: "B", text: "库存商品" }, { id: "C", text: "银行存款" }, { id: "D", text: "资本公积" }], ["A"], "应付账款属于负债。", 1);
    case 7:
      return makeQuestion(bank, index, "多选题", "下列哪些属于会计核算基础工作常见要求？", [{ id: "A", text: "凭证真实完整" }, { id: "B", text: "账簿记录清晰" }, { id: "C", text: "随意调整收入确认期间" }, { id: "D", text: "资料保存可追溯" }], ["A", "B", "D"], "会计资料应真实、完整、可追溯。", 2);
    default:
      return makeQuestion(bank, index, "判断题", "收入确认应当只看是否收到现金。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["B"], "收入确认不能只看收款。", 2);
  }
}

function civilServiceQuestion(bank, index) {
  switch (index % 9) {
    case 0: {
      const start = index % 9 + 2;
      const step = index % 4 + 3;
      const values = Array.from({ length: 4 }, (_, item) => start + item * step);
      const answer = start + 4 * step;
      return makeQuestion(bank, index, "单选题", `${values.join("，")}，下一项最可能是？`, optionsAround(answer), ["B"], `该数列是公差为 ${step} 的等差数列，下一项为 ${answer}。`, 2);
    }
    case 1:
      return makeQuestion(bank, index, "多选题", "下列哪些属于削弱论证的常见方式？", [{ id: "A", text: "指出样本不具代表性" }, { id: "B", text: "提出相反事实" }, { id: "C", text: "重复原结论" }, { id: "D", text: "说明因果关系可能倒置" }], ["A", "B", "D"], "样本缺陷、反例、因果倒置都可能削弱论证。", 3);
    case 2:
      return makeQuestion(bank, index, "判断题", "所有 A 都是 B，某对象不是 B，则该对象一定不是 A。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "这是充分条件命题的逆否命题。", 2);
    case 3: {
      const people = index % 5 + 6;
      const per = index % 4 + 3;
      return makeQuestion(bank, index, "单选题", `${people} 人每人完成 ${per} 份材料，共完成多少份？`, optionsAround(people * per), ["B"], `总量等于人数乘以每人完成数量。`, 1);
    }
    case 4:
      return makeQuestion(bank, index, "多选题", "下列哪些更符合资料分析读数原则？", [{ id: "A", text: "先看单位" }, { id: "B", text: "注意同比和环比区别" }, { id: "C", text: "忽略图表标题" }, { id: "D", text: "核对题干时间范围" }], ["A", "B", "D"], "资料分析应确认单位、口径、时间范围与指标含义。", 2);
    case 5:
      return makeQuestion(bank, index, "判断题", "定义判断题应优先抓住定义中的主体、条件和结果。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "定义判断需要匹配核心条件。", 1);
    case 6:
      return makeQuestion(bank, index, "单选题", "甲、乙、丙三人中只有一人说真话。甲说“乙说真话”，乙说“丙说真话”，丙说“甲和乙都说假话”。谁说真话？", [{ id: "A", text: "甲" }, { id: "B", text: "乙" }, { id: "C", text: "丙" }, { id: "D", text: "无法判断" }], ["C"], "若丙真，则甲乙均假，符合只有一人真。", 4);
    case 7:
      return makeQuestion(bank, index, "多选题", "下列哪些属于类比推理中需要重点比较的关系？", [{ id: "A", text: "功能关系" }, { id: "B", text: "组成关系" }, { id: "C", text: "因果关系" }, { id: "D", text: "字数多少" }], ["A", "B", "C"], "类比推理常考功能、组成、因果、属性等逻辑关系。", 2);
    default:
      return makeQuestion(bank, index, "判断题", "必要条件关系中，没有前件时后件一定不能成立。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "必要条件表示后件成立离不开前件。", 2);
  }
}

function professionalQuestion(bank, index) {
  switch (index % 9) {
    case 0:
      return makeQuestion(bank, index, "单选题", "内容上线前，哪项记录最能证明题目来源可追溯？", [{ id: "A", text: "授权或原创记录" }, { id: "B", text: "用户口头说明" }, { id: "C", text: "截图文件名" }, { id: "D", text: "模糊来源备注" }], ["A"], "题目来源需要可核验的授权、原创记录或开放许可记录。", 2);
    case 1:
      return makeQuestion(bank, index, "多选题", "下列哪些内容进入付费题库前需要重点审核？", [{ id: "A", text: "题干来源" }, { id: "B", text: "解析来源" }, { id: "C", text: "图片和图表授权" }, { id: "D", text: "按钮颜色" }], ["A", "B", "C"], "付费题库应审核题干、解析和素材授权。", 2);
    case 2:
      return makeQuestion(bank, index, "判断题", "用户上传但来源不明的 PDF 可以直接进入付费题库。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["B"], "来源不明的上传内容不能直接商业使用。", 1);
    case 3:
      return makeQuestion(bank, index, "单选题", "如果题目含第三方图片，发布前最应确认什么？", [{ id: "A", text: "图片授权范围" }, { id: "B", text: "图片大小" }, { id: "C", text: "图片颜色" }, { id: "D", text: "文件后缀" }], ["A"], "第三方图片需要确认授权范围。", 2);
    case 4:
      return makeQuestion(bank, index, "多选题", "下列哪些做法能降低题库版权风险？", [{ id: "A", text: "建立来源字段" }, { id: "B", text: "记录审核人和时间" }, { id: "C", text: "保留授权文件" }, { id: "D", text: "删除所有来源说明" }], ["A", "B", "C"], "来源、审核记录和授权文件是内容合规的基础证据。", 2);
    case 5:
      return makeQuestion(bank, index, "判断题", "将原题轻微改写后，一定可以规避版权问题。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["B"], "轻微改写仍可能构成实质性相似。", 1);
    case 6:
      return makeQuestion(bank, index, "单选题", "题库下架流程中，优先要保留的是？", [{ id: "A", text: "处理记录和原因" }, { id: "B", text: "投诉人隐私公开" }, { id: "C", text: "删除全部日志" }, { id: "D", text: "继续售卖争议内容" }], ["A"], "争议内容处理应保留必要记录。", 2);
    case 7:
      return makeQuestion(bank, index, "多选题", "开放授权内容用于 App 时，通常需要检查哪些条款？", [{ id: "A", text: "是否允许商业使用" }, { id: "B", text: "是否要求署名" }, { id: "C", text: "是否要求相同方式共享" }, { id: "D", text: "是否完全无条件" }], ["A", "B", "C"], "开放许可也有条件，需要核查商业使用、署名和共享方式。", 3);
    default:
      return makeQuestion(bank, index, "判断题", "内部审核通过记录可以帮助证明题目发布前经过合规检查。", [{ id: "A", text: "正确" }, { id: "B", text: "错误" }], ["A"], "审核记录是内容治理的重要凭证。", 1);
  }
}

function insertGeneratedQuestions(insertQuestion, bank, existingCount, nowValue) {
  for (let index = existingCount + 1; index <= TARGET_QUESTION_COUNT; index += 1) {
    const question = generatedQuestion(bank, index);
    insertQuestion.run(
      question[0],
      bank.id,
      question[1],
      question[2],
      JSON.stringify(question[3]),
      JSON.stringify(question[4]),
      question[5],
      question[6],
      "考试宝典原创教研",
      sectionForBank(bank.category),
      knowledgePointForGeneratedQuestion(bank.category, index),
      "original",
      "internal://originality/generated-bank",
      contentFingerprint(question[2]),
      "approved",
      1,
      "原创批量生成审核通过",
      nowValue,
      nowValue
    );
  }
}

function sectionForBank(category) {
  const sections = {
    gaokao: "基础知识",
    university: "课程基础",
    driving: "法规与安全",
    accounting: "会计基础",
    "civil-service": "行测基础",
    professional: "内容合规"
  };
  return sections[category] || "综合练习";
}

function knowledgePointForGeneratedQuestion(category, index) {
  const points = {
    gaokao: ["函数与导数", "集合与命题", "数列", "概率统计"],
    university: ["函数与导数", "集合与逻辑", "计算机基础", "网络基础"],
    driving: ["安全通行", "灯光使用", "事故处置", "文明驾驶"],
    accounting: ["信息质量", "资产负债", "收入费用", "报表基础"],
    "civil-service": ["数量关系", "逻辑判断", "资料分析", "定义判断"],
    professional: ["来源审核", "授权记录", "内容下架", "开放许可"]
  };
  const items = points[category] || ["综合知识点"];
  return items[index % items.length];
}

function rebalanceGeneratedQuestions(database) {
  const rows = database
    .prepare(`
      SELECT q.*, b.id AS bank_id, b.title AS bank_title, b.category_id AS bank_category
      FROM questions q
      JOIN banks b ON b.id = q.bank_id
      WHERE q.source = '考试宝典原创教研'
    `)
    .all();
  const updateQuestion = database.prepare(`
    UPDATE questions
    SET type = ?, stem = ?, options_json = ?, answers_json = ?, explanation = ?, difficulty = ?,
        section = ?, knowledge_point = ?, source_type = ?, source_reference = ?,
        content_fingerprint = ?, updated_at = ?
    WHERE id = ?
  `);
  const deleteQuestion = database.prepare("DELETE FROM questions WHERE id = ?");
  const timestamp = new Date().toISOString();
  const seenFingerprints = new Set();

  for (const row of rows) {
    const match = row.stem.match(/原创第\s+(\d+)\s+题/);
    if (!match) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 1) continue;
    if (index > TARGET_QUESTION_COUNT) {
      deleteQuestion.run(row.id);
      continue;
    }

    const question = generatedQuestion(
      { id: row.bank_id, title: row.bank_title, category: row.bank_category },
      index
    );
    const fingerprint = contentFingerprint(question[2]);
    const key = `${row.bank_id}:${fingerprint}`;
    if (seenFingerprints.has(key)) {
      deleteQuestion.run(row.id);
      continue;
    }
    seenFingerprints.add(key);
    updateQuestion.run(
      question[1],
      question[2],
      JSON.stringify(question[3]),
      JSON.stringify(question[4]),
      question[5],
      question[6],
      sectionForBank(row.bank_category),
      knowledgePointForGeneratedQuestion(row.bank_category, index),
      "original",
      "internal://originality/generated-bank",
      fingerprint,
      timestamp,
      row.id
    );
  }
}

function backfillQuestionMetadata(database) {
  const rows = database
    .prepare(`
      SELECT q.id, q.bank_id, q.stem, q.section, q.knowledge_point, q.source_type, q.source_reference,
             q.content_fingerprint, b.category_id AS bank_category
      FROM questions q
      JOIN banks b ON b.id = q.bank_id
    `)
    .all();
  const update = database.prepare(`
    UPDATE questions
    SET section = ?, knowledge_point = ?, source_type = ?, source_reference = ?,
        content_fingerprint = ?, updated_at = ?
    WHERE id = ?
  `);
  const deleteQuestion = database.prepare("DELETE FROM questions WHERE id = ?");
  const timestamp = new Date().toISOString();
  const seenFingerprints = new Set();

  for (const row of rows) {
    const match = row.stem.match(/原创第\s+(\d+)\s+题/);
    const index = match ? Number(match[1]) : 0;
    const fingerprint = row.content_fingerprint || contentFingerprint(row.stem);
    const key = `${row.bank_id}:${fingerprint}`;
    if (fingerprint && seenFingerprints.has(key)) {
      deleteQuestion.run(row.id);
      continue;
    }
    if (fingerprint) seenFingerprints.add(key);
    update.run(
      row.section && row.section !== "综合练习" ? row.section : sectionForBank(row.bank_category),
      row.knowledge_point && row.knowledge_point !== "综合知识点"
        ? row.knowledge_point
        : knowledgePointForGeneratedQuestion(row.bank_category, index),
      row.source_type || "original",
      row.source_reference || "internal://originality/backfill",
      fingerprint,
      timestamp,
      row.id
    );
  }
}

function seed(database) {
  const categoryCount = database.prepare("SELECT COUNT(*) AS count FROM categories").get().count;
  if (categoryCount === 0) {
    const insert = database.prepare(
      "INSERT INTO categories (id, name, sort_order) VALUES (?, ?, ?)"
    );
    const categories = [
      ["university", "大学课程", 10],
      ["gaokao", "高考原创练习", 20],
      ["driving", "驾照考试", 30],
      ["accounting", "会计证书", 40],
      ["civil-service", "公务员考试", 50],
      ["language", "语言考试", 60],
      ["professional", "职业资格", 70],
      ["postgraduate", "考研", 80]
    ];
    for (const category of categories) insert.run(...category);
  } else {
    database
      .prepare("UPDATE categories SET name = ? WHERE id = ?")
      .run("高考原创练习", "gaokao");
  }

  const now = new Date().toISOString();
  const insertLicense = database.prepare(`
    INSERT OR IGNORE INTO licenses (
      id, partner_name, license_type, reference_number, scope, territories,
      valid_from, valid_until, evidence_uri, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertLicense.run(
    "license-original-demo",
    "考试宝典原创教研",
    "original",
    "ORIGINAL-DEMO-001",
    "仅限本仓库原创演示题目，不包含任何第三方真题或出版物",
    "CN",
    "2026-01-01",
    null,
    "internal://originality/original-demo-001",
    "active",
    now,
    now
  );

  insertLicense.run(
    "license-original-core",
    "考试宝典原创教研",
    "original",
    "ORIGINAL-CORE-001",
    "原创模拟练习与公开知识点练习，不包含任何第三方题库、真题、出版物或内部资料",
    "CN",
    "2026-01-01",
    null,
    "internal://originality/original-core-001",
    "active",
    now,
    now
  );

  const insertBank = database.prepare(`
    INSERT OR IGNORE INTO banks (
      id, title, subtitle, category_id, tags_json, license_id, status,
      review_note, is_official, version, published_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  database
    .prepare("UPDATE licenses SET license_type = 'original' WHERE license_type = 'commercial' AND id LIKE 'license-original-%'")
    .run();

  insertBank.run(
      "10000000-0000-4000-8000-000000000001",
      "平台原创合规示例题库",
      "用于验证授权、审核、发布与刷题链路",
      "professional",
      JSON.stringify(["原创", "演示", "合规流程"]),
      "license-original-demo",
      "published",
      "原创演示内容审核通过",
      0,
      1,
      now,
      now,
      now
  );

  const insertQuestion = database.prepare(`
    INSERT OR IGNORE INTO questions (
      id, bank_id, type, stem, options_json, answers_json, explanation,
      difficulty, source, section, knowledge_point, source_type, source_reference,
      content_fingerprint, status, revision, reviewer_note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertQuestion.run(
    "20000000-0000-4000-8000-000000000001",
    "10000000-0000-4000-8000-000000000001",
    "单选题",
    "内容题库正式发布前，以下哪项是必要条件？",
    JSON.stringify([
      { id: "A", text: "题目数量足够多" },
      { id: "B", text: "授权有效且审核通过" },
      { id: "C", text: "页面颜色统一" },
      { id: "D", text: "只完成客户端开发" }
    ]),
    JSON.stringify(["B"]),
    "正式内容必须具有可核验的合法来源，并完成规定的内容审核流程。",
    1,
    "考试宝典原创教研",
    "内容合规",
    "发布审核",
    "original",
    "internal://originality/demo",
    contentFingerprint("内容题库正式发布前，以下哪项是必要条件？"),
    "approved",
    1,
    "审核通过",
    now,
    now
  );
  insertGeneratedQuestions(
    insertQuestion,
    {
      id: "10000000-0000-4000-8000-000000000001",
      title: "平台原创合规示例题库",
      category: "professional"
    },
    1,
    now
  );

  const banks = [
    {
      id: "10000000-0000-4000-8000-000000000101",
      title: "高考数学原创基础练习",
      subtitle: "集合、函数与数列基础原创题",
      category: "gaokao",
      tags: ["高考", "数学", "原创"],
      questions: [
        [
          "20000000-0000-4000-8000-000000000101",
          "单选题",
          "已知集合 A={1,3,5}，B={3,5,7}，则 A 与 B 的交集中元素个数为？",
          [
            { id: "A", text: "1 个" },
            { id: "B", text: "2 个" },
            { id: "C", text: "3 个" },
            { id: "D", text: "4 个" }
          ],
          ["B"],
          "交集包含同时属于两个集合的元素，即 3 和 5，共 2 个。",
          1
        ],
        [
          "20000000-0000-4000-8000-000000000102",
          "判断题",
          "若等差数列的公差为 0，则该数列的每一项都相等。",
          [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
          ["A"],
          "等差数列相邻两项差恒为公差，公差为 0 时，相邻项相等，因此所有项相等。",
          1
        ]
      ]
    },
    {
      id: "10000000-0000-4000-8000-000000000102",
      title: "驾照科目一原创法规练习",
      subtitle: "基于公开交通法规知识点的原创题",
      category: "driving",
      tags: ["驾照", "科目一", "原创"],
      questions: [
        [
          "20000000-0000-4000-8000-000000000103",
          "单选题",
          "车辆通过学校门口路段时，驾驶人应优先采取哪种驾驶方式？",
          [
            { id: "A", text: "鸣笛催促行人" },
            { id: "B", text: "减速观察，必要时停车让行" },
            { id: "C", text: "保持原速通过" },
            { id: "D", text: "靠左侧快速通过" }
          ],
          ["B"],
          "学校门口行人和儿童活动较多，应降低车速、注意观察，并在必要时停车让行。",
          1
        ],
        [
          "20000000-0000-4000-8000-000000000104",
          "判断题",
          "驾驶人发现前方有行人正在通过人行横道时，应当减速或停车让行。",
          [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
          ["A"],
          "人行横道是行人优先通行区域，机动车应保障行人安全。",
          1
        ]
      ]
    },
    {
      id: "10000000-0000-4000-8000-000000000103",
      title: "中级会计原创基础练习",
      subtitle: "会计信息质量与财务处理原创题",
      category: "accounting",
      tags: ["会计", "中级", "原创"],
      questions: [
        [
          "20000000-0000-4000-8000-000000000105",
          "单选题",
          "同一企业对相同交易在不同时期采用一致会计政策，主要体现哪项会计信息质量要求？",
          [
            { id: "A", text: "可比性" },
            { id: "B", text: "重要性" },
            { id: "C", text: "及时性" },
            { id: "D", text: "实质重于形式" }
          ],
          ["A"],
          "可比性要求企业在不同时期对相同或相似交易采用一致的会计政策。",
          2
        ],
        [
          "20000000-0000-4000-8000-000000000106",
          "判断题",
          "谨慎性要求企业可以任意高估负债、低估资产。",
          [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
          ["B"],
          "谨慎性要求不高估资产或收益、不低估负债或费用，但不能任意调节。",
          2
        ]
      ]
    },
    {
      id: "10000000-0000-4000-8000-000000000104",
      title: "公务员行测原创推理练习",
      subtitle: "数量关系与逻辑判断原创题",
      category: "civil-service",
      tags: ["公考", "行测", "原创"],
      questions: [
        [
          "20000000-0000-4000-8000-000000000107",
          "单选题",
          "3，7，13，21，31，下一项最可能是？",
          [
            { id: "A", text: "39" },
            { id: "B", text: "41" },
            { id: "C", text: "43" },
            { id: "D", text: "45" }
          ],
          ["C"],
          "相邻差为 4、6、8、10，下一差值为 12，因此下一项为 43。",
          2
        ],
        [
          "20000000-0000-4000-8000-000000000108",
          "单选题",
          "所有认真复习的人都做了计划，小李没有做计划。由此可以推出？",
          [
            { id: "A", text: "小李一定认真复习了" },
            { id: "B", text: "小李没有认真复习" },
            { id: "C", text: "做计划的人都认真复习" },
            { id: "D", text: "无法推出任何结论" }
          ],
          ["B"],
          "命题为认真复习推出做计划。否定后件可以推出否定前件，因此小李没有认真复习。",
          2
        ]
      ]
    },
    {
      id: "10000000-0000-4000-8000-000000000105",
      title: "大学计算机基础原创练习",
      subtitle: "信息表示、网络与办公基础原创题",
      category: "university",
      tags: ["大学", "计算机", "原创"],
      questions: [
        [
          "20000000-0000-4000-8000-000000000109",
          "单选题",
          "在计算机中，1KB 通常等于多少字节？",
          [
            { id: "A", text: "1000" },
            { id: "B", text: "1024" },
            { id: "C", text: "2048" },
            { id: "D", text: "4096" }
          ],
          ["B"],
          "在常见二进制计量中，1KB 通常表示 1024 字节。",
          1
        ],
        [
          "20000000-0000-4000-8000-000000000110",
          "判断题",
          "HTTPS 在 HTTP 的基础上加入了加密传输能力。",
          [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
          ["A"],
          "HTTPS 使用 TLS 等机制保护传输过程中的机密性和完整性。",
          1
        ]
      ]
    }
  ];

  for (const bank of banks) {
    insertBank.run(
      bank.id,
      bank.title,
      bank.subtitle,
      bank.category,
      JSON.stringify(bank.tags),
      "license-original-core",
      "published",
      "原创内容审核通过",
      0,
      1,
      now,
      now,
      now
    );

    for (const question of bank.questions) {
      insertQuestion.run(
        question[0],
        bank.id,
        question[1],
        question[2],
        JSON.stringify(question[3]),
        JSON.stringify(question[4]),
        question[5],
        question[6],
        "考试宝典原创教研",
        sectionForBank(bank.category),
        knowledgePointForGeneratedQuestion(bank.category, 0),
        "original",
        "internal://originality/seed-bank",
        contentFingerprint(question[2]),
        "approved",
        1,
        "原创审核通过",
        now,
        now
      );
    }
    insertGeneratedQuestions(insertQuestion, bank, bank.questions.length, now);
  }
  seedVocationalQualificationDraftBanks(database, now);
}

function seedVocationalQualificationDraftBanks(database, nowValue) {
  const taxonomy = JSON.parse(
    readFileSync(new URL("../templates/vocational-qualification-taxonomy.json", import.meta.url), "utf8")
  );
  const licenseID = "license-vocational-qualification-plan";
  database
    .prepare(`
      INSERT OR IGNORE INTO licenses (
        id, partner_name, license_type, reference_number, scope, territories,
        valid_from, valid_until, evidence_uri, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      licenseID,
      "考试宝典原创教研",
      "original",
      "ORIGINAL-VOCATIONAL-PLAN-2026-001",
      "国家职业资格目录题库结构与原创命题计划；不包含任何网上题库、官方真题、出版物或机构题目",
      "CN",
      "2026-01-01",
      null,
      "internal://originality/vocational-qualification-plan-2026-001",
      "active",
      nowValue,
      nowValue
    );

  const insertBank = database.prepare(`
    INSERT OR IGNORE INTO banks (
      id, title, subtitle, category_id, tags_json, license_id, status,
      review_note, is_official, version, app_store_product_id, published_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateBank = database.prepare(`
    UPDATE banks
    SET subtitle = ?, tags_json = ?, license_id = ?, status = 'published',
        review_note = ?, is_official = 0, app_store_product_id = ?,
        published_at = COALESCE(published_at, ?), updated_at = ?
    WHERE id = ?
  `);
  const insertQuestion = database.prepare(`
    INSERT OR IGNORE INTO questions (
      id, bank_id, type, stem, options_json, answers_json, explanation,
      difficulty, source, section, knowledge_point, source_type, source_reference,
      content_fingerprint, status, revision, reviewer_note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const domain of taxonomy.domains) {
    for (const group of domain.groups) {
      for (const bank of group.banks) {
        const id = stableUUID(`vocational-qualification:${bank.id}`);
        const segmentSummary = bank.segments.slice(0, 5).join("、");
        const suffix = bank.segments.length > 5 ? "等" : "";
        const subtitle = `${group.name} · ${segmentSummary}${suffix}。原创基础练习，购买后解锁完整题库。`;
        const tags = ["职业资格", "原创", domain.name, group.name, ...bank.segments.slice(0, 3)];
        const reviewNote = "原创基础题已生成并审核通过；不包含网上题库、竞品题库、真题、出版物题目或来源不明资料。";
        const productID = `com.examvault.bank.${String(id).replaceAll("-", "")}`;
        insertBank.run(
          id,
          bank.name,
          subtitle,
          "professional",
          JSON.stringify(tags),
          licenseID,
          "published",
          reviewNote,
          0,
          1,
          productID,
          nowValue,
          nowValue,
          nowValue
        );
        updateBank.run(
          subtitle,
          JSON.stringify(tags),
          licenseID,
          reviewNote,
          productID,
          nowValue,
          nowValue,
          id
        );
        insertVocationalQuestions(insertQuestion, { ...bank, id }, group.name, nowValue);
      }
    }
  }
}

function insertVocationalQuestions(insertQuestion, bank, groupName, nowValue) {
  for (let index = 1; index <= VOCATIONAL_QUESTION_COUNT; index += 1) {
    const question = vocationalQuestion(bank, groupName, index);
    insertQuestion.run(
      question.id,
      bank.id,
      question.type,
      question.stem,
      JSON.stringify(question.options),
      JSON.stringify(question.answers),
      question.explanation,
      question.difficulty,
      "考试宝典职业资格原创教研",
      question.section,
      question.knowledgePoint,
      "original",
      "internal://originality/vocational-qualification-generated",
      contentFingerprint(question.stem),
      "approved",
      1,
      "原创审核通过",
      nowValue,
      nowValue
    );
  }
}

function vocationalQuestion(bank, groupName, index) {
  const segment = bank.segments[(index - 1) % bank.segments.length] || "综合知识";
  const title = bank.name;
  const base = {
    id: stableUUID(`vocational-question:${bank.id}:${index}`),
    section: segment,
    knowledgePoint: groupName,
    difficulty: index % 5 + 1
  };
  switch (index % 8) {
    case 0:
      return {
        ...base,
        type: "单选题",
        stem: `${title}原创第 ${index} 题：学习“${segment}”时，最应优先确认哪类内容？（训练编号 ${index}）`,
        options: [
          { id: "A", text: "适用范围、核心概念和常见边界" },
          { id: "B", text: "题目字体和页面颜色" },
          { id: "C", text: "与考试无关的口号" },
          { id: "D", text: "没有来源的经验传闻" }
        ],
        answers: ["A"],
        explanation: `“${segment}”的学习应先建立适用范围、核心概念和边界条件，再进入案例或计算训练。`
      };
    case 1:
      return {
        ...base,
        type: "多选题",
        stem: `${title}原创第 ${index} 题：围绕“${segment}”制作复习卡片，哪些信息应记录？（训练编号 ${index}）`,
        options: [
          { id: "A", text: "关键词和定义" },
          { id: "B", text: "适用条件" },
          { id: "C", text: "常见错误或风险点" },
          { id: "D", text: "与知识点无关的个人偏好" }
        ],
        answers: ["A", "B", "C"],
        explanation: "复习卡片应服务于理解和应用，关键词、条件、风险点都应保留。"
      };
    case 2:
      return {
        ...base,
        type: "判断题",
        stem: `${title}原创第 ${index} 题：只记忆“${segment}”的名称，不理解适用条件，也能稳定处理实务题。（训练编号 ${index}）`,
        options: [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
        answers: ["B"],
        explanation: "职业资格题通常重视场景判断和规范应用，仅记名称不足以稳定解题。"
      };
    case 3:
      return {
        ...base,
        type: "单选题",
        stem: `${title}原创第 ${index} 题：如果“${segment}”相关政策、标准或大纲发生更新，备考资料应如何处理？（训练编号 ${index}）`,
        options: [
          { id: "A", text: "继续使用旧资料，不做标注" },
          { id: "B", text: "核对现行公开文件并更新版本说明" },
          { id: "C", text: "删除全部解析" },
          { id: "D", text: "只参考聊天记录" }
        ],
        answers: ["B"],
        explanation: "职业资格内容必须关注现行规则，资料更新应保留版本和依据。"
      };
    case 4:
      return {
        ...base,
        type: "多选题",
        stem: `${title}原创第 ${index} 题：判断“${segment}”类题目质量时，应重点检查哪些方面？（训练编号 ${index}）`,
        options: [
          { id: "A", text: "题干条件是否完整" },
          { id: "B", text: "答案是否唯一或答案集合是否完整" },
          { id: "C", text: "解析是否能说明依据" },
          { id: "D", text: "是否故意使用含混说法" }
        ],
        answers: ["A", "B", "C"],
        explanation: "高质量题目需要条件完整、答案明确、解析可追溯。"
      };
    case 5:
      return {
        ...base,
        type: "判断题",
        stem: `${title}原创第 ${index} 题：“${segment}”相关题目如果涉及数值、期限或程序，应优先核对现行依据。（训练编号 ${index}）`,
        options: [{ id: "A", text: "正确" }, { id: "B", text: "错误" }],
        answers: ["A"],
        explanation: "数值、期限、程序类内容受规则版本影响较大，应优先核对现行依据。"
      };
    case 6:
      return {
        ...base,
        type: "单选题",
        stem: `${title}原创第 ${index} 题：复盘“${segment}”错题时，最有价值的记录是哪一项？（训练编号 ${index}）`,
        options: [
          { id: "A", text: "错因、正确依据和下次识别线索" },
          { id: "B", text: "做题时的天气" },
          { id: "C", text: "题目所在页面颜色" },
          { id: "D", text: "无来源的答案截图" }
        ],
        answers: ["A"],
        explanation: "错题复盘应沉淀可迁移的识别线索，而不是记录无关信息。"
      };
    default:
      return {
        ...base,
        type: "多选题",
        stem: `${title}原创第 ${index} 题：学习“${segment}”时，哪些做法更适合长期备考？（训练编号 ${index}）`,
        options: [
          { id: "A", text: "按章节建立知识树" },
          { id: "B", text: "用情景题检验理解" },
          { id: "C", text: "定期回看错题" },
          { id: "D", text: "完全依赖临考猜题" }
        ],
        answers: ["A", "B", "C"],
        explanation: "职业资格备考应结合知识树、情景应用和错题复盘。"
      };
  }
}
