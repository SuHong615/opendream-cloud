// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { fetch as expoFetch } from "expo/fetch";
import type { FetchLike } from "./client";

/**
 * Native fetch adapter backed by Expo's platform network stack.
 * The platform cookie jar owns the HttpOnly session cookie; JavaScript never reads or stores it.
 */
export const expoFetchAdapter: FetchLike = (input, init) => expoFetch(input, init) as unknown as Promise<Response>;
