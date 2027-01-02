import { execFile } from "node:child_process";
import { statSync } from "node:fs";

export interface RunOptions {
  cwd?: string;
  input?: string;
  timeoutMs?: number;
  /** 除 0 以外也算正常的退出码 */
  allow?: number[];
}

export interface RunResult {
  code: number;
  stdout: string;
}

export class CommandError extends Error {}

function missingCwdMessage(cwd: string): string | undefined {
  try {
    return statSync(cwd).isDirectory() ? undefined : `工作目录不是目录：${cwd}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return `工作目录不存在：${cwd}`;
    return undefined;
  }
}

function toCommandError(error: unknown, command: string, args: string[], cwd: string | undefined, stderr = ""): CommandError {
  const errCode = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const code = typeof errCode === "number" ? errCode : -1;
  if (cwd !== undefined && (errCode === "ENOENT" || errCode === "ENOTDIR")) {
    const reason = missingCwdMessage(cwd);
    if (reason) return new CommandError(reason);
  }
  const detail = stderr || (error instanceof Error ? error.message : String(error ?? ""));
  return new CommandError(`${command} ${args.slice(0, 3).join(" ")} 失败（${code}）：${detail.trim().slice(0, 600)}`);
}

export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = execFile(
        command,
        args,
        { cwd: options.cwd, timeout: options.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
          if (code === 0 || options.allow?.includes(code)) {
            resolve({ code, stdout });
            return;
          }
          reject(toCommandError(error, command, args, options.cwd, stderr));
        },
      );
    } catch (error) {
      reject(toCommandError(error, command, args, options.cwd));
      return;
    }
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}
