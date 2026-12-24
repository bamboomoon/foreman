import { execFile } from "node:child_process";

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

export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { cwd: options.cwd, timeout: options.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        if (code === 0 || options.allow?.includes(code)) resolve({ code, stdout });
        else reject(new CommandError(`${command} ${args.slice(0, 3).join(" ")} 失败（${code}）：${(stderr || error?.message || "").trim().slice(0, 600)}`));
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}
