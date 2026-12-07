// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { DatabasePort } from "../db/port";

export async function hasActiveWorkspaceTasks(
  db: DatabasePort,
  orgId: string,
  workspaceId: string,
): Promise<number> {
  const row = await db.get<{ count: number | string | null }>(
    `SELECT COUNT(*) AS count FROM workspace_tasks
      WHERE org_id = ? AND workspace_id = ? AND status IN ('queued','running')`,
    [orgId, workspaceId],
  );
  return Number(row?.count ?? 0);
}