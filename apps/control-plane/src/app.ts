// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { AppContext } from "./context";
import type { Env } from "./env";
import { loadEnv } from "./env";
import { openDatabase, type DatabaseHandle } from "./db/client";
import { isPostgresUrl, PostgresPort, SqlitePort, enterTenantScope, type DatabasePort } from "./db/port";
import { closePlatformDatabasePort, withTenantDatabase } from "./db/platform-port";
import { migrate } from "./db/migrate";
import { migratePostgres } from "./db/postgres-migrate";
import { seedDev } from "./db/seed";
import { MockProvisioner } from "./provisioner/mock";
import { K8sProvisioner } from "./provisioner/k8s";
import type { Provisioner } from "./provisioner/types";
import { mockHookTransition, registerWorkspaceRoutes } from "./routes/workspaces";
import { confirmWorkspaceSnapshot } from "./services/workspaces";
import { startWorkspaceIdleSweeper } from "./services/workspace-idle";
import { registerWorkspaceEntitlementRoutes } from "./routes/workspace-entitlements";
import { registerAuthRoutes } from "./routes/auth";
import { registerIdentityAdminRoutes } from "./routes/identity";
import { registerScimRoutes } from "./routes/scim";
import { registerTeamRoutes } from "./routes/teams";
import { registerCapabilityRoutes } from "./routes/capabilities";
import { registerApiKeyRoutes } from "./routes/api-keys";
import { registerModelRoutes } from "./routes/models";
import { registerMcpRoutes } from "./routes/mcp";
import { registerMcpGatewayRoutes } from "./routes/mcp-gateway";
import { registerAppRoutes } from "./routes/apps";
import { registerApplicationDeploymentRoutes } from "./routes/app-deployment";
import { registerTaskRoutes } from "./routes/tasks";
import { registerWorkflowDigitalHumanRoutes } from "./routes/workflow-dh";
import { registerM5Routes } from "./routes/m5";
import { registerAgentWorkforceRoutes } from "./routes/workforce";
import { registerDeviceRoutes } from "./routes/devices";
import { registerFileSpaceRoutes } from "./routes/filespaces";
import { registerNotificationRoutes } from "./routes/notifications";
import { registerApprovalRoutes } from "./routes/approvals";
import { registerExperimentRoutes } from "./routes/experiments";
import { registerSkillRoutes } from "./routes/skills";
import { registerPromptRoutes } from "./routes/prompts";
import { registerBacklogRoutes } from "./routes/backlog";
import { installMetrics } from "./metrics";
import { registerDesktopRoutes } from "./routes/desktop";
import { registerCredentialRoutes } from "./routes/credentials";
import { registerOutboxRoutes } from "./routes/outbox";
import { startOutboxPublisher, stopOutboxPublisher } from "./services/outbox";
import { registerEvalRoutes } from "./routes/eval";
import { registerAuditRoutes } from "./routes/audit";
import { registerUsageRoutes } from "./routes/usage";
import { registerHealthRoutes } from "./routes/health";
import { ApiError } from "./lib/errors";
import { HEADER_REQUEST_ID } from "./lib/constants";
import { flushCookies } from "./lib/http";
import { sha256Hex } from "./lib/crypto";
import { selectDeploymentRunner } from "./deployment/runner";
import { writeOpencodeConfig } from "./services/opencode-config";
import { apiKeyPrefix, parseSession } from "./services/auth";

export interface BuildOptions {
  env?: Env;
  databasePath?: string;
  seed?: boolean;
  quiet?: boolean;
}

