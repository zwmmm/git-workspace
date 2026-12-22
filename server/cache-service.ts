import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { RepoItem, AuthStatus, RepoPage } from "../shared/contracts";
import {
  REPO_PAGE_SIZE,
  fetchGitHubRepos,
  fetchGitLabRepos,
  checkGitHubAuth,
  checkGitLabAuth,
  parseGitLabHost,
  resolveCloneDir,
} from "./git-service";

interface CacheData {
  lastSyncedAt: number;
  syncedAt?: { github?: number; gitlab?: Record<string, number> };
  github: RepoItem[];
  gitlab: Record<string, RepoItem[]>; // host -> repos
  auth: {
    github?: AuthStatus;
    gitlab?: Record<string, AuthStatus>;
  };
}

interface SyncConfig {
  gitlabUrl?: string;
  cloneDir?: string;
}
interface SyncResult {
  lastSyncedAt: number;
  auth: { github: AuthStatus; gitlab: AuthStatus };
  errors: string[];
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const CACHE_FILE = path.join(
  os.homedir(),
  ".paseo",
  "git-workspace-cache.json"
);

class RepoCacheService {
  private cache: CacheData = {
    lastSyncedAt: 0,
    github: [],
    gitlab: {},
    auth: {},
  };
  private isSyncing = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private initialized = false;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSync: { key: string; result: Promise<SyncResult> } | null =
    null;
  private attemptedSync = new Set<string>();
  private created = new Map<string, RepoItem>();
  private errors: Record<string, string> = {};
  private readConfig: () => Promise<SyncConfig> = async () => ({});

  async init(readConfig?: () => Promise<SyncConfig>) {
    if (readConfig) this.readConfig = readConfig;
    if (this.initialized) return;
    this.initialized = true;

    // Load from disk
    try {
      const data = await fs.readFile(CACHE_FILE, "utf-8");
      const parsed = JSON.parse(data) as CacheData;
      if (parsed && typeof parsed.lastSyncedAt === "number") {
        this.cache = parsed;
      }
    } catch {
      // Ignore missing cache file
    }

    const syncCurrent = async () => {
      try {
        const config = await this.readConfig();
        await this.syncAll(config.gitlabUrl, config.cloneDir);
      } catch (error) {
        console.error(
          "[git-workspace] Background sync:",
          error instanceof Error ? error.message : String(error)
        );
      }
    };
    this.initialTimer = setTimeout(() => {
      void syncCurrent();
    }, 500);
    this.syncTimer = setInterval(() => {
      void syncCurrent();
    }, 3 * 60 * 1000);
  }

  destroy() {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.initialTimer = null;
    this.syncTimer = null;
    this.initialized = false;
  }

  async getAuth(
    gitlabUrl?: string,
    forceRefresh = false
  ): Promise<{ github: AuthStatus; gitlab: AuthStatus }> {
    const host = parseGitLabHost(gitlabUrl);
    const cachedGh = this.cache.auth?.github;
    const cachedGl = this.cache.auth?.gitlab?.[host];

    if (!forceRefresh && cachedGh && cachedGl) {
      return { github: cachedGh, gitlab: cachedGl };
    }

    const [gh, gl] = await Promise.all([
      checkGitHubAuth(),
      checkGitLabAuth(gitlabUrl),
    ]);

    if (!this.cache.auth) this.cache.auth = {};
    if (!this.cache.auth.gitlab) this.cache.auth.gitlab = {};
    this.cache.auth.github = gh;
    this.cache.auth.gitlab[host] = gl;

    void this.persist();
    return { github: gh, gitlab: gl };
  }

  async syncAll(gitlabUrl?: string, cloneDir?: string): Promise<SyncResult> {
    const key = `${parseGitLabHost(gitlabUrl)}:${resolveCloneDir(cloneDir)}`;
    if (this.activeSync) {
      const pending = this.activeSync;
      const result = await pending.result;
      return pending.key === key ? result : this.syncAll(gitlabUrl, cloneDir);
    }
    this.attemptedSync.add(key);
    this.isSyncing = true;
    const pending = { key, result: this.performSync(gitlabUrl, cloneDir) };
    this.activeSync = pending;
    try {
      return await pending.result;
    } finally {
      if (this.activeSync === pending) {
        this.activeSync = null;
        this.isSyncing = false;
      }
    }
  }

