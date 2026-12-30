/** worktree 创建成功后执行的本机脚本钩子；任何失败或超时均只记日志，不影响主流程。 */
import { execFile, spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { posix, win32 } from "node:path";

export const DEFAULT_POST_CREATE_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT = 8_192;

export interface PostCreateContext {
  worktreeDir: string;
  repoDir: string;
  repo: string;
  branch: string;
  ref?: string;
}

export interface PostCreateOptions {
  timeoutMs?: number;
  log?: (message: string) => void;
}

function escapePosixDoubleQuoted(text: string): string {
  return text.replace(/["\\`$]/g, "\\$&");
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把通过文件选择器选中的脚本路径整理成可在 worktree 根目录执行的命令。
 * 位于项目根目录内的文件会用 FOREMAN_REPO_DIR 变量引用，既支持已提交脚本也支持未提交的本地脚本。
 */
export function formatPickedScript(
  filePath: string,
  repoDir: string,
  options: { platform?: NodeJS.Platform; executable?: boolean } = {},
): string {
  const platform = options.platform ?? process.platform;
  const win = platform === "win32";
  const pathApi = win ? win32 : posix;
  const rel = pathApi.relative(repoDir, filePath);
  const insideRepo = rel !== "" && !rel.startsWith("..") && !pathApi.isAbsolute(rel);
  const ext = pathApi.extname(filePath).toLowerCase();

  let quotedPath: string;
  if (win) {
    const target = insideRepo ? `%FOREMAN_REPO_DIR%\\${rel.replaceAll("/", "\\")}` : filePath;
    quotedPath = `"${target.replaceAll('"', '""')}"`;
  } else {
    const target = insideRepo
      ? `$FOREMAN_REPO_DIR/${escapePosixDoubleQuoted(rel.replaceAll("\\", "/"))}`
      : escapePosixDoubleQuoted(filePath);
    quotedPath = `"${target}"`;
  }

  if (win) {
    if (ext === ".ps1") return `powershell -ExecutionPolicy Bypass -File ${quotedPath}`;
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".ts") return `node ${quotedPath}`;
    if (ext === ".py") return `python ${quotedPath}`;
    if (ext === ".sh") return `sh ${quotedPath}`;
    return quotedPath;
  }

  const executable = options.executable ?? isExecutableFile(filePath);
  if (executable) return quotedPath;
  if (ext === ".sh") return `sh ${quotedPath}`;
  if (ext === ".bash") return `bash ${quotedPath}`;
  if (ext === ".zsh") return `zsh ${quotedPath}`;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".ts") return `node ${quotedPath}`;
  if (ext === ".py") return `python3 ${quotedPath}`;
  return `sh ${quotedPath}`;
}

function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_OUTPUT) return current;
  return (current + chunk).slice(0, MAX_OUTPUT);
}

function terminateTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/t", "/f"], () => {});
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }, 2_000).unref();
}

/** 在新建的 worktree 根目录执行脚本；绝不抛出异常，返回是否执行成功。 */
export async function runPostCreateScript(
  script: string,
  ctx: PostCreateContext,
  options: PostCreateOptions = {},
): Promise<boolean> {
  const trimmed = script.trim();
  if (!trimmed) return true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_POST_CREATE_TIMEOUT_MS;
  const log = options.log ?? (() => {});
  const label = `${ctx.repo} ${ctx.branch}`;
  const startedAt = Date.now();
  log(`${label} 开始执行 worktree 创建后脚本`);

  const win = process.platform === "win32";
  const shell = win ? (process.env["ComSpec"] || "cmd.exe") : (process.env["SHELL"] || "/bin/sh");
  const args = win ? ["/d", "/s", "/c", trimmed] : ["-c", trimmed];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FOREMAN_WORKTREE_DIR: ctx.worktreeDir,
    FOREMAN_REPO_DIR: ctx.repoDir,
    FOREMAN_REPO: ctx.repo,
    FOREMAN_BRANCH: ctx.branch,
    ...(ctx.ref !== undefined && { FOREMAN_REF: ctx.ref }),
  };

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    const finish = (ok: boolean, detail?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const seconds = Math.max(0.1, (Date.now() - startedAt) / 1000).toFixed(1);
      if (ok) {
        log(`${label} worktree 创建后脚本执行成功（${seconds}s）`);
      } else {
        log(`${label} worktree 创建后脚本执行失败（不影响主流程，${seconds}s）：${detail ?? "未知错误"}`);
      }
      resolve(ok);
    };

    try {
      const child = spawn(shell, args, {
        cwd: ctx.worktreeDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !win,
      });
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout = appendCapped(stdout, chunk);
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr = appendCapped(stderr, chunk);
      });
      timer = setTimeout(() => {
        timedOut = true;
        terminateTree(child.pid);
        finish(false, `超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
      }, timeoutMs);
      timer.unref();
      child.on("error", (error) => {
        finish(false, error.message);
      });
      child.on("close", (code, signal) => {
        if (timedOut) return;
        if (code === 0) {
          finish(true);
          return;
        }
        const output = (stderr.trim() || stdout.trim()).slice(0, 600);
        const why = code !== null ? `退出码 ${code}` : `被信号 ${signal ?? "unknown"} 终止`;
        finish(false, output ? `${why}：${output}` : why);
      });
    } catch (error) {
      finish(false, error instanceof Error ? error.message : String(error));
    }
  });
}
