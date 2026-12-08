"use client";

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ApiError, api } from "@/lib/api";
import { Banner, Button } from "@/components/ui";

const HERO_POINTS = [
  "Work / Studio / Library / Admin 四层业务入口",
  "Task / Run / Artifact 统一承载任务、执行与交付",
  "数字员工与数字军团按 P1 规划提供只读空态壳",
];

type ConfigStatus = "loading" | "ready" | "error";
type LoginError = {
  message: string;
  code?: string;
  reason?: string;
  requestId?: string;
};

function safeReturnTo(value: string | null): string {
  return value && value.startsWith("/") && !value.startsWith("//")
    ? value
    : "/workspaces";
}

function friendlyAuthError(code?: string | null, reason?: string | null): string {
  const key = code || reason;
  switch (key) {
    case "domain_not_claimed":
      return "该邮箱域名尚未被任何组织认领，请联系管理员或使用开发登录";
    case "org_selection_required":
      return "该邮箱域名关联多个组织，请联系管理员确认登录组织";
    case "org_hint_mismatch":
      return "所选组织与邮箱域名不匹配，请返回登录页重新选择";
    case "email_unverified":
      return "企业身份服务返回的邮箱尚未验证，请联系管理员";
    case "email_missing":
      return "企业身份服务未返回邮箱，请联系管理员";
    case "hd_mismatch":
      return "企业身份服务返回的托管域名与邮箱不一致，请联系管理员";
    case "membership_inactive":
      return "你的组织成员身份尚未启用，请联系组织管理员";
    case "account_inactive":
      return "当前账号已停用，请联系组织管理员";
    case "jit_disabled":
      return "当前组织未开放自动加入，请联系管理员邀请后重试";
    case "invalid_state":
      return "登录校验已过期，请重新发起企业 SSO 登录";
    case "idp_exchange_failed":
      return "企业身份服务验证失败，请稍后重试或联系管理员";
    case "sso_unavailable":
      return "企业单点登录暂不可用，请联系管理员";
    case "access_denied":
      return "企业 SSO 登录已取消或未获授权";
    default:
      return "登录未完成，请重试或联系管理员";
  }
}

