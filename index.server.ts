import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import { createPaseoClient, type PaseoClient } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createSettingsIssue, inspect } from "./server/admin.ts";
import { Engine } from "./server/engine.ts";
import { Records } from "./server/records.ts";
import { Loader, sessionsOn } from "./server/setup.ts";
import { TeamStore } from "./server/team.ts";
import { PaseoTool } from "./server/tools/paseo.ts";
import { boardRpc, chooseRpc, commandRpc, runJobRpc } from "./shared/board.ts";
import { createIssueRpc, initTeamRpc, inspectRpc, readTeamRpc, saveTeamRpc, statusRpc } from "./shared/rpc.ts";
import { machineSettings, type Machine } from "./shared/settings.ts";

const INTERVAL = 2 * 60_000;
const LOG_LINES = 200;
const HOME = process.env["PASEO_HOME"] ?? join(homedir(), ".paseo");
const DATA = join(HOME, "plugin-data", "foreman");

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(machineSettings);
  const recent: { at: number; message: string }[] = [];
  const log = (message: string) => {
    console.log(message);
    recent.push({ at: Date.now(), message });
    if (recent.length > LOG_LINES) recent.shift();
  };
  const teams = new TeamStore(DATA);
  const records = new Records(DATA, log);
  const loader = new Loader({ machineId: machineId(), hostname: hostname(), teams, log, sessions: (project) => sessionsOn(new PaseoTool(paseo!), records)(project) });
  let machine: Machine | undefined;
  const engine = new Engine({ load: () => loader.load(machine!), log });
  let paseo: PaseoClient | undefined;
  let stopped = false;

  let connecting: Promise<void> | undefined;
  /** Paseo 启动时先加载插件，之后才开始监听，所以要等 */
  const connect = async () => {
    if (paseo) return;
    for (let i = 0; i < 120 && !stopped; i++) {
      const url = daemonUrl();
      if (url) {
        const client = createPaseoClient({ url });
        await client.connect();
        paseo = client;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("等不到 Paseo 开始监听");
  };

  const tick = async () => {
    if (stopped || !machine?.projects.length) return;
    try {
      await (connecting ??= connect().finally(() => (connecting = undefined)));
      await engine.tick();
    } catch (error) {
      log(`出错：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    // 设置坏了就沿用上一次有效的，不退回默认值
    if (state.status !== "ready") return log(`本机设置读不出来，沿用上次的：${state.error}`);
    machine = state.values;
    void tick();
  };

  const unsubscribe = settings.subscribe(apply);
  void settings.read().then(apply, (error: unknown) => log(`本机设置读不出来：${String(error)}`));
  const timer = setInterval(() => void tick(), INTERVAL);
  // 会话一结束就接着走，不用等下一轮
  const unhook = server.addHook("agent.turn.after", async () => void tick());

  server.handle(inspectRpc, (input) => inspect((repo) => loader.connect(repo), input));
  server.handle(createIssueRpc, async ({ repo }) => ({ issue: await createSettingsIssue(teams, loader.connect(repo), repo) }));
  server.handle(initTeamRpc, async ({ repo, trunk }) => {
    teams.init(repo, trunk);
    return {};
  });
  server.handle(readTeamRpc, ({ repo, issue }) => teams.read(repo, issue, loader.connect(repo)));
  server.handle(saveTeamRpc, async ({ repo, issue, revision, values }) => {
    const result = await teams.save(repo, issue, loader.connect(repo), revision, values);
    if (result.status === "saved") void tick();
    return result;
  });
  server.handle(boardRpc, async () => engine.board());
  server.handle(commandRpc, async ({ repo, ref, command }) => {
    await engine.command(repo, ref, command);
    log(`${repo} ${ref} 面板操作：${command}`);
    void tick();
    return {};
  });
  server.handle(chooseRpc, async ({ repo, ref, session }) => {
    await engine.choose(repo, ref, session);
    return {};
  });
  server.handle(runJobRpc, async ({ repo, id }) => {
    await engine.runJob(repo, id);
    return {};
  });
  server.handle(statusRpc, async () => ({
    machine: hostname(),
    problems: [...loader.problems].map(([repo, message]) => ({ repo, message })),
    log: recent.toReversed(),
  }));

  return async () => {
    stopped = true;
    clearInterval(timer);
    unsubscribe();
    unhook();
    await engine.idle();
    await paseo?.close();
  };
}

/** 还没开始监听时是 undefined */
function daemonUrl(): string | undefined {
  const { listen } = JSON.parse(readFileSync(join(HOME, "paseo.pid"), "utf8")) as { listen: string | null };
  return listen ? `ws://${listen.replace(/^(0\.0\.0\.0|\[::\])/, "127.0.0.1")}/ws` : undefined;
}

/** 首次运行时随机生成，不用会变的主机名 */
function machineId(): string {
  const file = join(DATA, "machine-id");
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const id = randomUUID();
  mkdirSync(DATA, { recursive: true });
  writeFileSync(file, id, { flag: "wx" });
  return id;
}
