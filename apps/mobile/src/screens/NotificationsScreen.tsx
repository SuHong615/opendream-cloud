// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useState } from "react";
import type { MobileApi } from "../api/endpoints";
import { isForbiddenError } from "../api/errors";
import type { MeResponse, NotificationItem } from "../api/types";
import { hasPermission, isOwnUserRow } from "../auth/session";
import { useAsyncResource } from "../useAsyncResource";
import { Banner, Button, EmptyState, ErrorState, LoadingState, PermissionFromError, PermissionState, Pill } from "../ui/components";
import { formatDateTime, notificationRefText } from "../ui/format";
import { ScrollView, Text, View } from "../ui/primitives";
import { styles } from "../ui/theme";

export function NotificationsScreen(props: { api: MobileApi; me: MeResponse }) {
  const { api, me } = props;
  const allowed = hasPermission(me, "notify.read");
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [actionForbidden, setActionForbidden] = useState<unknown>(null);

  const { state, reload } = useAsyncResource({
    key: `notifications:${filter}`,
    enabled: allowed,
    load: (signal) => api.listNotifications({ unreadOnly: filter === "unread", signal }),
  });

  const unreadOwnCount =
    state.status === "success" ? state.data.items.filter((item) => isOwnUserRow(me, item) && !item.read_at).length : 0;

  const markOne = async (item: NotificationItem) => {
    setBusy(item.id);
    setNotice(null);
    setActionError(null);
    setActionForbidden(null);
    try {
      await api.markNotificationRead(item.id);
      setNotice(`已将“${item.title}”标记为已读。`);
      reload();
    } catch (error) {
      if (isForbiddenError(error)) setActionForbidden(error);
      else setActionError(error);
    } finally {
      setBusy(null);
    }
  };

  const markAll = async () => {
    setBusy("all");
    setNotice(null);
    setActionError(null);
    setActionForbidden(null);
    try {
      const result = await api.markAllNotificationsRead();
      setNotice(`已将 ${result.updated} 条本人通知标记为已读。`);
      reload();
    } catch (error) {
      if (isForbiddenError(error)) setActionForbidden(error);
      else setActionError(error);
    } finally {
      setBusy(null);
    }
  };

  if (!allowed) {
    return (
      <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
        <Text style={styles.title}>通知</Text>
        <PermissionState permission="notify.read" />
      </ScrollView>
    );
  }

  return (
    <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
      <View style={styles.rowBetween}>
        <Text style={styles.title}>通知</Text>
        <View style={styles.row}>
          <Button
            label="全部"
            small
            variant={filter === "all" ? "primary" : "secondary"}
            onPress={() => setFilter("all")}
            testID="notifications-filter-all"
          />
          <Button
            label="仅未读"
            small
            variant={filter === "unread" ? "primary" : "secondary"}
            onPress={() => setFilter("unread")}
            testID="notifications-filter-unread"
          />
        </View>
      </View>
      <Text style={styles.caption}>来自云端控制面的真实通知；租户范围内他人的通知只读。</Text>

      {notice ? <Banner message={notice} tone="success" testID="notifications-notice" /> : null}
      {actionError ? <ErrorState error={actionError} title="操作失败" /> : null}
      {actionForbidden ? <PermissionFromError error={actionForbidden} /> : null}

      {state.status === "loading" || state.status === "idle" ? <LoadingState label="正在加载通知…" /> : null}
      {state.status === "error" ? (
        isForbiddenError(state.error) ? (
          <PermissionFromError error={state.error} onRetry={reload} />
        ) : (
          <ErrorState error={state.error} onRetry={reload} title="通知加载失败" />
        )
      ) : null}
      {state.status === "success" && state.data.items.length === 0 ? (
        <EmptyState title="暂无通知" message={filter === "unread" ? "当前没有未读通知。" : "云端尚未产生通知。"} />
      ) : null}
      {state.status === "success" && state.data.items.length > 0 ? (
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.sectionTitle}>全部通知（{state.data.items.length}）</Text>
            <Button
              label={busy === "all" ? "处理中…" : "全部标为已读"}
              small
              disabled={busy !== null || unreadOwnCount === 0}
              onPress={() => void markAll()}
              testID="notifications-mark-all"
            />
          </View>
          {state.data.items.map((item) => {
            const own = isOwnUserRow(me, item);
            const refText = notificationRefText(item.ref);
            return (
              <View key={item.id} style={styles.card} testID={`notification-${item.id}`}>
                <View style={styles.rowBetween}>
                  <Text style={styles.body}>{item.title}</Text>
                  <Pill label={item.read_at ? "已读" : "未读"} tone={item.read_at ? "default" : "warning"} />
                </View>
                <Text style={styles.body}>{item.body}</Text>
                {refText ? <Text style={styles.caption}>{refText}</Text> : null}
                <Text style={styles.caption}>
                  {item.kind} · {formatDateTime(item.created_at)}
                  {!own ? " · 他人通知（只读）" : ""}
                </Text>
                {own && !item.read_at ? (
                  <Button
                    label={busy === item.id ? "处理中…" : "标为已读"}
                    small
                    disabled={busy !== null}
                    onPress={() => void markOne(item)}
                    testID={`notification-read-${item.id}`}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </ScrollView>
  );
}
