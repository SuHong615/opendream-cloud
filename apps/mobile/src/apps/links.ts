// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import type { DeploymentItem, LightApplication } from "../api/types";

/** Only absolute HTTP(S) URLs without embedded credentials may leave the app through Linking. */
export function isAllowedEntryUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/**
 * Resolves a real entry URL from an app payload or a running deployment. Missing, blank or unsafe
 * values stay null so the UI can display "暂无可用入口" without fabricating a link.
 */
export function resolveAppEntryUrl(
  app: Pick<LightApplication, "id" | "url" | "entry_url">,
  deployments: Pick<DeploymentItem, "app_id" | "status" | "url">[] = [],
): string | null {
  const direct = app.entry_url ?? app.url;
  if (isAllowedEntryUrl(direct)) return direct;
  for (const deployment of deployments) {
    if (deployment.app_id === app.id && deployment.status === "running" && isAllowedEntryUrl(deployment.url)) {
      return deployment.url;
    }
  }
  return null;
}
