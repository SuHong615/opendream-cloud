// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiBaseConfig } from "./api/client";
import { errorMessage, isAbortedError, isUnauthorizedError } from "./api/errors";
import type { AuthConfig, MeResponse } from "./api/types";
import {
  clearRevokedMarker,
  clearSessionDevices,
  readRevokedMarker,
  writeRevokedMarker,
  type RevokedDeviceMarker,
} from "./auth/storage";
import type { MobileRuntime } from "./runtime";
import { AppsScreen } from "./screens/AppsScreen";
import { ApprovalsScreen } from "./screens/ApprovalsScreen";
import { DevicesScreen } from "./screens/DevicesScreen";
import { NotificationsScreen } from "./screens/NotificationsScreen";
import { TasksScreen } from "./screens/TasksScreen";
import { Banner, Button, ErrorState, LoadingState } from "./ui/components";
import { roleLabel } from "./ui/format";
import { SafeAreaView, ScrollView, Text, TextInput, View } from "./ui/primitives";
import { styles } from "./ui/theme";

export const MOBILE_TABS = [
  { key: "notifications", label: "通知" },
  { key: "tasks", label: "任务" },
  { key: "approvals", label: "审批" },
  { key: "apps", label: "轻应用" },
  { key: "devices", label: "我的设备" },
] as const;

export type MobileTabKey = (typeof MOBILE_TABS)[number]["key"];

type Phase =
  | { kind: "starting" }
  | { kind: "startup_error"; error: unknown }
  | { kind: "signed_out"; notice?: string }
  | { kind: "revoked"; marker: RevokedDeviceMarker }
  | { kind: "expired" }
  | { kind: "signed_in"; me: MeResponse };

export interface MobileAppProps {
  config: ApiBaseConfig;
  runtime?: MobileRuntime;
  /** Incremented by the API client's global unauthorized callback. */
  unauthorizedSignal?: number;
}

export function MobileApp(props: MobileAppProps) {
  if (!props.config.ok) {
    return <ConfigErrorScreen message={props.config.message} />;
  }
  if (!props.runtime) {
    return <ErrorState error={new Error("移动端运行时未初始化。")} title="无法启动应用" />;
  }
  return <SessionRoot runtime={props.runtime} unauthorizedSignal={props.unauthorizedSignal ?? 0} />;
}

function ConfigErrorScreen(props: { message: string }) {
  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.center} testID="config-error">
        <Text style={styles.title}>API 地址配置无效</Text>
        <Text style={styles.body}>{props.message}</Text>
        <Text style={styles.caption}>
          仅在此处配置公开的云端 API base；不要把账号、密码、Cookie 或令牌写入 EXPO_PUBLIC_* 环境变量。
        </Text>
      </View>
    </SafeAreaView>
  );
}

