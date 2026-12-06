#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
/**
 * Deployment configuration gate.
 *
 * Dependency-free static checks for every deploy path that can start the
 * control-plane. The checks are intentionally text based so this script runs
 * with both `node` and `bun` without requiring a new package.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY_ROOT = join(ROOT, "deploy");
const ENVIRONMENTS = new Set(["development", "staging", "production", "test"]);
const SUPERUSER_ROLES = new Set(["postgres", "opencode", "test", "root"]);
const SENSITIVE_KEYS = ["SESSION_SECRET", "APIKEY_PEPPER", "TICKET_SECRET", "MEMORY_API_KEY", "MODEL_SECRET_KEY"];
const REQUIRED_FILES = [
  "deploy/ack/control-plane-incluster.yaml",
  "deploy/kind/30-data-plane.yaml",
  "deploy/helm/opendream-cloud/values.yaml",
  "deploy/helm/opendream-cloud/values-dev.yaml",
  "deploy/helm/opendream-cloud/values-ha.yaml",
  "deploy/helm/opendream-cloud/templates/control-plane.yaml",
  "deploy/helm/opendream-cloud/templates/_helpers.tpl",
  "deploy/onprem/k8s/control-plane-ha.yaml",
  "deploy/onprem/README.md",
  "deploy/onprem/helmfile.yaml",
  "deploy/local/docker-compose.yml",
];
const REQUIRED_CONTROL_PLANE_SOURCES = [
  "deploy/ack/control-plane-incluster.yaml",
  "deploy/kind/30-data-plane.yaml",
  "deploy/helm/opendream-cloud/templates/control-plane.yaml",
  "deploy/onprem/k8s/control-plane-ha.yaml",
  "deploy/local/docker-compose.yml",
];

const problems = [];
const notes = [];
const validatedSources = new Set();

const rel = (file) => relative(ROOT, file).replaceAll("\\", "/");
const fail = (file, message) => problems.push(`${typeof file === "string" ? file : rel(file)}: ${message}`);
const ok = (message) => notes.push(message);

function read(relPath) {
  const abs = join(ROOT, relPath);
  return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      walk(abs, out);
    } else {
      out.push(abs);
    }
  }
  return out;
}

function stripYamlComments(text) {
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[ \t])#.*$/, "$1"))
    .join("\n");
}

function linesOf(text) {
  return stripYamlComments(text).split(/\r?\n/);
}

function indentOf(line) {
  return (/^[ \t]*/.exec(line)?.[0] ?? "").replaceAll("\t", "  ").length;
}

function blockAfter(lines, index) {
  const indent = indentOf(lines[index]);
  let end = index + 1;
  while (end < lines.length) {
    if (lines[end].trim() !== "" && indentOf(lines[end]) <= indent) break;
    end += 1;
  }
  return lines.slice(index + 1, end);
}

function yamlSection(text, key, baseIndent = 0) {
  const lines = linesOf(text);
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (let index = 0; index < lines.length; index += 1) {
    if (indentOf(lines[index]) !== baseIndent) continue;
    const match = new RegExp(`^\\s*${escaped}:\\s*(.*)$`).exec(lines[index]);
    if (!match) continue;
    return {
      inline: match[1].trim(),
      lines: blockAfter(lines, index),
      index,
      indent: baseIndent,
    };
  }
  return undefined;
}

function findPathNode(text, path) {
  const lines = linesOf(text);
  let start = 0;
  let end = lines.length;
  let minIndent = 0;
  let node;

  for (const key of path) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let found = -1;
    for (let index = start; index < end; index += 1) {
      if (indentOf(lines[index]) < minIndent) continue;
      if (new RegExp(`^\\s*${escaped}:\\s*(.*)$`).test(lines[index])) {
        found = index;
        break;
      }
    }
    if (found < 0) return undefined;
    const indent = indentOf(lines[found]);
    const valueMatch = new RegExp(`^\\s*${escaped}:\\s*(.*)$`).exec(lines[found]);
    const block = blockAfter(lines, found);
    node = { index: found, indent, value: valueMatch?.[1]?.trim() ?? "", block, lines };
    start = found + 1;
    end = node.index + 1 + block.length;
    minIndent = indent + 1;
  }
  return node;
}

