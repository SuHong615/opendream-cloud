// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import type { ApprovalItem, DeviceItem, MeResponse } from "../api/types";

export function hasPermission(me: MeResponse, permission: string): boolean {
  return me.permissions.includes(permission);
}

/** Non-governance roles only receive their own rows and the API omits user_id for them. */
export function isOwnDevice(me: MeResponse, device: Pick<DeviceItem, "user_id">): boolean {
  return device.user_id === undefined || device.user_id === me.user.id;
}

/** Tenant-scope lists expose user_id; rows without it are always scoped to the current principal. */
export function isOwnUserRow(me: MeResponse, row: { user_id?: string }): boolean {
  return row.user_id === undefined || row.user_id === me.user.id;
}

export function canRegisterDevice(me: MeResponse): { allowed: boolean; reason?: string } {
  if (!hasPermission(me, "device.register")) {
    return { allowed: false, reason: "当前账号缺少 device.register 权限，无法注册设备。" };
  }
  return { allowed: true };
}

export function canRevokeDevice(
  me: MeResponse,
  device: Pick<DeviceItem, "state" | "user_id">,
): { allowed: boolean; reason?: string } {
  if (device.state !== "active") return { allowed: false, reason: "设备已撤销。" };
  if (isOwnDevice(me, device)) return { allowed: true };
  if (!hasPermission(me, "device.manage")) {
    return { allowed: false, reason: "只能撤销本人设备；撤销他人设备需要 device.manage 权限。" };
  }
  return { allowed: true };
}

export function approvalDecisionPermission(source: ApprovalItem["source"]): string {
  return source === "app_entitlement" ? "app.entitlement.approve" : "mcp.tool.approve";
}

export function canDecideApproval(
  me: MeResponse,
  approval: Pick<ApprovalItem, "source" | "requested_by">,
): { allowed: boolean; reason?: string } {
  if (!hasPermission(me, "approval.decide")) {
    return { allowed: false, reason: "当前账号缺少 approval.decide 权限，无法处理审批。" };
  }
  if (approval.requested_by === me.user.id) {
    return { allowed: false, reason: "不能审批自己发起的申请。" };
  }
  const permission = approvalDecisionPermission(approval.source);
  if (!hasPermission(me, permission)) {
    return { allowed: false, reason: `处理该申请需要 ${permission} 权限，当前账号不具备该权限。` };
  }
  return { allowed: true };
}

/** Server-side approval decisions are already idempotent for the same target state. */
export function decisionNotice(result: { status: string; changed: boolean }): string {
  const label = result.status === "approved" ? "批准" : result.status === "rejected" ? "拒绝" : result.status;
  return result.changed
    ? `已${label}该申请。`
    : `该申请已经是“${label}”状态；重复提交未改变记录。`;
}
