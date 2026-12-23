// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useState } from "react";
import type { MobileApi } from "../api/endpoints";
import { isConflictError, isForbiddenError } from "../api/errors";
import type { ApprovalDecisionValue, ApprovalItem, MeResponse } from "../api/types";
import { canDecideApproval, decisionNotice, hasPermission } from "../auth/session";
import { useAsyncResource } from "../useAsyncResource";
import {
  Banner,
  Button,
  EmptyState,
  ErrorState,
  KeyValue,
  LoadingState,
  PermissionFromError,
  PermissionState,
  Pill,
} from "../ui/components";
import { approvalSourceLabel, compactJson, formatDateTime, shortId } from "../ui/format";
import { ScrollView, Text, TextInput, View } from "../ui/primitives";
import { styles } from "../ui/theme";

export function ApprovalsScreen(props: { api: MobileApi; me: MeResponse }) {
  const { api, me } = props;
  const allowed = hasPermission(me, "approval.read");
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<{ id: string; decision: ApprovalDecisionValue } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [actionForbidden, setActionForbidden] = useState<unknown>(null);

  const { state, reload } = useAsyncResource({
    key: "approvals:pending",
    enabled: allowed,
    load: (signal) => api.listApprovals({ signal }),
  });

  const decide = async (approval: ApprovalItem, decision: ApprovalDecisionValue) => {
    setBusy({ id: approval.id, decision });
    setNotice(null);
    setActionError(null);
    setActionForbidden(null);
    try {
      const result = await api.decideApproval(approval.id, {
        source: approval.source,
        decision,
        reason: reasons[approval.id]?.trim() || undefined,
      });
      setNotice(decisionNotice(result));
      setReasons((current) => ({ ...current, [approval.id]: "" }));
      reload();
    } catch (error) {
      if (isForbiddenError(error)) {
        setActionForbidden(error);
      } else if (isConflictError(error)) {
        setNotice("审批状态已发生变化（409），已刷新待审批列表。");
        reload();
      } else {
        setActionError(error);
      }
    } finally {
      setBusy(null);
    }
  };

  if (!allowed) {
    return (
      <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
        <Text style={styles.title}>审批</Text>
        <PermissionState permission="approval.read" />
      </ScrollView>
    );
  }

  return (
    <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
      <Text style={styles.title}>审批</Text>
      <Text style={styles.caption}>
        待审批列表来自云端真实聚合。批准/拒绝写入幂等；重复提交相同决定不会重复写审计。
      </Text>

      {notice ? <Banner message={notice} tone="success" testID="approval-notice" /> : null}
      {actionError ? <ErrorState error={actionError} title="审批操作失败" /> : null}
      {actionForbidden ? <PermissionFromError error={actionForbidden} /> : null}

      {state.status === "loading" || state.status === "idle" ? <LoadingState label="正在加载待审批事项…" /> : null}
      {state.status === "error" ? (
        isForbiddenError(state.error) ? (
          <PermissionFromError error={state.error} onRetry={reload} />
        ) : (
          <ErrorState error={state.error} onRetry={reload} title="审批列表加载失败" />
        )
      ) : null}
      {state.status === "success" && state.data.items.length === 0 ? (
        <EmptyState title="暂无待审批事项" message="当前没有需要处理的真实审批请求。" />
      ) : null}
      {state.status === "success" && state.data.items.length > 0 ? (
        <View style={styles.stack}>
          {state.data.items.map((approval) => {
            const rule = canDecideApproval(me, approval);
            const itemBusy = busy?.id === approval.id;
            return (
              <View key={approval.id} style={styles.card} testID={`approval-${approval.id}`}>
                <View style={styles.rowBetween}>
                  <Text style={styles.sectionTitle}>{approval.title}</Text>
                  <Pill label={approvalSourceLabel(approval.source)} tone="warning" />
                </View>
                <KeyValue label="审批 ID" value={approval.id} />
                <KeyValue label="资源" value={`${approval.resource.type} · ${approval.resource.name ?? approval.resource.id}`} />
                <KeyValue label="申请者" value={approval.requested_by} />
                <KeyValue label="团队" value={approval.team_id ?? "组织范围"} />
                <KeyValue label="创建时间" value={formatDateTime(approval.created_at)} />
                <KeyValue label="过期时间" value={formatDateTime(approval.expires_at)} />
                {Object.keys(approval.metadata).length > 0 ? (
                  <Text style={styles.caption}>元数据：{compactJson(approval.metadata)}</Text>
                ) : null}

                {rule.allowed ? (
                  <View style={styles.stack}>
                    <TextInput
                      placeholder="可选：填写审批原因（最多 500 字）"
                      value={reasons[approval.id] ?? ""}
                      onChangeText={(value) => setReasons((current) => ({ ...current, [approval.id]: value }))}
                      editable={busy === null}
                      maxLength={500}
                      multiline
                      style={styles.input}
                      testID={`approval-reason-${approval.id}`}
                    />
                    <View style={styles.row}>
                      <Button
                        label={itemBusy && busy?.decision === "approve" ? "批准中…" : "批准"}
                        variant="primary"
                        small
                        disabled={busy !== null}
                        onPress={() => void decide(approval, "approve")}
                        testID={`approve-${approval.id}`}
                      />
                      <Button
                        label={itemBusy && busy?.decision === "reject" ? "拒绝中…" : "拒绝"}
                        variant="danger"
                        small
                        disabled={busy !== null}
                        onPress={() => void decide(approval, "reject")}
                        testID={`reject-${approval.id}`}
                      />
                    </View>
                  </View>
                ) : (
                  <Text style={styles.caption} testID={`approval-blocked-${approval.id}`}>
                    {rule.reason}
                  </Text>
                )}
              </View>
            );
          })}
        </View>
      ) : null}
      <Text style={styles.caption}>当前用户：{shortId(me.user.id)} · 审批动作受 approval.decide 与来源权限共同约束。</Text>
    </ScrollView>
  );
}
