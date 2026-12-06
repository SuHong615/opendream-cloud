// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";

/** Read-only workspace counts used by policy impact previews. */
export async function countActiveWorkspaces(ctx: AppContext, orgId: string): Promise<number> {
  const row = await ctx.dbPort.get<{ c: number | string }>(
    "SELECT COUNT(*) AS c FROM workspaces WHERE org_id = ? AND deleted_at IS NULL",
    [orgId],
  );
  return Number(row?.c ?? 0);
}