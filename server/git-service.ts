import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RepoItem } from "../shared/contracts";

const exec = promisify(execFile);
const githubExec = (args: string[]) =>
  exec("gh", args, {
    env: { ...process.env, GH_HOST: "github.com" },
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });

export function parseGitLabHost(urlOrHost?: string): string {
  if (!urlOrHost || !urlOrHost.trim()) return "gitlab.com";
  const raw = urlOrHost.trim();
  const parsed = new URL(raw.includes("://") ? raw : `https://${raw}`);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    [".", ".."].includes(parsed.hostname)
  )
    throw new Error("无效的 GitLab 地址");
  return parsed.host;
}

export function resolveCloneDir(dir?: string): string {
  const d = dir?.trim() || "~/Projects";
  if (d.startsWith("~")) {
    return path.join(os.homedir(), d.slice(1));
  }
  return path.resolve(d);
}

export async function checkGitHubAuth(): Promise<{
  installed: boolean;
  loggedIn: boolean;
  user?: string;
  error?: string;
}> {
  try {
    const { stdout } = await githubExec([
      "api",
      "user",
      "--hostname",
      "github.com",
    ]);
    const user = JSON.parse(stdout).login;
    if (typeof user !== "string" || !user) throw new Error("无法识别登录账户");
    return { installed: true, loggedIn: true, user };
  } catch (err: unknown) {
    const stderr =
      typeof err === "object" && err !== null && "stderr" in err
        ? String(err.stderr)
        : err instanceof Error
        ? err.message
        : String(err);
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String(err.code)
        : "";
    if (code === "ENOENT") {
      return {
        installed: false,
        loggedIn: false,
        error: "GitHub CLI (gh) 未安装",
      };
    }
    return {
      installed: true,
      loggedIn: false,
      error: stderr.trim() || "GitHub CLI 未登录",
    };
  }
}

export async function checkGitLabAuth(gitlabUrl?: string): Promise<{
  installed: boolean;
  loggedIn: boolean;
  host: string;
  user?: string;
  error?: string;
}> {
  const host = parseGitLabHost(gitlabUrl);
  try {
    const { stdout } = await exec("glab", ["api", "user", "--hostname", host], {
      timeout: 30_000,
    });
    const user = JSON.parse(stdout).username;
    if (typeof user !== "string" || !user) throw new Error("无法识别登录账户");
    return { installed: true, loggedIn: true, host, user };
  } catch (err: unknown) {
    const stderr =
      typeof err === "object" && err !== null && "stderr" in err
        ? String(err.stderr)
        : err instanceof Error
        ? err.message
        : String(err);
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String(err.code)
        : "";
    if (code === "ENOENT") {
      return {
        installed: false,
        loggedIn: false,
        host,
        error: "GitLab CLI (glab) 未安装",
      };
    }
    return {
      installed: true,
      loggedIn: false,
      host,
      error: stderr.trim() || `GitLab CLI (${host}) 未登录`,
    };
  }
}

async function isGitRepoLocally(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(targetPath, ".git"));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

export const REPO_PAGE_SIZE = 30;

interface RawGhRepo {
  nameWithOwner?: string;
  name?: string;
  description?: string;
  url?: string;
  sshUrl?: string;
  isPrivate?: boolean;
  defaultBranchRef?: { name?: string };
}

