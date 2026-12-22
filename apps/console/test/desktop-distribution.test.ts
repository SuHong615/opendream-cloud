// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DESKTOP_ARTIFACT_RETENTION_DAYS,
  DESKTOP_BUILD_TARGETS,
  DESKTOP_BUILD_WORKFLOW_FILE,
  DESKTOP_BUILD_WORKFLOW_URL,
  DESKTOP_P1_SCOPE,
  DESKTOP_PUBLIC_STATIC_DOWNLOAD_AVAILABLE,
  DESKTOP_RELEASE_VERSION,
  DESKTOP_SIGNING_STATUS,
  DESKTOP_UNCOVERED_ITEMS,
} from "../lib/desktop-distribution";

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(CONSOLE_ROOT, "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), "utf8");
}

function collectTestTargets(directory: string, pattern: RegExp): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectTestTargets(entryPath, pattern));
    else if (pattern.test(entry.name)) files.push(entryPath);
  }
  return files;
}

interface DesktopTarget {
  target: string;
  arch?: string[];
}

interface DesktopPackage {
  name: string;
  version: string;
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  build: {
    productName: string;
    asar?: boolean;
    beforeBuild?: string;
    directories?: { output?: string };
    files?: string[];
    win?: {
      target?: DesktopTarget[];
      icon?: string;
      signExecutable?: boolean;
      forceCodeSigning?: boolean;
      artifactName?: string;
    };
    nsis?: Record<string, unknown>;
    mac?: {
      target?: DesktopTarget[];
      icon?: string;
      identity?: string | null;
      hardenedRuntime?: boolean;
      gatekeeperAssess?: boolean;
      notarize?: boolean;
      forceCodeSigning?: boolean;
      artifactName?: string;
    };
    dmg?: { title?: string; sign?: boolean; writeUpdateInfo?: boolean };
  };
}

const pkg = JSON.parse(readRepoFile("apps/desktop/package.json")) as DesktopPackage;

function expandArtifactTemplate(template: string, values: { version: string; arch: string; ext: string }): string {
  return template
    .replaceAll("${version}", values.version)
    .replaceAll("${arch}", values.arch)
    .replaceAll("${ext}", values.ext);
}

function targetArchs(targets: DesktopTarget[] | undefined, targetName: string): string[] {
  return (targets ?? []).filter((item) => item.target === targetName).flatMap((item) => item.arch ?? []);
}