  async rememberCreated(repo: RepoItem, gitlabUrl?: string) {
    this.created.set(repo.id, repo);
    if (repo.provider === "github")
      this.cache.github = [
        repo,
        ...this.cache.github.filter((item) => item.id !== repo.id),
      ];
    else {
      const host = parseGitLabHost(gitlabUrl);
      this.cache.gitlab[host] = [
        repo,
        ...(this.cache.gitlab[host] || []).filter(
          (item) => item.id !== repo.id
        ),
      ];
    }
    await this.persist();
  }

  private mergeCreated(
    repos: RepoItem[],
    provider: "github" | "gitlab",
    host: string
  ) {
    const ids = new Set(repos.map((repo) => repo.id));
    for (const repo of this.created.values()) {
      if (
        repo.provider !== provider ||
        (provider === "gitlab" && !repo.id.startsWith(`gitlab:${host}:`))
      )
        continue;
      if (ids.has(repo.id)) this.created.delete(repo.id);
      else repos = [repo, ...repos];
    }
    return repos;
  }

  private async performSync(
    gitlabUrl?: string,
    cloneDir?: string
  ): Promise<SyncResult> {
    const baseDir = resolveCloneDir(cloneDir);
    const host = parseGitLabHost(gitlabUrl);
    const [ghAuth, glAuth, ghRepos, glRepos] = await Promise.allSettled([
      checkGitHubAuth(),
      checkGitLabAuth(gitlabUrl),
      fetchGitHubRepos(baseDir),
      fetchGitLabRepos(undefined, gitlabUrl, baseDir),
    ]);
    if (!this.cache.auth) this.cache.auth = {};
    if (!this.cache.auth.gitlab) this.cache.auth.gitlab = {};
    if (ghAuth.status === "fulfilled") this.cache.auth.github = ghAuth.value;
    if (glAuth.status === "fulfilled")
      this.cache.auth.gitlab[host] = glAuth.value;
    if (!this.cache.syncedAt) this.cache.syncedAt = {};
    if (!this.cache.syncedAt.gitlab) this.cache.syncedAt.gitlab = {};
    const now = Date.now();
    if (ghRepos.status === "fulfilled") {
      this.cache.github = this.mergeCreated(ghRepos.value, "github", host);
      this.cache.syncedAt.github = now;
      delete this.errors.github;
    } else {
      this.errors.github = `GitHub: ${errorMessage(ghRepos.reason)}`;
    }
    if (glRepos.status === "fulfilled") {
      this.cache.gitlab[host] = this.mergeCreated(
        glRepos.value,
        "gitlab",
        host
      );
      this.cache.syncedAt.gitlab[host] = now;
      delete this.errors[host];
    } else {
      this.errors[host] = `GitLab (${host}): ${errorMessage(glRepos.reason)}`;
    }
    if (ghRepos.status === "fulfilled" || glRepos.status === "fulfilled")
      this.cache.lastSyncedAt = now;
    await this.persist();
    return {
      lastSyncedAt: this.cache.lastSyncedAt,
      auth: {
        github: this.cache.auth.github || {
          installed: true,
          loggedIn: false,
          checking: true,
        },
        gitlab: this.cache.auth.gitlab[host] || {
          installed: true,
          loggedIn: false,
          checking: true,
        },
      },
      errors: this.sourceErrors("all", host),
    };
  }

  private sourceErrors(provider: string, host: string): string[] {
    return [
      provider !== "gitlab" ? this.errors.github : undefined,
      provider !== "github" ? this.errors[host] : undefined,
    ].filter((error): error is string => Boolean(error));
  }

