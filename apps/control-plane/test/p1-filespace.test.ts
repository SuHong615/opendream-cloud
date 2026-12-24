// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { devLogin, headers, setupHarness, type AuthSession, type TestHarness } from "./helpers/app";

let harness: TestHarness;
let app: FastifyInstance;

beforeAll(async () => {
  harness = await setupHarness();
  app = harness.app;
});

afterAll(async () => {
  await harness.close();
});

const email = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

type Role = "org_admin" | "team_admin" | "builder" | "operator" | "viewer" | "auditor";

interface ErrorBody {
  error: { code: string; reason?: string; details?: Record<string, unknown> };
}

async function inviteRole(admin: AuthSession, role: Role): Promise<AuthSession> {
  const address = email(`fs-${role}`);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/organizations/current/members",
    headers: headers(admin),
    payload: { email: address, role },
  });
  expect(response.statusCode).toBe(201);
  return devLogin(app, address);
}

function defaultTeamId(orgId: string): string {
  const row = harness.ctx.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM teams WHERE org_id = ? AND is_default = TRUE LIMIT 1")
    .get(orgId);
  if (!row) throw new Error("default team not found");
  return row.id;
}

async function createSecondTeam(admin: AuthSession): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/teams",
    headers: headers(admin),
    payload: { name: "Second team" },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { id: string }).id;
}

function auditCount(action: string, resourceId?: string): number {
  const row = resourceId
    ? harness.ctx.sqlite
        .query<{ c: number }, [string, string]>("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?")
        .get(action, resourceId)
    : harness.ctx.sqlite
        .query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ?")
        .get(action);
  return Number(row?.c ?? 0);
}

async function createFilespace(
  session: AuthSession,
  teamId: string,
  name = "docs",
): Promise<{ id: string; team_id: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/filespaces",
    headers: headers(session),
    payload: { team_id: teamId, name, description: "test space", retention_days: 30 },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string; team_id: string };
}

async function uploadFile(
  session: AuthSession,
  filespaceId: string,
  path: string,
  content: string,
  contentType?: string,
): Promise<import("fastify").LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: `/api/v1/filespaces/${filespaceId}/files`,
    headers: headers(session),
    payload: { path, content, content_type: contentType, encoding: "utf8" },
  });
}