describe("desktop distribution packaging", () => {
  test("package defines unsigned Windows NSIS and macOS dmg/zip targets for real installers", () => {
    expect(pkg.build.productName).toBe("OpenDream Code");
    expect(pkg.version).toBe(DESKTOP_RELEASE_VERSION);
    expect(pkg.build.asar).toBe(true);
    expect(pkg.build.directories?.output).toBe("dist");
    expect(pkg.build.files).toEqual(["main.cjs", "preload.cjs", "engine.cjs", "renderer/**"]);

    expect(pkg.scripts["dist:win"]).toContain("electron-builder --win nsis");
    expect(pkg.scripts["dist:win"]).toContain("--x64");
    expect(pkg.scripts["dist:win"]).toContain("--publish never");
    expect(pkg.scripts["dist:mac"]).toContain("electron-builder --mac");
    expect(pkg.scripts["dist:mac"]).toContain("--x64 --arm64");
    expect(pkg.scripts["dist:mac"]).toContain("--publish never");

    const win = pkg.build.win;
    expect(win?.target).toBeDefined();
    expect(targetArchs(win?.target, "nsis")).toEqual(["x64"]);
    expect(win?.signExecutable).toBe(false);
    expect(win?.forceCodeSigning ?? false).toBe(false);
    expect(win?.artifactName).toBe("OpenDreamCode-Setup-${version}-${arch}-unsigned.${ext}");
    expect(pkg.build.nsis?.oneClick).toBe(false);

    const mac = pkg.build.mac;
    expect(targetArchs(mac?.target, "dmg")).toEqual(["x64", "arm64"]);
    expect(targetArchs(mac?.target, "zip")).toEqual(["x64", "arm64"]);
    expect(mac?.identity).toBeNull();
    expect(mac?.hardenedRuntime).toBe(false);
    expect(mac?.gatekeeperAssess).toBe(false);
    expect(mac?.notarize).toBe(false);
    expect(mac?.forceCodeSigning).toBe(false);
    expect(mac?.artifactName).toBe("OpenDreamCode-${version}-${arch}-unsigned.${ext}");
    expect(pkg.build.dmg?.sign).toBe(false);
    expect(pkg.build.dmg?.writeUpdateInfo).toBe(false);
    expect(pkg.build.dmg?.title).toContain("Unsigned");
  });

  test("desktop package has no runtime npm dependencies and does not collect monorepo root modules", () => {
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.build.beforeBuild).toBe("./scripts/before-build.cjs");
    const hook = readRepoFile("apps/desktop/scripts/before-build.cjs");
    expect(hook).toContain("module.exports = async function beforeBuild()");
    expect(hook).toContain("return false;");
  });

  test("icon assets for Windows and macOS are source-controlled and valid containers", () => {
    const iconIcns = readFileSync(join(DESKTOP_ROOT, "build", "icon.icns"));
    expect(iconIcns.subarray(0, 4).toString("ascii")).toBe("icns");
    expect(iconIcns.readUInt32BE(4)).toBe(iconIcns.length);
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const expectedChunkSizes: Record<string, number> = {
      icp4: 16,
      icp5: 32,
      icp6: 64,
      ic07: 128,
      ic08: 256,
      ic09: 512,
      ic10: 1024,
      ic11: 32,
      ic12: 64,
      ic13: 256,
      ic14: 512,
    };
    const chunks: string[] = [];
    let offset = 8;
    while (offset < iconIcns.length) {
      const type = iconIcns.subarray(offset, offset + 4).toString("ascii");
      const length = iconIcns.readUInt32BE(offset + 4);
      expect(length).toBeGreaterThan(8);
      const payload = iconIcns.subarray(offset + 8, offset + length);
      expect(payload.subarray(0, 8).equals(pngSignature)).toBe(true);
      const expectedSize = expectedChunkSizes[type];
      expect(expectedSize).toBeDefined();
      expect(payload.readUInt32BE(16)).toBe(expectedSize);
      expect(payload.readUInt32BE(20)).toBe(expectedSize);
      chunks.push(type);
      offset += length;
    }
    expect(offset).toBe(iconIcns.length);
    expect(chunks).toEqual(Object.keys(expectedChunkSizes));

    const iconIco = readFileSync(join(DESKTOP_ROOT, "build", "icon.ico"));
    expect(iconIco.readUInt16LE(0)).toBe(0);
    expect(iconIco.readUInt16LE(2)).toBe(1);
    expect(iconIco.readUInt16LE(4)).toBeGreaterThan(0);
  });

  test("artifact templates expand to the unsigned file names advertised by the console", () => {
    const version = pkg.version;
    const winName = expandArtifactTemplate(pkg.build.win?.artifactName ?? "", { version, arch: "x64", ext: "exe" });
    expect(winName).toBe("OpenDreamCode-Setup-0.1.0-x64-unsigned.exe");
    const windowsTarget = DESKTOP_BUILD_TARGETS.find((item) => item.id === "windows-x64");
    expect<string[]>([...(windowsTarget?.files ?? [])]).toEqual([winName]);

    const macNames = ["x64", "arm64"].flatMap((arch) =>
      ["dmg", "zip"].map((ext) => expandArtifactTemplate(pkg.build.mac?.artifactName ?? "", { version, arch, ext })),
    );
    const macosTarget = DESKTOP_BUILD_TARGETS.find((item) => item.id === "macos");
    expect<string[]>([...(macosTarget?.files ?? [])].sort()).toEqual([...macNames].sort());

    for (const target of DESKTOP_BUILD_TARGETS) {
      expect(target.files.length).toBeGreaterThan(0);
      expect(target.artifactName).toContain("unsigned-dev");
      expect(target.checksumFile).toMatch(/^SHA256SUMS-.+\.txt$/);
      for (const file of target.files) expect(file).toContain("unsigned");
    }
  });

  test("collect-artifacts script verifies real output sizes and emits checksums plus manifest", () => {
    const collector = readRepoFile("apps/desktop/scripts/collect-artifacts.mjs");
    for (const target of DESKTOP_BUILD_TARGETS) {
      expect(collector).toContain(target.id);
      expect(collector).toContain(target.artifactName);
    }
    for (const needle of [
      "OpenDreamCode-Setup-${version}-x64-unsigned.exe",
      "OpenDreamCode-${version}-${arch}-unsigned.dmg",
      "OpenDreamCode-${version}-${arch}-unsigned.zip",
      "MIN_ARTIFACT_BYTES",
      "size < MIN_ARTIFACT_BYTES",
      "createHash(\"sha256\")",
      "SHA256SUMS-${platformId}.txt",
      "build-manifest.json",
      "unsigned-dev",
      "signed: false",
      "notarized: false",
      "copyFileSync",
    ]) {
      expect(collector).toContain(needle);
    }
  });
});

