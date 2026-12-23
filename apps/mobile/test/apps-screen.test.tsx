// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, mock, test } from "bun:test";
import React from "react";
import { act } from "react-test-renderer";
import type { CursorPage, DeploymentItem, LightApplication } from "../src/api/types";
import { apiError, deferred, makeApi } from "./helpers/api";
import { deployment, lightApp, makeMe } from "./helpers/fixtures";
import { hasTestId, installNativeMocks, press, render, settle, textOf } from "./helpers/ui";

installNativeMocks();
const { AppsScreen } = await import("../src/screens/AppsScreen");

type AppPage = CursorPage<LightApplication>;
type DeploymentPage = CursorPage<DeploymentItem>;

function appsPage(items: LightApplication[]): AppPage {
  return { items, next_cursor: null };
}

function deploymentsPage(items: DeploymentItem[]): DeploymentPage {
  return { items, next_cursor: null };
}

describe("AppsScreen", () => {
  test("shows permission denied without calling the API when app.read is missing", async () => {
    const listApps = mock(async () => appsPage([]));
    const renderer = await render(
      <AppsScreen api={makeApi({ listApps })} me={makeMe({ permissions: [], activeRole: "viewer" })} openUrl={async () => undefined} />,
    );
    const text = textOf(renderer);
    expect(text).toContain("权限不足");
    expect(text).toContain("app.read");
    expect(listApps).not.toHaveBeenCalled();
  });

  test("renders loading, then real apps and opens the deployment-provided real URL", async () => {
    const app = lightApp({ id: "app-1" });
    const first = deferred<AppPage>();
    const listApps = mock(async (): Promise<AppPage> => first.promise);
    const listDeployments = mock(async (): Promise<DeploymentPage> =>
      deploymentsPage([deployment({ id: "dep-1", app_id: "app-1", status: "running", url: "https://docs.acme.test" })]),
    );
    const openUrl = mock(async (_url: string): Promise<unknown> => undefined);
    const renderer = await render(
      <AppsScreen api={makeApi({ listApps, listDeployments })} me={makeMe()} openUrl={openUrl} />,
    );
    expect(hasTestId(renderer, "state-loading")).toBe(true);

    await act(async () => {
      first.resolve(appsPage([app]));
    });
    await settle();

    expect(hasTestId(renderer, "app-app-1")).toBe(true);
    expect(textOf(renderer)).toContain("Docs Assistant");
    expect(textOf(renderer)).toContain("https://docs.acme.test");

    await press(renderer, "app-open-app-1");
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith("https://docs.acme.test");
  });

  test("shows an honest no-entry state when neither the app nor a running deployment has a URL", async () => {
    const app = lightApp({ id: "app-1", url: null, entry_url: null });
    const listApps = mock(async () => appsPage([app]));
    const listDeployments = mock(async () => deploymentsPage([deployment({ id: "dep-1", app_id: "app-1", status: "stopped", url: null })]));
    const renderer = await render(
      <AppsScreen api={makeApi({ listApps, listDeployments })} me={makeMe()} openUrl={async () => undefined} />,
    );
    expect(hasTestId(renderer, "app-no-entry-app-1")).toBe(true);
    expect(textOf(renderer)).toContain("暂无可用入口");
    expect(hasTestId(renderer, "app-open-app-1")).toBe(false);
  });

  test("surfaces an openUrl failure without fabricating a link", async () => {
    const app = lightApp({ id: "app-1", entry_url: "https://entry.acme.test" });
    const listApps = mock(async () => appsPage([app]));
    const openUrl = mock(async (_url: string): Promise<unknown> => {
      throw new Error("browser unavailable");
    });
    const renderer = await render(
      <AppsScreen api={makeApi({ listApps })} me={makeMe()} openUrl={openUrl} />,
    );
    await press(renderer, "app-open-app-1");
    expect(hasTestId(renderer, "app-open-error")).toBe(true);
    expect(textOf(renderer)).toContain("browser unavailable");
  });

  test("keeps apps visible and warns when the deployment lookup fails", async () => {
    const app = lightApp({ id: "app-1", url: null, entry_url: null });
    const listApps = mock(async () => appsPage([app]));
    const listDeployments = mock(async (): Promise<DeploymentPage> => {
      throw apiError(503, "unavailable", "deployments down");
    });
    const renderer = await render(
      <AppsScreen api={makeApi({ listApps, listDeployments })} me={makeMe()} openUrl={async () => undefined} />,
    );
    expect(hasTestId(renderer, "app-app-1")).toBe(true);
    expect(hasTestId(renderer, "app-deployment-lookup-warning")).toBe(true);
    expect(hasTestId(renderer, "app-no-entry-app-1")).toBe(true);
  });

  test("skips the deployment lookup when the role cannot read deployments", async () => {
    const app = lightApp({ id: "app-1", entry_url: "https://entry.acme.test" });
    const listApps = mock(async () => appsPage([app]));
    const listDeployments = mock(async () => deploymentsPage([]));
    const renderer = await render(
      <AppsScreen
        api={makeApi({ listApps, listDeployments })}
        me={makeMe({ permissions: ["app.read"] })}
        openUrl={async () => undefined}
      />,
    );
    expect(listDeployments).not.toHaveBeenCalled();
    expect(hasTestId(renderer, "app-app-1")).toBe(true);
    expect(textOf(renderer)).toContain("https://entry.acme.test");
  });

  test("shows the empty state and exposes list errors with retry", async () => {
    const empty = await render(
      <AppsScreen api={makeApi({ listApps: mock(async () => appsPage([])) })} me={makeMe()} openUrl={async () => undefined} />,
    );
    expect(textOf(empty)).toContain("暂无已发布轻应用");

    let calls = 0;
    const listApps = mock(async (): Promise<AppPage> => {
      calls += 1;
      if (calls === 1) throw apiError(500, "internal_error", "control-plane unavailable");
      return appsPage([lightApp({ id: "app-after-retry" })]);
    });
    const renderer = await render(
      <AppsScreen api={makeApi({ listApps })} me={makeMe()} openUrl={async () => undefined} />,
    );
    expect(textOf(renderer)).toContain("轻应用加载失败");
    expect(textOf(renderer)).toContain("control-plane unavailable");
    await press(renderer, "state-retry");
    expect(hasTestId(renderer, "app-app-after-retry")).toBe(true);
  });
});
