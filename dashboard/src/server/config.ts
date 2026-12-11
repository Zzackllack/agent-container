import { resolve } from "node:path";

export interface Settings {
  home: string;
  workspace: string;
  state: string;
  t3Internal: string;
  t3Public: string;
  publicOrigin?: string;
  versions: string;
  /** Test/dev only: override the GitHub API base URL. Never set in production Compose. */
  syncApiBase?: string;
}
export function settings(): Settings {
  return {
    home: resolve(process.env.AGENT_HOME ?? "/home/agent"),
    workspace: resolve(process.env.AGENT_WORKSPACE ?? "/workspace"),
    state: resolve(process.env.DASHBOARD_STATE ?? "/var/lib/agent-dashboard"),
    t3Internal: process.env.T3_INTERNAL_URL ?? "http://workspace:3773",
    t3Public: process.env.T3_PUBLIC_URL ?? "http://localhost:3773",
    publicOrigin: process.env.DASHBOARD_PUBLIC_URL
      ? new URL(process.env.DASHBOARD_PUBLIC_URL).origin
      : undefined,
    versions: resolve(process.env.IMAGE_VERSIONS ?? "/app/versions"),
    syncApiBase: process.env.SYNC_API_BASE || undefined,
  };
}