  private async persist() {
    try {
      await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
      await fs.writeFile(
        CACHE_FILE,
        JSON.stringify(this.cache, null, 2),
        "utf-8"
      );
    } catch (err: unknown) {
      console.error("[git-workspace] Persist error:", err);
    }
  }

  async getRepos(params: {
    provider?: "all" | "github" | "gitlab";
    page?: number;
    query?: string;
    gitlabUrl?: string;
    cloneDir?: string;
    forceRefresh?: boolean;
  }): Promise<{
    repos: RepoItem[];
    nextPage?: RepoPage;
    lastSyncedAt: number;
    isSyncing: boolean;
    auth: { github: AuthStatus; gitlab: AuthStatus };
    errors: string[];
    syncedAt: { github?: number; gitlab?: number };
  }> {
    const baseDir = resolveCloneDir(params.cloneDir);
    const host = parseGitLabHost(params.gitlabUrl);

    if (params.forceRefresh || !this.attemptedSync.has(`${host}:${baseDir}`)) {
      void this.syncAll(params.gitlabUrl, params.cloneDir);
    }

    const syncing = this.isSyncing;
    const { provider = "all", page = 1 } = params;
    const query = params.query?.trim() || "";
    const q = query.toLowerCase();
    const matches = (r: RepoItem) =>
      !q ||
      r.fullName.toLowerCase().includes(q) ||
      r.name.toLowerCase().includes(q) ||
      r.description.toLowerCase().includes(q);
    const all: RepoItem[] = [];
    const errors: string[] = [];
    let moreGitHub = false;
    let moreGitLab = false;
    if (provider !== "gitlab") {
      const github = q ? this.cache.github.filter(matches) : this.cache.github;
      const end = page * REPO_PAGE_SIZE;
      all.push(...github.slice(end - REPO_PAGE_SIZE, end));
      moreGitHub = github.length > end;
      errors.push(...this.sourceErrors("github", host));
    }
    if (provider !== "github") {
      const cached = this.cache.gitlab[host] || [];
      if (query || page > 1) {
        try {
          const gitlab = await fetchGitLabRepos(
            query || undefined,
            params.gitlabUrl,
            baseDir,
            page
          );
          all.push(...gitlab);
          moreGitLab = gitlab.length === REPO_PAGE_SIZE;
        } catch (error) {
          errors.push(`GitLab (${host}): ${errorMessage(error)}`);
          if (page === 1) all.push(...cached.filter(matches));
        }
      } else {
        all.push(...cached);
        moreGitLab = cached.length >= REPO_PAGE_SIZE;
        errors.push(...this.sourceErrors("gitlab", host));
      }
    }

    const updated = await Promise.all(
      all.map(async (item) => {
        const itemHost = item.provider === "github" ? "github.com" : host;
        const localPath = path.join(baseDir, itemHost, item.fullName);
        let isLocal = false;
        try {
          const stat = await fs.stat(path.join(localPath, ".git"));
          isLocal = stat.isDirectory() || stat.isFile();
        } catch {
          isLocal = false;
        }
        return { ...item, isLocal, localPath };
      })
    );

    const auth = {
      github: this.cache.auth?.github || {
        installed: true,
        loggedIn: false,
        checking: true,
      },
      gitlab: this.cache.auth?.gitlab?.[host] || {
        installed: true,
        loggedIn: false,
        checking: true,
      },
    };

    return {
      repos: updated,
      nextPage:
        moreGitHub || moreGitLab
          ? {
              page: page + 1,
              provider: moreGitHub && moreGitLab
                ? "all"
                : moreGitHub ? "github" : "gitlab",
            }
          : undefined,
      lastSyncedAt:
        params.provider === "github"
          ? this.cache.syncedAt?.github || 0
          : params.provider === "gitlab"
          ? this.cache.syncedAt?.gitlab?.[host] || 0
          : this.cache.lastSyncedAt,
      syncedAt: {
        github: this.cache.syncedAt?.github,
        gitlab: this.cache.syncedAt?.gitlab?.[host],
      },
      errors,
      isSyncing: syncing,
      auth,
    };
  }
}

export const repoCacheService = new RepoCacheService();