function SessionRoot(props: { runtime: MobileRuntime; unauthorizedSignal: number }) {
  const { runtime, unauthorizedSignal } = props;
  const [phase, setPhase] = useState<Phase>({ kind: "starting" });
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [startupNonce, setStartupNonce] = useState(0);
  const handledUnauthorizedRef = useRef(unauthorizedSignal);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    void (async () => {
      try {
        await runtime.restoreCsrfToken();
        const config = await runtime.api.getAuthConfig({ signal: controller.signal });
        if (!active) return;
        setAuthConfig(config);

        let me: MeResponse;
        try {
          me = await runtime.api.getMe({ signal: controller.signal });
        } catch (error) {
          if (!active || isAbortedError(error)) return;
          if (isUnauthorizedError(error)) {
            const marker = await readRevokedMarker(runtime.store);
            if (!active) return;
            setPhase(marker ? { kind: "revoked", marker } : { kind: "signed_out" });
          } else {
            setPhase({ kind: "startup_error", error });
          }
          return;
        }

        await clearRevokedMarker(runtime.store);
        if (active) setPhase({ kind: "signed_in", me });
      } catch (error) {
        if (!active || isAbortedError(error)) return;
        if (isUnauthorizedError(error)) {
          const marker = await readRevokedMarker(runtime.store);
          if (active) setPhase(marker ? { kind: "revoked", marker } : { kind: "signed_out" });
          return;
        }
        setPhase({ kind: "startup_error", error });
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [runtime, startupNonce]);

  useEffect(() => {
    if (unauthorizedSignal === handledUnauthorizedRef.current) return;
    handledUnauthorizedRef.current = unauthorizedSignal;
    if (phase.kind !== "signed_in") return;

    let active = true;
    void (async () => {
      try {
        await runtime.clearCsrfToken();
        const marker = await readRevokedMarker(runtime.store);
        if (!active) return;
        setPhase(marker ? { kind: "revoked", marker } : { kind: "expired" });
      } catch {
        if (active) setPhase({ kind: "expired" });
      }
    })();
    return () => {
      active = false;
    };
  }, [phase.kind, runtime, unauthorizedSignal]);

  const handleLoggedIn = useCallback((me: MeResponse) => {
    setPhase({ kind: "signed_in", me });
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await runtime.api.logout();
    } catch (error) {
      if (!isUnauthorizedError(error)) throw error;
    }
    await runtime.clearCsrfToken();
    await clearSessionDevices(runtime.store);
    setPhase({ kind: "signed_out", notice: "已退出登录，云端会话已结束。" });
  }, [runtime]);

  const handleDeviceRevoked = useCallback(
    async (deviceName: string) => {
      await runtime.clearCsrfToken();
      const marker: RevokedDeviceMarker = { deviceName, revokedAt: new Date().toISOString() };
      await writeRevokedMarker(runtime.store, marker);
      setPhase({ kind: "revoked", marker });
    },
    [runtime],
  );

  const retryStartup = useCallback(() => {
    setPhase({ kind: "starting" });
    setAuthConfig(null);
    setStartupNonce((value) => value + 1);
  }, []);

  const handleReLogin = useCallback(async () => {
    await runtime.clearCsrfToken();
    await clearRevokedMarker(runtime.store);
    if (authConfig) setPhase({ kind: "signed_out" });
    else retryStartup();
  }, [authConfig, retryStartup, runtime]);

  if (phase.kind === "starting") {
    return (
      <SafeAreaView style={styles.screen}>
        <LoadingState label="正在恢复云端会话…" />
      </SafeAreaView>
    );
  }

  if (phase.kind === "startup_error") {
    return (
      <SafeAreaView style={styles.screen}>
        <ErrorState
          title="无法连接云端控制面"
          error={phase.error}
          onRetry={retryStartup}
        />
        <Text style={styles.caption}>生产环境不会回退到示例或离线数据。</Text>
      </SafeAreaView>
    );
  }

  if (phase.kind === "signed_in") {
    return (
      <SignedInShell
        runtime={runtime}
        me={phase.me}
        onLogout={handleLogout}
        onDeviceRevoked={handleDeviceRevoked}
      />
    );
  }

  if (phase.kind === "revoked") {
    return (
      <SafeAreaView style={styles.screen}>
        <View style={styles.center} testID="state-device-revoked">
          <Text style={styles.title}>设备已撤销</Text>
          <Text style={styles.body}>
            {phase.marker.deviceName
              ? `本机注册设备“${phase.marker.deviceName}”已被撤销，关联会话已失效。`
              : "本机设备已被撤销，关联会话已失效。"}
          </Text>
          <Text style={styles.caption}>撤销时间：{phase.marker.revokedAt}</Text>
          <Button label="重新登录" variant="primary" onPress={() => void handleReLogin()} testID="revoked-relogin" />
        </View>
      </SafeAreaView>
    );
  }

  const notice = phase.kind === "expired" ? "登录会话已失效，请重新登录。" : phase.notice;
  return (
    <LoginScreen
      runtime={runtime}
      authConfig={authConfig}
      notice={notice}
      onLoggedIn={handleLoggedIn}
      onReloadConfig={retryStartup}
    />
  );
}

function LoginScreen(props: {
  runtime: MobileRuntime;
  authConfig: AuthConfig | null;
  notice?: string;
  onLoggedIn: (me: MeResponse) => void;
  onReloadConfig: () => void;
}) {
  const { runtime, authConfig, onLoggedIn } = props;
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (!authConfig) {
    return (
      <SafeAreaView style={styles.screen}>
        <ErrorState error={new Error("尚未读取到服务端认证配置。")} onRetry={props.onReloadConfig} />
      </SafeAreaView>
    );
  }

  const submit = async () => {
    const normalized = email.trim();
    if (!normalized) {
      setError(new Error("请输入登录邮箱。"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await runtime.api.devLogin(normalized);
      const me = await runtime.api.getMe();
      await clearRevokedMarker(runtime.store);
      onLoggedIn(me);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <Text style={styles.title}>OpenDream Cloud</Text>
          <Text style={styles.body}>移动端 P1：仅查看云端权威状态，并在权限允许时完成审批与设备操作。</Text>
          <Text style={styles.caption}>会话 Cookie 由系统网络栈保管；JavaScript 不读取也不保存会话凭据。</Text>
        </View>

        {props.notice ? <Banner message={props.notice} tone="info" testID="login-notice" /> : null}

        {authConfig.dev_login ? (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>开发登录</Text>
            <Text style={styles.caption}>仅当服务端 /auth/config 明确启用 dev_login 时显示；提交真实开发登录请求。</Text>
            <TextInput
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              placeholder="组织账号邮箱"
              value={email}
              onChangeText={setEmail}
              editable={!busy}
              style={styles.input}
              testID="login-email"
            />
            {error ? <ErrorState error={error} title="登录失败" /> : null}
            <Button
              label={busy ? "正在登录…" : "登录"}
              variant="primary"
              disabled={busy}
              onPress={() => void submit()}
              testID="login-submit"
            />
          </View>
        ) : (
          <View style={styles.card} testID="oidc-not-wired">
            <Text style={styles.sectionTitle}>OIDC 登录尚未接入移动端回调</Text>
            <Text style={styles.body}>
              服务端当前未启用开发登录。OIDC 浏览器登录的原生回调和移动端会话交换不在 P1
              范围内，因此此处不会伪造登录成功。
            </Text>
            <Text style={styles.caption}>
              OIDC enabled={String(authConfig.oidc.enabled)} · mode={authConfig.oidc.mode || "unknown"}
            </Text>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function SignedInShell(props: {
  runtime: MobileRuntime;
  me: MeResponse;
  onLogout: () => Promise<void>;
  onDeviceRevoked: (deviceName: string) => Promise<void>;
}) {
  const { runtime, me, onDeviceRevoked } = props;
  const [tab, setTab] = useState<MobileTabKey>("notifications");
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState<unknown>(null);

  const logout = async () => {
    setLogoutBusy(true);
    setLogoutError(null);
    try {
      await props.onLogout();
    } catch (error) {
      setLogoutError(error);
    } finally {
      setLogoutBusy(false);
    }
  };

  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.header}>
        <View style={styles.headerRow}>
          <View style={styles.flex1}>
            <Text style={styles.headerTitle}>{me.active_org.name}</Text>
            <Text style={styles.headerSubtitle}>
              {me.user.display_name || me.user.email} · {roleLabel(me.active_role)}
            </Text>
          </View>
          <Button
            label={logoutBusy ? "退出中…" : "退出"}
            small
            disabled={logoutBusy}
            onPress={() => void logout()}
            testID="logout-button"
          />
        </View>
        {logoutError ? <Banner message={errorMessage(logoutError)} tone="error" testID="logout-error" /> : null}
      </View>

      <View style={styles.flex1}>
        {tab === "notifications" ? <NotificationsScreen api={runtime.api} me={me} /> : null}
        {tab === "tasks" ? <TasksScreen api={runtime.api} me={me} /> : null}
        {tab === "approvals" ? <ApprovalsScreen api={runtime.api} me={me} /> : null}
        {tab === "apps" ? <AppsScreen api={runtime.api} me={me} openUrl={runtime.openUrl} /> : null}
        {tab === "devices" ? (
          <DevicesScreen
            api={runtime.api}
            me={me}
            store={runtime.store}
            defaultDeviceName={runtime.defaultDeviceName}
            onDeviceRevoked={onDeviceRevoked}
          />
        ) : null}
      </View>

      <View style={styles.tabBar}>
        {MOBILE_TABS.map((item) => {
          const active = tab === item.key;
          return (
            <Button
              key={item.key}
              label={item.label}
              small
              variant={active ? "primary" : "ghost"}
              onPress={() => setTab(item.key)}
              testID={`tab-${item.key}`}
              accessibilityLabel={item.label}
            />
          );
        })}
      </View>
    </SafeAreaView>
  );
}
