const state = {
  token: localStorage.getItem("exam-vault-admin-token") || "",
  categories: [],
  licenses: [],
  banks: []
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const escapeHTML = (value = "") =>
  String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  })[character]);

$("#token").value = state.token;

$$(".tabs button").forEach((button) => {
  button.addEventListener("click", () => {
    $$(".tabs button").forEach((item) => item.classList.toggle("active", item === button));
    $$(".view").forEach((view) => view.classList.toggle("active", view.id === button.dataset.view));
  });
});

$$("[data-dialog]").forEach((button) => {
  button.addEventListener("click", () => $(`#${button.dataset.dialog}`).showModal());
});
$$("[data-close]").forEach((button) => {
  button.addEventListener("click", () => button.closest("dialog").close());
});

$("#connect").addEventListener("click", async () => {
  state.token = $("#token").value.trim();
  localStorage.setItem("exam-vault-admin-token", state.token);
  await refresh();
});
$("#refresh").addEventListener("click", refresh);

$("#license-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget));
  if (!values.validUntil) delete values.validUntil;
  await api("/admin-api/licenses", { method: "POST", body: values });
  event.currentTarget.reset();
  $("#license-dialog").close();
  toast("来源证明已创建");
  await refresh();
});

$("#bank-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget));
  values.tags = values.tags.split(",").map((tag) => tag.trim()).filter(Boolean);
  await api("/admin-api/banks", { method: "POST", body: values });
  event.currentTarget.reset();
  $("#bank-dialog").close();
  toast("题库草稿已创建");
  await refresh();
});

$("#load-example").addEventListener("click", () => {
  $("#import-json").value = JSON.stringify([
    {
      "type": "单选题",
      "stem": "这里填写原创或开放许可题干",
      "options": [
        { "id": "A", "text": "选项 A" },
        { "id": "B", "text": "选项 B" }
      ],
      "correctAnswers": ["A"],
      "explanation": "这里填写经教研审核的答案解析。",
      "difficulty": 1,
      "source": "原创教研记录编号",
      "section": "第一章 基础知识",
      "knowledgePoint": "核心概念",
      "sourceType": "original",
      "sourceReference": "internal://originality/batch-001"
    }
  ], null, 2);
});

$("#import-submit").addEventListener("click", async () => {
  const bankID = $("#import-bank").value;
  if (!bankID) return toast("请先创建题库");
  let questions;
  try {
    questions = JSON.parse($("#import-json").value);
  } catch {
    return toast("JSON 格式错误");
  }
  await api(`/admin-api/banks/${bankID}/questions-import`, {
    method: "POST",
    body: { questions }
  });
  toast(`已导入 ${questions.length} 道题`);
  await refresh();
});

document.addEventListener("click", async (event) => {
  const action = event.target.closest("[data-action]");
  if (!action) return;
  const { action: command, id } = action.dataset;
  try {
    if (command === "submit") await api(`/admin-api/banks/${id}/submit`, { method: "POST" });
    if (command === "approve-bank") {
      await api(`/admin-api/banks/${id}/approve`, { method: "POST", body: { note: "后台审核通过" } });
    }
    if (command === "publish") await api(`/admin-api/banks/${id}/publish`, { method: "POST" });
    if (command === "withdraw") {
      await api(`/admin-api/banks/${id}/withdraw`, { method: "POST", body: { note: "后台主动下架" } });
    }
    if (command === "approve-question") {
      await api(`/admin-api/questions/${id}/review`, {
        method: "POST", body: { approved: true, note: "教研复审通过" }
      });
    }
    if (command === "reject-question") {
      await api(`/admin-api/questions/${id}/review`, {
        method: "POST", body: { approved: false, note: "需要修订" }
      });
    }
    toast("操作完成");
    await refresh();
  } catch (error) {
    toast(error.message);
  }
});

async function refresh() {
  try {
    const [dashboard, categories, licenses, banks] = await Promise.all([
      api("/admin-api/dashboard"),
      fetch("/v1/categories").then(checkResponse),
      api("/admin-api/licenses"),
      api("/admin-api/banks")
    ]);
    state.categories = categories.items;
    state.licenses = licenses.items;
    state.banks = banks.items;
    renderMetrics(dashboard);
    renderLicenses();
    renderBanks();
    renderSelects();
    toast("数据已刷新");
  } catch (error) {
    toast(error.message);
  }
}

