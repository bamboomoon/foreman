import { existsSync, realpathSync } from "node:fs";
import { run } from "./run.ts";

/** 对一个本地仓库或工作树的 git 操作。不碰别的工作树，也不丢弃任何内容。 */
export class Git {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private async git(args: string[], allow?: number[]): Promise<{ code: number; stdout: string }> {
    const { code, stdout } = await run("git", args, { cwd: this.dir, timeoutMs: 120_000, ...(allow && { allow }) });
    return { code, stdout: stdout.trim() };
  }

  async fetch(): Promise<void> {
    await this.git(["fetch", "--quiet", "--prune", "origin"]);
  }

  /** origin 指向的仓库，owner/name；ssh 别名和自建域名也认 */
  async repo(): Promise<string | undefined> {
    const { code, stdout } = await this.git(["remote", "get-url", "origin"], [2, 128]);
    return code === 0 ? repoIn(stdout) : undefined;
  }

  async head(): Promise<string> {
    return (await this.git(["rev-parse", "HEAD"])).stdout;
  }

  /** 现在检出的分支；没有检出分支就是 undefined */
  async branch(): Promise<string | undefined> {
    return (await this.git(["branch", "--show-current"])).stdout || undefined;
  }

  /** 本地是否存在该分支 */
  async hasBranch(branch: string): Promise<boolean> {
    return (await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], [1])).code === 0;
  }

  /** 确保本地存在指定分支；如果不存在则在 commit 处创建，已存在则不动 */
  async ensureBranchAt(branch: string, commit: string): Promise<void> {
    if (!(await this.hasBranch(branch))) await this.git(["branch", "--no-track", branch, commit]);
  }

  /** 备好一个还没检出的本地分支。from 是起点，不给就用远端的同名分支。已有的只往前走，有自己的提交就不动。 */
  async ensureBranch(branch: string, from = `origin/${branch}`): Promise<void> {
    const { code, stdout } = await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], [1]);
    if (code !== 0) await this.git(["branch", "--no-track", branch, from]);
    else if (await this.contains(from, stdout)) await this.git(["branch", "--force", "--no-track", branch, from]);
  }

  /** 是不是同一个仓库的工作树 */
  async sharesRepo(other: Git): Promise<boolean> {
    const [a, b] = await Promise.all([this, other].map(async (git) => {
      if (!existsSync(git.dir)) return "";
      const { stdout } = await git.git(["rev-parse", "--path-format=absolute", "--git-common-dir"], [128]);
      return stdout && realpathSync(stdout);
    }));
    return a !== "" && a === b;
  }

  /** 远端分支的最新提交；没有这个分支就是 undefined */
  async remoteHead(branch: string): Promise<string | undefined> {
    const { code, stdout } = await this.git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], [1]);
    return code === 0 ? stdout : undefined;
  }

  async contains(commit: string, ancestor: string): Promise<boolean> {
    // 128：本地还没有这个提交
    return (await this.git(["merge-base", "--is-ancestor", ancestor, commit], [1, 128])).code === 0;
  }

  /** 工作树里是否有未提交或未跟踪的改动 */
  async hasUncommitted(): Promise<boolean> {
    return (await this.git(["status", "--porcelain"])).stdout !== "";
  }

  /** 当前分支是否有尚未推送到远端的提交。pushed 是已知推送过的提交，远端分支删掉后靠它判断。 */
  async hasUnpushed(branch: string, pushed?: string): Promise<boolean> {
    // 远端分支被强推过时，推送过的旧提交还在引用日志里
    const seen = (await this.git(["log", "-g", "--format=%H", `refs/remotes/origin/${branch}`, "--"], [128])).stdout.split("\n").filter(Boolean);
    if (pushed && (await this.git(["cat-file", "-e", `${pushed}^{commit}`], [1, 128])).code === 0) seen.push(pushed);
    return (await this.git(["rev-list", "--max-count=1", "HEAD", "--not", "--remotes=origin", ...seen])).stdout !== "";
  }

  /** 没有未提交、未推送的内容。pushed 是已知推送过的提交，远端分支删掉后靠它判断。 */
  async isClean(branch: string, pushed?: string): Promise<boolean> {
    if (await this.hasUncommitted()) return false;
    return !(await this.hasUnpushed(branch, pushed));
  }

  /** 停到远端分支的最新提交；本地有自己的内容时不动 */
  async sync(branch: string, label: string): Promise<void> {
    const remote = await this.remoteHead(branch);
    if (remote && (await this.head()) !== remote && (await this.isClean(branch))) await this.moveTo(remote, label);
  }

  /** 停到指定提交。没提交的内容收进 stash，不在这个提交里的本地提交留一个备份分支。 */
  async moveTo(commit: string, label: string): Promise<void> {
    if ((await this.git(["status", "--porcelain"])).stdout) await this.git(["stash", "push", "--include-untracked", "--message", label]);
    const head = await this.head();
    if (head === commit) return;
    if (!(await this.contains(commit, head))) await this.git(["branch", "--force", `foreman-backup/${label}-${head.slice(0, 8)}`, head]);
    await this.git(["reset", "--hard", "--quiet", commit]);
  }

  /**
   * 推送 branch = trunk + 每个前置分支，返回有冲突、没合进去的。
   * 已有的 branch 只往前走。合并在对象库里做，不碰任何工作树。
   */
  async integrate(branch: string, trunk: string, heads: { branch: string; commit: string }[]): Promise<string[]> {
    const existing = await this.remoteHead(branch);
    const trunkHead = await this.remoteHead(trunk);
    if (!trunkHead) throw new Error(`远端没有 ${trunk} 分支`);
    const start = existing ?? trunkHead;
    let tip = start;
    const conflicts: string[] = [];
    for (const { branch: name, commit } of [{ branch: trunk, commit: trunkHead }, ...heads]) {
      if (await this.contains(tip, commit)) continue;
      const merged = await this.git(["merge-tree", "--write-tree", tip, commit], [1]);
      if (merged.code !== 0) {
        conflicts.push(name);
        continue;
      }
      const tree = merged.stdout.split("\n", 1)[0]!;
      tip = (await this.git(["commit-tree", tree, "-p", tip, "-p", commit, "-m", `合并 ${name} 到 ${branch}`])).stdout;
    }
    if (!existing || tip !== start) await this.git(["push", "--quiet", "origin", `${tip}:refs/heads/${branch}`]);
    return conflicts;
  }
}

export const repoIn = (url: string): string | undefined => /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1];
