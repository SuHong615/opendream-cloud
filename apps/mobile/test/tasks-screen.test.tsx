// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

import { describe, expect, mock, test } from "bun:test";
import React from "react";
import { act } from "react-test-renderer";
import type { CursorPage, TaskDetail, TaskItem } from "../src/api/types";
import { apiError, deferred, makeApi } from "./helpers/api";
import { makeMe, task, taskDetail } from "./helpers/fixtures";
import { hasTestId, installNativeMocks, press, render, settle, textOf } from "./helpers/ui";

installNativeMocks();
const { TasksScreen } = await import("../src/screens/TasksScreen");

function page(items: TaskItem[]): CursorPage<TaskItem> {
  return { items, next_cursor: null };
}

describe("TasksScreen", () => {
  test("shows permission denied without calling the API when work.task.read is missing", async () => {
    const listTasks = mock(async () => page([]));
    const renderer = await render(<TasksScreen api={makeApi({ listTasks })} me={makeMe({ permissions: [], activeRole: "viewer" })} />);
    const text = textOf(renderer);
    expect(text).toContain("权限不足");
    expect(text).toContain("work.task.read");
    expect(listTasks).not.toHaveBeenCalled();
  });

  test("renders loading, then real task rows from /api/v1/tasks", async () => {
    const first = deferred<CursorPage<TaskItem>>();
    const listTasks = mock(async (): Promise<CursorPage<TaskItem>> => first.promise);
    const renderer = await render(<TasksScreen api={makeApi({ listTasks })} me={makeMe()} />);
    expect(hasTestId(renderer, "state-loading")).toBe(true);
    expect(listTasks).toHaveBeenCalledTimes(1);

    const running = task({ id: "task-1", state: "running" });
    const failed = task({ id: "task-2", state: "failed" });
    await act(async () => {
      first.resolve(page([running, failed]));
    });
    await settle();

    const text = textOf(renderer);
    expect(text).toContain("运行中");
    expect(text).toContain("失败");
    expect(hasTestId(renderer, "task-task-1")).toBe(true);
    expect(hasTestId(renderer, "task-task-2")).toBe(true);
    expect(hasTestId(renderer, "task-open-task-1")).toBe(true);
    expect(text).toContain("完整 ID：task-1");
  });

  test("opens a task detail, renders real run/artifact/event data, and returns to the list", async () => {
    const listTasks = mock(async () => page([task({ id: "task-1" })]));
    const getTask = mock(async (id: string): Promise<TaskDetail> => taskDetail({ id }));
    const renderer = await render(<TasksScreen api={makeApi({ listTasks, getTask })} me={makeMe()} />);

    await press(renderer, "task-open-task-1");
    expect(getTask).toHaveBeenCalledWith("task-1", expect.anything());

    const text = textOf(renderer);
    expect(text).toContain("任务详情");
    expect(hasTestId(renderer, "task-detail-id")).toBe(true);
    expect(text).toContain("运行记录（1）");
    expect(text).toContain("产物（1）");
    expect(text).toContain("事件（1）");
    expect(text).toContain("s3://bucket/artifact-1");

    await press(renderer, "task-back");
    expect(textOf(renderer)).toContain("实时读取 /api/v1/tasks");
    expect(hasTestId(renderer, "task-task-1")).toBe(true);
  });

  test("requires work.artifact.read for the detail view without firing getTask", async () => {
    const listTasks = mock(async () => page([task({ id: "task-1" })]));
    const getTask = mock(async (id: string): Promise<TaskDetail> => taskDetail({ id }));
    const renderer = await render(
      <TasksScreen
        api={makeApi({ listTasks, getTask })}
        me={makeMe({ permissions: ["work.task.read"] })}
      />,
    );

    await press(renderer, "task-open-task-1");
    expect(getTask).not.toHaveBeenCalled();
    expect(textOf(renderer)).toContain("work.artifact.read");
  });

  test("shows the empty state and exposes list errors with retry", async () => {
    const empty = await render(
      <TasksScreen api={makeApi({ listTasks: mock(async () => page([])) })} me={makeMe()} />,
    );
    expect(textOf(empty)).toContain("暂无任务");

    let calls = 0;
    const listTasks = mock(async (): Promise<CursorPage<TaskItem>> => {
      calls += 1;
      if (calls === 1) throw apiError(503, "unavailable", "control-plane unavailable");
      return page([task({ id: "task-after-retry" })]);
    });
    const renderer = await render(<TasksScreen api={makeApi({ listTasks })} me={makeMe()} />);
    expect(textOf(renderer)).toContain("任务加载失败");
    expect(textOf(renderer)).toContain("control-plane unavailable");
    await press(renderer, "state-retry");
    expect(hasTestId(renderer, "task-task-after-retry")).toBe(true);
  });

  test("maps a server 403 on the list to the permission state", async () => {
    const listTasks = mock(async (): Promise<CursorPage<TaskItem>> => {
      throw apiError(403, "forbidden", "缺少权限", { details: { permission: "work.task.read" } });
    });
    const renderer = await render(<TasksScreen api={makeApi({ listTasks })} me={makeMe()} />);
    const text = textOf(renderer);
    expect(text).toContain("权限不足");
    expect(text).toContain("需要权限：work.task.read");
  });
});
