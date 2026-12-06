// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import type { AppContext } from "../context";
import { randomId } from "../lib/crypto";

/**
 * P0-M2 identity administration persistence: email domains, per-tenant IdP config, SCIM bearer
 * tokens and IdP group -> role/team mapping. Routes must not contain SQL; this module owns it.
 */
export interface DomainRow {
  id: string;
  org_id: string;
  domain: string;
  verified_at: number | null;
  verification_token: string | null;
  created_at: number;
}

export interface IdpRow {
  org_id: string;
  issuer: string;
  client_id: string;
  client_secret_ref: string | null;
  scopes: string;
  group_claim: string;
  jit_enabled: boolean | number;
  scim_only: boolean | number;
  created_at: number;
  updated_at: number;
}

export interface ScimTokenRow {
  id: string;
  org_id: string;
  label: string | null;
  prefix: string | null;
  created_by: string | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

export interface GroupRoleMapRow {
  id: string;
  org_id: string;
  idp_group: string;
  team_id: string | null;
  role: string;
  created_at: number;
}

export async function listDomains(ctx: AppContext, orgId: string): Promise<DomainRow[]> {
  return ctx.dbPort.all<DomainRow>("SELECT * FROM org_domains WHERE org_id = ? ORDER BY created_at", [orgId]);
}

export async function findDomain(ctx: AppContext, orgId: string, id: string): Promise<DomainRow | undefined> {
  return (await ctx.dbPort.get<DomainRow>("SELECT * FROM org_domains WHERE id = ? AND org_id = ?", [id, orgId])) ?? undefined;
}

export async function createDomain(ctx: AppContext, orgId: string, domain: string, token: string): Promise<string> {
  const id = randomId();
  await ctx.dbPort.run("INSERT INTO org_domains (id, org_id, domain, verification_token, created_at) VALUES (?, ?, ?, ?, ?)", [
    id,
    orgId,
    domain,
    token,
    Date.now(),
  ]);
  return id;
}

export async function verifyDomain(ctx: AppContext, orgId: string, id: string, now = Date.now()): Promise<boolean> {
  const result = await ctx.dbPort.run(
    "UPDATE org_domains SET verified_at = ?, verification_token = NULL WHERE id = ? AND org_id = ?",
    [now, id, orgId],
  );
  return result.changes > 0;
}

export async function deleteDomain(ctx: AppContext, orgId: string, id: string): Promise<boolean> {
  const result = await ctx.dbPort.run("DELETE FROM org_domains WHERE id = ? AND org_id = ?", [id, orgId]);
  return result.changes > 0;
}

export async function getIdpConfigRow(ctx: AppContext, orgId: string): Promise<IdpRow | undefined> {
  return (await ctx.dbPort.get<IdpRow>("SELECT * FROM org_idp_configs WHERE org_id = ?", [orgId])) ?? undefined;
}

export interface UpsertIdpInput {
  issuer: string;
  clientId: string;
  clientSecretRef: string | null;
  scopes: string;
  groupClaim: string;
  jitEnabled: boolean;
  scimOnly: boolean;
}

export async function upsertIdpConfig(ctx: AppContext, orgId: string, input: UpsertIdpInput, createdAt: number): Promise<void> {
  const now = Date.now();
  await ctx.dbPort.run(
    `INSERT INTO org_idp_configs (org_id, issuer, client_id, client_secret_ref, scopes, group_claim, jit_enabled, scim_only, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (org_id) DO UPDATE SET issuer = excluded.issuer, client_id = excluded.client_id,
       client_secret_ref = excluded.client_secret_ref, scopes = excluded.scopes, group_claim = excluded.group_claim,
       jit_enabled = excluded.jit_enabled, scim_only = excluded.scim_only, updated_at = excluded.updated_at`,
    [
      orgId,
      input.issuer,
      input.clientId,
      input.clientSecretRef,
      input.scopes,
      input.groupClaim,
      input.jitEnabled,
      input.scimOnly,
      createdAt,
      now,
    ],
  );
}

export async function deleteIdpConfig(ctx: AppContext, orgId: string): Promise<void> {
  await ctx.dbPort.run("DELETE FROM org_idp_configs WHERE org_id = ?", [orgId]);
}

export async function listScimTokens(ctx: AppContext, orgId: string): Promise<ScimTokenRow[]> {
  return ctx.dbPort.all<ScimTokenRow>("SELECT * FROM scim_tokens WHERE org_id = ? ORDER BY created_at DESC", [orgId]);
}

export async function findScimToken(ctx: AppContext, orgId: string, id: string): Promise<ScimTokenRow | undefined> {
  return (
    (await ctx.dbPort.get<ScimTokenRow>("SELECT * FROM scim_tokens WHERE id = ? AND org_id = ?", [id, orgId])) ?? undefined
  );
}

export async function insertScimToken(
  ctx: AppContext,
  input: { orgId: string; tokenHash: string; prefix: string; label: string | null; createdBy: string; expiresAt: number | null; id?: string },
): Promise<{ id: string; createdAt: number }> {
  const id = input.id ?? randomId();
  const now = Date.now();
  await ctx.dbPort.run(
    "INSERT INTO scim_tokens (id, org_id, token_hash, prefix, label, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [id, input.orgId, input.tokenHash, input.prefix, input.label, input.createdBy, now, input.expiresAt],
  );
  return { id, createdAt: now };
}

export async function rotateScimToken(
  ctx: AppContext,
  input: { orgId: string; previousId: string; tokenHash: string; prefix: string; label: string | null; createdBy: string; expiresAt: number | null },
): Promise<{ id: string; createdAt: number }> {
  const id = randomId();
  const now = Date.now();
  await ctx.dbPort.transaction(async (tx) => {
    await tx.run("UPDATE scim_tokens SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL", [now, input.previousId, input.orgId]);
    await tx.run(
      "INSERT INTO scim_tokens (id, org_id, token_hash, prefix, label, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, input.orgId, input.tokenHash, input.prefix, input.label, input.createdBy, now, input.expiresAt],
    );
  });
  return { id, createdAt: now };
}

export async function revokeScimToken(ctx: AppContext, orgId: string, id: string): Promise<boolean> {
  const result = await ctx.dbPort.run(
    "UPDATE scim_tokens SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL",
    [Date.now(), id, orgId],
  );
  return result.changes > 0;
}

export async function listGroupRoleMap(ctx: AppContext, orgId: string): Promise<GroupRoleMapRow[]> {
  return ctx.dbPort.all<GroupRoleMapRow>("SELECT * FROM group_role_map WHERE org_id = ? ORDER BY idp_group", [orgId]);
}

export async function upsertGroupRoleMap(
  ctx: AppContext,
  input: { orgId: string; idpGroup: string; role: string; teamId: string | null },
): Promise<GroupRoleMapRow> {
  const id = randomId();
  await ctx.dbPort.run(
    `INSERT INTO group_role_map (id, org_id, idp_group, team_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (org_id, idp_group) DO UPDATE SET team_id = excluded.team_id, role = excluded.role`,
    [id, input.orgId, input.idpGroup, input.teamId, input.role, Date.now()],
  );
  return (
    (await ctx.dbPort.get<GroupRoleMapRow>("SELECT * FROM group_role_map WHERE org_id = ? AND idp_group = ?", [
      input.orgId,
      input.idpGroup,
    ])) ?? { id, org_id: input.orgId, idp_group: input.idpGroup, team_id: input.teamId, role: input.role, created_at: Date.now() }
  );
}

export async function deleteGroupRoleMap(ctx: AppContext, orgId: string, idpGroup: string): Promise<boolean> {
  const result = await ctx.dbPort.run("DELETE FROM group_role_map WHERE org_id = ? AND idp_group = ?", [orgId, idpGroup]);
  return result.changes > 0;
}

export async function teamExistsInOrg(ctx: AppContext, orgId: string, teamId: string): Promise<boolean> {
  return (await ctx.dbPort.get<{ id: string }>("SELECT id FROM teams WHERE id = ? AND org_id = ?", [teamId, orgId])) !== null;
}
