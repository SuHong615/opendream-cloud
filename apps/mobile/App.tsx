// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useState } from "react";
import { StatusBar } from "expo-status-bar";
import { loadRuntimeConfig } from "./src/config";
import { MobileApp } from "./src/MobileApp";
import { createMobileRuntime, type MobileRuntime } from "./src/runtime";

export default function App() {
  const [config] = useState(loadRuntimeConfig);
  const [unauthorizedSignal, setUnauthorizedSignal] = useState(0);
  const [runtime] = useState<MobileRuntime | null>(() =>
    config.ok ? createMobileRuntime(config.baseUrl, () => setUnauthorizedSignal((value) => value + 1)) : null,
  );

  return (
    <>
      <StatusBar style="dark" />
      <MobileApp config={config} runtime={runtime ?? undefined} unauthorizedSignal={unauthorizedSignal} />
    </>
  );
}