function unquote(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1);
  }
  return trimmed;
}

function yamlPathScalar(text, path) {
  const node = findPathNode(text, path);
  if (!node) return undefined;
  if (node.value) return unquote(node.value);
  const valueNode = yamlSection(node.block.join("\n"), "value", node.indent + 1);
  return valueNode?.inline ? unquote(valueNode.inline) : undefined;
}

function parseMappingFromBlock(block) {
  const lines = block.filter((line) => line.trim() !== "");
  if (lines.length === 0) return {};
  const childIndent = Math.min(...lines.map(indentOf));
  const result = {};
  for (const line of lines) {
    if (indentOf(line) !== childIndent) continue;
    const match = /^\s*([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (match) result[match[1]] = unquote(match[2]);
  }
  return result;
}

function yamlPathMap(text, path) {
  const node = findPathNode(text, path);
  return node ? parseMappingFromBlock(node.block) : {};
}

function yamlDocuments(text) {
  return stripYamlComments(text)
    .split(/^\s*---\s*$/m)
    .filter((doc) => doc.trim() !== "");
}

function kindOf(doc) {
  return /^\s*kind:\s*["']?([^"'\s]+)["']?\s*$/m.exec(doc)?.[1];
}

function metadataName(doc) {
  const section = yamlSection(doc, "metadata", 0);
  if (section) {
    for (const line of section.lines) {
      const match = /^\s+name:\s*(?:"([^"]+)"|'([^']+)'|([^,\s}]+))/.exec(line);
      if (match) return match[1] ?? match[2] ?? match[3];
    }
  }
  return /^\s*metadata:\s*\{[^}]*\bname:\s*(?:"([^"]+)"|'([^']+)'|([^,\s}]+))/m.exec(doc)?.slice(1).find(Boolean);
}

function metadataAnnotation(doc, key) {
  const section = yamlSection(doc, "metadata", 0);
  if (!section) return undefined;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const line of section.lines) {
    const match = new RegExp(`^\\s*${escaped}:\\s*(?:"([^"]*)"|'([^']*)'|([^\\s}]+))`).exec(line);
    if (match) return match[1] ?? match[2] ?? match[3];
  }
  return undefined;
}

function parseKubeEnv(doc) {
  const text = stripYamlComments(doc);
  const env = {};
  const inline = /(?:^|[{,]\s*)name:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*,\s*value:\s*(?:"([^"]*)"|'([^']*)'|([^,}\s]+))/g;
  for (const match of text.matchAll(inline)) env[match[1]] = unquote(match[2] ?? match[3] ?? match[4]);

  const block = /^\s*-\s+name:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*\r?\n\s+value:\s*(?:"([^"]*)"|'([^']*)'|([^\r\n]+))/gm;
  for (const match of text.matchAll(block)) env[match[1]] = unquote(match[2] ?? match[3] ?? match[4]);
  return env;
}

