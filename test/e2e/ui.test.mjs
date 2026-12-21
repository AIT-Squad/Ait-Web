/**
 * L4 — browser UI E2E (Playwright + real built React console).
 * Uses the system Chrome via Playwright; the stack is the deterministic
 * scripted adapter + fake core, so no LLM or network service is involved.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";

import { startStack } from "./harness/stack.mjs";

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [];
  if (process.env.AIT_PLAYWRIGHT_MODULE) candidates.push(process.env.AIT_PLAYWRIGHT_MODULE);
  candidates.push(path.join(process.cwd(), "node_modules", "playwright"));
  candidates.push(path.join(process.cwd(), "web", "node_modules", "playwright"));
  try {
    const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    candidates.push(path.join(globalRoot, "playwright"));
    candidates.push(path.join(globalRoot, "@playwright", "cli", "node_modules", "playwright"));
  } catch {
    // npm not on PATH
  }
  for (const c of candidates) {
    try {
      return require(c);
    } catch {
      // try the next location
    }
  }
  return null;
}

const playwright = loadPlaywright();
const skip = playwright ? false : "Playwright is not installed (set AIT_PLAYWRIGHT_MODULE to a playwright package path)";

async function launchBrowser() {
  const options = { headless: true };
  if (process.env.AIT_CHROME_EXECUTABLE) {
    return playwright.chromium.launch({ ...options, executablePath: process.env.AIT_CHROME_EXECUTABLE });
  }
  try {
    return await playwright.chromium.launch({ ...options, channel: "chrome" });
  } catch {
    return playwright.chromium.launch(options);
  }
}

let stack;
let browser;
let page;
const external = [];

/** 点击顶栏按钮；失败时把页面文本带进错误信息（启动错误页 / 空白页一眼可辨）。 */
async function clickTop(p, testid, timeout = 30_000) {
  try {
    await p.locator(`[data-testid="${testid}"]`).click({ timeout });
  } catch (err) {
    const text = await p.locator("body").innerText().catch(() => "(no body)");
    throw new Error(`${testid} not clickable; page text: ${text.replace(/\s+/g, " ").slice(0, 400)}\n${String(err.message).split("\n")[0]}`);
  }
}

before(async () => {
  if (skip) return;
  stack = await startStack({ adapter: "scripted", core: "fake", fakeDelayMs: 120 });
  browser = await launchBrowser();
  page = await browser.newPage();
  await page.route("https://fonts.googleapis.com/**", (route) => route.abort());
  await page.route("https://fonts.gstatic.com/**", (route) => route.abort());
  page.on("request", (r) => {
    if (!r.url().startsWith(stack.base)) external.push(r.url());
  });
});

after(async () => {
  if (browser) await browser.close();
  if (stack) await stack.stop();
});

