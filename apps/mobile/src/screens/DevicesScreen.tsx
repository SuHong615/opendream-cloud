// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useEffect, useState } from "react";
import type { MobileApi } from "../api/endpoints";
import { errorMessage, isForbiddenError } from "../api/errors";
import type { DeviceItem, DeviceRegisterResponse, MeResponse } from "../api/types";
import { canRegisterDevice, canRevokeDevice } from "../auth/session";
import {
  addSessionDevice,
  readSessionDevices,
  writeSessionDevices,
  type KeyValueStore,
  type SessionDevice,
} from "../auth/storage";
import { useAsyncResource } from "../useAsyncResource";
import {
  Banner,
  Button,
  EmptyState,
  ErrorState,
  KeyValue,
  LoadingState,
  PermissionFromError,
  Pill,
  SectionTitle,
} from "../ui/components";
import { deviceStateLabel, formatDateTime, shortId } from "../ui/format";
import { ScrollView, Text, TextInput, View } from "../ui/primitives";
import { styles } from "../ui/theme";

export function DevicesScreen(props: {
  api: MobileApi;
  me: MeResponse;
  store: KeyValueStore;
  defaultDeviceName: string;
  onDeviceRevoked: (deviceName: string) => Promise<void>;
}) {
  const { api, me, store, onDeviceRevoked } = props;
  const [deviceName, setDeviceName] = useState(props.defaultDeviceName);
  const [localDevices, setLocalDevices] = useState<SessionDevice[]>([]);
  const [pairing, setPairing] = useState<DeviceRegisterResponse | null>(null);
  const [registerBusy, setRegisterBusy] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [actionForbidden, setActionForbidden] = useState<unknown>(null);

  const registerRule = canRegisterDevice(me);
  const { state, reload } = useAsyncResource({
    key: "devices",
    load: (signal) => api.listDevices({ signal }),
  });

  useEffect(() => {
    let active = true;
    void readSessionDevices(store)
      .then((devices) => {
        if (active) setLocalDevices(devices);
      })
      .catch(() => {
        if (active) setLocalDevices([]);
      });
    return () => {
      active = false;
    };
  }, [store]);

  const clearActionState = () => {
    setNotice(null);
    setActionError(null);
    setActionForbidden(null);
  };

  const register = async () => {
    clearActionState();
    setPairing(null);
    const name = deviceName.trim();
    if (!name) {
      setActionError(new Error("请输入设备名称。"));
      return;
    }
    if (name.length > 120) {
      setActionError(new Error("设备名称不能超过 120 个字符。"));
      return;
    }

    setRegisterBusy(true);
    try {
      const result = await api.registerDevice(name);
      setPairing(result);
      try {
        const next = await addSessionDevice(store, {
          id: result.device.id,
          name: result.device.name,
          orgId: result.device.org_id,
          userId: result.device.user_id,
          registeredAt: new Date().toISOString(),
        });
        setLocalDevices(next);
      } catch (error) {
        setActionError(new Error(`设备已注册，但本机注册记录保存失败：${errorMessage(error)}`));
      }
      setNotice(`设备“${result.device.name}”已注册。`);
      reload();
    } catch (error) {
      if (isForbiddenError(error)) setActionForbidden(error);
      else setActionError(error);
    } finally {
      setRegisterBusy(false);
    }
  };

  const revoke = async (device: DeviceItem) => {
    clearActionState();
    setRevokingId(device.id);
    try {
      const result = await api.revokeDevice(device.id);
      const wasRegisteredHere = localDevices.some((item) => item.id === device.id);
      if (wasRegisteredHere) {
        const remaining = localDevices.filter((item) => item.id !== device.id);
        try {
          await writeSessionDevices(store, remaining);
        } catch {
          // The server revocation already succeeded; stale local metadata is never authoritative.
        }
        setLocalDevices(remaining);
        setPairing(null);
        setRevokingId(null);
        await onDeviceRevoked(result.device.name);
        return;
      }
      setNotice(`已撤销设备“${result.device.name}”，服务端同时撤销 ${result.sessions_revoked} 个会话。`);
      reload();
    } catch (error) {
      if (isForbiddenError(error)) setActionForbidden(error);
      else setActionError(error);
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <ScrollView style={styles.flex1} contentContainerStyle={styles.content}>
      <Text style={styles.title}>我的设备</Text>
      <Text style={styles.caption}>
        设备列表由服务端按角色裁剪；管理角色可见租户范围，普通角色仅可见本人设备。
      </Text>

      {notice ? <Banner message={notice} tone="success" testID="devices-notice" /> : null}
      {actionError ? <ErrorState error={actionError} title="设备操作失败" /> : null}
      {actionForbidden ? <PermissionFromError error={actionForbidden} /> : null}

      <View style={styles.card}>
        <SectionTitle>注册本机</SectionTitle>
        {registerRule.allowed ? (
          <>
            <Text style={styles.caption}>
              提交真实 POST /api/v1/devices（platform=mobile）。配对码只显示一次，不写入本地存储。
            </Text>
            <TextInput
              value={deviceName}
              onChangeText={setDeviceName}
              editable={!registerBusy}
              maxLength={120}
              placeholder="设备名称"
              style={styles.input}
              testID="device-name"
            />
            <Button
              label={registerBusy ? "注册中…" : "注册本机"}
              variant="primary"
              disabled={registerBusy}
              onPress={() => void register()}
              testID="device-register"
            />
          </>
        ) : (
          <Text style={styles.caption} testID="device-register-blocked">{registerRule.reason}</Text>
        )}

        {pairing ? (
          <View style={styles.card} testID="pairing-result">
            <Text style={styles.sectionTitle}>一次性配对码</Text>
            <Text style={styles.codeBlock} selectable testID="pairing-code">{pairing.pairing_code}</Text>
            <Text style={styles.caption}>有效期至：{formatDateTime(pairing.pairing_code_expires_at)}</Text>
            <Text style={styles.caption}>
              仅本次显示，离开页面后不会恢复；配对码领取接口不在当前 P1 范围内。
            </Text>
          </View>
        ) : null}
      </View>

      {state.status === "loading" || state.status === "idle" ? <LoadingState label="正在加载设备列表…" /> : null}
      {state.status === "error" ? (
        isForbiddenError(state.error) ? (
          <PermissionFromError error={state.error} onRetry={reload} />
        ) : (
          <ErrorState error={state.error} onRetry={reload} title="设备列表加载失败" />
        )
      ) : null}
      {state.status === "success" && state.data.items.length === 0 ? (
        <EmptyState title="暂无设备" message="云端尚未返回当前可见的设备记录。" />
      ) : null}
      {state.status === "success" && state.data.items.length > 0 ? (
        <View style={styles.stack}>
          <SectionTitle>设备（{state.data.items.length}）</SectionTitle>
          {state.data.items.map((device) => {
            const rule = canRevokeDevice(me, device);
            const registeredHere = localDevices.some((item) => item.id === device.id);
            return (
              <View key={device.id} style={styles.card} testID={`device-${device.id}`}>
                <View style={styles.rowBetween}>
                  <Text style={styles.sectionTitle}>{device.name}</Text>
                  <View style={styles.row}>
                    {registeredHere ? <Pill label="本机注册" tone="info" /> : null}
                    <Pill label={deviceStateLabel(device.state)} tone={device.state === "active" ? "success" : "danger"} />
                  </View>
                </View>
                <KeyValue label="设备 ID" value={device.id} />
                <KeyValue label="平台" value={device.platform} />
                {device.user_id ? (
                  <KeyValue label="用户" value={device.user_id === me.user.id ? `本人（${shortId(device.user_id)}）` : device.user_id} />
                ) : (
                  <KeyValue label="用户" value="本人（服务端未返回用户 ID）" />
                )}
                {device.org_id ? <KeyValue label="组织" value={device.org_id} /> : null}
                <KeyValue label="最近活跃" value={formatDateTime(device.last_seen_at)} />
                <KeyValue label="创建时间" value={formatDateTime(device.created_at)} />
                {device.revoked_at ? <KeyValue label="撤销时间" value={formatDateTime(device.revoked_at)} /> : null}

                {device.state === "active" && rule.allowed ? (
                  <Button
                    label={revokingId === device.id ? "撤销中…" : "撤销设备"}
                    variant="danger"
                    small
                    disabled={revokingId !== null}
                    onPress={() => void revoke(device)}
                    testID={`device-revoke-${device.id}`}
                  />
                ) : null}
                {device.state === "active" && !rule.allowed ? (
                  <Text style={styles.caption} testID={`device-revoke-blocked-${device.id}`}>{rule.reason}</Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </ScrollView>
  );
}
