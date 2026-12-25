/** 不装插件直接跑：node server/cli.ts <本机设置文件> <Paseo 地址> <机器编号> <数据目录> [--once] */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { createPaseoClient } from "@getpaseo/client";
import { machineSchema } from "../shared/settings.ts";
import { Engine } from "./engine.ts";
import { Records } from "./records.ts";
import { Loader, sessionsOn } from "./setup.ts";
import { TeamStore } from "./team.ts";
import { PaseoTool } from "./tools/paseo.ts";

const [file, url, machineId, dataDir, once] = process.argv.slice(2);
if (!file || !url || !machineId || !dataDir) throw new Error("用法：node server/cli.ts <本机设置文件> <Paseo 地址> <机器编号> <数据目录> [--once]");
const paseo = createPaseoClient({ url });
await paseo.connect();
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
const loader = new Loader({ machineId, hostname: hostname(), teams: new TeamStore(dataDir), log, sessions: sessionsOn(new PaseoTool(paseo), new Records(dataDir, log)) });
const engine = new Engine({ load: () => loader.load(machineSchema.parse(JSON.parse(readFileSync(file, "utf8")))), log });
do {
  await engine.tick();
  if (once) break;
  await new Promise((resolve) => setTimeout(resolve, 20_000));
} while (true);
await paseo.close();
