import { join } from "node:path";
import { createPaseoClient } from "@getpaseo/client";
import { AlmaTool } from "./alma.ts";
import { PaseoTool } from "./paseo.ts";
import type { Tool } from "./tool.ts";

/** address 如 alma=http://127.0.0.1:23001 或 paseo=ws://127.0.0.1:6767/ws */
export async function connect(address: string, dataDir: string): Promise<{ tool: Tool; close(): Promise<void> }> {
  const [, kind, url] = /^(paseo|alma)=(.+)$/.exec(address) ?? [];
  if (!url) throw new Error(`编程工具要写成 paseo=<地址> 或 alma=<地址>，不能是 ${address}`);
  if (kind === "alma") return { tool: new AlmaTool({ url, worktrees: join(dataDir, "worktrees") }), close: async () => {} };
  const paseo = createPaseoClient({ url });
  await paseo.connect();
  return { tool: new PaseoTool(paseo), close: async () => paseo.close() };
}
