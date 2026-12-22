// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import * as Device from "expo-device";
import { Platform } from "react-native";

/** A user-editable device label derived from real platform metadata; never used as org data. */
export function getDefaultDeviceName(): string {
  const name =
    Device.deviceName?.trim() ||
    Device.modelName?.trim() ||
    (Platform.OS === "ios" ? "iOS device" : Platform.OS === "android" ? "Android device" : `${Platform.OS} device`);
  return name.slice(0, 120);
}