test("browser: stream → chunk draft direct-land → workspace written", { skip }, async () => {
  await page.goto(stack.url);
  // plan1 第二版：进入时左右栏默认最小化，先展开对话框再操作
  assert.equal(await page.locator(".c-rail").count(), 2, "进入时左右栏都应最小化");
  await page.locator('[data-testid="top-toggle-chat"]').click();
  const input = page.locator('[data-testid="chat-input"]');
  await input.waitFor({ state: "visible", timeout: 20_000 });
  await input.waitFor({ state: "attached" });
  await page.waitForFunction(() => !document.querySelector('[data-testid="chat-input"]')?.hasAttribute("disabled"), null, { timeout: 20_000 });

  // A discussion task is required for a chunk draft (plain chat turns do not
  // produce one), so drive the UI through the same /ait command as the console.
  await input.fill('/ait prd create "DRAFT please"');
  await page.locator('[data-testid="chat-send"]').click();

  const messages = page.locator('[data-testid="chat-messages"]');
  await messages.getByText("收到", { exact: false }).first().waitFor({ timeout: 20_000 });

  // v3 第 5 条：草稿直写版本工作区（无 /ait commit 采纳步骤）
  const draft = page.locator('[data-testid="chat-draft"]');
  await draft.waitFor({ timeout: 20_000 });
  assert.match(await draft.innerText(), /target_file: src\/demo\.py/);
  await messages.getByText("已直写版本工作区", { exact: false }).first().waitFor({ timeout: 20_000 });
  // 第九版本：对话区不封装任何 /ait 业务动作——草稿卡只是只读回执，没有任何业务按钮
  assert.equal(await page.locator('[data-testid="chat-draft-commit"]').count(), 0, "不应再有「写入工作区」按钮");
  assert.equal(await page.locator('[data-testid="chat-draft-lock"]').count(), 0, "草稿卡不再给「确认锁定」按钮（改为主图操作栏 / 手输 /ait）");
  assert.equal(await page.locator('[data-testid="chat-draft-discard"]').count(), 0, "草稿卡不再给「丢弃」按钮");
  assert.equal(await page.locator('[data-testid="chat-messages"] button').count(), 0, "对话消息区没有任何业务动作按钮");
  assert.match(await draft.innerText(), /锁定 \/ 丢弃请在主图操作栏执行/, "只读回执给出改走主图 / 手输 /ait 的提示");
  assert.equal(await page.getByText("收起草稿", { exact: true }).count(), 0);
  assert.equal(await page.getByText("丢弃未确认内容", { exact: true }).count(), 0);

  await page.locator('[data-testid="chat-history-toggle"]').click();
  await page.getByText("历史会话", { exact: false }).first().waitFor({ timeout: 10_000 });

  // plan1: 工作流常驻中间列顶部、10 步 ↔ 10 phase、取消引用 chunk 能力
  assert.equal(await page.locator(".c-wf").count(), 1, "工作流应常驻中间列，不再是独立页签");
  assert.equal(await page.locator('[data-testid^="wf-step-"]').count(), 10, "应有 10 个工作流步骤");
  // plan1 v4：自动执行是工作流条上的开关（PRD 锁定后才可开启）
  assert.equal(await page.locator('[data-testid="wf-auto-switch"]').count(), 1, "应有自动执行开关");
  assert.equal(await page.locator('[data-testid="wf-auto-start"]').count(), 0, "不再是「启动 / 停止」按钮");
  assert.equal(await page.getByText("@ 引用 chunk", { exact: false }).count(), 0, "不应再有 @ 引用入口");
  assert.equal(await page.locator(".msgrefs").count(), 0, "消息不应再携带 refs 渲染");
  await page.locator('[data-testid="top-toggle-tree"]').click();
  assert.ok((await page.locator(".c-side").innerText()).includes("需求目录"), "左侧目录应改名为需求目录");

  assert.ok(external.every((u) => u.startsWith("https://fonts.")), `unexpected external requests: ${external.join(",")}`);
  stack.assertNoLlmTraffic({ minPrompts: 1 });
});
test("browser: 工作流条开关门禁、说明弹层、回退按钮、右键菜单（服务端矩阵）", { skip }, async () => {
  const p = await browser.newPage();
  try {
    await p.route("https://fonts.googleapis.com/**", (route) => route.abort());
    await p.route("https://fonts.gstatic.com/**", (route) => route.abort());
    await p.goto(stack.url);

    // 进入时左右栏都是最小化的 rail
    assert.equal(await p.locator(".c-rail").count(), 2, "进入时左右栏都应最小化");

    // 自动执行开关：PRD 未锁定（或没有版本）时禁用，并在 title 里说明原因
    const sw = p.locator('[data-testid="wf-auto-switch"]');
    await sw.waitFor({ timeout: 20_000 });
    await p.waitForFunction(() => document.querySelectorAll('[data-testid^="wf-step-"]').length === 10, null, { timeout: 20_000 });
    const phase = await p.locator('[data-testid="status-mode"]').innerText().catch(() => "");
    assert.match(phase, /模式: (手动|自动执行中)/);
    if (await sw.isDisabled()) {
      assert.match((await sw.getAttribute("title")) ?? "", /PRD|版本/, "开关禁用时 title 说明原因");
    }

    // 「说明」弹层：两个场景与两种模式
    await p.locator('[data-testid="top-help"]').click();
    const help = p.locator('[data-testid="modal"][data-modal-type="help"]');
    await help.waitFor({ timeout: 10_000 });
    assert.match(await help.innerText(), /手动模式[\s\S]*自动模式/);
    await p.locator('[data-testid="help-close"]').click();
    await help.waitFor({ state: "hidden", timeout: 10_000 });

    // 回退上一步（第六版：按钮在工作流条，不在顶栏）：没有可回退目标时禁用；有目标时按钮直接显示目标阶段
    assert.equal(await p.locator('[data-testid="top-revert"]').count(), 0, "顶栏不再放回退按钮");
    const revert = p.locator('[data-testid="wf-revert"]');
    const label = (await revert.innerText()).trim();
    assert.ok(label === "回退上一步" || /^回退到「.+」$/.test(label), `回退按钮文案：${label}`);
    assert.equal(await revert.isDisabled(), !/^回退到「.+」$/.test(label), "只有存在回退目标时才可点击");

    // 右键菜单：菜单项只来自服务端矩阵；Esc 关闭；左击空白关闭
    await p.locator('[data-testid="top-toggle-tree"]').click();
    const row = p.locator(".c-frow").first();
    await row.waitFor({ timeout: 20_000 });
    const menu = p.locator('[data-testid="chunk-menu"]');
    await row.click({ button: "right" });
    await menu.waitFor({ timeout: 10_000 });
    assert.match(await menu.innerText(), /左击空白处关闭/);
    assert.equal(await menu.locator("button[data-testid^='chunk-menu-'], .minfo").count() > 0, true, "菜单至少有一项（动作或说明行）");
    await p.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden", timeout: 10_000 });
    await row.click({ button: "right" });
    await menu.waitFor({ timeout: 10_000 });
    await p.mouse.click(5, 5);
    await menu.waitFor({ state: "hidden", timeout: 10_000 });
    // 第五版 #4：React Flow 画布任意空白处左击也关闭（d3-zoom 会吞掉冒泡的 mousedown）
    const pane = p.locator(".react-flow__pane");
    if (await pane.count()) {
      await row.click({ button: "right" });
      await menu.waitFor({ timeout: 10_000 });
      await pane.click({ position: { x: 12, y: 12 } });
      await menu.waitFor({ state: "hidden", timeout: 10_000 });
    }

    // 第五版 #1/#4：圆点与标签同源（不再有 working 红点），目录标签等宽等高
    assert.equal(await p.locator(".c-st.working").count(), 0, "不应再有 core working 红点");
    const tags = await p.evaluate(() => [...document.querySelectorAll(".c-side .c-wtag")].map((e) => {
      const r = e.getBoundingClientRect();
      return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    }));
    if (tags.length > 1) {
      assert.ok(tags.every((t) => t.w === tags[0].w && t.h === tags[0].h), `相邻标签大小应一致：${JSON.stringify(tags)}`);
    }

    assert.ok(external.every((u) => u.startsWith("https://fonts.")), `unexpected external requests: ${external.join(",")}`);
  } finally {
    await p.close();
  }
});