describe("desktop CI workflow", () => {
  const workflow = readRepoFile(`.github/workflows/${DESKTOP_BUILD_WORKFLOW_FILE}`);

  test("runs native windows-latest and macos-latest builders on PRs and manual dispatch", () => {
    expect(workflow).toContain("pull_request:");
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("windows-latest");
    expect(workflow).toContain("macos-latest");
    expect(workflow).toContain("fail-fast: false");
    expect(workflow).toContain("\"dist:win\"");
    expect(workflow).toContain("\"dist:mac\"");
    expect(workflow).toContain("npm ci");
    expect(workflow).toContain("npm run ${{ matrix.script }}");
    expect(workflow).toContain("node scripts/collect-artifacts.mjs ${{ matrix.platform }}");
    expect(workflow).toContain("oven-sh/setup-bun@v2");
    expect(workflow).toContain("bun install --frozen-lockfile");
    expect(workflow).toContain("node scripts/smoke-packaged.mjs ${{ matrix.platform }}");
    expect(workflow).toContain("smoke-evidence.json");
  });

  test("uploads unsigned artifacts with checksums and never signs or publishes a release", () => {
    expect(workflow).toContain("actions/upload-artifact@v4");
    expect(workflow).toContain("if-no-files-found: error");
    expect(workflow).toContain(`retention-days: ${DESKTOP_ARTIFACT_RETENTION_DAYS}`);
    expect(workflow).toContain("CSC_IDENTITY_AUTO_DISCOVERY: \"false\"");
    expect(workflow).toContain("BUILD_SOURCE_SHA:");
    expect(workflow).toContain("permissions:\n  contents: read");
    for (const target of DESKTOP_BUILD_TARGETS) {
      expect(workflow).toContain(target.artifactName);
      expect(workflow).toContain(target.id);
    }
    expect(workflow).not.toContain("action-gh-release");
    expect(workflow).not.toContain("gh release");
    expect(workflow).not.toContain("APPLE_ID");
    expect(workflow).not.toContain("CSC_LINK");
    expect(workflow).not.toContain("WIN_CSC_LINK");
  });
});