function envFromSecretNames(doc) {
  const lines = linesOf(doc);
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*envFrom:\s*(.*)$/.exec(lines[index]);
    if (!match) continue;
    const combined = [match[1], ...blockAfter(lines, index)].join("\n");
    const names = [];
    const inlineRef = /secretRef:\s*\{[^}]*\bname:\s*["']?([^,"'}\s]+)/g;
    for (const ref of combined.matchAll(inlineRef)) names.push(ref[1]);
    const blockRef = /secretRef:\s*\r?\n\s+name:\s*["']?([^"'\s]+)/g;
    for (const ref of combined.matchAll(blockRef)) names.push(ref[1]);
    if (names.length > 0) return [...new Set(names)];
  }
  return [];
}

function secretValues(doc) {
  const values = {};
  for (const field of ["stringData", "data"]) {
    const section = yamlSection(doc, field, 0);
    if (!section) continue;
    Object.assign(values, parseMappingFromBlock(section.lines));
  }
  return values;
}

function isControlPlaneWorkload(doc) {
  if (!["Deployment", "StatefulSet", "DaemonSet", "Pod", "Job", "CronJob", "ReplicaSet"].includes(kindOf(doc))) return false;
  return metadataName(doc) === "control-plane";
}

function isEnabled(value) {
  return ["1", "true", "yes", "on"].includes(unquote(value).toLowerCase());
}

function databaseRole(url) {
  const raw = unquote(url);
  if (!raw || raw.includes("{{") || raw.includes("${")) return undefined;
  try {
    const parsed = new URL(raw);
    return decodeURIComponent(parsed.username);
  } catch {
    return undefined;
  }
}

function validateDatabaseEnv(source, env, { roleHint, requireDatabaseRole = true } = {}) {
  if (env.DATABASE_URL !== undefined) {
    const role = databaseRole(env.DATABASE_URL);
    if (role !== "opencode_app") fail(source, `DATABASE_URL must use opencode_app (found ${role ?? "unparseable URL"})`);
  } else if (requireDatabaseRole && roleHint !== undefined) {
    if (roleHint !== "opencode_app") fail(source, `databaseRole annotation must be opencode_app (found ${roleHint || "empty"})`);
  } else if (requireDatabaseRole) {
    fail(source, "DATABASE_URL role is not verifiable; use opencode_app or annotate opendream.cloud/database-role: opencode_app");
  }

  for (const [key, value] of Object.entries(env)) {
    if (!/^(DATABASE|POSTGRES)_.*URL$/.test(key) || key === "DATABASE_URL") continue;
    const role = databaseRole(value);
    if (!role) {
      fail(source, `${key} must be a parseable PostgreSQL URL`);
      continue;
    }
    if (key === "DATABASE_PLATFORM_URL" && role !== "opencode_platform") {
      fail(source, `DATABASE_PLATFORM_URL must use opencode_platform (found ${role})`);
    } else if (SUPERUSER_ROLES.has(role) && !/(MIGRATION|TEST)/.test(key)) {
      fail(source, `${key} must not use superuser role ${role}; superusers are limited to migration/test paths`);
    } else if (key === "DATABASE_MIGRATION_URL" && role === "opencode_app") {
      fail(source, "DATABASE_MIGRATION_URL must not use the request-serving opencode_app role");
    }
  }
}

function validateEnvPolicy(source, env, options = {}) {
  const nodeEnv = unquote(env.NODE_ENV).toLowerCase();
  if (!nodeEnv) fail(source, "missing NODE_ENV for control-plane");
  else if (!ENVIRONMENTS.has(nodeEnv)) {
    fail(source, `NODE_ENV must be one of ${[...ENVIRONMENTS].join(", ")} (found ${nodeEnv})`);
  }
  if (nodeEnv === "production") {
    if (isEnabled(env.ALLOW_DEV_LOGIN)) fail(source, "ALLOW_DEV_LOGIN must not be enabled when NODE_ENV=production");
    if (isEnabled(env.OIDC_MOCK)) fail(source, "OIDC_MOCK must not be enabled when NODE_ENV=production");
  }
  validateDatabaseEnv(source, env, options);
}

function requireHelmAuthFlag(source, env, key, expected) {
  const actual = unquote(env[key]);
  if (actual !== expected) {
    const policy = expected === "1" ? "enabled only by values-dev.yaml" : "disabled outside values-dev.yaml";
    fail(source, `${key} must be "${expected}" (${policy}; found ${actual || "missing"})`);
  }
}

function validateDirectSecrets(source, directEnv, localDevelopment = false) {
  if (localDevelopment) return;
  for (const key of SENSITIVE_KEYS) {
    if (directEnv[key] !== undefined) fail(source, `${key} must come from a Secret, not an inline Deployment env value`);
  }
}

function validateKubeControlPlane(file, doc, secrets) {
  const source = rel(file);
  const directEnv = parseKubeEnv(doc);
  const env = {};
  for (const secretName of envFromSecretNames(doc)) {
    Object.assign(env, secrets.get(secretName) ?? {});
  }
  Object.assign(env, directEnv);
  const roleHint = metadataAnnotation(doc, "opendream.cloud/database-role");
  validateDirectSecrets(source, directEnv);
  validateEnvPolicy(source, env, { roleHint });
  if (env.DATABASE_URL !== undefined || roleHint === "opencode_app") validatedSources.add(source);
}

function validateComposeControlPlane(file, text) {
  const source = rel(file);
  const lines = linesOf(text);
  let serviceIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^  control-plane:\s*$/.test(lines[index])) {
      serviceIndex = index;
      break;
    }
  }
  if (serviceIndex < 0) {
    fail(source, "missing control-plane service");
    return;
  }

  let serviceEnd = serviceIndex + 1;
  while (serviceEnd < lines.length) {
    if (/^  [A-Za-z0-9_.-]+:\s*$/.test(lines[serviceEnd])) break;
    serviceEnd += 1;
  }
  const serviceLines = lines.slice(serviceIndex + 1, serviceEnd);
  let envIndex = -1;
  for (let index = 0; index < serviceLines.length; index += 1) {
    if (/^    environment:\s*$/.test(serviceLines[index])) {
      envIndex = index;
      break;
    }
  }
  if (envIndex < 0) {
    fail(source, "control-plane.environment is missing");
    return;
  }
  const envLines = [];
  for (let index = envIndex + 1; index < serviceLines.length; index += 1) {
    if (serviceLines[index].trim() !== "" && indentOf(serviceLines[index]) <= 4) break;
    envLines.push(serviceLines[index]);
  }
  const env = parseMappingFromBlock(envLines);
  validateEnvPolicy(source, env);
  validateDirectSecrets(source, env, unquote(env.NODE_ENV).toLowerCase() === "development");
  validatedSources.add(source);
}