test("browser: 第九版本——主图右击「设计 PRD」弹框装配 /ait 命令，对话只显示过程与结果", { skip }, async () => {
  const p = await browser.newPage();
  try {
    await p.route("https://fonts.googleapis.com/**", (route) => route.abort());
    await p.route("https://fonts.gstatic.com/**", (route) => route.abort());
    await p.goto(stack.url);

    // 展开左侧树 → 右击 PRD chunk → 服务端矩阵给出「设计 PRD」（带命令表单）
    await p.locator('[data-testid="top-toggle-tree"]').click();
    const row = p.locator(".c-frow").first();
    await row.waitFor({ timeout: 20_000 });
    await row.click({ button: "right" });
    const item = p.locator('[data-testid="chunk-menu-design-prd"]');
    await item.waitFor({ timeout: 10_000 });
    await item.click();

    const modal = p.locator('[data-testid="modal"][data-modal-type="command"]');
    await modal.waitFor({ timeout: 10_000 });
    const preview = modal.locator('[data-testid="command-form-preview"]');
    assert.match(await preview.innerText(), /^\/ait prd create \[PRD\]-.* --action modify ""$/, "空表单预览 = 服务端模板");
    await modal.locator('[data-testid="command-field-intent"]').fill("借阅逾期自动计算罚金");
    assert.match(await preview.innerText(), /借阅逾期自动计算罚金/, "命令预览随字段实时更新");
    await modal.locator('[data-testid="command-form-submit"]').click();
    await modal.waitFor({ state: "hidden", timeout: 10_000 });

    // 提交后命令投递到当前可见会话：对话显示装配出的 /ait 命令、过程与结果，且没有任何业务动作按钮
    const messages = p.locator('[data-testid="chat-messages"]');
    await messages.getByText("已直写版本工作区", { exact: false }).first().waitFor({ timeout: 20_000 });
    const text = await messages.innerText();
    assert.ok(text.includes("/ait prd create"), `对话区应显示装配出的 /ait 命令：${text.slice(0, 300)}`);
    assert.ok(text.includes("借阅逾期自动计算罚金"), "命令文本与表单输入一致");
    assert.equal(await p.locator('[data-testid="chat-draft-lock"]').count(), 0, "对话区没有「确认锁定」按钮");
    assert.equal(await p.locator('[data-testid="chat-draft-discard"]').count(), 0, "对话区没有「丢弃」按钮");
    assert.equal(await messages.locator("button").count(), 0, "对话消息区没有任何业务动作按钮");
  } finally {
    await p.close();
  }
});