function LoginInner() {
  const router = useRouter();
  const params = useSearchParams();
  const [configStatus, setConfigStatus] = useState<ConfigStatus>("loading");
  const [configAttempt, setConfigAttempt] = useState(0);
  const [devLogin, setDevLogin] = useState(false);
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitError, setSubmitError] = useState<LoginError | null>(null);
  const [offline, setOffline] = useState(false);

  const returnTo = safeReturnTo(params.get("return_to"));
  const ssoHref = `/api/v1/auth/login?redirect=${encodeURIComponent(returnTo)}`;

  const queryError = useMemo<LoginError | null>(() => {
    const code = params.get("error");
    if (!code) return null;
    const reason = params.get("reason");
    return {
      code,
      message: friendlyAuthError(code, reason),
      reason: reason ?? undefined,
      requestId: params.get("request_id") ?? undefined,
    };
  }, [params]);

  const error = queryError ?? submitError;

  const loadConfig = useCallback(async () => {
    setConfigStatus("loading");
    setDevLogin(false);
    try {
      const response = await fetch("/api/v1/auth/config", {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) throw new Error("auth config unavailable");
      const body = (await response.json()) as { dev_login?: unknown };
      if (typeof body.dev_login !== "boolean") throw new Error("invalid auth config");
      setDevLogin(body.dev_login);
      setConfigStatus("ready");
    } catch {
      setDevLogin(false);
      setConfigStatus("error");
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, configAttempt]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (configStatus !== "ready" || !devLogin) return;
    if (!email.includes("@")) {
      setSubmitError({ message: "请输入正确的企业邮箱" });
      return;
    }
    setLoading(true);
    setSubmitError(null);
    setOffline(false);
    try {
      await api.login(email);
      router.push(returnTo);
    } catch (err) {
      if (err instanceof ApiError) {
        setOffline(err.status === 0 || err.status >= 500 || err.code === "proxy_unavailable");
        setSubmitError({
          message: friendlyAuthError(err.code, err.displayReason),
          code: err.code ?? undefined,
          reason: err.displayReason,
          requestId: err.requestId,
        });
      } else {
        setSubmitError({ message: "登录失败，请稍后重试" });
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header
        className="flex h-16 items-center gap-2.5 border-b px-6 md:px-10"
        style={{ borderColor: "var(--oc-border)" }}
      >
        <span
          aria-hidden="true"
          className="grid h-8 w-8 place-items-center rounded-[10px] text-sm font-bold text-white shadow-sm"
          style={{ background: "linear-gradient(135deg, #2563eb, #7a5af8)" }}
        >
          OD
        </span>
        <span className="text-sm font-semibold">OpenDream Cloud</span>
        <div className="flex-1" />
        <span className="text-xs text-fg-tertiary">企业 AI 工作与交付平台</span>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col items-center justify-center gap-10 px-6 py-10 lg:flex-row lg:gap-16">
        <section className="w-full max-w-xl">
          <div className="oc-eyebrow">OPENDREAM CLOUD · V3.1</div>
          <h1 className="text-4xl font-semibold leading-[1.2] tracking-tight">
            从工作任务到可交付 Artifact
            <br />
            在一个企业控制台完成协作
          </h1>
          <p className="mt-5 max-w-lg text-md text-fg-secondary">
            用 Work、Studio、Library 与 Admin 组织企业 AI 工作：在统一 Task / Run 模型下协作，
            并将过程与产物沉淀为可追溯的 Artifact。
          </p>
          <ul className="mt-8 space-y-3">
            {HERO_POINTS.map((point) => (
              <li key={point} className="flex items-start gap-3 text-sm text-fg-secondary">
                <span
                  aria-hidden="true"
                  className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full text-2xs font-semibold"
                  style={{
                    color: "var(--oc-primary)",
                    background: "var(--oc-primary-subtle)",
                  }}
                >
                  ✓
                </span>
                {point}
              </li>
            ))}
          </ul>
          <div
            className="mt-10 hidden rounded-xl border p-4 lg:block"
            style={{
              borderColor: "var(--oc-border)",
              background:
                "linear-gradient(135deg, rgba(37,99,235,.06), rgba(122,90,248,.06))",
            }}
          >
            <div className="font-mono text-xs leading-relaxed text-fg-secondary">
              Work · Studio · Library · Admin
              <br />
              <span style={{ color: "var(--oc-success-text)" }}>Task → Run → Artifact</span>
              {" "}· 组织级权限与审计
            </div>
          </div>
        </section>

        <form
          onSubmit={submit}
          className="oc-card w-full max-w-sm p-7"
          data-testid="login-form"
          aria-describedby={error ? "login-error" : undefined}
        >
          <h2 className="text-xl font-semibold">登录 OpenDream Cloud</h2>
          <p className="mt-1.5 text-sm text-fg-secondary">
            使用企业 SSO 进入当前组织。
          </p>

          {configStatus === "loading" && (
            <p className="mt-6 text-sm text-fg-tertiary" data-testid="auth-config-loading">
              正在确认登录方式…
            </p>
          )}

          {configStatus === "error" && (
            <div className="mt-6" data-testid="auth-config-error">
              <Banner tone="warn">
                无法读取登录配置，开发登录入口已隐藏。企业 SSO 仍可尝试，或重新加载配置。
              </Banner>
              <Button
                type="button"
                className="mt-3 w-full"
                onClick={() => setConfigAttempt((attempt) => attempt + 1)}
                data-testid="auth-config-retry"
              >
                重新加载
              </Button>
            </div>
          )}

          {configStatus === "ready" && devLogin && (
            <>
              <div className="mt-5" data-testid="dev-login-notice">
                <Banner tone="info">
                  当前控制面已开启开发登录，可使用本地体验账号；生产环境仅显示企业 SSO。
                </Banner>
              </div>
              <label className="oc-field-label mt-5" htmlFor="email">
                企业邮箱
              </label>
              <input
                id="email"
                type="email"
                autoComplete="email"
                className="oc-input"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                data-testid="login-email"
                required
                placeholder="name@company.com"
              />
              <p className="oc-field-hint">
                开发登录按运行时 auth config 显示，不会按构建环境推断。
              </p>
              <Button
                type="submit"
                variant="primary"
                loading={loading}
                className="mt-5 w-full"
                data-testid="login-submit"
              >
                {loading ? "正在登录…" : "开发登录 / 本地体验"}
              </Button>
            </>
          )}

          {error && (
            <div
              id="login-error"
              role="alert"
              className="mt-4 rounded-lg px-3 py-2.5 text-sm"
              style={{
                background: "var(--oc-danger-subtle)",
                color: "var(--oc-danger-text)",
              }}
              data-testid="login-error"
            >
              <div>{error.message}</div>
              {(error.reason || error.requestId || error.code) && (
                <details className="mt-2 text-xs" data-testid="login-error-debug">
                  <summary className="cursor-pointer select-none">调试信息</summary>
                  <dl className="mt-2 space-y-1 font-mono">
                    {error.code && <div><dt className="inline">code: </dt><dd className="inline">{error.code}</dd></div>}
                    {error.reason && <div><dt className="inline">reason: </dt><dd className="inline">{error.reason}</dd></div>}
                    {error.requestId && <div><dt className="inline">request_id: </dt><dd className="inline">{error.requestId}</dd></div>}
                  </dl>
                </details>
              )}
            </div>
          )}

          {offline && (
            <div className="mt-4" data-testid="login-offline">
              <Banner tone="warn">
                控制面服务暂不可用，请稍后重试。开发登录入口不会伪造会话或示例身份。
              </Banner>
              <Button
                type="button"
                className="mt-3 w-full"
                onClick={() => window.location.reload()}
                data-testid="login-retry"
              >
                重试
              </Button>
            </div>
          )}

          <a
            href={ssoHref}
            className={`oc-btn w-full justify-center ${configStatus === "ready" && devLogin ? "mt-3" : "mt-6"}`}
            data-testid="login-sso"
          >
            企业 SSO 登录（OIDC）
          </a>

          <p className="mt-5 text-xs leading-relaxed text-fg-tertiary">
            数字员工、数字军团、MCP 与文件空间当前展示 P1 规划空态，不代表相关写能力已上线。
            登录即表示同意《服务条款》和《隐私政策》；关闭浏览器不会销毁工作区。
          </p>
        </form>
      </main>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="grid min-h-screen place-items-center text-sm text-fg-secondary">
          正在加载登录页…
        </div>
      }
    >
      <LoginInner />
    </Suspense>
  );
}
