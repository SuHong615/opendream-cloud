// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
const $ = (id) => document.getElementById(id);

const TABS = [
  { key: "tasks", label: "任务", path: "/api/v1/tasks" },
  { key: "approvals", label: "审批", path: "/api/v1/approvals" },
  { key: "notifications", label: "通知", path: "/api/v1/notifications" },
];

let paired = false;
let localUrl = null;
let activeTab = "tasks";

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

function iso(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN");
}

function setBadge(text, ok = false) {
  const badge = $("conn-badge");
  badge.textContent = text;
  badge.classList.toggle("ok", ok);
  badge.classList.toggle("revoked", text === "设备已断开");
}

function showWorkbench() {
  $("setup-card").hidden = true;
  $("revoked-card").hidden = true;
  $("tabs").hidden = false;
  for (const tab of TABS) $(`panel-${tab.key}`).hidden = false;
}

function showSetup() {
  $("setup-card").hidden = false;
  $("revoked-card").hidden = true;
  $("tabs").hidden = true;
  for (const tab of TABS) $(`panel-${tab.key}`).hidden = true;
}

function showRevoked() {
  $("setup-card").hidden = true;
  $("revoked-card").hidden = false;
  $("tabs").hidden = true;
  for (const tab of TABS) $(`panel-${tab.key}`).hidden = true;
}

function setTabState(key, state, message = "") {
  $(`${key}-loading`).hidden = state !== "loading";
  $(`${key}-empty`).hidden = state !== "empty";
  $(`${key}-error`).hidden = state !== "error";
  if (state === "error") $(`${key}-error`).textContent = message;
}

function renderTasks(items) {
  if (!items.length) return "";
  return items
    .map((item) => {
      const state = item.state || "—";
      return `<li class="item">
        <div class="item-main"><span class="pill">${esc(state)}</span><strong>${esc(item.id)}</strong></div>
        <div class="item-sub">创建 ${iso(item.created_at)} · 更新 ${iso(item.updated_at)}</div>
      </li>`;
    })
    .join("");
}

function renderApprovals(items) {
  if (!items.length) return "";
  return items
    .map((item) => {
      const endpoint = item.action_endpoint ? `<code>${esc(item.action_endpoint)}</code>` : "决定接口尚未开放";
      return `<li class="item">
        <div class="item-main"><span class="pill readonly">${esc(item.source)}</span><strong>${esc(item.title)}</strong></div>
        <div class="item-sub">申请 ${iso(item.created_at)} · ${endpoint}</div>
      </li>`;
    })
    .join("");
}

function renderNotifications(items) {
  if (!items.length) return "";
  return items
    .map((item) => {
      const read = item.read_at ? "已读" : "未读";
      return `<li class="item">
        <div class="item-main"><span class="pill">${esc(item.kind)}</span><strong>${esc(item.title)}</strong><span class="muted">${read}</span></div>
        <div class="item-sub">${esc(item.body)} · ${iso(item.created_at)}</div>
      </li>`;
    })
    .join("");
}

async function loadTab(key) {
  const tab = TABS.find((item) => item.key === key);
  setTabState(key, "loading");
  const result = await window.opendream.readWorkbench({ path: tab.path });
  if (result.code === "device_revoked") {
    setBadge("设备已断开");
    showRevoked();
    return;
  }
  if (!result.ok) {
    setTabState(key, "error", result.message || "加载失败");
    return;
  }
  const items = result.data?.items ?? [];
  if (!items.length) {
    setTabState(key, "empty");
    return;
  }
  setTabState(key, "done");
  const renderer = { tasks: renderTasks, approvals: renderApprovals, notifications: renderNotifications }[key];
  $(`${key}-list`).innerHTML = renderer(items);
}

async function refreshActive() {
  if (!paired) return;
  setBadge("已连接", true);
  await loadTab(activeTab);
}

async function init() {
  const config = await window.opendream.config();
  if (config.apiUrl) $("api-url").value = config.apiUrl;
  if (config.consoleUrl) {
    const link = $("console-link");
    link.href = config.consoleUrl;
  }
  if (config.paired) {
    paired = true;
    setBadge("已连接", true);
    showWorkbench();
    await loadTab(activeTab);
  } else {
    showSetup();
  }
}

for (const button of document.querySelectorAll(".tab")) {
  button.addEventListener("click", () => {
    activeTab = button.dataset.tab;
    for (const other of document.querySelectorAll(".tab")) other.classList.toggle("active", other === button);
    for (const tab of TABS) $(`panel-${tab.key}`).hidden = tab.key !== activeTab;
    void refreshActive();
  });
}

$("pair").addEventListener("click", async () => {
  const apiUrl = $("api-url").value.trim();
  const code = $("pair-code").value.trim();
  if (!apiUrl || !code) return;
  $("pair").disabled = true;
  $("pair").textContent = "连接中…";
  try {
    const result = await window.opendream.pair({ apiUrl, code, name: "P1 桌面工作台" });
    paired = true;
    setBadge("已连接", true);
    showWorkbench();
    await loadTab(activeTab);
  } catch (error) {
    setBadge("配对失败");
    alert(error.message || String(error));
  } finally {
    $("pair").disabled = false;
    $("pair").textContent = "连接并配对";
  }
});

$("re-pair").addEventListener("click", () => {
  showSetup();
});

$("refresh-tasks").addEventListener("click", () => void loadTab("tasks"));
$("refresh-approvals").addEventListener("click", () => void loadTab("approvals"));
$("refresh-notifications").addEventListener("click", () => void loadTab("notifications"));

$("pick-dir").addEventListener("click", async () => {
  const dir = await window.opendream.pickDir();
  if (dir) $("workspace").value = dir;
});

$("start").addEventListener("click", async () => {
  const workspaceDir = $("workspace").value.trim();
  $("start").disabled = true;
  try {
    const result = await window.opendream.start({ workspaceDir });
    localUrl = result.url;
    $("open-local").disabled = false;
    $("stop").disabled = false;
  } catch (error) {
    alert(error.message || String(error));
    $("start").disabled = false;
  }
});

$("open-local").addEventListener("click", () => {
  if (localUrl) void window.opendream.openLocal(localUrl);
});

$("stop").addEventListener("click", async () => {
  await window.opendream.stopLocalEngine?.();
  localUrl = null;
  $("open-local").disabled = true;
  $("stop").disabled = true;
  $("start").disabled = false;
});

void init();
