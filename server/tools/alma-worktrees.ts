/**
 * Alma 本机 HTTP 通信与工作树管理，供 AlmaTool 和 AlmaHerdrTool 共用。
 */
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { Git } from "../git.ts";
import type { Place, PlaceRequest } from "./tool.ts";

export function normalizePath(p: string | null | undefined): string | undefined {
  if (!p) return undefined;
  let resolved = p;
  if (process.platform === "win32" || !/^[A-Za-z]:[\\/]/.test(p)) {
    try {
      resolved = realpathSync(p);
    } catch {
      resolved = resolve(p);
    }
  }
  let out = resolved.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  out = out.replace(/^\/private(?=\/var\/|\/tmp\/)/, "");
  if (process.platform === "win32" || /^[A-Za-z]:\//.test(out)) {
    out = out.replace(/^[A-Za-z]:/, (d) => d.toLowerCase());
  }
  return out;
}

export function sameWorktreePath(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

export const REQUEST_TIMEOUT = 60_000;

export const workspaceSchema = z.object({
  id: z.string(),
  path: z.string(),
  isWorktree: z.boolean(),
  parentWorkspaceId: z.string().nullable(),
  worktreeBranch: z.string().nullable(),
  remoteHostId: z.string().nullable(),
  archivedAt: z.string().nullable(),
});
export type AlmaWorkspace = z.infer<typeof workspaceSchema>;

export class AlmaClient {
  readonly url: string;
  private readonly worktrees: string;

  constructor(url: string, worktrees: string) {
    this.url = url;
    this.worktrees = worktrees;
  }

  async request(method: string, path: string, body?: object): Promise<unknown> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT);
    try {
      const response = await fetch(this.url + path, {
        method,
        signal: abort.signal,
        ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`Alma ${method} ${path} 失败（${response.status}）：${text.slice(0, 300)}`);
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw abort.signal.aborted ? new Error(`Alma ${method} ${path} 太久没有答复`) : error;
    } finally {
      clearTimeout(timer);
    }
  }

  async places(): Promise<Place[]> {
    return (await this.workspaces()).filter((w) => w.isWorktree).map((w) => ({ id: w.id, dir: w.path }));
  }

  async open({ repoDir, branch, from, title }: PlaceRequest): Promise<Place> {
    // Alma 按字面比较路径，软链接的两种写法会登记两次
    const repo = realpathSync(repoDir);
    const project = await this.project(repo);
    // 不同位置的仓库可能同名
    const root = join(this.worktrees, `${basename(repo)}-${createHash("sha256").update(repo).digest("hex").slice(0, 6)}`);
    mkdirSync(root, { recursive: true });
    const path = join(realpathSync(root), branch.replace(/[^\w.-]+/g, "-"));
    const known = (await this.workspaces()).find((w) => sameWorktreePath(w.path, path) && w.parentWorkspaceId === project.id);
    if (known) return { id: known.id, dir: known.path };

    const trees = z.object({ worktrees: z.array(z.object({ path: z.string() })) }).parse(await this.request("GET", `/api/workspaces/${project.id}/git/worktrees`));
    // 目录建好了却没登记上：上次建到一半（Windows 下 git worktree list 返回正斜杠，需规范化比对）
    const built = trees.worktrees.some((t) => sameWorktreePath(t.path, path));
    // 不能告诉 Alma 从哪个提交开始，它总是用主目录当前的提交，所以先建好分支
    if (!built) await new Git(repo).ensureBranch(branch, from);
    // runSetup 会等依赖装完才答复，可能要很多分钟，留给会话自己装
    const body = built ? { existingPath: path } : { branch, path, createBranch: false, runSetup: false };
    const { workspace } = z.object({ workspace: workspaceSchema }).parse(await this.request("POST", `/api/workspaces/${project.id}/git/worktrees`, body));
    await this.request("PUT", `/api/workspaces/${workspace.id}`, { name: title });
    return { id: workspace.id, dir: workspace.path };
  }

  async archive(place: string): Promise<AlmaWorkspace | undefined> {
    const workspace = (await this.workspaces()).find((w) => w.id === place);
    if (!workspace) return undefined;
    // 只用不强制的删除。另一个 worktree/cleanup 接口会强删，不能用
    await this.request("DELETE", `/api/workspaces/${workspace.parentWorkspaceId}/git/worktrees`, { worktreePath: workspace.path, force: false });
    return workspace;
  }

  async workspaces(): Promise<AlmaWorkspace[]> {
    const all = z.array(workspaceSchema).parse(await this.request("GET", "/api/workspaces?includeWorktrees=true"));
    return all.filter((w) => !w.remoteHostId && !w.archivedAt);
  }

  private async project(repo: string): Promise<AlmaWorkspace> {
    const existing = (await this.workspaces()).find((w) => !w.isWorktree && sameWorktreePath(w.path, repo));
    return existing ?? workspaceSchema.parse(await this.request("POST", "/api/workspaces", { path: repo, name: basename(repo) }));
  }
}
