// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { defineConfig } from "eslint/config";
import expoConfig from "eslint-config-expo/flat.js";

export default defineConfig([
  { ignores: ["node_modules/**", "android/**", "ios/**", ".expo/**", "coverage/**"] },
  ...expoConfig,
]);
