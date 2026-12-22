// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useState } from "react";
import type { MobileApi } from "../api/endpoints";
import { errorMessage, isForbiddenError } from "../api/errors";
import type { DeploymentItem, LightApplication, MeResponse } from "../api/types";
import { resolveAppEntryUrl } from "../apps/links";
import { hasPermission } from "../auth/session";
import { useAsyncResource } from "../useAsyncResource";
import { Banner, Button, EmptyState, ErrorState, LoadingState, PermissionFromError, PermissionState, Pill } from "../ui/components";
import { appStatusLabel, appStatusTone } from "../ui/format";
import { ScrollView, Text, View } from "../ui/primitives";
import { styles } from "../ui/theme";

interface AppsLoadResult {
  apps: LightApplication[];
  deployments: DeploymentItem[];
  entryLookupError: unknown;
}

export function AppsScreen(props: {
  api: MobileApi;
  me: MeResponse;
  openUrl: (url: string) => Promise<unknown>;
}) {
  const { api, me, openUrl } = props;
  const allowed = hasPermission(me, "app.read");
  const canReadDeployments = hasPermission(me, "app.deployment.read");
  const [openError, setOpenError] = useState<unknown>(null);

  const { state, reload } = useAsyncResource({
    key: `apps:work:${canReadDeployments ? "deployments" : "no-deployments"}`,
    enabled: allowed,
    load: async (signal): Promise<AppsLoadResult> => {
      const appsPage = await api.listApps({ signal });
      let deployments: DeploymentItem[] = [];
      let entryLookupError: unknown = null;
      if (canReadDeployments) {
        try {
          const page = await api.listDeployments({ status: "running", signal });
          deployments = page.items;
        } catch (error) {
          entryLookupError = error;
        }
      }
      return { apps: appsPage.items, deployments, entryLookupError };
    },
  });

  const open = async (url: string) => {
    setOpenError(null);
    try {
      await openUrl(url);
    } catch (error) {
      setOpenError(error);
    }
  };

  if (!allowed) {
    return (
      <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
        <Text style={styles.title}>轻应用</Text>
        <PermissionState permission="app.read" />
      </ScrollView>
    );
  }

  return (
    <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
      <Text style={styles.title}>轻应用</Text>
      <Text style={styles.caption}>
        仅列出 /api/v1/apps?scope=work 返回的当前主体可用已发布应用；P1 只读，不编辑工作流或构建应用。
      </Text>
      <Text style={styles.caption}>
        {canReadDeployments
          ? "入口地址仅采用应用记录或运行中部署（/api/v1/deployments?status=running）返回的真实 URL。"
          : "当前角色不能读取部署记录；仅当应用接口直接返回真实入口地址时才可打开。"}
      </Text>

      {openError ? <Banner message={`打开入口失败：${errorMessage(openError)}`} tone="error" testID="app-open-error" /> : null}

      {state.status === "loading" || state.status === "idle" ? <LoadingState label="正在加载已发布轻应用…" /> : null}
      {state.status === "error" ? (
        isForbiddenError(state.error) ? (
          <PermissionFromError error={state.error} onRetry={reload} />
        ) : (
          <ErrorState error={state.error} onRetry={reload} title="轻应用加载失败" />
        )
      ) : null}
      {state.status === "success" && state.data.entryLookupError ? (
        <Banner
          message={`部署入口查询失败，已继续显示应用列表；没有真实地址的条目将显示“暂无可用入口”。${errorMessage(state.data.entryLookupError)}`}
          tone="warning"
          testID="app-deployment-lookup-warning"
        />
      ) : null}
      {state.status === "success" && state.data.apps.length === 0 ? (
        <EmptyState title="暂无已发布轻应用" message="当前主体没有可用的已发布应用入口。" />
      ) : null}
      {state.status === "success" && state.data.apps.length > 0 ? (
        <View style={styles.stack}>
          {state.data.apps.map((app) => {
            const entryUrl = resolveAppEntryUrl(app, state.data.deployments);
            return (
              <View key={app.id} style={styles.card} testID={`app-${app.id}`}>
                <View style={styles.rowBetween}>
                  <Text style={styles.sectionTitle}>{app.name}</Text>
                  <Pill label={appStatusLabel(app.status)} tone={appStatusTone(app.status)} />
                </View>
                <Text style={styles.body}>{app.description?.trim() || "暂无说明"}</Text>
                <Text style={styles.caption}>
                  状态：{appStatusLabel(app.status)} · 可见性：{app.visibility} · slug：{app.slug}
                </Text>
                {entryUrl ? (
                  <>
                    <Text style={styles.caption} selectable>{entryUrl}</Text>
                    <Button
                      label="打开入口"
                      small
                      variant="primary"
                      onPress={() => void open(entryUrl)}
                      testID={`app-open-${app.id}`}
                    />
                  </>
                ) : (
                  <Text style={styles.caption} testID={`app-no-entry-${app.id}`}>暂无可用入口</Text>
                )}
              </View>
            );
          })}
        </View>
      ) : null}
    </ScrollView>
  );
}
