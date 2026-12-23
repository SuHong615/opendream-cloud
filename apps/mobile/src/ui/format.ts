// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function shortId(value: string | null | undefined): string {
  if (!value) return "—";
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

export function prettyJson(value: unknown): string {
  if (value === undefined) return "—";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function compactJson(value: Record<string, unknown>): string {
  const keys = Object.keys(value);
  if (keys.length === 0) return "无";
  try {
    return JSON.stringify(value);
  } catch {
    return "无法序列化";
  }
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "—";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

const ROLE_LABELS: Record<string, string> = {
  org_admin: "组织管理员",
  team_admin: "团队管理员",
  builder: "构建者",
  operator: "运维",
  viewer: "查看者",
  auditor: "审计员",
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

const TASK_STATE_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  succeeded: "已成功",
  failed: "失败",
  cancelled: "已取消",
};

export function taskStateLabel(state: string): string {
  return TASK_STATE_LABELS[state] ?? state;
}

export function taskStateTone(state: string): "default" | "danger" | "success" | "warning" | "info" {
  if (state === "succeeded") return "success";
  if (state === "failed") return "danger";
  if (state === "running") return "info";
  if (state === "queued") return "warning";
  return "default";
}

const APPROVAL_SOURCE_LABELS: Record<string, string> = {
  app_entitlement: "应用授权",
  mcp_tool: "MCP 工具授权",
};

export function approvalSourceLabel(source: string): string {
  return APPROVAL_SOURCE_LABELS[source] ?? source;
}

const APP_STATUS_LABELS: Record<string, string> = {
  draft: "草稿",
  building: "构建中",
  testing: "测试中",
  released: "已发布",
  live: "在线",
  suspended: "已暂停",
  retired: "已下线",
};

export function appStatusLabel(status: string): string {
  return APP_STATUS_LABELS[status] ?? status;
}

export function appStatusTone(status: string): "default" | "danger" | "success" | "warning" | "info" {
  if (status === "released" || status === "live") return "success";
  if (status === "suspended" || status === "testing" || status === "building") return "warning";
  if (status === "retired") return "danger";
  return "default";
}

export function deviceStateLabel(state: string): string {
  return state === "active" ? "活跃" : state === "revoked" ? "已撤销" : state;
}

export function notificationRefText(ref: Record<string, unknown> | null): string | null {
  if (!ref) return null;
  const parts: string[] = [];
  for (const key of ["type", "id", "task_id", "approval_id", "app_id"]) {
    const value = ref[key];
    if (typeof value === "string" && value.length > 0) parts.push(`${key}=${value}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