function nodeEnvMapping(helperText, environment) {
  const mappings = new Map();
  const branch = /\{\{-\s*(?:else\s+)?if eq \$environment "([^"]+)"\s*-\}\}\s*([A-Za-z][A-Za-z0-9_-]*)/g;
  for (const match of helperText.matchAll(branch)) mappings.set(match[1], match[2]);
  return mappings.get(environment) ?? environment;
}

function validateHelm() {
  const valuesFile = "deploy/helm/opendream-cloud/values.yaml";
  const devFile = "deploy/helm/opendream-cloud/values-dev.yaml";
  const overlayFile = "deploy/helm/opendream-cloud/values-ha.yaml";
  const templateFile = "deploy/helm/opendream-cloud/templates/control-plane.yaml";
  const helperFile = "deploy/helm/opendream-cloud/templates/_helpers.tpl";
  const values = read(valuesFile);
  const dev = read(devFile);
  const overlay = read(overlayFile);
  const template = read(templateFile);
  const helper = read(helperFile);
  if ([values, dev, overlay, template, helper].some((value) => value === undefined)) return;

  const baseEnvironment = yamlPathScalar(values, ["global", "environment"]);
  const devEnvironment = yamlPathScalar(dev, ["global", "environment"]);
  const overlayEnvironment = yamlPathScalar(overlay, ["global", "environment"]);
  const baseEnv = yamlPathMap(values, ["controlPlane", "env"]);
  const devEnv = yamlPathMap(dev, ["controlPlane", "env"]);
  const overlayEnv = yamlPathMap(overlay, ["controlPlane", "env"]);

  if (devEnvironment !== "dev") fail(devFile, "values-dev.yaml must explicitly set global.environment: dev");
  if (overlayEnvironment !== "production") fail(overlayFile, "values-ha.yaml must explicitly set global.environment: production");
  if (!/include\s+"opendream-cloud\.nodeEnv"/.test(template)) {
    fail(templateFile, "NODE_ENV must render through the opendream-cloud.nodeEnv helper");
  }
  if (/NODE_ENV\s*=\s*dev\b/.test(template) || /name:\s*NODE_ENV[^\n]*\bvalue:\s*dev\b/.test(template)) {
    fail(templateFile, "rendered control-plane env must not emit NODE_ENV=dev");
  }
  if (nodeEnvMapping(helper, "dev") !== "development") fail(helperFile, "nodeEnv helper must map dev to development");
  if (nodeEnvMapping(helper, "prod") !== "production") fail(helperFile, "nodeEnv helper must map prod to production");
  if (nodeEnvMapping(helper, "staging") !== "staging") fail(helperFile, "nodeEnv helper must preserve staging");
  if (nodeEnvMapping(helper, "production") !== "production") fail(helperFile, "nodeEnv helper must preserve production");

  if (!/include\s+"opendream-cloud\.validateAuthOverlay"/.test(template)) {
    fail(templateFile, "control-plane template must invoke the validateAuthOverlay guard");
  }
  if (!/define\s+"opendream-cloud\.validateAuthOverlay"/.test(helper)) {
    fail(helperFile, "missing validateAuthOverlay helper");
  }
  if (!/\bfail\b/.test(helper) || !/ALLOW_DEV_LOGIN/.test(helper) || !/OIDC_MOCK/.test(helper) || !/ne \$environment "dev"/.test(helper)) {
    fail(helperFile, "validateAuthOverlay must fail when dev auth flags are enabled outside global.environment=dev");
  }

  requireHelmAuthFlag(valuesFile, baseEnv, "ALLOW_DEV_LOGIN", "0");
  requireHelmAuthFlag(valuesFile, baseEnv, "OIDC_MOCK", "0");
  requireHelmAuthFlag(overlayFile, overlayEnv, "ALLOW_DEV_LOGIN", "0");
  requireHelmAuthFlag(overlayFile, overlayEnv, "OIDC_MOCK", "0");
  requireHelmAuthFlag(devFile, devEnv, "ALLOW_DEV_LOGIN", "1");
  requireHelmAuthFlag(devFile, devEnv, "OIDC_MOCK", "1");

  const helmDir = join(ROOT, "deploy/helm/opendream-cloud");
  const helmValueFiles = readdirSync(helmDir)
    .filter((name) => /^values(?:-[A-Za-z0-9_.-]+)?\.ya?ml$/.test(name))
    .map((name) => join(helmDir, name));
  for (const file of helmValueFiles) {
    const source = rel(file);
    if (source === devFile) continue;
    const env = yamlPathMap(readFileSync(file, "utf8"), ["controlPlane", "env"]);
    for (const key of ["ALLOW_DEV_LOGIN", "OIDC_MOCK"]) {
      if (isEnabled(env[key])) fail(source, `${key}=1 is only allowed in ${devFile}`);
    }
  }

  const baseRenderedEnv = { ...baseEnv, NODE_ENV: nodeEnvMapping(helper, baseEnvironment ?? "development") };
  const devRenderedEnv = {
    ...baseEnv,
    ...devEnv,
    NODE_ENV: nodeEnvMapping(helper, devEnvironment ?? baseEnvironment ?? "development"),
  };
  const haRenderedEnv = {
    ...baseEnv,
    ...overlayEnv,
    NODE_ENV: nodeEnvMapping(helper, overlayEnvironment ?? baseEnvironment ?? "development"),
  };
  validateEnvPolicy(valuesFile, baseRenderedEnv, { roleHint: yamlPathScalar(values, ["controlPlane", "databaseRole"]) });
  validateEnvPolicy(devFile, devRenderedEnv, { roleHint: yamlPathScalar(dev, ["controlPlane", "databaseRole"]) ?? yamlPathScalar(values, ["controlPlane", "databaseRole"]) });
  validateEnvPolicy(overlayFile, haRenderedEnv, { roleHint: yamlPathScalar(overlay, ["controlPlane", "databaseRole"]) ?? yamlPathScalar(values, ["controlPlane", "databaseRole"]) });
  if (!/opendream\.cloud\/database-role:\s*\{\{\s*\.Values\.controlPlane\.databaseRole/.test(template)) {
    fail(templateFile, "control-plane Deployment must expose .Values.controlPlane.databaseRole as an annotation");
  }
  validatedSources.add(templateFile);
}

function validateLocalDockerfile() {
  const file = "deploy/local/Dockerfile.control-plane";
  const text = read(file);
  if (text === undefined) return;
  const match = /^ENV\s+.*\bNODE_ENV=([^\s]+)/m.exec(text);
  if (!match) fail(file, "missing NODE_ENV");
  else validateEnvPolicy(file, { NODE_ENV: unquote(match[1]) }, { requireDatabaseRole: false });
}

function validateOnpremReferences() {
  const helmfileFile = "deploy/onprem/helmfile.yaml";
  const helmfile = read(helmfileFile);
  if (helmfile !== undefined) {
    if (!/chart:\s*\.\.\/helm\/opendream-cloud/.test(helmfile)) fail(helmfileFile, "must deploy deploy/helm/opendream-cloud");
    if (!/values-ha\.yaml/.test(helmfile)) fail(helmfileFile, "must apply values-ha.yaml so NODE_ENV resolves to production");
  }

  const readmeFile = "deploy/onprem/README.md";
  const readme = read(readmeFile);
  if (readme !== undefined) {
    if (!/DATABASE_URL=['"]?postgresql:\/\/opencode_app[:@/]/.test(readme)) {
      fail(readmeFile, "must document DATABASE_URL with opencode_app");
    }
    if (!/DATABASE_MIGRATION_URL=['"]?postgresql:\/\/opencode_platform[:@/]/.test(readme)) {
      fail(readmeFile, "must document DATABASE_MIGRATION_URL with opencode_platform");
    }
  }
}

const allDeployFiles = walk(DEPLOY_ROOT);
const deploymentPaths = allDeployFiles
  .filter((file) => /\.(?:ya?ml)$/i.test(file) || /(?:^|[\\/])Dockerfile\.control-plane$/.test(file))
  .sort((a, b) => rel(a).localeCompare(rel(b)));

console.log(`[validate-deploy] discovered ${deploymentPaths.length} deployment paths:`);
for (const file of deploymentPaths) console.log(`  - ${rel(file)}`);

if (allDeployFiles.length === 0) fail("deploy", "no deployment files found");
for (const required of REQUIRED_FILES) {
  if (!existsSync(join(ROOT, required))) fail(required, "required deployment path is missing");
}

const yamlFiles = allDeployFiles.filter((file) => /\.(?:ya?ml)$/i.test(file));
if (yamlFiles.length === 0) fail("deploy", "no YAML deployment manifests found");

for (const file of yamlFiles) {
  const text = readFileSync(file, "utf8");
  if (text.includes("{{")) continue;
  const docs = yamlDocuments(text);
  const secrets = new Map();
  for (const doc of docs) {
    if (kindOf(doc) === "Secret") {
      const name = metadataName(doc);
      if (name) secrets.set(name, secretValues(doc));
    }
  }
  for (const doc of docs) {
    if (isControlPlaneWorkload(doc)) validateKubeControlPlane(file, doc, secrets);
  }
}
validateHelm();
const composeFile = join(ROOT, "deploy/local/docker-compose.yml");
if (existsSync(composeFile)) validateComposeControlPlane(composeFile, readFileSync(composeFile, "utf8"));
validateLocalDockerfile();
validateOnpremReferences();

const kindFile = "deploy/kind/30-data-plane.yaml";
const kind = read(kindFile);
if (kind !== undefined) {
  if (!/CREATE ROLE opencode_app LOGIN NOBYPASSRLS/.test(kind)) fail(kindFile, "bootstrap must create opencode_app NOBYPASSRLS");
  if (!/CREATE ROLE opencode_platform LOGIN BYPASSRLS/.test(kind)) fail(kindFile, "bootstrap must create opencode_platform BYPASSRLS");
}

for (const source of REQUIRED_CONTROL_PLANE_SOURCES) {
  if (!validatedSources.has(source)) fail(source, "no validated control-plane environment found");
}

for (const note of notes) console.log(`[validate-deploy] ok: ${note}`);
if (problems.length > 0) {
  console.error(`\n[validate-deploy] FAILED (${problems.length}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log("[validate-deploy] PASS: all discovered control-plane deployment paths satisfy environment, dev-login overlay, OIDC mock, and database-role gates.");
