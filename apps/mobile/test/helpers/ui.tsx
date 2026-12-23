// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { mock } from "bun:test";
import type React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

export const openUrlMock = mock(async (_url: string): Promise<unknown> => undefined);

let installed = false;

/**
 * react-native's shipping entry point is Flow/ESM native code, so unit tests mount the same UI with
 * host primitives. Screens, hooks, styles and API wiring all stay real.
 */
export function installNativeMocks(): void {
  if (installed) return;
  installed = true;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mock.module("react-native", () => ({
    ActivityIndicator: "ActivityIndicator",
    Pressable: "Pressable",
    SafeAreaView: "SafeAreaView",
    ScrollView: "ScrollView",
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
    Linking: { openURL: openUrlMock },
    Platform: { OS: "ios", select: (values: Record<string, unknown>) => values.ios ?? values.default },
  }));
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export async function settle(rounds = 3): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
      await tick();
    });
  }
}

export async function render(element: React.ReactElement): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(element);
  });
  await settle();
  return renderer;
}

export function byTestId(renderer: ReactTestRenderer, testID: string): ReactTestInstance {
  return renderer.root.findByProps({ testID });
}

export function hasTestId(renderer: ReactTestRenderer, testID: string): boolean {
  return renderer.root.findAllByProps({ testID }).length > 0;
}

export async function press(renderer: ReactTestRenderer, testID: string): Promise<void> {
  const node = byTestId(renderer, testID);
  await act(async () => {
    node.props.onPress();
    await tick();
  });
  await settle(2);
}

export async function typeText(renderer: ReactTestRenderer, testID: string, value: string): Promise<void> {
  const node = byTestId(renderer, testID);
  await act(async () => {
    node.props.onChangeText(value);
    await tick();
  });
}

export function textOf(renderer: ReactTestRenderer): string {
  const lines: string[] = [];
  const innerText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(innerText).join("");
    if (node && typeof node === "object" && "children" in node) {
      return innerText((node as { children?: unknown }).children);
    }
    return "";
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as { type?: unknown; children?: unknown };
    if (record.type === "Text") {
      lines.push(innerText(record));
      return;
    }
    visit(record.children);
  };
  visit(renderer.toJSON());
  return lines.join("\n");
}

export async function unmount(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    renderer.unmount();
  });
}