import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const AuthStatusSchema = z.object({
  installed: z.boolean(),
  checking: z.boolean().optional(),
  loggedIn: z.boolean(),
  user: z.string().optional(),
  host: z.string().optional(),
  error: z.string().optional(),
});

export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const CheckAuthRpc = defineRpc({
  name: "git.check-auth",
  input: z.object({
    gitlabUrl: z.string().optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: z.object({
    github: AuthStatusSchema,
    gitlab: AuthStatusSchema,
  }),
});

export const RepoItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  fullName: z.string(),
  description: z.string(),
  url: z.string(),
  sshUrl: z.string(),
  httpUrl: z.string(),
  defaultBranch: z.string(),
  provider: z.enum(["github", "gitlab"]),
  isPrivate: z.boolean(),
  isLocal: z.boolean(),
  localPath: z.string(),
  updatedAt: z.string().optional(),
});

export type RepoItem = z.infer<typeof RepoItemSchema>;

const repoPage = z.object({
  provider: z.enum(["all", "github", "gitlab"]),
  page: z.number().int().positive(),
});
export type RepoPage = z.infer<typeof repoPage>;

export const ListReposRpc = defineRpc({
  name: "git.list-repos",
  input: z.object({
    provider: repoPage.shape.provider.default("all"),
    page: repoPage.shape.page.optional(),
    query: z.string().optional(),
    gitlabUrl: z.string().optional(),
    cloneDir: z.string().optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: z.object({
    repos: z.array(RepoItemSchema),
    nextPage: repoPage.optional(),
    lastSyncedAt: z.number().optional(),
    isSyncing: z.boolean().optional(),
    syncedAt: z
      .object({ github: z.number().optional(), gitlab: z.number().optional() })
      .optional(),
    auth: z
      .object({
        github: AuthStatusSchema,
        gitlab: AuthStatusSchema,
      })
      .optional(),
    errors: z.array(z.string()).optional(),
  }),
});

export const TriggerSyncRpc = defineRpc({
  name: "git.trigger-sync",
  input: z.object({
    gitlabUrl: z.string().optional(),
    cloneDir: z.string().optional(),
  }),
  output: z.object({
    success: z.boolean(),
    lastSyncedAt: z.number(),
    count: z.number(),
    errors: z.array(z.string()).optional(),
    auth: z.object({
      github: AuthStatusSchema,
      gitlab: AuthStatusSchema,
    }),
  }),
});

export const CreateWorkspaceRpc = defineRpc({
  name: "git.create-workspace",
  input: z.object({
    operationId: z.string().min(1),
    provider: z.enum(["github", "gitlab"]),
    repoFullName: z.string(),
    cloneUrl: z.string(),
    branch: z.string().optional(),
    isolation: z.enum(["worktree", "local"]).default("worktree"),
    gitlabUrl: z.string().optional(),
    cloneDir: z.string().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    title: z.string(),
    localPath: z.string(),
  }),
});

export const CreateRepositoryRpc = defineRpc({
  name: "git.create-repository",
  input: z.object({
    operationId: z.string().min(1),
    expectedOwner: z.string().min(1),
    namespaceId: z.number().int().positive().optional(),
    namespacePath: z.string().min(1).optional(),
    gitlabUrl: z.string().optional(),
    cloneDir: z.string().optional(),
    provider: z.enum(["github", "gitlab"]),
    name: z.string().trim().min(1),
    isPublic: z.boolean().default(false),
  }),
  output: z.object({ repo: RepoItemSchema, uncertain: z.boolean() }),
});

export const BrowseFoldersRpc = defineRpc({
  name: "git.browse-folders",
  input: z.object({ path: z.string().optional() }),
  output: z.object({
    path: z.string(),
    parent: z.string(),
    directories: z.array(z.object({ name: z.string(), path: z.string() })),
  }),
});

export const ImportFolderRpc = defineRpc({
  name: "git.import-folder",
  input: z.object({
    path: z.string().trim().min(1),
    operationId: z.string().min(1),
  }),
  output: CreateWorkspaceRpc.output,
});

export const GitLabGroupSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  fullPath: z.string().min(1),
});
export type GitLabGroup = z.infer<typeof GitLabGroupSchema>;
export const ListGitLabGroupsRpc = defineRpc({
  name: "git.list-gitlab-groups",
  input: z.object({ gitlabUrl: z.string() }),
  output: z.object({ groups: z.array(GitLabGroupSchema) }),
});