test("browser: 启动与刷新过程不得出现页面脚本错误（首屏渲染早于工作流状态返回）", { skip }, async () => {
  const p = await browser.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(String(e.stack ?? e).split("\n").slice(0, 3).join(" | ")));
  try {
    for (let round = 0; round < 3; round++) {
      if (round === 0) await p.goto(stack.url);
      else await p.reload();
      // 首屏：10 个节点必须立即存在（此时工作流状态可能尚未返回）
      await p.waitForFunction(() => document.querySelectorAll('[data-testid^="wf-step-"]').length === 10, null, { timeout: 20_000 });
      // 状态到达后当前节点带行动标签
      await p.waitForFunction(() => !!document.querySelector(".c-tnode-go")?.textContent, null, { timeout: 20_000 });
      assert.equal(await p.locator('[data-testid="wf-step-hint"]').count(), 0, "未点击节点时不弹提示");
    }
    assert.deepEqual(errors, [], "页面脚本错误会让整页白屏");
  } finally {
    await p.close();
  }
});

test("browser: thinking placeholder + reload reattaches the live session", { skip }, async () => {
  // A slow adapter is the point: delivery accepted, nothing visible for a while.
  const slow = await startStack({ adapter: "scripted", core: "fake", fakeDelayMs: 1500 });
  const p = await browser.newPage();
  try {
    await p.route("https://fonts.googleapis.com/**", (route) => route.abort());
    await p.route("https://fonts.gstatic.com/**", (route) => route.abort());
    await p.goto(slow.url);
    await clickTop(p, "top-toggle-chat");
    const ready = () =>
      p.waitForFunction(() => !document.querySelector('[data-testid="chat-input"]')?.hasAttribute("disabled"), null, { timeout: 20_000 });
    const input = p.locator('[data-testid="chat-input"]');
    await input.waitFor({ state: "visible", timeout: 20_000 });
    await ready();

    // 第九版本：对话框就是纯会话，普通文本不再按阶段隐式进入 PRD 讨论——直接发普通对话即可
    await input.fill("hello restore");
    await p.locator('[data-testid="chat-send"]').click();

    // 1) 投递成功即出现"思考中"占位，不再是一片死寂
    const waiting = p.locator('[data-testid="chat-waiting"]');
    await waiting.waitFor({ state: "visible", timeout: 5_000 });
    assert.match(await waiting.innerText(), /已等待/, "占位气泡应带等待计时");

    const messages = p.locator('[data-testid="chat-messages"]');
    await messages.getByText("收到：hello restore", { exact: false }).first().waitFor({ timeout: 20_000 });
    await waiting.waitFor({ state: "hidden", timeout: 20_000 });

    // 2) 刷新页面 → 回到同一个 live 会话（复用 sessionId + 事件回放），不新开对话
    await p.reload();
    await clickTop(p, "top-toggle-chat");
    await ready();
    const restored = p.locator('[data-testid="chat-messages"]');
    await restored.getByText("收到：hello restore", { exact: false }).first().waitFor({ timeout: 20_000 });
    assert.equal(await p.locator('[data-testid="chat-waiting"]').count(), 0, "已完成的会话不应显示等待占位");
    assert.equal(
      await restored.getByText("收到：hello restore", { exact: false }).count(),
      1,
      "回放不应把历史消息重复渲染",
    );
    const opens = slow.auditText().match(/"POST \/aap\/v1\/sessions"/g) ?? [];
    assert.equal(opens.length, 1, "刷新后必须复用原会话，而不是新开一个");
  } finally {
    await p.close();
    await slow.stop();
  }
});

