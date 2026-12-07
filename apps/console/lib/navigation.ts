// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

export type NavIcon = "workspaces" | "org" | "models" | "skills" | "audit" | "onboarding";

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
  /** Any one of these permissions makes the module visible. */
  permissions: readonly string[];
}

/**
 * P0 navigation catalogue. Keep this route set aligned with `P0_MODULE_PATHS`; permissions are
 * evaluated against `/me.permissions` before the shell renders any entry.
 */
export const NAV = [
  {
    href: "/workspaces",
    label: "我的工作区",
    icon: "workspaces",
    permissions: ["workspace.read.self", "workspace.read.any", "workspace.access"],
  },
  {
    href: "/org",
    label: "组织与团队",
    icon: "org",
    permissions: ["org.read"],
  },
  {
    href: "/models",
    label: "模型中心",
    icon: "models",
    permissions: ["model.catalog.read"],
  },
  {
    href: "/skills",
    label: "能力目录",
    icon: "skills",
    permissions: ["capability.read"],
  },
  {
    href: "/audit",
    label: "审计/用量/配额",
    icon: "audit",
    permissions: ["audit.read.org"],
  },
  {
    href: "/onboarding",
    label: "企业接入检查清单",
    icon: "onboarding",
    permissions: ["org.security.read"],
  },
] as const satisfies readonly NavItem[];

export type NavHref = (typeof NAV)[number]["href"];

/** Returns only modules explicitly granted by the current identity. */
export function visibleNavigation(permissions: readonly string[]): NavItem[] {
  const granted = new Set(permissions);
  return NAV.filter((item) => item.permissions.some((permission) => granted.has(permission)));
}