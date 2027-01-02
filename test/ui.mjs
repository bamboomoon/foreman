/** 在真窗口里点一遍界面：npm run test:ui [截图目录]。会弹出窗口，约 20 秒 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import pkg from "../package.json" with { type: "json" };
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

const PORT = 9342;
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const data = mkdtempSync(join(tmpdir(), "foreman-ui-test-"));
const child = spawn(electron, [fileURLToPath(new URL("fake.mjs", import.meta.url)), `--remote-debugging-port=${PORT}`], { env: { ...process.env, UI_TEST_DATA: data }, stdio: ["ignore", "pipe", "ignore"] });
const exited = new Promise((r) => child.on("exit", r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let output = "";
child.stdout.on("data", (chunk) => (output += chunk));
const calls = (name) => output.split("\n").filter((l) => l.startsWith("CALL ")).map((l) => JSON.parse(l.slice(5))).filter((c) => c[0] === name).map((c) => c.slice(1));

let failed = 0;
try {
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    await wait(250);
    page = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).then((all) => all.find((t) => t.type === "page"), () => undefined);
  }
  assert.ok(page, "窗口没开出来");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (socket.onopen = r));
  let n = 0;
  const pending = new Map();
  const errors = [];
  socket.onmessage = ({ data: text }) => {
    const m = JSON.parse(text);
    if (m.id) pending.get(m.id)(m.result);
    else if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description);
    else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
  };
  const send = (method, params = {}) => new Promise((r) => { pending.set(++n, r); socket.send(JSON.stringify({ id: n, method, params })); });
  await send("Runtime.enable");
  const ev = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception.description);
    return result.value;
  };
  /** 等到条件成立，最多 3 秒 */
  const until = async (expression, what) => {
    for (let i = 0; i < 30; i++) {
      if (await ev(expression)) return;
      await wait(100);
    }
    throw new Error(what);
  };
  const see = (text) => until(`document.body.innerText.includes(${JSON.stringify(text)})`, `没显示 ${text}`);
  const click = async (name, selector = "button,[role=tab],[role=option],[role=menuitem]") => {
    const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent && (e.ariaLabel === ${JSON.stringify(name)} || e.value === ${JSON.stringify(name)} || e.innerText.trim().startsWith(${JSON.stringify(name)})))`;
    await until(`!!${find}`, `找不到 ${name}`);
    // 等弹出动画停下，不然会点偏
    await wait(250);
    const [x, y] = await ev(`(() => { const e = ${find}; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await until(`(${find})?.contains(document.elementFromPoint(${x}, ${y}))`, `${name} 被遮挡`);
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    await wait(200);
  };
  const toggle = (label) => ev(`document.querySelector('[aria-label="${label}"]').click()`);
  const checkReviewerButton = async (label) => {
    const visible = await ev(`(() => {
      const button = document.querySelector('button[aria-label="${label}"]');
      if (!button?.offsetHeight) return false;
      const style = getComputedStyle(button);
      return style.backgroundColor !== "rgba(0, 0, 0, 0)" ||
        (parseFloat(style.borderWidth) > 0 && style.borderColor !== "rgba(0, 0, 0, 0)");
    })()`);
    assert.ok(visible, `${label} 缺少可见的按钮底色或边框`);
  };
  const fill = async (label, text) => {
    await ev(`(() => { const e = document.querySelector('[aria-label="${label}"]'); e.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), "value").set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await wait(150);
  };
  const blur = async () => { await ev("document.activeElement.blur()"); await wait(250); };
  const step = async (name, action) => {
    try {
      await action();
      console.log(`通过  ${name}`);
    } catch (error) {
      failed++;
      console.log(`失败  ${name}：${error.message}`);
    }
    if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    // 关闭已断言过的通知，避免多步累积遮住后续操作。
    await ev(`document.querySelectorAll('[data-position="bottom-right"] .mantine-Notification-closeButton').forEach((button) => button.click())`);
  };

  await step("待处理的单子写明要决定什么", async () => {
    await see(`v${pkg.version}`);
    await see("先减：贵 3 元");
  });
  await step("答复并继续", async () => {
    await fill("你的答复", "先减后折");
    await click("答复并继续");
    await see("等名额，继续处理");
    assert.deepEqual(calls("answer"), [["o/web", "issue:1", "先减后折"]]);
  });
  await step("Bug 分诊待拍板一键入队、排队 Bug 徽标排序与已跳过独立视图", async () => {
    // 主列表默认不混入已跳过单
    assert.equal(await ev(`document.body.innerText.includes("连点十次控制台警告")`), false);
    // 排队中自动放行 P0 Bug 显示 Bug P0 徽标，排在普通任务单“按销量排序”前面，详情展示分诊说明
    await see("Bug P0");
    assert.equal(await ev(`document.body.innerText.indexOf("提交表单白屏崩溃") < document.body.innerText.indexOf("按销量排序")`), true);
    await click("提交表单白屏崩溃");
    await see("分诊说明");
    await see("主干核实必现空指针崩溃");
    await click("按钮间距偏大");
    await see("偏离设计稿 4px");
    await click("入队修复");
    await see("已经执行");
    assert.deepEqual(calls("command").at(-1), ["o/web", "issue:6", "approve"]);
    await click("已跳过", "nav button");
    await see("连点十次控制台警告");
    await click("全部", "nav button");
  });
  await step("打开正在跑的会话", async () => {
    await click("登录提示");
    await click("打开会话");
    assert.deepEqual(calls("openSession"), [["s2"]]);
  });
  await step("按单子暂停和恢复", async () => {
    await click("暂停");
    await see("已暂停 · 审核 1/2");
    await click("恢复");
    await see("审核 1/2");
    assert.deepEqual(calls("setTaskPaused"), [["o/web", "issue:2", true], ["o/web", "issue:2", false]]);
  });
  await step("限额续跑（单个进度会话上）与清除账号限额冷却", async () => {
    await click("导出报表");
    await see("预计 15:02 自动续跑");
    await see("暂停");
    await click("续跑");
    await see("已发送继续，会话续跑中");
    assert.deepEqual(calls("resumeQuota"), [["o/web", "issue:5", "s5"]]);
    await see("限额冷却中");
    await click("清除 claude 限额");
    await see("已清除 claude 的限额冷却");
    assert.deepEqual(calls("clearQuota"), [["claude"]]);
    await click("登录提示");
  });
  await step("操作先确认，失败时写原因", async () => {
    await click("更多操作");
    await click("换一台机器做", "[role=menuitem]");
    await click("换一台机器做", "[role=dialog] button");
    await see("这张单刚刚变了");
    assert.deepEqual(calls("command").at(-1), ["o/web", "issue:2", "release"]);
  });
  await step("改选会话", async () => {
    await click("开发（sonnet）", "input");
    await click("返工（opus）", "[role=option]");
    assert.deepEqual(calls("choose"), [["o/web", "issue:2", "w2"]]);
  });
  await step("可以合并时先提醒依赖", async () => {
    await click("占位图");
    await click("查看 PR");
    assert.deepEqual(calls("openExternal"), [["https://github.com/o/web/pull/14"]]);
  });
  await step("定时任务", async () => {
    await click("定时任务", "nav button");
    await see("已启用");
    await see("已暂停");
    await see("正在跑");
    await see("主分支编译失败");
    await click("立即跑一次每日 QA");
    await click("打开会话");
    assert.deepEqual([calls("runJob"), calls("openWorkspace")], [[["o/web", "qa"]], [["p1"]]]);
  });
  await step("工作区管理：运行中与未提交禁删，未到可合并提示后可删，可合并直接删", async () => {
    await click("工作区", "nav button");
    await see("auto/issue-4");
    await see("auto/issue-1");
    await see("auto/issue-2");
    await see("auto/issue-9");
    assert.equal(await ev(`document.querySelector('[aria-label="删除工作区 auto/issue-2"]').disabled`), true);
    assert.equal(await ev(`document.querySelector('[aria-label="删除工作区 auto/issue-9"]').disabled`), true);
    assert.equal(await ev(`document.querySelector('[aria-label="删除工作区 auto/issue-1"]').disabled`), false);
    assert.equal(await ev(`document.querySelector('[aria-label="删除工作区 auto/issue-4"]').disabled`), false);
    // 未到可合并阶段：先提示再删除
    await click("删除工作区 auto/issue-1");
    await see("单子尚未到可合并阶段");
    await see("本地分支 auto/issue-1 会完整保留");
    await click("确认删除（保留分支）", "[role=dialog] button");
    await see("已删除工作区（已保留分支 auto/issue-1）");
    assert.deepEqual(calls("removeWorktree").at(-1), ["wt-att"]);
    // 可合并阶段：确认删除
    await click("删除工作区 auto/issue-4");
    await click("确认删除（保留分支）", "[role=dialog] button");
    await see("已删除工作区（已保留分支 auto/issue-4）");
    assert.deepEqual(calls("removeWorktree").at(-1), ["wt-done"]);
  });
  await step("项目本机支持更换代码目录与配置 Worktree 创建后脚本并保存", async () => {
    await click("web", "nav button");
    await click("本机", "[role=tab]");
    await see("/code/web");
    await click("更换目录");
    await see("已更新代码目录");
    await see("/code/web-renamed");
    assert.deepEqual(calls("setProjectDir").at(-1), ["o/web", "/code/web-renamed"]);
    await click("选择脚本");
    await until(`document.querySelector('[aria-label="Worktree 创建后执行脚本"]').value === 'sh "$FOREMAN_REPO_DIR/scripts/setup-worktree.sh"'`, "没填入选择的脚本");
    assert.deepEqual(calls("pickScript").at(-1), ["o/web"]);
    await fill("Worktree 创建后执行脚本", 'cp "$FOREMAN_REPO_DIR/.env" .env\nnpm ci');
    await click("保存脚本");
    await see("已保存工作树创建后脚本");
    const savedProject = calls("saveSettings").at(-1)[0].machine.projects[0];
    assert.equal(savedProject.postCreateScript, 'cp "$FOREMAN_REPO_DIR/.env" .env\nnpm ci');
  });
  await step("本机没有的模型标出来，并可配置审核者备用模型与备用提示词", async () => {
    await click("web", "nav button");
    await click("审核", "[role=tab]");
    await until(`[...document.querySelectorAll("input")].some((i) => i.value === "gone/x（本机没有）")`, "没标出来");
    await click("设置备用模型");
    await see("复用主审核者");
    await click("审核者 1 备用的模型", "input");
    await click("Sonnet", "[role=option]");
    await click("编辑备用提示词");
    await fill("备用提示词", "备用独立规范 {{task}}");
    await click("完成");
    await see("已独立设置");
    await click("保存");
    await see("已保存");
    assert.deepEqual(calls("saveTeam").at(-1)[2].reviewers[0].fallback, { model: "claude/sonnet", prompt: "备用独立规范 {{task}}" });
  });
  await step("审核可独立关闭且保留已配置的审核者", async () => {
    await click("再审范围", "input");
    await click("全量审核", "[role=option]");
    await toggle("自动审核");
    await see("已关闭，以下 1 个审核者配置已保留");
    await see("已独立设置");
    await click("保存");
    await see("已保存");
    const closedTeam = calls("saveTeam").at(-1)[2];
    assert.equal(closedTeam.reviewScope, "full");
    assert.equal(closedTeam.reviewEnabled, false);
    assert.equal(closedTeam.reviewers.length, 1);
    assert.deepEqual(closedTeam.reviewers[0].fallback, { model: "claude/sonnet", prompt: "备用独立规范 {{task}}" });
    await toggle("自动审核");
    await click("保存");
    await see("已保存");
    const reopenedTeam = calls("saveTeam").at(-1)[2];
    assert.equal(reopenedTeam.reviewEnabled, true);
    assert.equal(reopenedTeam.reviewers.length, 1);
    assert.deepEqual(reopenedTeam.reviewers[0].fallback, { model: "claude/sonnet", prompt: "备用独立规范 {{task}}" });
  });
  await step("全部暂停时跳过审核，自动审核开关不变", async () => {
    await checkReviewerButton("暂停审核者 1");
    await click("暂停审核者 1");
    await see("审核者已全部暂停，将跳过审核");
    await click("保存");
    const paused = calls("saveTeam").at(-1)[2];
    assert.equal(paused.reviewEnabled, true);
    assert.equal(paused.reviewers[0].paused, true);
    await checkReviewerButton("恢复审核者 1");
    assert.deepEqual(paused.reviewers[0].fallback, { model: "claude/sonnet", prompt: "备用独立规范 {{task}}" });
  });
  await step("新增审核者默认参与，暂停与恢复互不影响", async () => {
    await click("添加审核者");
    await see("1/2 参与");
    // 避开右下角连续保存的通知
    await ev(`document.querySelector('[aria-label="暂停审核者 2"]').scrollIntoView({ block: "center" })`);
    await click("暂停审核者 2");
    await see("审核者已全部暂停，将跳过审核");
    await click("恢复审核者 1");
    await see("1/2 参与");
    await toggle("自动审核");
    await see("已关闭，以下 2 个审核者配置已保留");
    await toggle("自动审核");
    await click("保存");
    const resumed = calls("saveTeam").at(-1)[2];
    assert.equal(resumed.reviewEnabled, true);
    assert.deepEqual(resumed.reviewers.map((r) => r.paused), [false, true]);
    assert.equal(resumed.reviewers[0].fallback.prompt, "备用独立规范 {{task}}");
  });
  await step("改模型并保存", async () => {
    await click("开发", "[role=tab]");
    await click("开发的模型", "input");
    await click("Sonnet", "[role=option]");
    await click("保存");
    await see("已保存");
    assert.deepEqual(calls("saveTeam").at(-1)[2].dev, { model: "claude/sonnet", timeoutMinutes: 60 });
  });
  await step("切换开发者保留旧配置，删除备选不影响启用项", async () => {
    await click("添加开发者");
    await fill("备选开发者 1超时", "35");
    await blur();
    await click("启用备选开发者 1");
    await click("保存");
    await see("已保存");
    const saved = calls("saveTeam").at(-1)[2];
    assert.equal(saved.dev.timeoutMinutes, 35);
    assert.deepEqual(saved.inactiveDevs, [{ model: "claude/sonnet", timeoutMinutes: 60 }]);
    await click("删除备选开发者 1");
    await click("保存");
    assert.deepEqual(calls("saveTeam").at(-1)[2].inactiveDevs, []);
    assert.equal(calls("saveTeam").at(-1)[2].dev.timeoutMinutes, 35);
  });
  await step("填错不能保存", async () => {
    await fill("超时", "");
    await see("要填数字");
    assert.ok(await ev(`[...document.querySelectorAll("button")].find((b) => b.innerText === "保存").disabled`));
    await click("放弃修改");
  });
  await step("返工新会话可沿用开发模型，也能改回指定模型", async () => {
    await click("修改", "[role=tab]");
    await click("第 2 次的模型", "input");
    await click("沿用开发模型", "[role=option]");
    await click("保存");
    await see("已保存");
    assert.deepEqual(calls("saveTeam").at(-1)[2].rework.rows[1], { session: "new", agent: "dev" });
    assert.equal(await ev(`document.querySelector('[aria-label="第 2 次的思考档位"]') === null`), true);
    await click("第 2 次的模型", "input");
    await click("Sonnet", "[role=option]");
    await click("保存");
    assert.deepEqual(calls("saveTeam").at(-1)[2].rework.rows[1], { session: "new", agent: { model: "claude/sonnet" } });
  });
  await step("配置 Bug 自动分诊并保存", async () => {
    await click("Bug 分诊", "[role=tab]");
    await ev(`[...document.querySelectorAll("input[type=radio]")].find((r) => r.value === "auto").click()`);
    await fill("每批分诊数量", "21");
    await see("每批最多 20 张");
    await fill("每批分诊数量", "15");
    await fill("每日自动放行上限", "5");
    await click("保存");
    await see("已保存");
    const savedTriage = calls("saveTeam").at(-1)[2].triage;
    assert.equal(savedTriage.mode, "auto");
    assert.ok(!("since" in savedTriage));
    assert.equal(savedTriage.dailyLimit, 5);
    assert.equal(savedTriage.batchSize, 15);
    assert.deepEqual(savedTriage.labels, ["auto:qa", "auto:bug"]);
  });
  await step("添加和修改定时任务", async () => {
    await click("定时任务", "[role=tab]");
    await click("添加任务");
    await click("空白任务", "[role=menuitem]");
    await fill("任务名字", "");
    await see("要填名字");
    await fill("任务名字", "清理");
    await fill("几点", "04:30");
    await fill("做什么", "清理无用临时文件");
    await ev(`[...document.querySelectorAll("input[type=checkbox]")].find((i) => i.value === "0").click()`);
    await click("保存");
    await until(`document.body.innerText.includes("记录在") || document.body.innerText.includes("全部任务")`, "页面没回来");
    const [, added] = calls("saveTeam").at(-1)[2].jobs;
    assert.deepEqual([added.id, added.name, added.time, added.days, added.model, added.enabled], ["job", "清理", "04:30", [1, 2, 3, 4, 5, 6], "claude/sonnet", false]);
  });
  await step("项目流程支持不接新单与全部暂停，别人先改了就不覆盖", async () => {
    await click("暂停流程");
    await click("暂停（不接新单）", "[role=menuitem]");
    await see("不接新单");
    assert.equal(calls("saveTeam").at(-1)[2].pause, "drain");
    await click("切换为全部暂停");
    await see("已暂停");
    assert.equal(calls("saveTeam").at(-1)[2].pause, "all");
    await click("恢复流程");
    await see("别人刚改过这份设置");
  });
  await step("本机设置改了就存，并可切换不接新单与全部暂停", async () => {
    await click("设置", "nav button");
    await fill("机器名", "二号机");
    await blur();
    await fill("同时最多做几张单", "4");
    await blur();
    await toggle("有单子等我处理时通知");
    await wait(250);
    await ev(`[...document.querySelectorAll("input[type=radio]")].find((r) => r.value === "drain").click()`);
    await see("不接新单 1/4");
    await ev(`[...document.querySelectorAll("input[type=radio]")].find((r) => r.value === "off").click()`);
    await see("本机 1/4");
    await click("暂停本机");
    await click("暂停（不接新单）", "[role=menuitem]");
    await see("不接新单 1/4");
    await click("恢复本机");
    await see("本机 1/4");
    await click("暂停本机");
    await click("全部暂停", "[role=menuitem]");
    await see("本机已暂停");
    const { machine: { name, total, pause }, notify } = calls("saveSettings").at(-1)[0];
    assert.deepEqual([name, total, pause, notify], ["二号机", 4, "all", false]);
  });
  await step("深色", async () => {
    await ev(`[...document.querySelectorAll("input[type=radio]")].find((r) => r.value === "dark").click()`);
    await click("定时任务", "nav button");
  });
  await step("深色下审核者的暂停和恢复按钮", async () => {
    await click("web", "nav button");
    await click("审核", "[role=tab]");
    await checkReviewerButton("暂停审核者 1");
    await checkReviewerButton("恢复审核者 2");
  });
  await step("控制台没有报错", async () => assert.deepEqual(errors, []));
  socket.close();
} finally {
  child.kill();
  await Promise.race([exited, wait(3000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await exited;
  rmSync(data, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
