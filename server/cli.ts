/** 不开窗口直接跑：node server/cli.ts <本机设置文件> <paseo、alma 或 alma-herdr>=<地址> <机器编号> <数据目录> [--once] */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { machineSchema } from "../shared/settings.ts";
import { Engine } from "./engine.ts";
import { Records } from "./records.ts";
import { Loader, sessionsOn } from "./setup.ts";
import { TeamStore } from "./team.ts";
import { connect } from "./tools/connect.ts";

const [file, address, machineId, dataDir, once] = process.argv.slice(2);
if (!file || !address || !machineId || !dataDir) throw new Error("用法：node server/cli.ts <本机设置文件> <paseo 或 alma>=<地址> <机器编号> <数据目录> [--once]");
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
const { tool, close } = await connect(address, dataDir);
const loader = new Loader({ machineId, hostname: hostname(), teams: new TeamStore(dataDir), log, sessions: sessionsOn(tool, new Records(dataDir, log)) });
const engine = new Engine({ load: () => loader.load(machineSchema.parse(JSON.parse(readFileSync(file, "utf8")))), log });
do {
  await engine.tick();
  if (once) break;
  await new Promise((resolve) => setTimeout(resolve, 20_000));
} while (true);
await close();