describe("P1 FileSpace / CloudFile minimal core", () => {
  test("FS-VERTICAL create, list, upload, list-directory, download, soft-delete with audit", async () => {
    const admin = await devLogin(app, email("fs-owner"));
    const teamId = defaultTeamId(admin.orgId);

    const space = await createFilespace(admin, teamId, "docs");
    expect(space.team_id).toBe(teamId);

    const listed = await app.inject({ method: "GET", url: "/api/v1/filespaces", headers: { cookie: admin.cookie } });
    expect(listed.statusCode).toBe(200);
    const page = listed.json() as { items: Array<{ id: string; name: string }>; next_offset: number | null };
    expect(page.items.some((item) => item.id === space.id)).toBe(true);
    expect(page.next_offset).toBeNull();

    const uploaded = await uploadFile(admin, space.id, "reports/q1.md", "hello world", "text/markdown");
    expect(uploaded.statusCode).toBe(201);
    const file = uploaded.json() as {
      id: string;
      path: string;
      name: string;
      is_dir: boolean;
      content_type: string;
      size: number;
      sha256: string;
    };
    expect(file.path).toBe("reports/q1.md");
    expect(file.name).toBe("q1.md");
    expect(file.is_dir).toBe(false);
    expect(file.content_type).toBe("text/markdown");
    expect(file.size).toBe(11);
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/u);

    const dirList = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${space.id}/files?directory=reports`,
      headers: { cookie: admin.cookie },
    });
    expect(dirList.statusCode).toBe(200);
    expect((dirList.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === file.id)).toBe(true);

    const downloaded = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${space.id}/files/${file.id}`,
      headers: { cookie: admin.cookie },
    });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.body).toBe("hello world");
    expect(downloaded.headers["content-type"]).toBe("text/markdown");
    expect(downloaded.headers["content-disposition"]).toBe('attachment; filename="q1.md"');
    expect(downloaded.headers["x-content-type-options"]).toBe("nosniff");
    expect(downloaded.headers["x-content-sha256"]).toBe(file.sha256);

    expect(auditCount("filespace.create", space.id)).toBe(1);
    expect(auditCount("cloudfile.upload", file.id)).toBe(1);
    expect(auditCount("cloudfile.download", file.id)).toBe(1);

    const fileDeleted = await app.inject({
      method: "DELETE",
      url: `/api/v1/filespaces/${space.id}/files/${file.id}`,
      headers: headers(admin),
    });
    expect(fileDeleted.statusCode).toBe(204);
    expect(auditCount("cloudfile.delete", file.id)).toBe(1);

    const afterFileDelete = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${space.id}/files/${file.id}`,
      headers: { cookie: admin.cookie },
    });
    expect(afterFileDelete.statusCode).toBe(404);

    const spaceDeleted = await app.inject({
      method: "DELETE",
      url: `/api/v1/filespaces/${space.id}`,
      headers: headers(admin),
    });
    expect(spaceDeleted.statusCode).toBe(204);
    expect(auditCount("filespace.delete", space.id)).toBe(1);

    const afterSpaceDelete = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${space.id}`,
      headers: { cookie: admin.cookie },
    });
    expect(afterSpaceDelete.statusCode).toBe(404);
  });

  test("FS-ISOLATION cross-tenant ids are always 404", async () => {
    const admin = await devLogin(app, email("fs-xtenant-admin"));
    const other = await devLogin(app, email("fs-xtenant-other"));
    const space = await createFilespace(admin, defaultTeamId(admin.orgId));

    const uploaded = await uploadFile(admin, space.id, "notes.txt", "secret");
    expect(uploaded.statusCode).toBe(201);
    const fileId = (uploaded.json() as { id: string }).id;

    expect(
      (await app.inject({ method: "GET", url: `/api/v1/filespaces/${space.id}`, headers: { cookie: other.cookie } })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "DELETE", url: `/api/v1/filespaces/${space.id}`, headers: headers(other) })).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/filespaces/${space.id}/files`,
          headers: { cookie: other.cookie },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/filespaces/${space.id}/files/${fileId}`,
          headers: { cookie: other.cookie },
        })
      ).statusCode,
    ).toBe(404);
  });

  test("FS-CROSS-TEAM same-tenant cross-team scope is 403 with authz.denied audit", async () => {
    const admin = await devLogin(app, email("fs-xteam-admin"));
    const viewer = await inviteRole(admin, "viewer");
    const builder = await inviteRole(admin, "builder");
    const secondTeam = await createSecondTeam(admin);

    // Filespace lives in a team the viewer/builder are NOT members of.
    const space = await createFilespace(admin, secondTeam, "team-private");

    const viewerRead = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${space.id}`,
      headers: { cookie: viewer.cookie },
    });
    expect(viewerRead.statusCode).toBe(403);
    expect((viewerRead.json() as ErrorBody).error.code).toBe("forbidden");

    const builderWrite = await uploadFile(builder, space.id, "notes.txt", "data");
    expect(builderWrite.statusCode).toBe(403);

    const before = auditCount("authz.denied");
    expect(before).toBeGreaterThanOrEqual(2);
    const deniedRows = harness.ctx.sqlite
      .query<{ detail: string }, [string]>("SELECT detail FROM audit_logs WHERE action = 'authz.denied' AND resource_id = ?")
      .all(space.id);
    expect(deniedRows.length).toBeGreaterThanOrEqual(2);
    expect(deniedRows.every((row) => JSON.parse(row.detail).reason !== undefined)).toBe(true);
  });

  test("FS-VALIDATION rejects traversal, oversized and unsupported content types", async () => {
    const admin = await devLogin(app, email("fs-validation-admin"));
    const space = await createFilespace(admin, defaultTeamId(admin.orgId));

    for (const bad of ["../evil.txt", "/abs.txt", "a\\b.txt", "a//b.txt", ".", "a/./b.txt"]) {
      const response = await uploadFile(admin, space.id, bad, "x");
      expect(response.statusCode).toBe(400);
    }

    const oversized = await uploadFile(admin, space.id, "big.txt", "a".repeat(1_000_001));
    expect(oversized.statusCode).toBe(413);
    expect((oversized.json() as ErrorBody).error.code).toBe("payload_too_large");

    const unsupported = await uploadFile(admin, space.id, "evil.exe", "x", "application/x-msdownload");
    expect(unsupported.statusCode).toBe(415);
    expect((unsupported.json() as ErrorBody).error.code).toBe("unsupported_media_type");
  });

  test("FS-ROLES operator/viewer can read but not write; auditor can read but not delete", async () => {
    const admin = await devLogin(app, email("fs-role-admin"));
    const operator = await inviteRole(admin, "operator");
    const viewer = await inviteRole(admin, "viewer");
    const auditor = await inviteRole(admin, "auditor");
    const space = await createFilespace(admin, defaultTeamId(admin.orgId));

    const operatorList = await app.inject({ method: "GET", url: "/api/v1/filespaces", headers: { cookie: operator.cookie } });
    expect(operatorList.statusCode).toBe(200);
    const operatorUpload = await uploadFile(operator, space.id, "ops.txt", "x");
    expect(operatorUpload.statusCode).toBe(403);

    const viewerList = await app.inject({ method: "GET", url: "/api/v1/filespaces", headers: { cookie: viewer.cookie } });
    expect(viewerList.statusCode).toBe(200);
    const viewerUpload = await uploadFile(viewer, space.id, "view.txt", "x");
    expect(viewerUpload.statusCode).toBe(403);

    const auditorRead = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${space.id}`,
      headers: { cookie: auditor.cookie },
    });
    expect(auditorRead.statusCode).toBe(200);
    const auditorDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/filespaces/${space.id}`,
      headers: headers(auditor),
    });
    expect(auditorDelete.statusCode).toBe(403);
  });

  test("FS-TEAM-SCOPE list filters by accessible teams; team A does not leak team B", async () => {
    const admin = await devLogin(app, email("fs-teamscope-admin"));
    const teamA = defaultTeamId(admin.orgId);
    const teamB = await createSecondTeam(admin);

    const spaceA = await createFilespace(admin, teamA, "team-a-docs");
    const spaceB = await createFilespace(admin, teamB, "team-b-docs");

    // org_admin sees everything.
    const adminList = await app.inject({ method: "GET", url: "/api/v1/filespaces", headers: { cookie: admin.cookie } });
    expect(adminList.statusCode).toBe(200);
    const adminIds = (adminList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(adminIds).toContain(spaceA.id);
    expect(adminIds).toContain(spaceB.id);

    // viewer / team_admin invited through org membership land in the default team (team A) only.
    const viewer = await inviteRole(admin, "viewer");
    const teamAdmin = await inviteRole(admin, "team_admin");
    const auditor = await inviteRole(admin, "auditor");

    const viewerIds = (await (await app.inject({ method: "GET", url: "/api/v1/filespaces", headers: { cookie: viewer.cookie } })).json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(viewerIds).toContain(spaceA.id);
    expect(viewerIds).not.toContain(spaceB.id);

    const teamAdminIds = (await (await app.inject({ method: "GET", url: "/api/v1/filespaces", headers: { cookie: teamAdmin.cookie } })).json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(teamAdminIds).toContain(spaceA.id);
    expect(teamAdminIds).not.toContain(spaceB.id);

    // auditor sees all tenant filespaces (read-only role).
    const auditorIds = (await (await app.inject({ method: "GET", url: "/api/v1/filespaces", headers: { cookie: auditor.cookie } })).json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(auditorIds).toContain(spaceA.id);
    expect(auditorIds).toContain(spaceB.id);

    // team_id query filter cannot override membership: viewer asking for team B gets an empty list.
    const filtered = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces?team_id=${teamB}`,
      headers: { cookie: viewer.cookie },
    });
    expect(filtered.statusCode).toBe(200);
    expect((filtered.json() as { items: Array<{ id: string }> }).items).toEqual([]);
  });

  test("FS-LIKE-PREFIX escapes underscore in directory listings", async () => {
    const admin = await devLogin(app, email("fs-like-admin"));
    const space = await createFilespace(admin, defaultTeamId(admin.orgId));

    await uploadFile(admin, space.id, "a_b.txt", "underscore");
    await uploadFile(admin, space.id, "axb.txt", "plain");

    // `a_` must match the literal underscore (a_b.txt), not act as a single-char wildcard that
    // would also surface axb.txt.
    const underscoreList = await app.inject({
      method: "GET",
      url: `/api/v1/filespaces/${space.id}/files?directory=a_`,
      headers: { cookie: admin.cookie },
    });
    expect(underscoreList.statusCode).toBe(200);
    const underscorePaths = (underscoreList.json() as { items: Array<{ path: string }> }).items.map((item) => item.path);
    expect(underscorePaths).toEqual(["a_b.txt"]);
  });

  test("FS-SOFT-DELETE-RECREATE reuses a soft-deleted name without a unique conflict", async () => {
    const admin = await devLogin(app, email("fs-recreate-admin"));
    const teamId = defaultTeamId(admin.orgId);

    const first = await createFilespace(admin, teamId, "reusable");
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/v1/filespaces/${first.id}`,
      headers: headers(admin),
    });
    expect(deleted.statusCode).toBe(204);

    // Same name in the same team must succeed now that the partial unique index only covers
    // non-deleted rows.
    const second = await app.inject({
      method: "POST",
      url: "/api/v1/filespaces",
      headers: headers(admin),
      payload: { team_id: teamId, name: "reusable", retention_days: 30 },
    });
    expect(second.statusCode).toBe(201);
    expect((second.json() as { id: string }).id).not.toBe(first.id);

    // A live duplicate is still rejected with 409.
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/v1/filespaces",
      headers: headers(admin),
      payload: { team_id: teamId, name: "reusable", retention_days: 30 },
    });
    expect(duplicate.statusCode).toBe(409);
  });
});
