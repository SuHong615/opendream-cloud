// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, mock, test } from "bun:test";
import React from "react";
import { act } from "react-test-renderer";
import type { NotificationListOptions } from "../src/api/endpoints";
import type { NotificationItem, OffsetPage } from "../src/api/types";
import { apiError, deferred, makeApi } from "./helpers/api";
import { OTHER_USER_ID, USER_ID, makeMe, notification } from "./helpers/fixtures";
import { hasTestId, installNativeMocks, press, render, settle, textOf } from "./helpers/ui";

installNativeMocks();
const { NotificationsScreen } = await import("../src/screens/NotificationsScreen");

type NotificationPage = OffsetPage<NotificationItem>;

function page(items: NotificationItem[]): NotificationPage {
  return { items, next_offset: null };
}

describe("NotificationsScreen", () => {
  test("shows permission denied without calling the API when notify.read is missing", async () => {
    const listNotifications = mock(async () => page([]));
    const api = makeApi({ listNotifications });
    const renderer = await render(<NotificationsScreen api={api} me={makeMe({ permissions: [], activeRole: "viewer" })} />);
    const text = textOf(renderer);
    expect(text).toContain("权限不足");
    expect(text).toContain("notify.read");
    expect(listNotifications).not.toHaveBeenCalled();
  });

  test("renders loading, then real rows, and marks only the current user's notification read", async () => {
    const ownUnread = notification({ id: "n-own-unread", title: "你的未读通知" });
    const ownRead = notification({ id: "n-own-read", title: "你的已读通知", user_id: USER_ID, read_at: "2026-12-22T09:00:00.000Z" });
    const otherUnread = notification({
      id: "n-other",
      title: "他人的通知",
      user_id: OTHER_USER_ID,
      read_at: null,
    });
    const first = deferred<NotificationPage>();
    let listCalls = 0;
    const listNotifications = mock(async (_options?: NotificationListOptions): Promise<NotificationPage> => {
      listCalls += 1;
      if (listCalls === 1) return first.promise;
      return page([
        notification({ id: ownUnread.id, title: ownUnread.title, read_at: "2026-12-22T09:05:00.000Z" }),
        ownRead,
        otherUnread,
      ]);
    });
    const markNotificationRead = mock(async (id: string) => notification({ id, title: ownUnread.title, read_at: "2026-12-22T09:05:00.000Z" }));
    const markAllNotificationsRead = mock(async () => ({ updated: 0, read_at: "2026-12-22T09:05:00.000Z" }));
    const api = makeApi({ listNotifications, markNotificationRead, markAllNotificationsRead });

    const renderer = await render(<NotificationsScreen api={api} me={makeMe()} />);
    expect(hasTestId(renderer, "state-loading")).toBe(true);
    expect(listNotifications).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve(page([ownUnread, ownRead, otherUnread]));
    });
    await settle();

    const loaded = textOf(renderer);
    expect(loaded).toContain("全部通知（3）");
    expect(loaded).toContain("你的未读通知");
    expect(loaded).toContain("他人的通知");
    expect(loaded).toContain("他人通知（只读）");
    expect(hasTestId(renderer, "notification-read-n-own-unread")).toBe(true);
    expect(hasTestId(renderer, "notification-read-n-own-read")).toBe(false);
    expect(hasTestId(renderer, "notification-read-n-other")).toBe(false);

    await press(renderer, "notification-read-n-own-unread");
    expect(markNotificationRead).toHaveBeenCalledTimes(1);
    expect(markNotificationRead).toHaveBeenCalledWith("n-own-unread");
    expect(listNotifications).toHaveBeenCalledTimes(2);
    expect(textOf(renderer)).toContain("已将“你的未读通知”标记为已读。");
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
  });

  test("marks all of the current user's notifications read and reports the server count", async () => {
    const unread = [
      notification({ id: "n-1", title: "第一条" }),
      notification({ id: "n-2", title: "第二条", user_id: USER_ID }),
      notification({ id: "n-other", title: "他人的通知", user_id: OTHER_USER_ID }),
    ];
    let listCalls = 0;
    const listNotifications = mock(async (): Promise<NotificationPage> => {
      listCalls += 1;
      return listCalls === 1 ? page(unread) : page(unread.map((item) => ({ ...item, read_at: "2026-12-22T09:10:00.000Z" })));
    });
    const markAllNotificationsRead = mock(async () => ({ updated: 2, read_at: "2026-12-22T09:10:00.000Z" }));
    const api = makeApi({ listNotifications, markAllNotificationsRead });

    const renderer = await render(<NotificationsScreen api={api} me={makeMe()} />);
    expect(textOf(renderer)).not.toContain("已将 2 条本人通知标记为已读。");
    await press(renderer, "notifications-mark-all");
    expect(markAllNotificationsRead).toHaveBeenCalledTimes(1);
    expect(listNotifications).toHaveBeenCalledTimes(2);
    expect(textOf(renderer)).toContain("已将 2 条本人通知标记为已读。");
  });

  test("switches to the unread filter and shows an honest empty state", async () => {
    const listNotifications = mock(async (_options?: NotificationListOptions): Promise<NotificationPage> => page([]));
    const api = makeApi({ listNotifications });
    const renderer = await render(<NotificationsScreen api={api} me={makeMe()} />);
    expect(textOf(renderer)).toContain("暂无通知");

    await press(renderer, "notifications-filter-unread");
    expect(listNotifications).toHaveBeenCalledTimes(2);
    expect(listNotifications.mock.calls[1]?.[0]?.unreadOnly).toBe(true);
    expect(textOf(renderer)).toContain("当前没有未读通知。");
  });

  test("keeps server errors visible, reports request ids, and retries without mock fallback", async () => {
    let calls = 0;
    const listNotifications = mock(async (): Promise<NotificationPage> => {
      calls += 1;
      if (calls === 1) {
        throw apiError(500, "internal_error", "控制面暂时不可用", { requestId: "req-notify-1" });
      }
      return page([notification({ id: "n-after-retry", title: "重试后的真实通知" })]);
    });
    const api = makeApi({ listNotifications });
    const renderer = await render(<NotificationsScreen api={api} me={makeMe()} />);

    const failed = textOf(renderer);
    expect(failed).toContain("通知加载失败");
    expect(failed).toContain("控制面暂时不可用");
    expect(failed).toContain("request_id: req-notify-1");
    expect(failed).not.toContain("暂无通知");

    await press(renderer, "state-retry");
    expect(listNotifications).toHaveBeenCalledTimes(2);
    expect(textOf(renderer)).toContain("重试后的真实通知");
  });

  test("maps a server 403 to the permission-denied state", async () => {
    const listNotifications = mock(async (): Promise<NotificationPage> => {
      throw apiError(403, "forbidden", "缺少权限", { details: { permission: "notify.read" } });
    });
    const renderer = await render(<NotificationsScreen api={makeApi({ listNotifications })} me={makeMe()} />);
    const text = textOf(renderer);
    expect(text).toContain("权限不足");
    expect(text).toContain("缺少权限");
    expect(text).toContain("需要权限：notify.read");
  });
});