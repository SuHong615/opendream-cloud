// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, mock, test } from "bun:test";
import React from "react";
import { act } from "react-test-renderer";
import type { ApprovalDecision, ApprovalItem, OffsetPage } from "../src/api/types";
import { apiError, deferred, makeApi } from "./helpers/api";
import { NOW, OTHER_USER_ID, TEAM_ID, USER_ID, approval, makeMe } from "./helpers/fixtures";
import { byTestId, hasTestId, installNativeMocks, press, render, settle, textOf, typeText } from "./helpers/ui";

installNativeMocks();
const { ApprovalsScreen } = await import("../src/screens/ApprovalsScreen");

type ApprovalPage = OffsetPage<ApprovalItem>;

function decision(item: ApprovalItem, input: { status: "approved" | "rejected"; changed: boolean; comment?: string | null }): ApprovalDecision {
  return {
    id: item.id,
    source: item.source,
    status: input.status,
    changed: input.changed,
    requested_by: item.requested_by,
    team_id: item.team_id,
    resource: item.resource,
    decided_by: USER_ID,
    decided_at: NOW,
    comment: input.comment ?? null,
    request_id: "req-decision",
  };
}

describe("ApprovalsScreen", () => {
  test("shows permission denied without calling the API when approval.read is missing", async () => {
    const listApprovals = mock(async () => ({ items: [], next_offset: null }));
    const renderer = await render(<ApprovalsScreen api={makeApi({ listApprovals })} me={makeMe({ permissions: [], activeRole: "viewer" })} />);
    expect(textOf(renderer)).toContain("需要权限：approval.read");
    expect(listApprovals).not.toHaveBeenCalled();
  });

  test("renders loading, real pending rows, self-decision blocks and source-permission blocks", async () => {
    const appApproval = approval({ id: "approval-app" });
    const selfApproval = approval({ id: "approval-self", requested_by: USER_ID });
    const mcpApproval = approval({ id: "approval-mcp", source: "mcp_tool" });
    const pending = deferred<ApprovalPage>();
    const listApprovals = mock(async (): Promise<ApprovalPage> => pending.promise);
    const renderer = await render(
      <ApprovalsScreen api={makeApi({ listApprovals })} me={makeMe({ permissions: ["approval.read", "approval.decide", "app.entitlement.approve", "mcp.tool.approve"] })} />,
    );
    expect(hasTestId(renderer, "state-loading")).toBe(true);

    await act(async () => {
      pending.resolve({ items: [appApproval, selfApproval, mcpApproval], next_offset: null });
    });
    await settle();

    expect(hasTestId(renderer, "approve-approval-app")).toBe(true);
    expect(hasTestId(renderer, "reject-approval-app")).toBe(true);
    expect(hasTestId(renderer, "approve-approval-mcp")).toBe(true);
    expect(hasTestId(renderer, "approve-approval-self")).toBe(false);
    expect(textOf(renderer)).toContain("不能审批自己发起的申请。");

    const restricted = await render(
      <ApprovalsScreen
        api={makeApi({ listApprovals: mock(async () => ({ items: [appApproval, mcpApproval], next_offset: null })) })}
        me={makeMe({ activeRole: "team_admin", permissions: ["approval.read", "approval.decide", "app.entitlement.approve"] })}
      />,
    );
    expect(hasTestId(restricted, "approve-approval-app")).toBe(true);
    expect(hasTestId(restricted, "approve-approval-mcp")).toBe(false);
    expect(textOf(restricted)).toContain("处理该申请需要 mcp.tool.approve 权限");
  });

  test("approves with a reason only after the server confirms, then refreshes the real list", async () => {
    const appApproval = approval({ id: "approval-app" });
    const first = deferred<ApprovalPage>();
    const result = deferred<ApprovalDecision>();
    let listCalls = 0;
    const listApprovals = mock(async (): Promise<ApprovalPage> => {
      listCalls += 1;
      return listCalls === 1 ? first.promise : { items: [], next_offset: null };
    });
    const decideApproval = mock(async () => result.promise);
    const renderer = await render(<ApprovalsScreen api={makeApi({ listApprovals, decideApproval })} me={makeMe()} />);

    await act(async () => {
      first.resolve({ items: [appApproval], next_offset: null });
    });
    await settle();

    await typeText(renderer, "approval-reason-approval-app", "  ok on mobile  ");
    await press(renderer, "approve-approval-app");
    expect(decideApproval).toHaveBeenCalledTimes(1);
    expect(decideApproval).toHaveBeenCalledWith("approval-app", {
      source: "app_entitlement",
      decision: "approve",
      reason: "ok on mobile",
    });

    // No optimistic success: while the write is in flight the notice is absent and the row stays pending.
    const inFlight = textOf(renderer);
    expect(inFlight).not.toContain("已批准该申请。");
    expect(hasTestId(renderer, "approval-approval-app")).toBe(true);
    expect(byTestId(renderer, "approve-approval-app").props.disabled).toBe(true);
    expect(textOf(renderer)).toContain("批准中…");

    await act(async () => {
      result.resolve(decision(appApproval, { status: "approved", changed: true, comment: "ok on mobile" }));
    });
    await settle();

    expect(listCalls).toBe(2);
    expect(textOf(renderer)).toContain("已批准该申请。");
    expect(textOf(renderer)).toContain("暂无待审批事项");
    expect(hasTestId(renderer, "approval-approval-app")).toBe(false);
  });

  test("rejects and reports idempotent repeats from the server without rewriting audit", async () => {
    const appApproval = approval({ id: "approval-repeat" });
    const listApprovals = mock(async () => ({ items: [appApproval], next_offset: null }));
    const decideApproval = mock(async (id: string, input: { source: ApprovalItem["source"]; decision: "approve" | "reject" }) =>
      decision(appApproval, {
        status: input.decision === "approve" ? "approved" : "rejected",
        changed: false,
      }),
    );
    const renderer = await render(<ApprovalsScreen api={makeApi({ listApprovals, decideApproval })} me={makeMe()} />);

    await press(renderer, "reject-approval-repeat");
    expect(decideApproval).toHaveBeenCalledWith("approval-repeat", {
      source: "app_entitlement",
      decision: "reject",
      reason: undefined,
    });
    expect(textOf(renderer)).toContain("该申请已经是“拒绝”状态；重复提交未改变记录。");
    expect(listApprovals.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  test("shows a 409 conflict notice and refreshes the pending list", async () => {
    const appApproval = approval({ id: "approval-conflict" });
    let listCalls = 0;
    const listApprovals = mock(async () => {
      listCalls += 1;
      return listCalls === 1 ? { items: [appApproval], next_offset: null } : { items: [], next_offset: null };
    });
    const decideApproval = mock(async () => {
      throw apiError(409, "invalid_state_transition", "approval has already been decided");
    });
    const renderer = await render(<ApprovalsScreen api={makeApi({ listApprovals, decideApproval })} me={makeMe()} />);

    await press(renderer, "approve-approval-conflict");
    expect(textOf(renderer)).toContain("审批状态已发生变化（409），已刷新待审批列表。");
    expect(listCalls).toBe(2);
    expect(textOf(renderer)).toContain("暂无待审批事项");
  });

  test("maps a forbidden decision to the permission state and keeps the row", async () => {
    const appApproval = approval({ id: "approval-forbidden" });
    const decideApproval = mock(async () => {
      throw apiError(403, "forbidden", "approval decision is outside your decision scope", {
        details: { permission: "app.entitlement.approve" },
      });
    });
    const renderer = await render(
      <ApprovalsScreen
        api={makeApi({ listApprovals: mock(async () => ({ items: [appApproval], next_offset: null })), decideApproval })}
        me={makeMe()}
      />,
    );

    await press(renderer, "approve-approval-forbidden");
    const text = textOf(renderer);
    expect(text).toContain("权限不足");
    expect(text).toContain("需要权限：app.entitlement.approve");
    expect(hasTestId(renderer, "approval-approval-forbidden")).toBe(true);
  });

  test("shows the empty state and exposes list errors with retry", async () => {
    const empty = await render(
      <ApprovalsScreen api={makeApi({ listApprovals: mock(async () => ({ items: [], next_offset: null })) })} me={makeMe()} />,
    );
    expect(textOf(empty)).toContain("暂无待审批事项");

    let calls = 0;
    const listApprovals = mock(async () => {
      calls += 1;
      if (calls === 1) throw apiError(503, "unavailable", "control-plane unavailable");
      return { items: [approval({ id: "approval-after-retry", requested_by: OTHER_USER_ID, team_id: TEAM_ID })], next_offset: null };
    });
    const renderer = await render(<ApprovalsScreen api={makeApi({ listApprovals })} me={makeMe()} />);
    expect(textOf(renderer)).toContain("审批列表加载失败");
    expect(textOf(renderer)).toContain("control-plane unavailable");
    await press(renderer, "state-retry");
    expect(hasTestId(renderer, "approval-approval-after-retry")).toBe(true);
  });
});