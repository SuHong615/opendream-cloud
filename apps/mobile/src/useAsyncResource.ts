// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { useCallback, useEffect, useRef, useState } from "react";
import { isAbortedError } from "./api/errors";

export type AsyncResourceState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; data: T }
  | { status: "error"; error: unknown };

type CompletedState<T> =
  | { status: "success"; key: string; data: T }
  | { status: "error"; key: string; error: unknown };

/**
 * Loads real server data with cancellation and stale-response protection. It deliberately has no
 * cache or mock fallback: every key change issues a new request and failures stay visible.
 */
export function useAsyncResource<T>(input: {
  key: string;
  load: (signal: AbortSignal) => Promise<T>;
  enabled?: boolean;
}): { state: AsyncResourceState<T>; reload: () => void } {
  const enabled = input.enabled ?? true;
  const [revision, setRevision] = useState(0);
  const [completed, setCompleted] = useState<CompletedState<T> | null>(null);
  const loadRef = useRef(input.load);

  useEffect(() => {
    loadRef.current = input.load;
  }, [input.load]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const controller = new AbortController();
    void loadRef
      .current(controller.signal)
      .then((data) => {
        if (active) setCompleted({ status: "success", key: input.key, data });
      })
      .catch((error: unknown) => {
        if (!active || isAbortedError(error)) return;
        setCompleted({ status: "error", key: input.key, error });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [input.key, enabled, revision]);

  const reload = useCallback(() => {
    setCompleted(null);
    setRevision((value) => value + 1);
  }, []);

  const state: AsyncResourceState<T> = !enabled
    ? { status: "idle" }
    : completed?.key === input.key
      ? completed
      : { status: "loading" };
  return { state, reload };
}
