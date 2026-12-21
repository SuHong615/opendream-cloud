// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = join(ROOT, "dist");
const STAGE_ROOT = join(ROOT, "release-artifacts");
const MIN_ARTIFACT_BYTES = 10 * 1024 * 1024;

const PLATFORMS = {
  "windows-x64": {
    label: "Windows x64",
    artifactName: "opendream-code-windows-x64-unsigned-dev",
    files(version) {
      return [`OpenDreamCode-Setup-${version}-x64-unsigned.exe`];
    },
  },
  macos: {
    label: "macOS x64 + arm64",
    artifactName: "opendream-code-macos-unsigned-dev",
    files(version) {
      return ["x64", "arm64"].flatMap((arch) => [
        `OpenDreamCode-${version}-${arch}-unsigned.dmg`,
        `OpenDreamCode-${version}-${arch}-unsigned.zip`,
      ]);
    },
  },
};

const platformId = process.argv[2];
const platform = PLATFORMS[platformId];
if (!platform) {
  console.error(`Usage: node scripts/collect-artifacts.mjs <${Object.keys(PLATFORMS).join("|")}>`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const expectedFiles = platform.files(pkg.version);
const stageDir = join(STAGE_ROOT, platformId);

const problems = [];
for (const name of expectedFiles) {
  const filePath = join(DIST_DIR, name);
  if (!existsSync(filePath)) {
    problems.push(`missing build output: dist/${name}`);
    continue;
  }
  const size = statSync(filePath).size;
  if (size < MIN_ARTIFACT_BYTES) {
    problems.push(`build output is unexpectedly small (${size} bytes < ${MIN_ARTIFACT_BYTES}): dist/${name}`);
  }
}
if (problems.length > 0) {
  console.error("Artifact verification failed:\n" + problems.map((item) => `- ${item}`).join("\n"));
  process.exit(1);
}

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

const entries = expectedFiles.map((name) => {
  const source = join(DIST_DIR, name);
  const staged = join(stageDir, name);
  copyFileSync(source, staged);
  return { name, bytes: statSync(staged).size, sha256: sha256(staged) };
});

const checksumName = `SHA256SUMS-${platformId}.txt`;
const checksumText = entries.map((entry) => `${entry.sha256}  ${entry.name}`).join("\n") + "\n";
writeFileSync(join(stageDir, checksumName), checksumText, "utf8");

const manifest = {
  schemaVersion: 1,
  productName: pkg.build?.productName || pkg.name,
  version: pkg.version,
  platform: platformId,
  artifactName: platform.artifactName,
  signing: {
    status: "unsigned-dev",
    signed: false,
    notarized: false,
    note: "No Authenticode or Apple Developer ID signing and no notarization.",
  },
  minArtifactBytes: MIN_ARTIFACT_BYTES,
  sourceSha: process.env.BUILD_SOURCE_SHA || process.env.GITHUB_SHA || null,
  workflow: process.env.GITHUB_WORKFLOW || null,
  runId: process.env.GITHUB_RUN_ID || null,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT || null,
  runnerOs: process.env.RUNNER_OS || null,
  generatedAt: new Date().toISOString(),
  files: entries,
  checksumFile: { name: checksumName, sha256: sha256(join(stageDir, checksumName)) },
};
writeFileSync(join(stageDir, "build-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

const summary = [
  `## OpenDream Code unsigned dev build: ${platform.label}`,
  "",
  "- Signing: **unsigned-dev** (no Authenticode, no Apple Developer ID, no notarization)",
  `- Uploaded artifact: \`${platform.artifactName}\``,
  `- Source commit: \`${manifest.sourceSha || "local"}\``,
  "",
  "| File | Size (bytes) | SHA-256 |",
  "| --- | ---: | --- |",
  ...entries.map((entry) => `| \`${entry.name}\` | ${entry.bytes} | \`${entry.sha256}\` |`),
  `| \`${checksumName}\` | ${statSync(join(stageDir, checksumName)).size} | \`${manifest.checksumFile.sha256}\` |`,
  "",
].join("\n");

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary, "utf8");
}
console.log(summary);