/** 等对话区出现某条命令的成功回执卡（"$ ait xxx … ok"）。一轮还没结束时投递的下一条命令
 *  会被 sendChat 丢掉（streaming 时直接返回），所以每条命令之间都要等。 */
function waitReceipt(p, cmdRe) {
  const src = cmdRe.source.replace("\\s+", "\\s+").replace(/\s/g, "\\s");
  return p.waitForFunction(
    (re) => new RegExp(`\\$ ${re}\\s+ok`).test(document.querySelector('[data-testid="chat-messages"]')?.innerText ?? ""),
    src,
    { timeout: 20_000 },
  );
}

/** 建版本后在同一对话里写需求：主图随草稿回执刷新，不需要用户刷新页面
 *  （会话的 SSE 监听器订阅后一直复用，事件驱动的刷新必须取最新的 viewVersion）。 */
async function assertGraphFollowsDraft(p, s, createVersion) {
  await p.route("https://fonts.googleapis.com/**", (route) => route.abort());
  await p.route("https://fonts.gstatic.com/**", (route) => route.abort());
  await p.goto(s.url);
  // 会话在「没有开发版本」时打开并订阅：此时 viewVersion 是 baseline
  await clickTop(p, "top-toggle-chat");
  const input = p.locator('[data-testid="chat-input"]');
  await input.waitFor({ state: "visible", timeout: 20_000 });
  await p.waitForFunction(() => !document.querySelector('[data-testid="chat-input"]')?.hasAttribute("disabled"), null, { timeout: 20_000 });

  await createVersion(p, input);
  // 版本建成后工作流进入 STEP 1 的 idle 态（主图操作栏出现「创建需求」）
  await p.locator('[data-testid="stage-act-create-prd"]').waitFor({ timeout: 20_000 });
  await waitReceipt(p, /ait version create \S+/);

  const messages = p.locator('[data-testid="chat-messages"]');
  // 新图项目（ait-specgraph/2）的首个 PRD 要给出根 id；mock 模型按 spec-evolution/1 的形状直写草稿
  await input.fill('/ait prd create [PRD]-library "图书馆管理系统：图书管理、借阅管理、读者管理"');
  await p.locator('[data-testid="chat-send"]').click();
  await messages.getByText("已直写版本工作区", { exact: false }).first().waitFor({ timeout: 20_000 });

  // 全程不 reload：草稿回执到达后主图标题的 chunk 数应大于 0
  await p
    .waitForFunction(() => /[1-9]\d* 个 chunk/.test(document.querySelector(".c-graph-title")?.textContent ?? ""), null, { timeout: 10_000 })
    .catch(async (err) => {
      const status = (await p.locator(".c-status").innerText()).replace(/\s+/g, " ");
      throw new Error(`草稿回执后主图仍无 chunk；状态栏：${status}\n${String(err.message).split("\n")[0]}`);
    });
}

test("browser: 主图随草稿回执刷新——STEP 1 表单建版本后在同一对话里写需求", { skip }, async () => {
  const s = await startStack({ adapter: "fake", core: "node", initCore: true, fakeDelayMs: 5, requireWebDist: true });
  const p = await browser.newPage();
  try {
    await assertGraphFollowsDraft(p, s, async () => {
      await clickTop(p, "top-init");
      await waitReceipt(p, /ait init --name \S+/);
      await p.locator('[data-testid="stage-act-create-version"]').click({ timeout: 20_000 });
      await p.locator('[data-testid="version-id"]').fill("v0.1");
      await p.locator('[data-testid="version-submit"]').click();
    });
  } finally {
    await p.close();
    await s.stop();
  }
});

test("browser: 主图随草稿回执刷新——手输 /ait version create 建版本后在同一对话里写需求", { skip }, async () => {
  const s = await startStack({ adapter: "fake", core: "node", initCore: true, fakeDelayMs: 5, requireWebDist: true });
  const p = await browser.newPage();
  try {
    await assertGraphFollowsDraft(p, s, async (_page, input) => {
      await clickTop(p, "top-init");
      await waitReceipt(p, /ait init --name \S+/);
      await input.fill("/ait version create v0.1");
      await p.locator('[data-testid="chat-send"]').click();
    });
  } finally {
    await p.close();
    await s.stop();
  }
});