function renderMetrics(data) {
  const items = [
    ["全部题库", data.banks],
    ["已发布题库", data.publishedBanks],
    ["待审核题库", data.reviewBanks],
    ["全部题目", data.questions],
    ["待审核题目", data.reviewQuestions],
    ["有效来源证明", data.activeLicenses],
    ["待处理纠错", data.openReports]
  ];
  $("#metrics").innerHTML = items
    .map(([label, value]) => `<div class="metric"><span>${label}</span><strong>${value}</strong></div>`)
    .join("");
}

function renderLicenses() {
  $("#license-rows").innerHTML = state.licenses.map((license) => `
    <tr>
      <td>${escapeHTML(license.partner_name)}</td>
      <td>${escapeHTML(license.license_type)}</td>
      <td>${escapeHTML(license.reference_number)}</td>
      <td>${escapeHTML(license.valid_from)} 至 ${escapeHTML(license.valid_until || "长期")}</td>
      <td><span class="status ${license.status}">${escapeHTML(license.status)}</span></td>
      <td>${escapeHTML(license.scope)}</td>
    </tr>
  `).join("");
}

async function renderBanks() {
  const fullBanks = await Promise.all(state.banks.map((bank) => api(`/admin-api/banks/${bank.id}`)));
  $("#bank-list").innerHTML = fullBanks.map((bank) => `
    <article class="bank">
      <div class="bank-header">
        <div>
          <h3>${escapeHTML(bank.title)}</h3>
          <p>${escapeHTML(bank.subtitle)}</p>
          <div class="bank-meta">
            ${escapeHTML(bank.category)} · ${escapeHTML(bank.licensePartner)} ·
            ${bank.approvedQuestionCount}/${bank.questionCount} 题已审核 ·
            IAP：${escapeHTML(bank.appStoreProductID)} ·
            <span class="status ${bank.status}">${escapeHTML(bank.status)}</span>
          </div>
        </div>
        <div class="actions">
          ${bank.status === "draft" ? `<button data-action="submit" data-id="${bank.id}">送审</button>` : ""}
          ${bank.status === "in_review" ? `<button data-action="approve-bank" data-id="${bank.id}">通过题库</button>` : ""}
          ${bank.status === "approved" ? `<button class="primary" data-action="publish" data-id="${bank.id}">发布</button>` : ""}
          ${bank.status === "published" ? `<button class="danger" data-action="withdraw" data-id="${bank.id}">下架</button>` : ""}
        </div>
      </div>
      <div class="question-list">
        ${bank.questions.length ? bank.questions.map((question) => `
          <div class="question">
            <div>
              <p>${escapeHTML(question.stem)}</p>
              <div class="bank-meta">${escapeHTML(question.type)} · ${escapeHTML(question.source)} ·
                ${escapeHTML(question.section)} · ${escapeHTML(question.knowledgePoint)} ·
                ${escapeHTML(question.sourceType)} ·
                <span class="status ${question.status}">${escapeHTML(question.status)}</span>
              </div>
            </div>
            <div class="actions">
              ${question.status === "in_review" || question.status === "rejected" ? `
                <button data-action="approve-question" data-id="${question.id}">通过</button>
                <button class="danger" data-action="reject-question" data-id="${question.id}">退回</button>
              ` : ""}
            </div>
          </div>
        `).join("") : `<p class="bank-meta">尚未导入题目</p>`}
      </div>
    </article>
  `).join("");
}

function renderSelects() {
  $("#bank-category").innerHTML = state.categories
    .map((category) => `<option value="${category.id}">${escapeHTML(category.name)}</option>`)
    .join("");
  $("#bank-license").innerHTML = state.licenses
    .filter((license) => license.status === "active" && ["original", "open"].includes(license.license_type))
    .map((license) => `<option value="${license.id}">${escapeHTML(license.partner_name)} · ${escapeHTML(license.reference_number)}</option>`)
    .join("");
  $("#import-bank").innerHTML = state.banks
    .filter((bank) => bank.status === "draft")
    .map((bank) => `<option value="${bank.id}">${escapeHTML(bank.title)}</option>`)
    .join("");
}

async function api(path, options = {}) {
  const headers = {
    "Authorization": `Bearer ${state.token}`,
    "X-Admin-User": "cms-admin",
    ...(options.body ? { "Content-Type": "application/json" } : {})
  };
  return fetch(path, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  }).then(checkResponse);
}

async function checkResponse(response) {
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `请求失败：${response.status}`);
  return payload;
}

let toastTimer;
function toast(message) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove("show"), 2400);
}

if (state.token) refresh();
