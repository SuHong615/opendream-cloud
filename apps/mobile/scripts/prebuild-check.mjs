// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const androidDir = resolve(appRoot, "android");
const iosDir = resolve(appRoot, "ios");
const expectedBundleId = "cloud.opendream.mobile";
const isWindows = process.platform === "win32";

function assertInsideApp(path) {
  const rel = relative(appRoot, path);
  if (!rel || rel.startsWith("..") || rel.includes("..")) {
    throw new Error(`Refusing to remove path outside apps/mobile: ${path}`);
  }
}

function runExpo(cli, args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: appRoot,
    env: { ...process.env, CI: "1", EXPO_NO_GIT_STATUS: "1" },
    stdio: options.capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: options.capture ? "utf8" : undefined,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`expo ${args[0]} exited with status ${result.status ?? "unknown"}`);
  return result.stdout ?? "";
}

async function main() {
  for (const generated of [androidDir, iosDir]) {
    if (existsSync(generated)) {
      throw new Error(`Generated directory already exists: ${generated}. Remove it before running the prebuild check.`);
    }
    assertInsideApp(generated);
  }

  const requireFromApp = createRequire(join(appRoot, "package.json"));
  const expoPackage = requireFromApp.resolve("expo/package.json");
  const expoCli = join(dirname(expoPackage), "bin", "cli");

  try {
    // Expo intentionally refuses to emit the iOS project on Windows. Linux/macOS CI generates and
    // validates both native projects; local Windows runs still validate Android plus iOS config.
    const platform = isWindows ? "android" : "all";
    const configOutput = runExpo(expoCli, ["config", "--type", "prebuild", "--json"], { capture: true });
    const expoConfig = JSON.parse(configOutput.trim());
    if (expoConfig.ios?.bundleIdentifier !== expectedBundleId || expoConfig.android?.package !== expectedBundleId) {
      throw new Error(`Expo config did not resolve both native identifiers to ${expectedBundleId}.`);
    }

    runExpo(expoCli, ["prebuild", "--no-install", "--clean", "--platform", platform]);

    const androidGradle = join(androidDir, "app", "build.gradle");
    if (!existsSync(androidGradle)) {
      throw new Error("Expo prebuild did not generate the Android Gradle project.");
    }
    const gradle = readFileSync(androidGradle, "utf8");
    if (!gradle.includes(`applicationId '${expectedBundleId}'`) && !gradle.includes(`applicationId "${expectedBundleId}"`)) {
      throw new Error(`Android applicationId ${expectedBundleId} was not found in ${androidGradle}`);
    }

    if (!isWindows) {
      if (!existsSync(iosDir)) throw new Error("Expo prebuild did not generate the iOS project directory.");
      const iosProject = readdirSync(iosDir).find((entry) => entry.endsWith(".xcodeproj"));
      if (!iosProject) throw new Error("Expo prebuild did not generate an iOS Xcode project.");
      // The bundle identifier is written by Expo into one of several native files (project.pbxproj
      // build settings or Info.plist), so scan the whole generated iOS tree rather than pinning a
      // single line format that changes across Expo SDK releases.
      const iosFiles = [];
      const collectIosFiles = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) collectIosFiles(full);
          else iosFiles.push(full);
        }
      };
      collectIosFiles(iosDir);
      const foundIosIdentifier = iosFiles.some((file) => {
        try {
          return readFileSync(file, "utf8").includes(expectedBundleId);
        } catch {
          return false;
        }
      });
      if (!foundIosIdentifier) {
        throw new Error(`iOS bundle identifier ${expectedBundleId} was not found in the generated iOS project.`);
      }
    }

    console.log(
      isWindows
        ? "Expo prebuild check passed for Android; iOS identifier validated from Expo config (native iOS prebuild requires Linux/macOS)."
        : "Expo prebuild check passed for Android and iOS.",
    );
  } finally {
    for (const generated of [androidDir, iosDir]) {
      assertInsideApp(generated);
      rmSync(generated, { recursive: true, force: true });
    }
  }
}

await main();