export const REGISTERED_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  { method: "POST", path: "/api/v1/auth/dev-login" },
  { method: "GET", path: "/api/v1/auth/login" },
  { method: "GET", path: "/api/v1/auth/callback" },
  { method: "GET", path: "/api/v1/auth/mock-authorize" },
  { method: "POST", path: "/api/v1/auth/refresh" },
  { method: "POST", path: "/api/v1/auth/orgs/:orgId/switch" },
  { method: "GET", path: "/api/v1/me" },
  { method: "POST", path: "/api/v1/auth/logout" },
  { method: "GET", path: "/api/v1/auth/csrf" },
  // P0-M2 tenant identity administration (IdP / domains / SCIM tokens / group mapping)
  { method: "GET", path: "/api/v1/orgs/:orgId/domains" },
  { method: "POST", path: "/api/v1/orgs/:orgId/domains" },
  { method: "POST", path: "/api/v1/orgs/:orgId/domains/:domainId/verify" },
  { method: "DELETE", path: "/api/v1/orgs/:orgId/domains/:domainId" },
  { method: "GET", path: "/api/v1/orgs/:orgId/idp" },
  { method: "PUT", path: "/api/v1/orgs/:orgId/idp" },
  { method: "DELETE", path: "/api/v1/orgs/:orgId/idp" },
  { method: "GET", path: "/api/v1/orgs/:orgId/scim-tokens" },
  { method: "POST", path: "/api/v1/orgs/:orgId/scim-tokens" },
  { method: "POST", path: "/api/v1/orgs/:orgId/scim-tokens/:tokenId/rotate" },
  { method: "DELETE", path: "/api/v1/orgs/:orgId/scim-tokens/:tokenId" },
  { method: "GET", path: "/api/v1/orgs/:orgId/group-role-map" },
  { method: "PUT", path: "/api/v1/orgs/:orgId/group-role-map/:idpGroup" },
  { method: "DELETE", path: "/api/v1/orgs/:orgId/group-role-map/:idpGroup" },
  // P0-M2 teams HTTP API (M1 created the tables only)
  { method: "GET", path: "/api/v1/teams" },
  { method: "POST", path: "/api/v1/teams" },
  { method: "PATCH", path: "/api/v1/teams/:teamId" },
  { method: "DELETE", path: "/api/v1/teams/:teamId" },
  { method: "GET", path: "/api/v1/teams/:teamId/members" },
  { method: "POST", path: "/api/v1/teams/:teamId/members" },
  { method: "DELETE", path: "/api/v1/teams/:teamId/members/:userId" },
  // P0-M3 unified capability catalogue + grants + internal P1 pull surface
  { method: "GET", path: "/api/v1/capabilities" },
  { method: "POST", path: "/api/v1/capabilities" },
  { method: "GET", path: "/api/v1/capabilities/:capabilityId" },
  { method: "PATCH", path: "/api/v1/capabilities/:capabilityId" },
  { method: "POST", path: "/api/v1/capabilities/:capabilityId/versions" },
  { method: "POST", path: "/api/v1/capabilities/:capabilityId/versions/:version/publish" },
  { method: "POST", path: "/api/v1/capabilities/:capabilityId/versions/:version/rollback" },
  { method: "POST", path: "/api/v1/capabilities/:capabilityId/deprecate" },
  { method: "POST", path: "/api/v1/capabilities/:capabilityId/offline" },
  { method: "GET", path: "/api/v1/capability-grants" },
  { method: "POST", path: "/api/v1/capability-grants" },
  { method: "DELETE", path: "/api/v1/capability-grants/:grantId" },
  { method: "GET", path: "/internal/capabilities/changes" },
  { method: "GET", path: "/internal/capabilities/:capabilityId/versions/:version" },
  // P0-M2 SCIM 2.0 provisioning
  { method: "GET", path: "/scim/v2/ServiceProviderConfig" },
  { method: "GET", path: "/scim/v2/Users" },
  { method: "POST", path: "/scim/v2/Users" },
  { method: "GET", path: "/scim/v2/Users/:userId" },
  { method: "PATCH", path: "/scim/v2/Users/:userId" },
  { method: "DELETE", path: "/scim/v2/Users/:userId" },
  { method: "GET", path: "/scim/v2/Groups" },
  { method: "POST", path: "/scim/v2/Groups" },
  { method: "GET", path: "/scim/v2/Groups/:groupId" },
  { method: "PATCH", path: "/scim/v2/Groups/:groupId" },
  { method: "DELETE", path: "/scim/v2/Groups/:groupId" },
  { method: "GET", path: "/api/v1/api-keys" },
  { method: "POST", path: "/api/v1/api-keys" },
  { method: "DELETE", path: "/api/v1/api-keys/:keyId" },
  { method: "GET", path: "/api/v1/model-providers" },
  { method: "POST", path: "/api/v1/model-providers" },
  { method: "PATCH", path: "/api/v1/model-providers/:providerId" },
  { method: "DELETE", path: "/api/v1/model-providers/:providerId" },
  { method: "GET", path: "/api/v1/model-provider-presets" },
  { method: "POST", path: "/api/v1/model-providers/:providerId/test" },
  { method: "POST", path: "/api/v1/model-providers/:providerId/sync" },
  { method: "POST", path: "/api/v1/model-providers/:providerId/activate" },
  { method: "GET", path: "/api/v1/model-config/preview" },
  // v3 MCP锛坮egistry/lifecycle/bindings 杞彂 mcp-hub锛沺olicy/audit 鏈湴锛?
  { method: "GET", path: "/api/v1/mcp-servers" },
  { method: "POST", path: "/api/v1/mcp-servers" },
  { method: "GET", path: "/api/v1/mcp-servers/:serverId" },
  { method: "PATCH", path: "/api/v1/mcp-servers/:serverId" },
  { method: "DELETE", path: "/api/v1/mcp-servers/:serverId" },
  { method: "GET", path: "/api/v1/mcp-servers/:serverId/health" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/health-check" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/submit-review" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/review" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/publish" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/deprecate" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/offline" },
  { method: "GET", path: "/api/v1/mcp-servers/:serverId/versions" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/versions" },
  { method: "GET", path: "/api/v1/mcp-servers/:serverId/versions/:versionId" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/versions/:versionId/review" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/versions/:versionId/publish" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/versions/:versionId/yank" },
  { method: "GET", path: "/api/v1/mcp-servers/:serverId/channels" },
  { method: "PUT", path: "/api/v1/mcp-servers/:serverId/channels/:channel" },
  { method: "GET", path: "/api/v1/mcp-servers/:serverId/tools" },
  { method: "POST", path: "/api/v1/mcp-servers/:serverId/rollback" },
  { method: "GET", path: "/api/v1/mcp-servers/:serverId/tool-policy" },
  { method: "PUT", path: "/api/v1/mcp-servers/:serverId/tool-policy" },
  { method: "GET", path: "/api/v1/mcp-bindings" },
  { method: "POST", path: "/api/v1/mcp-bindings" },
  { method: "DELETE", path: "/api/v1/mcp-bindings/:bindingId" },
  { method: "POST", path: "/api/v1/mcp-bindings/:bindingId/rotate-token" },
  { method: "POST", path: "/api/v1/mcp-bindings/:bindingId/ticket" },
  { method: "GET", path: "/api/v1/mcp-oauth/callback" },
  { method: "GET", path: "/api/v1/mcp-call-logs" },
  // P0-M4c MCP connection / tool / policy / invocation control plane (default deny)
  { method: "GET", path: "/api/v1/mcp/connections" },
  { method: "POST", path: "/api/v1/mcp/connections" },
  { method: "PATCH", path: "/api/v1/mcp/connections/:connectionId" },
  { method: "DELETE", path: "/api/v1/mcp/connections/:connectionId" },
  { method: "POST", path: "/api/v1/mcp/connections/:connectionId/refresh" },
  { method: "GET", path: "/api/v1/mcp/tools" },
  { method: "GET", path: "/api/v1/mcp/tools/:toolId" },
  { method: "PUT", path: "/api/v1/mcp/tools/:toolId/policy" },
  { method: "POST", path: "/api/v1/mcp/tools/:toolId/invoke" },
  // v3 App Center 闂ㄩ潰锛堣矾寰勯€氶厤杞彂 app-center锛汚CL 鍦?app-center锛?
  { method: "GET", path: "/api/v1/apps" },
  { method: "POST", path: "/api/v1/apps" },
  { method: "GET", path: "/api/v1/apps/*" },
  { method: "POST", path: "/api/v1/apps/*" },
  { method: "PATCH", path: "/api/v1/apps/*" },
  { method: "PUT", path: "/api/v1/apps/*" },
  { method: "DELETE", path: "/api/v1/apps/*" },
  // v3 workflow-engine / digital-human 闂ㄩ潰锛堥€氶厤杞彂锛屽叿浣撹矾寰勮 openapi 1.1锛?
  { method: "*", path: "/api/v1/workflows/*" },
  { method: "*", path: "/api/v1/workflow-runs/*" },
  { method: "*", path: "/api/v1/workflow-templates/*" },
  { method: "*", path: "/api/v1/human-tasks/*" },
  { method: "*", path: "/api/v1/workflow-definitions/*" },
  { method: "*", path: "/api/v1/workflow-instances/*" },
  { method: "*", path: "/api/v1/workflow-versions/*" },
  { method: "*", path: "/api/v1/dh/*" },
  // v3 璇勬祴涓績闂ㄩ潰锛坋val-* 閫氶厤杞彂锛沞valuator 涓?MVP extension锛?
  { method: "*", path: "/api/v1/eval-datasets/*" },
  { method: "*", path: "/api/v1/eval-runs/*" },
  { method: "*", path: "/api/v1/eval-evaluators/*" },
  { method: "GET", path: "/api/v1/workflow-service/health" },
  { method: "GET", path: "/api/v1/digital-human/health" },
  // M5 eval 闂ㄩ潰锛坋val.ts锛?
  { method: "*", path: "/api/v1/eval-datasets/*" },
  { method: "*", path: "/api/v1/eval-runs/*" },
  { method: "*", path: "/api/v1/eval-evaluators/*" },
  // M5 observability / organizations锛坢5.ts锛?
  { method: "GET", path: "/api/v1/observability/overview" },
  { method: "GET", path: "/api/v1/observability/timeseries" },
  { method: "GET", path: "/api/v1/organizations/current" },
  { method: "GET", path: "/api/v1/organizations/current/members" },
  { method: "POST", path: "/api/v1/organizations/current/members" },
  { method: "PATCH", path: "/api/v1/organizations/current/members/:memberId" },
  { method: "DELETE", path: "/api/v1/organizations/current/members/:memberId" },
  { method: "GET", path: "/api/v1/organizations/current/quotas" },
  { method: "PUT", path: "/api/v1/organizations/current/quotas" },
  // M5 memory / experience 闂ㄩ潰锛堜唬鐞?MEMORY_URL锛屽叕寮€璺緞锛?
  { method: "*", path: "/api/v1/memories" },
  { method: "*", path: "/api/v1/memories/*" },
  { method: "*", path: "/api/v1/experiences" },
  { method: "*", path: "/api/v1/experiences/*" },
  { method: "GET", path: "/api/v1/models" },
  { method: "GET", path: "/api/v1/models/:modelId" },
  { method: "GET", path: "/api/v1/model-policies" },
  { method: "POST", path: "/api/v1/model-policies" },
  { method: "GET", path: "/api/v1/model-policies/:policyId" },
  { method: "PUT", path: "/api/v1/model-policies/:policyId" },
  { method: "POST", path: "/api/v1/model-policies/:policyId/preview" },
  { method: "GET", path: "/api/v1/workspaces" },
  { method: "POST", path: "/api/v1/workspaces" },
  // P0-M4b2a application, immutable release, runtime profile and deployment controls
  { method: "GET", path: "/api/v1/apps/:id" },
  { method: "PATCH", path: "/api/v1/apps/:id" },
  { method: "GET", path: "/api/v1/apps/:id/releases" },
  { method: "POST", path: "/api/v1/apps/:id/releases" },
  { method: "POST", path: "/api/v1/apps/:id/releases/:releaseId/publish" },
  { method: "POST", path: "/api/v1/apps/:id/releases/:releaseId/deprecate" },
  { method: "GET", path: "/api/v1/runtime-profiles" },
  { method: "POST", path: "/api/v1/runtime-profiles" },
  { method: "PATCH", path: "/api/v1/runtime-profiles/:id" },
  { method: "POST", path: "/api/v1/apps/:id/deployments" },
  { method: "GET", path: "/api/v1/deployments" },
  { method: "GET", path: "/api/v1/deployments/:id" },
  { method: "GET", path: "/api/v1/deployments/:id/events" },
  { method: "POST", path: "/api/v1/deployments/:id/stop" },
  { method: "POST", path: "/api/v1/deployments/:id/rollback" },
  { method: "POST", path: "/api/v1/deployments/:id/delete" },
  { method: "POST", path: "/api/v1/deployments/:id/access-ticket" },
  { method: "GET", path: "/api/v1/app-entitlements" },
  { method: "POST", path: "/api/v1/app-entitlements" },
  { method: "POST", path: "/api/v1/app-entitlements/:id/approve" },
  { method: "POST", path: "/api/v1/app-entitlements/:id/reject" },
  { method: "POST", path: "/api/v1/app-entitlements/:id/revoke" },
  // P1 Task / Run / Artifact control plane
  { method: "POST", path: "/api/v1/tasks" },
  { method: "GET", path: "/api/v1/tasks" },
  { method: "GET", path: "/api/v1/tasks/:id" },
  { method: "POST", path: "/api/v1/tasks/:id/cancel" },
  { method: "POST", path: "/internal/tasks/:id/runs" },
  { method: "POST", path: "/internal/runs/:id/status" },
  { method: "POST", path: "/internal/runs/:id/artifacts" },
  { method: "GET", path: "/api/v1/workspace-entitlements" },
  { method: "POST", path: "/api/v1/workspace-entitlements" },
  { method: "GET", path: "/api/v1/workspace-entitlements/me" },
  { method: "POST", path: "/api/v1/workspace-entitlements/:id/approve" },
  { method: "POST", path: "/api/v1/workspace-entitlements/:id/reject" },
  { method: "POST", path: "/api/v1/workspace-entitlements/:id/revoke" },
  { method: "DELETE", path: "/api/v1/workspace-entitlements/:id" },
  { method: "PATCH", path: "/api/v1/workspace-entitlements/:id" },
  // P0-M6 cross-device minimal loop (device registry, notification feed, approvals)
  { method: "POST", path: "/api/v1/devices" },
  { method: "GET", path: "/api/v1/devices" },
  { method: "POST", path: "/api/v1/devices/:id/revoke" },
  { method: "GET", path: "/api/v1/notifications" },
  { method: "POST", path: "/api/v1/notifications/:id/read" },
  { method: "POST", path: "/api/v1/notifications/read-all" },
  { method: "GET", path: "/api/v1/approvals" },
  { method: "POST", path: "/api/v1/approvals/:id/decision" },
  // P1 FileSpace / CloudFile minimal core
  { method: "POST", path: "/api/v1/filespaces" },
  { method: "GET", path: "/api/v1/filespaces" },
  { method: "GET", path: "/api/v1/filespaces/:filespaceId" },
  { method: "DELETE", path: "/api/v1/filespaces/:filespaceId" },
  { method: "GET", path: "/api/v1/filespaces/:filespaceId/files" },
  { method: "POST", path: "/api/v1/filespaces/:filespaceId/files" },
  { method: "GET", path: "/api/v1/filespaces/:filespaceId/files/:fileId" },
  { method: "DELETE", path: "/api/v1/filespaces/:filespaceId/files/:fileId" },
  { method: "GET", path: "/api/v1/workspaces/me" },
  { method: "POST", path: "/api/v1/workspaces/me/ensure" },
  { method: "GET", path: "/api/v1/workspaces/:workspaceId" },
  { method: "PATCH", path: "/api/v1/workspaces/:workspaceId" },
  { method: "POST", path: "/api/v1/workspaces/:workspaceId/start" },
  { method: "POST", path: "/api/v1/workspaces/:workspaceId/stop" },
  { method: "POST", path: "/api/v1/workspaces/:workspaceId/destroy" },
  { method: "POST", path: "/api/v1/workspaces/:workspaceId/destroy/cancel" },
  { method: "POST", path: "/api/v1/workspaces/:workspaceId/access-ticket" },
  { method: "GET", path: "/api/v1/workspaces/:workspaceId/events" },
  { method: "GET", path: "/api/v1/audit-logs" },
  { method: "GET", path: "/api/v1/usage" },
  { method: "GET", path: "/api/v1/billing/attribution" },
  { method: "POST", path: "/api/v1/usage/ingest" },
  { method: "GET", path: "/api/v1/health" },
  { method: "GET", path: "/healthz" },
  { method: "GET", path: "/readyz" },
];

/**
 * P0-M1 startup contract:
 *   - NODE_ENV=test may use the SQLite adapter (in-memory/temp file) for unit tests.
 *   - Every other mode requires a PostgreSQL DATABASE_URL; the SQLite adapter is never
 *     created outside tests. Migrations use DATABASE_MIGRATION_URL (opencode_platform,
 *     BYPASSRLS) when provided, otherwise DATABASE_URL.
 */
export async function buildApp(options: BuildOptions = {}): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const env = options.env ?? loadEnv();
  const usePostgres = isPostgresUrl(env.DATABASE_URL);
  if (!usePostgres && env.NODE_ENV !== "test") {
    throw new Error("DATABASE_URL must be a postgres:// or postgresql:// URL (SQLite is test-only)");
  }

  let database: DatabaseHandle;
  let dbPort: DatabasePort;
  if (usePostgres) {
    const migrationUrl = env.DATABASE_MIGRATION_URL ?? env.DATABASE_URL!;
    await migratePostgres(migrationUrl);
    dbPort = new PostgresPort(env.DATABASE_URL!);
    database = disabledDatabaseHandle();
  } else {
    const path = options.databasePath ?? env.DATABASE_PATH;
    database = openDatabase(path);
    migrate(database.sqlite);
    dbPort = new SqlitePort(path);
    if (options.seed ?? env.SEED_DEV) {
      seedDev(database.sqlite, env.APIKEY_PEPPER, env.MODEL_SECRET_KEY ?? env.SESSION_SECRET, env.SEED_LEGACY_LITELLM);
    }
  }

  const deploymentRunner = selectDeploymentRunner(env);
  const ctx = {
    env,
    database,
    sqlite: database.sqlite,
    db: database.db,
    dbPort,
    postgres: usePostgres,
    version: "0.1.0-g4",
    provisioner: undefined as unknown as Provisioner,
    deploymentRunner,
  } satisfies AppContext;

  if (env.NODE_ENV === "production" && env.PROVISIONER !== "k8s") {
    throw new Error("production requires PROVISIONER=k8s");
  }
  const provisionerHooks = {
    transition: (workspaceId: string, orgId: string, from: Parameters<typeof mockHookTransition>[3], to: Parameters<typeof mockHookTransition>[4], opts?: Parameters<typeof mockHookTransition>[5]) =>
      mockHookTransition(ctx, workspaceId, orgId, from, to, opts),
    confirmSnapshot: (workspaceId: string, orgId: string, snapshotId: string) =>
      withTenantDatabase(ctx, orgId, (tx) => confirmWorkspaceSnapshot(tx, workspaceId, snapshotId)),
  };
  ctx.provisioner = env.PROVISIONER === "k8s"
    ? new K8sProvisioner()
    : new MockProvisioner(provisionerHooks, env.MOCK_PROVISION_MS);
  const stopIdleSweeper = startWorkspaceIdleSweeper(ctx);

  // 鍚姩鍗冲啓涓€娆?opencode 閰嶇疆锛坈ompose 鍏变韩鍗峰満鏅紝workspace 棣栧惎鍗冲彲鐢紱澶辫触鍙鏃ュ織锛夈€?
  // PostgreSQL 妯″紡涓嬫病鏈夎法绉熸埛鍚姩涓婁笅鏂囷紝閰嶇疆鍦ㄦā鍨嬩腑蹇冨彉鏇存椂鎸?org 鍐欏叆锛岄伩鍏嶈秺鏉冭鍙栥€?
  if (!usePostgres) {
    const firstOrg = database.sqlite
      .query<{ id: string }, []>("SELECT id FROM orgs WHERE status = 'active' ORDER BY created_at LIMIT 1")
      .get();
    await writeOpencodeConfig(ctx, firstOrg?.id ?? "00000000-0000-0000-0000-000000000000");
  }

  const app = Fastify({
    logger: options.quiet === true ? false : { level: process.env.LOG_LEVEL ?? "info" },
    bodyLimit: 1024 * 1024,
    requestIdHeader: HEADER_REQUEST_ID,
    disableRequestLogging: true,
  });

  if (usePostgres) {
    // Every request enters the tenant scope before any handler runs. Session cookies carry
    // the org/user; API keys and desktop tokens only get their narrow bootstrap GUC first
    // and are widened after successful authentication.
    app.addHook("onRequest", async (request) => {
      const payload = parseSession(env, request.headers.cookie);
      if (payload) {
        enterTenantScope({ orgId: payload.org, userId: payload.sub });
        return;
      }
      const authorization = request.headers.authorization;
      if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return;
      const token = authorization.slice("Bearer ".length).trim();
      const prefix = apiKeyPrefix(token);
      if (prefix) {
        enterTenantScope({ apiKeyPrefix: prefix });
        return;
      }
      if (token.startsWith("odc_")) enterTenantScope({ deviceTokenHash: sha256Hex(token) });
    });
  }

  app.addHook("onRequest", async (request, reply) => {
    const id = typeof request.headers[HEADER_REQUEST_ID] === "string" ? request.headers[HEADER_REQUEST_ID] : crypto.randomUUID();
    reply.header(HEADER_REQUEST_ID, id);
  });

  // 鍏佽鏃?body 鐨?POST锛坱est/sync/activate 绛夛級鍦?content-type: application/json 鏃舵寜 {} 澶勭悊
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    const text = typeof body === "string" ? body : String(body ?? "");
    if (text.trim() === "") return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch (error) {
      done(error as Error, undefined);
    }
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    flushCookies(reply);
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    const requestId = typeof request.headers[HEADER_REQUEST_ID] === "string" ? request.headers[HEADER_REQUEST_ID] : crypto.randomUUID();
    if (error instanceof ApiError) {
      return reply.code(error.status).send({
        error: {
          code: error.code,
          ...(error.reason ? { reason: error.reason } : {}),
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
          request_id: requestId,
        },
      });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: "validation_failed",
          message: "request validation failed",
          details: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
          request_id: requestId,
        },
      });
    }
    if (typeof (error as { statusCode?: number }).statusCode === "number" && (error as { statusCode: number }).statusCode < 500) {
      const statusCode = (error as { statusCode: number }).statusCode;
      return reply.code(statusCode).send({
        error: {
          code: "validation_failed",
          message: (error as Error).message,
          request_id: requestId,
        },
      });
    }
    request.log.error({ err: error }, "unhandled request error");
    return reply.code(500).send({
      error: {
        code: "internal_error",
        message: "internal server error",
        request_id: requestId,
      },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send({
      error: {
        code: "not_found",
        message: `Route not found: ${request.method} ${request.url}`,
        request_id: typeof request.headers[HEADER_REQUEST_ID] === "string" ? request.headers[HEADER_REQUEST_ID] : crypto.randomUUID(),
      },
    });
  });

  registerHealthRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerIdentityAdminRoutes(app, ctx);
  registerScimRoutes(app, ctx);
  registerTeamRoutes(app, ctx);
  registerCapabilityRoutes(app, ctx);
  registerApiKeyRoutes(app, ctx);
  registerModelRoutes(app, ctx);
  registerMcpRoutes(app, ctx);
  registerMcpGatewayRoutes(app, ctx);
  registerApplicationDeploymentRoutes(app, ctx);
  registerTaskRoutes(app, ctx);
  registerAppRoutes(app, ctx);
  registerWorkflowDigitalHumanRoutes(app, ctx);
  registerM5Routes(app, ctx);
  registerAgentWorkforceRoutes(app, ctx);
  registerDeviceRoutes(app, ctx);
  registerFileSpaceRoutes(app, ctx);
  registerNotificationRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerExperimentRoutes(app, ctx);
  registerSkillRoutes(app, ctx);
  registerPromptRoutes(app, ctx);
  registerBacklogRoutes(app, ctx);
  registerDesktopRoutes(app, ctx);
  registerCredentialRoutes(app, ctx);
  registerOutboxRoutes(app, ctx);
  registerEvalRoutes(app, ctx);
  registerWorkspaceEntitlementRoutes(app, ctx);
  registerWorkspaceRoutes(app, ctx);
  registerAuditRoutes(app, ctx);
  registerUsageRoutes(app, ctx);
  installMetrics(app, ctx);
  startOutboxPublisher(ctx);

  app.addHook("onClose", async () => {
    stopIdleSweeper();
    await stopOutboxPublisher();
    await closePlatformDatabasePort(ctx);
    await dbPort.close();
    if (!usePostgres) database.sqlite.close();
  });

  return { app, ctx };
}

/**
 * In PostgreSQL mode there is deliberately no SQLite handle. Tests still use the SQLite
 * adapter, but production code that accidentally reaches `ctx.sqlite` must fail loudly
 * instead of silently writing to an empty local database.
 */
function disabledDatabaseHandle(): DatabaseHandle {
  const fail = (): never => {
    throw new Error("ctx.sqlite is disabled in PostgreSQL mode; use ctx.dbPort");
  };
  const sqlite = new Proxy({} as Record<string, unknown>, { get: fail }) as unknown as DatabaseHandle["sqlite"];
  return { sqlite, db: {} as DatabaseHandle["db"], path: ":postgres:" };
}