describe("console desktop entry points", () => {
  test("portal and devices pages expose only reachable build entry points", () => {
    for (const relativePath of ["apps/console/app/page.tsx", "apps/console/app/devices/page.tsx"]) {
      const source = readRepoFile(relativePath);
      expect(source).not.toContain("/downloads/OpenDreamCode-Setup.exe");
      expect(source).not.toContain("/releases/latest");
      expect(/href=["']\/downloads\//.test(source)).toBe(false);
    }

    const portal = readRepoFile("apps/console/app/page.tsx");
    expect(portal).toContain("DESKTOP_BUILD_WORKFLOW_URL");
    expect(portal).toContain("DESKTOP_BUILD_TARGETS");
    expect(portal).toContain("DESKTOP_SIGNING_STATUS");
    expect(portal).toContain("DESKTOP_P1_SCOPE");
    expect(portal).toContain("DESKTOP_PUBLIC_STATIC_DOWNLOAD_AVAILABLE");

    const devices = readRepoFile("apps/console/app/devices/page.tsx");
    expect(devices).toContain("DESKTOP_BUILD_WORKFLOW_URL");
    expect(devices).toContain("DESKTOP_SIGNING_STATUS");
    expect(devices).toContain("DESKTOP_P1_SCOPE");
  });

  test("no console app route links to nonexistent static installers or latest release", () => {
    const appSources = collectTestTargets(resolve(CONSOLE_ROOT, "app"), /\.(ts|tsx)$/);
    expect(appSources.length).toBeGreaterThan(0);
    for (const file of appSources) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toContain("/downloads/OpenDreamCode-Setup.exe");
      expect(source).not.toContain("/releases/latest");
    }
    expect(readdirSync(resolve(CONSOLE_ROOT, "public", "downloads"))).toEqual(["README.md"]);
  });

  test("distribution metadata stays honest about unsigned-dev, P1 scope and gaps", () => {
    expect(DESKTOP_PUBLIC_STATIC_DOWNLOAD_AVAILABLE).toBe(false);
    expect(DESKTOP_SIGNING_STATUS).toBe("unsigned-dev");
    expect(DESKTOP_BUILD_WORKFLOW_URL).toBe(
      "https://github.com/SuHong615/opendream-cloud/actions/workflows/desktop-build.yml",
    );
    expect(DESKTOP_P1_SCOPE).toContain("查看");
    expect(DESKTOP_P1_SCOPE).toContain("审批");
    expect(DESKTOP_P1_SCOPE).toContain("通知");
    expect(DESKTOP_P1_SCOPE).toContain("轻应用");
    expect(DESKTOP_P1_SCOPE).toContain("离线写入在 P2");
    const gaps = DESKTOP_UNCOVERED_ITEMS.join("\n");
    for (const needle of ["签名", "公证", "自动更新", "Release"]) expect(gaps).toContain(needle);
  });
});

describe("desktop distribution documentation", () => {
  test("delivery doc covers Windows/macOS status, P1 boundary and signing/update gaps", () => {
    const guide = readRepoFile("docs/05-delivery/DESKTOP-DISTRIBUTION.md");
    for (const needle of [
      "windows-latest",
      "macos-latest",
      "unsigned-dev",
      "未签名",
      "公证",
      "自动更新",
      "GitHub Release",
      "P1",
      "P2",
      "离线写入",
      "desktop-build.yml",
    ]) {
      expect(guide).toContain(needle);
    }
    expect(guide).toContain("/downloads/OpenDreamCode-Setup.exe");
    expect(guide).toContain("/releases/latest");

    const desktopReadme = readRepoFile("apps/desktop/README.md");
    for (const needle of [
      "npm run dist:win",
      "npm run dist:mac",
      "OpenDreamCode-Setup-0.1.0-x64-unsigned.exe",
      "unsigned-dev",
      "desktop-build.yml",
      "P1",
      "P2",
      "签名",
      "自动更新",
    ]) {
      expect(desktopReadme).toContain(needle);
    }
  });

  test("public downloads README no longer promises a missing static installer", () => {
    const downloadsReadme = readRepoFile("apps/console/public/downloads/README.md");
    expect(downloadsReadme).not.toContain("门户下载地址");
    expect(downloadsReadme).toContain("不托管");
    expect(downloadsReadme).toContain("unsigned-dev");
    expect(downloadsReadme).toContain("desktop-build.yml");
    expect(downloadsReadme).toContain("SHA256SUMS");

    const status = readRepoFile("docs/00-program/STATUS.md");
    expect(status).toContain("DESKTOP-DISTRIBUTION.md");
    expect(status).toContain("unsigned-dev");

    const audit = readRepoFile("docs/04-reviews/COMPLETION-AUDIT.md");
    expect(audit).toContain("DESKTOP-DISTRIBUTION.md");
    expect(audit).toContain("unsigned-dev");
  });
});
