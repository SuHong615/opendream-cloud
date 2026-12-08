// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

export type NavIcon =
  | "apps"
  | "employees"
  | "legions"
  | "workspaces"
  | "models"
  | "skills"
  | "mcp"
  | "files"
  | "org"
  | "audit"
  | "onboarding"
  | "deployments";

export type NavGroupId = "work" | "studio" | "library" | "admin";

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
  /** Any one of these permissions makes the module visible. */
  permissions: readonly string[];
}

export interface NavGroup {
  id: NavGroupId;
  label: string;
  items: readonly NavItem[];
}

/**
 * IA v3.1 four-layer catalogue. P0 shells are navigable and read-only; every
 * entry is evaluated against `/me.permissions` before the shell renders it.
 */
export const NAV_GROUPS = [
  {
    id: "work",
    label: "Work",
    items: [
      {
        href: "/apps",
        label: "应用中心",
        icon: "apps",
        permissions: ["app.read"],
      },
      {
        href: "/employees",
        label: "数字员工",
        icon: "employees",
        permissions: ["capability.read"],
      },
      {
        href: "/legions",
        label: "数字军团",
        icon: "legions",
        permissions: ["capability.read"],
      },
    ],
  },
  {
    id: "studio",
    label: "Studio",
    items: [
      {
        href: "/workspaces",
        label: "我的工作区",
        icon: "workspaces",
        permissions: ["workspace.read.self", "workspace.read.any", "workspace.access"],
      },
    ],
  },
  {
    id: "library",
    label: "Library",
    items: [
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
        href: "/mcp",
        label: "MCP 连接与工具",
        icon: "mcp",
        permissions: ["capability.read"],
      },
      {
        href: "/files",
        label: "文件空间",
        icon: "files",
        permissions: ["capability.read"],
      },
    ],
  },
  {
    id: "admin",
    label: "Admin",
    items: [
      {
        href: "/org",
        label: "组织与团队",
        icon: "org",
        permissions: ["org.read"],
      },
      {
        href: "/audit",
        label: "审计 / 用量 / 配额",
        icon: "audit",
        permissions: ["audit.read.org"],
      },
      {
        href: "/onboarding",
        label: "企业接入清单",
        icon: "onboarding",
        permissions: ["org.security.read"],
      },
      {
        href: "/deployments",
        label: "运行面",
        icon: "deployments",
        permissions: ["app.deployment.read"],
      },
    ],
  },
] as const satisfies readonly NavGroup[];

export const NAV: NavItem[] = NAV_GROUPS.flatMap((group) => [...group.items]);

export type NavHref = (typeof NAV_GROUPS)[number]["items"][number]["href"];

/** Returns only modules explicitly granted by the current identity. */
export function visibleNavigation(permissions: readonly string[]): NavItem[] {
  return visibleNavigationGroups(permissions).flatMap((group) => group.items);
}

/** Returns non-empty navigation groups after permission filtering. */
export function visibleNavigationGroups(permissions: readonly string[]): NavGroup[] {
  const granted = new Set(permissions);
  return NAV_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    items: group.items.filter((item) =>
      item.permissions.some((permission) => granted.has(permission)),
    ),
  })).filter((group) => group.items.length > 0);
}
