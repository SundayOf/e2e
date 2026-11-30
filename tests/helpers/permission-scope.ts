import type { BrowserContext } from '@playwright/test';

export type PermissionScope = {
  login: string;
  password: string;
  ids: { project: string; user: string; group: string };
};

export const permissionScopes = new WeakMap<BrowserContext, PermissionScope>();
