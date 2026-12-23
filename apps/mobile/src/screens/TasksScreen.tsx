// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useState } from "react";
import type { MobileApi } from "../api/endpoints";
import { isForbiddenError } from "../api/errors";
import type { MeResponse, TaskDetail } from "../api/types";
import { hasPermission } from "../auth/session";
import { useAsyncResource } from "../useAsyncResource";
import { Banner, Button, EmptyState, ErrorState, KeyValue, LoadingState, PermissionFromError, PermissionState, Pill, SectionTitle } from "../ui/components";
import { formatBytes, formatDateTime, prettyJson, shortId, taskStateLabel, taskStateTone } from "../ui/format";
import { ScrollView, Text, View } from "../ui/primitives";
import { styles } from "../ui/theme";

export function TasksScreen(props: { api: MobileApi; me: MeResponse }) {
  const { api, me } = props;
  const allowed = hasPermission(me, "work.task.read");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const { state, reload } = useAsyncResource({
    key: "tasks",
    enabled: allowed && selectedId === null,
    load: (signal) => api.listTasks({ signal }),
  });

  if (!allowed) {
    return (
      <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
        <Text style={styles.title}>任务</Text>
        <PermissionState permission="work.task.read" />
      </ScrollView>
    );
  }

  if (selectedId) {
    return <TaskDetailView api={api} me={me} taskId={selectedId} onBack={() => setSelectedId(null)} />;
  }

  return (
    <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
      <Text style={styles.title}>任务</Text>
      <Text style={styles.caption}>实时读取 /api/v1/tasks；任务没有单独标题字段，使用任务 ID 与状态标识。</Text>

      {state.status === "loading" || state.status === "idle" ? <LoadingState label="正在加载任务…" /> : null}
      {state.status === "error" ? (
        isForbiddenError(state.error) ? (
          <PermissionFromError error={state.error} onRetry={reload} />
        ) : (
          <ErrorState error={state.error} onRetry={reload} title="任务加载失败" />
        )
      ) : null}
      {state.status === "success" && state.data.items.length === 0 ? (
        <EmptyState title="暂无任务" message="云端当前没有可见任务。" />
      ) : null}
      {state.status === "success" && state.data.items.length > 0 ? (
        <View style={styles.stack}>
          {state.data.items.map((task) => (
            <View key={task.id} style={styles.card} testID={`task-${task.id}`}>
              <View style={styles.rowBetween}>
                <Text style={styles.body}>任务 {shortId(task.id)}</Text>
                <Pill label={taskStateLabel(task.state)} tone={taskStateTone(task.state)} />
              </View>
              <Text style={styles.caption}>完整 ID：{task.id}</Text>
              <Text style={styles.caption}>
                应用 {shortId(task.app_id)} · 团队 {shortId(task.team_id)} · 创建于 {formatDateTime(task.created_at)}
              </Text>
              <Button
                label="查看详情"
                small
                onPress={() => setSelectedId(task.id)}
                testID={`task-open-${task.id}`}
              />
            </View>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

function TaskDetailView(props: { api: MobileApi; me: MeResponse; taskId: string; onBack: () => void }) {
  const { api, me, taskId, onBack } = props;
  const allowed = hasPermission(me, "work.artifact.read");
  const { state, reload } = useAsyncResource({
    key: `task:${taskId}`,
    enabled: allowed,
    load: (signal) => api.getTask(taskId, { signal }),
  });

  return (
    <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
      <View style={styles.rowBetween}>
        <Button label="返回任务列表" small onPress={onBack} testID="task-back" />
        <Text style={styles.title}>任务详情</Text>
      </View>

      {!allowed ? <PermissionState permission="work.artifact.read" message="查看任务详情还需要工作产物读取权限。" /> : null}
      {allowed && (state.status === "loading" || state.status === "idle") ? <LoadingState label="正在加载任务详情…" /> : null}
      {allowed && state.status === "error" ? (
        isForbiddenError(state.error) ? (
          <PermissionFromError error={state.error} onRetry={reload} />
        ) : (
          <ErrorState error={state.error} onRetry={reload} title="任务详情加载失败" />
        )
      ) : null}
      {allowed && state.status === "success" ? <TaskDetailContent task={state.data} /> : null}
    </ScrollView>
  );
}

function TaskDetailContent(props: { task: TaskDetail }) {
  const { task } = props;
  return (
    <View style={styles.stack}>
      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <Text style={styles.sectionTitle}>基础信息</Text>
          <Pill label={taskStateLabel(task.state)} tone={taskStateTone(task.state)} />
        </View>
        <KeyValue label="任务 ID" value={task.id} testID="task-detail-id" />
        <KeyValue label="应用 ID" value={task.app_id} />
        <KeyValue label="团队 ID" value={task.team_id} />
        <KeyValue label="创建者" value={task.created_by} />
        <KeyValue label="请求 ID" value={task.request_id} />
        <KeyValue label="创建时间" value={formatDateTime(task.created_at)} />
        <KeyValue label="更新时间" value={formatDateTime(task.updated_at)} />
      </View>

      {task.input !== undefined ? (
        <View style={styles.card}>
          <SectionTitle>输入</SectionTitle>
          <Text style={styles.codeBlock}>{prettyJson(task.input)}</Text>
        </View>
      ) : (
        <Banner message="服务端未返回任务输入（例如审计角色仅返回元数据）。" tone="info" />
      )}

      <View style={styles.card}>
        <SectionTitle>运行记录（{task.runs.length}）</SectionTitle>
        {task.runs.length === 0 ? <Text style={styles.caption}>暂无运行记录。</Text> : null}
        {task.runs.map((run) => (
          <View key={run.id} style={styles.card}>
            <Text style={styles.body}>运行 {shortId(run.id)} · {run.state}</Text>
            <Text style={styles.caption}>开始 {formatDateTime(run.started_at)} · 结束 {formatDateTime(run.ended_at)}</Text>
            {run.error ? <Text style={styles.body}>错误：{run.error}</Text> : null}
          </View>
        ))}
      </View>

      <View style={styles.card}>
        <SectionTitle>产物（{task.artifacts.length}）</SectionTitle>
        {task.artifacts.length === 0 ? <Text style={styles.caption}>暂无产物。</Text> : null}
        {task.artifacts.map((artifact) => (
          <View key={artifact.id} style={styles.card}>
            <Text style={styles.body}>{artifact.kind} · {formatBytes(artifact.size)}</Text>
            <Text style={styles.caption}>产物 {shortId(artifact.id)} · sha256 {artifact.sha256}</Text>
            {artifact.storage_ref ? <Text style={styles.mono}>{artifact.storage_ref}</Text> : <Text style={styles.caption}>元数据模式：未返回存储引用。</Text>}
          </View>
        ))}
      </View>

      <View style={styles.card}>
        <SectionTitle>事件（{task.events.length}）</SectionTitle>
        {task.events.length === 0 ? <Text style={styles.caption}>暂无事件。</Text> : null}
        {task.events.map((event) => (
          <View key={event.id} style={styles.card}>
            <Text style={styles.body}>{event.state}{event.reason ? ` · ${event.reason}` : ""}</Text>
            <Text style={styles.caption}>
              {formatDateTime(event.at)} · 操作者 {event.actor.type}{event.actor.id ? `:${shortId(event.actor.id)}` : ""}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}
