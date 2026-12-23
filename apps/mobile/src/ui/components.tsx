// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "./primitives";
import { errorCodeLabel, errorMessage, errorRequestId } from "../api/errors";
import { colors, styles } from "./theme";

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

export function Button(props: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: ButtonVariant;
  testID?: string;
  accessibilityLabel?: string;
  small?: boolean;
}) {
  const variant = props.variant ?? "secondary";
  const variantStyle =
    variant === "primary"
      ? styles.buttonPrimary
      : variant === "danger"
        ? styles.buttonDanger
        : variant === "ghost"
          ? styles.buttonGhost
          : undefined;
  const textVariantStyle =
    variant === "primary"
      ? styles.buttonTextPrimary
      : variant === "danger"
        ? styles.buttonTextDanger
        : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={Boolean(props.disabled)}
      onPress={props.onPress}
      testID={props.testID}
      style={[styles.button, variantStyle, props.small && { paddingVertical: 6, paddingHorizontal: 9 }, props.disabled && styles.buttonDisabled]}
    >
      <Text style={[styles.buttonText, props.small && styles.buttonTextSmall, textVariantStyle]}>{props.label}</Text>
    </Pressable>
  );
}

export function Pill(props: { label: string; tone?: "default" | "danger" | "success" | "warning" | "info" }) {
  const tone = props.tone ?? "default";
  const boxStyle =
    tone === "danger"
      ? styles.pillDanger
      : tone === "success"
        ? styles.pillSuccess
        : tone === "warning"
          ? styles.pillWarning
          : tone === "info"
            ? styles.pillInfo
            : undefined;
  const textStyle =
    tone === "danger"
      ? styles.pillDangerText
      : tone === "success"
        ? styles.pillSuccessText
        : tone === "warning"
          ? styles.pillWarningText
          : tone === "info"
            ? styles.pillInfoText
            : undefined;
  return (
    <View style={[styles.pill, boxStyle]}>
      <Text style={[styles.pillText, textStyle]}>{props.label}</Text>
    </View>
  );
}

export function Banner(props: { message: string; tone?: "info" | "error" | "success" | "warning"; testID?: string }) {
  const tone = props.tone ?? "info";
  const toneStyle =
    tone === "error"
      ? styles.bannerError
      : tone === "success"
        ? styles.bannerSuccess
        : tone === "warning"
          ? styles.bannerWarning
          : undefined;
  return (
    <View style={[styles.banner, toneStyle]} testID={props.testID}>
      <Text style={styles.bannerText}>{props.message}</Text>
    </View>
  );
}

export function LoadingState(props: { label?: string }) {
  return (
    <View style={styles.center} testID="state-loading">
      <ActivityIndicator color={colors.primary} />
      <Text style={styles.caption}>{props.label ?? "正在加载真实数据…"}</Text>
    </View>
  );
}

export function EmptyState(props: { title: string; message?: string; testID?: string }) {
  return (
    <View style={styles.center} testID={props.testID ?? "state-empty"}>
      <Text style={styles.title}>{props.title}</Text>
      {props.message ? <Text style={styles.caption}>{props.message}</Text> : null}
    </View>
  );
}

export function ErrorState(props: { error: unknown; onRetry?: () => void; title?: string }) {
  const requestId = errorRequestId(props.error);
  const code = errorCodeLabel(props.error);
  return (
    <View style={styles.center} testID="state-error">
      <Text style={styles.title}>{props.title ?? "加载失败"}</Text>
      <Text style={styles.body}>{errorMessage(props.error)}</Text>
      {code ? <Text style={styles.caption}>{code}</Text> : null}
      {requestId ? <Text style={styles.caption}>request_id: {requestId}</Text> : null}
      {props.onRetry ? <Button label="重试" onPress={props.onRetry} testID="state-retry" variant="primary" /> : null}
    </View>
  );
}

export function PermissionState(props: { permission?: string; message?: string; testID?: string }) {
  return (
    <View style={styles.center} testID={props.testID ?? "state-permission-denied"}>
      <Text style={styles.title}>权限不足</Text>
      <Text style={styles.body}>{props.message ?? "当前账号没有访问此内容所需的权限。"}</Text>
      {props.permission ? <Text style={styles.caption}>需要权限：{props.permission}</Text> : null}
    </View>
  );
}

export function PermissionFromError(props: { error: unknown; onRetry?: () => void }) {
  const permission =
    props.error && typeof props.error === "object" && "details" in props.error
      ? (props.error as { details?: { permission?: unknown } }).details?.permission
      : undefined;
  return (
    <View>
      <PermissionState
        permission={typeof permission === "string" ? permission : undefined}
        message={errorMessage(props.error)}
      />
      {props.onRetry ? <Button label="重试" onPress={props.onRetry} testID="permission-retry" /> : null}
    </View>
  );
}

export function KeyValue(props: { label: string; value: ReactNode; testID?: string }) {
  return (
    <View style={styles.kvRow} testID={props.testID}>
      <Text style={styles.kvLabel}>{props.label}</Text>
      <Text style={styles.kvValue}>{props.value}</Text>
    </View>
  );
}

export function SectionTitle(props: { children: ReactNode }) {
  return <Text style={styles.sectionTitle}>{props.children}</Text>;
}