export async function fetchGitHubRepos(cloneBaseDir: string): Promise<RepoItem[]> {
  try {
    const { stdout } = await githubExec([
      "api",
      "user/repos?type=owner&sort=created&per_page=100",
      "--hostname",
      "github.com",
      "--paginate",
      "--jq",
      ".[] | {name, nameWithOwner:.full_name, description, url:.html_url, sshUrl:.ssh_url, isPrivate:.private, defaultBranchRef:{name:.default_branch}}",
    ]);
    const items = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RawGhRepo);
    const results: RepoItem[] = [];

    for (const item of items) {
      const fullName = item.nameWithOwner;
      if (!fullName) continue;
      const localPath = path.join(cloneBaseDir, "github.com", fullName);

      results.push({
        id: `github:${fullName}`,
        name: item.name || fullName.split("/")[1] || fullName,
        fullName,
        description: item.description || "",
        url: item.url || `https://github.com/${fullName}`,
        sshUrl: item.sshUrl || `git@github.com:${fullName}.git`,
        httpUrl: item.url
          ? `${item.url}.git`
          : `https://github.com/${fullName}.git`,
        defaultBranch: item.defaultBranchRef?.name || "main",
        provider: "github",
        isPrivate: Boolean(item.isPrivate),
        isLocal: false,
        localPath,
      });
    }

    return results;
  } catch (err: unknown) {
    throw new Error(
      `加载 GitHub 仓库失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

interface RawGitLabRepo {
  name?: string;
  path_with_namespace?: string;
  description?: string;
  web_url?: string;
  ssh_url_to_repo?: string;
  http_url_to_repo?: string;
  default_branch?: string;
  visibility?: string;
}

export async function fetchGitLabRepos(
  query: string | undefined,
  gitlabUrl: string | undefined,
  cloneBaseDir: string,
  page = 1
): Promise<RepoItem[]> {
  const host = parseGitLabHost(gitlabUrl);
  try {
    const params = new URLSearchParams({
      membership: "true",
      order_by: "last_activity_at",
      per_page: String(REPO_PAGE_SIZE),
      page: String(page),
    });
    if (query?.trim()) {
      params.set("search", query.trim());
      params.set("search_namespaces", "true");
    }
    const { stdout } = await exec(
      "glab",
      ["api", `projects?${params}`, "--hostname", host],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
    );

    const items = JSON.parse(stdout || "[]") as RawGitLabRepo[];
    if (!Array.isArray(items)) throw new Error("GitLab 返回了无效的仓库列表");

    const results: RepoItem[] = [];

    for (const item of items) {
      const fullName = item.path_with_namespace;
      if (!fullName) continue;
      const localPath = path.join(cloneBaseDir, host, fullName);

      results.push({
        id: `gitlab:${host}:${fullName}`,
        name: item.name || fullName.split("/").pop() || fullName,
        fullName,
        description: item.description || "",
        url: item.web_url || `https://${host}/${fullName}`,
        sshUrl: item.ssh_url_to_repo || `git@${host}:${fullName}.git`,
        httpUrl: item.http_url_to_repo || `https://${host}/${fullName}.git`,
        defaultBranch: item.default_branch || "main",
        provider: "gitlab",
        isPrivate:
          item.visibility === "private" || item.visibility === "internal",
        isLocal: false,
        localPath,
      });
    }

    return results;
  } catch (err: unknown) {
    throw new Error(
      `加载 GitLab 仓库失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

export async function cloneAndCreateWorkspace(
  params: {
    provider: "github" | "gitlab";
    repoFullName: string;
    cloneUrl: string;
    branch?: string;
    isolation: "worktree" | "local";
    gitlabUrl?: string;
    cloneDir?: string;
    operationId?: string;
  },
  paseo: PluginHandlerContext["paseo"]
): Promise<{ workspaceId: string; title: string; localPath: string }> {
  const cloneBaseDir = resolveCloneDir(params.cloneDir);
  const host =
    params.provider === "github"
      ? "github.com"
      : parseGitLabHost(params.gitlabUrl);
  const parts = params.repoFullName.split("/");
  if (
    parts.length < 2 ||
    parts.some(
      (part) => !part || part === "." || part === ".." || part.includes("\\")
    ) ||
    host === "." ||
    host === ".."
  ) {
    throw new Error("无效的仓库路径");
  }
  const targetPath = path.join(cloneBaseDir, host, params.repoFullName);

  const isLocal = await isGitRepoLocally(targetPath);

  // 1. 如果本地尚未克隆，先执行完整 clone 以确保 .git 和 HEAD 结构完整
  if (!isLocal) {
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    console.log(
      `[git-workspace] Cloning ${params.cloneUrl} into ${targetPath}...`
    );
    await exec("git", ["clone", "--", params.cloneUrl, targetPath]);
    console.log(`[git-workspace] Clone completed for ${params.repoFullName}`);
  }

  // 2. 本地已完整存在，安全创建 Paseo 工作区
  const workspace = await paseo.workspaces.create({
    ...(params.operationId ? { idempotencyKey: params.operationId } : {}),
    title: params.repoFullName,
    source:
      params.isolation === "worktree"
        ? {
            kind: "worktree",
            cwd: targetPath,
            action: "checkout",
            refName: params.branch || undefined,
          }
        : {
            kind: "directory",
            path: targetPath,
          },
  });

  return {
    workspaceId: workspace.id,
    title: params.repoFullName,
    localPath: targetPath,
  };
}
