import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Git } from "../server/git.ts";
import { run } from "../server/run.ts";

let root: string;
let mine: string;
let other: string;
const sh = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (dir: string, file: string, text: string) => {
  writeFileSync(join(dir, file), text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-m", `改 ${file}`);
  return sh(dir, "rev-parse", "HEAD");
};
const branchFrom = (dir: string, name: string, from: string, file: string, text: string) => {
  sh(dir, "checkout", "-B", name, from);
  const head = commit(dir, file, text);
  sh(dir, "push", "origin", name);
  return { branch: name, commit: head };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "foreman-git-"));
  sh(root, "init", "--bare", "-b", "main", "origin.git");
  for (const name of ["mine", "other"]) {
    sh(root, "clone", "origin.git", name);
    sh(join(root, name), "config", "user.name", "t");
    sh(join(root, name), "config", "user.email", "t@example.invalid");
  }
  mine = join(root, "mine");
  other = join(root, "other");
  sh(mine, "checkout", "-B", "main");
  commit(mine, "a.txt", "1\n");
  sh(mine, "push", "origin", "main");
  sh(other, "fetch");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("没推送的内容", () => {
  it("改了没提交、提交了没推送都不算干净，推送后算", async () => {
    const git = new Git(mine);
    assert.equal(await git.isClean("main"), true);
    writeFileSync(join(mine, "new.txt"), "x");
    assert.equal(await git.isClean("main"), false);
    commit(mine, "new.txt", "y");
    assert.equal(await git.isClean("main"), false);
    sh(mine, "push", "origin", "main");
    assert.equal(await git.isClean("main"), true);
  });
  it("PR 合并后远端分支删掉了，推送过的提交仍算干净", async () => {
    const { commit: head } = branchFrom(mine, "work", "main", "b.txt", "b");
    sh(other, "push", "origin", "--delete", "work");
    const git = new Git(mine);
    await git.fetch();
    assert.equal(await git.isClean("work", head), true);
    commit(mine, "c.txt", "c");
    assert.equal(await git.isClean("work", head), false);
  });
});

describe("同步", () => {
  it("带上别人推的提交；别人强推过也跟上，并留备份", async () => {
    const { commit: old } = branchFrom(mine, "work", "main", "b.txt", "b");
    sh(other, "fetch");
    const { commit: forced } = (sh(other, "checkout", "-B", "work", "origin/main"), { commit: commit(other, "b.txt", "重写") });
    sh(other, "push", "--force", "origin", "work");
    const git = new Git(mine);
    await git.fetch();
    await git.sync("work", "sync");
    assert.equal(await git.head(), forced);
    assert.equal(sh(mine, "rev-parse", `foreman-backup/sync-${old.slice(0, 8)}`), old);
  });
  it("本地有没推送的内容时不动", async () => {
    branchFrom(mine, "work", "main", "b.txt", "b");
    const local = commit(mine, "c.txt", "c");
    const git = new Git(mine);
    await git.sync("work", "sync");
    assert.equal(await git.head(), local);
  });
  it("审核留下的改动收进 stash，不丢", async () => {
    const git = new Git(mine);
    const head = await git.head();
    writeFileSync(join(mine, "a.txt"), "改坏\n");
    writeFileSync(join(mine, "log.txt"), "x");
    await git.moveTo(head, "review");
    assert.equal(readFileSync(join(mine, "a.txt"), "utf8"), "1\n");
    assert.equal(existsSync(join(mine, "log.txt")), false);
    assert.match(sh(mine, "stash", "list"), /review/);
  });
});

describe("合成前置分支", () => {
  it("全部合入主干和前置，不碰当前工作树", async () => {
    const a = branchFrom(mine, "a", "main", "x.txt", "x");
    const b = branchFrom(mine, "b", "main", "y.txt", "y");
    sh(mine, "checkout", "main");
    const git = new Git(mine);
    assert.deepEqual(await git.integrate("base", "main", [a, b]), []);
    await git.fetch();
    const head = (await git.remoteHead("base"))!;
    for (const { commit } of [a, b]) assert.equal(await git.contains(head, commit), true);
    assert.equal(sh(mine, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    // 再来一次没有新东西，不产生新提交
    await git.integrate("base", "main", [a, b]);
    assert.equal(await git.remoteHead("base"), head);
  });
  it("报出冲突的分支，其余照合", async () => {
    const a = branchFrom(mine, "a", "main", "a.txt", "甲\n");
    const b = branchFrom(mine, "b", "main", "a.txt", "乙\n");
    const c = branchFrom(mine, "c", "main", "z.txt", "z");
    const git = new Git(mine);
    assert.deepEqual(await git.integrate("base", "main", [a, b, c]), ["b"]);
    await git.fetch();
    const head = (await git.remoteHead("base"))!;
    assert.equal(await git.contains(head, a.commit), true);
    assert.equal(await git.contains(head, b.commit), false);
    assert.equal(await git.contains(head, c.commit), true);
  });
});

describe("命令报错", () => {
  it("工作目录不存在或不是目录时明确报错，不误报成找不到命令", async () => {
    const missing = join(root, "does-not-exist");
    await assert.rejects(new Git(missing).remoteHead("main"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /工作目录不存在/);
      assert.doesNotMatch(error.message, /spawn git ENOENT/);
      return true;
    });
    const file = join(root, "plain-file");
    writeFileSync(file, "x");
    await assert.rejects(new Git(file).remoteHead("main"), /工作目录不是目录/);
    await assert.rejects(run("foreman-definitely-nonexistent-cmd-12345", [], { cwd: mine }), /ENOENT/);
  });
});
