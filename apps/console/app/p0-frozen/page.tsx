// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import Link from "next/link";

export default function P0FrozenPage() {
  return (
    <main className="grid min-h-screen place-items-center px-6" data-testid="p0-frozen-route">
      <section className="oc-card w-full max-w-lg p-8 text-center">
        <div className="oc-eyebrow">P0 生产范围</div>
        <h1 className="oc-title mt-2">该模块暂未开放</h1>
        <p className="oc-subtitle mt-3">
          当前生产控制台仅开放六个 P0 模块。此页面不展示历史数据，也不提供写入入口。
        </p>
        <Link href="/workspaces" className="oc-btn oc-btn-primary mt-6">返回我的工作区</Link>
      </section>
    </main>
  );
}