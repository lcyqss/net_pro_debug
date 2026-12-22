/**
 * 浏览器级 UI E2E（无头 Edge / Chrome + CDP，无需额外 npm 依赖）。
 *
 * 覆盖：登录、控制台连接、教程页、客户端模式真实请求、自动化场景运行、
 * 录制与回放、导出入口、移动端抽屉焦点管理。
 *
 * 用法：先启动服务端，再执行
 *   BASE_URL=http://127.0.0.1:8099 PASSWORD=test123456 \
 *     node packages/server/scripts/ui-e2e.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const PASSWORD = process.env.PASSWORD ?? 'test123456';
const LOGIN_USER = process.env.LOGIN_USER ?? '';
const DEBUG_PORT = Number(process.env.DEBUG_PORT ?? 9223);

const CANDIDATES = [
  process.env.BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/opt/google/chrome/chrome',
].filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  for (const candidate of CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('未找到 Edge/Chrome，可用 BROWSER_PATH 指定浏览器路径');
}

async function waitJson(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      /* 等待浏览器启动 */
    }
    await sleep(200);
  }
  throw new Error(`等待 ${url} 超时`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} 超时`));
      }, 30000);
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? '页面执行异常');
    }
    return result.result?.value;
  }

  async waitUntil(expression, label, timeoutMs = 15000, interval = 150) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(expression);
        if (value) return value;
        lastError = null;
      } catch (err) {
        lastError = err;
      }
      await sleep(interval);
    }
    throw new Error(`等待「${label}」超时${lastError ? `：${lastError.message}` : ''}`);
  }
}

let passed = 0;
let failed = 0;

async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (err) {
    failed++;
    console.log(`  \x1b[31m✗\x1b[0m ${name} → ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  const browser = findBrowser();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'netdebug-ui-e2e-'));
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let ws;
  try {
    await waitJson(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
    const targets = await waitJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可用的页面目标');
    ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const cdp = new Cdp(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const DIALOG = `document.querySelector('[role="dialog"]')`;
    const clickButton = async (text, scope = 'document') => {
      const result = await cdp.evaluate(`(() => {
        const root = ${scope};
        if (!root) return 'no-root';
        const button = [...root.querySelectorAll('button')].find((item) => {
          const label = item.textContent.replace(/\\s+/g, ' ').trim();
          return label === ${JSON.stringify(text)} || label.startsWith(${JSON.stringify(text)});
        });
        if (!button) return 'not-found';
        button.click();
        return 'ok';
      })()`);
      if (result !== 'ok') throw new Error(`无法点击按钮「${text}」：${result}`);
    };
    const setInput = async (selector, value) => {
      const ok = await cdp.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      if (!ok) throw new Error(`找不到输入框 ${selector}`);
    };
    const bodyHasText = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`;
    const dialogHasText = (text) =>
      `${DIALOG} && ${DIALOG}.innerText.includes(${JSON.stringify(text)})`;

    console.log('\n[1] 登录与控制台');
    await cdp.send('Page.navigate', { url: BASE_URL });
    await cdp.waitUntil('!!document.querySelector("input[type=password]")', '登录表单');
    await step('登录并进入控制台', async () => {
      await cdp.evaluate(`(() => {
        const username = ${JSON.stringify(LOGIN_USER)};
        if (username) {
          const input = document.querySelector('input[type=text]');
          if (input) {
            input.value = username;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
        const input = document.querySelector('input[type=password]');
        input.value = ${JSON.stringify(PASSWORD)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('form').requestSubmit();
        return true;
      })()`);
      await cdp.waitUntil('!!document.querySelector("header nav")', '控制台');
      await cdp.waitUntil(bodyHasText('已连接'), '控制通道连接');
      await cdp.waitUntil(bodyHasText('复制地址'), '端点已分配');
    });

    await step('操作提示显示在报文区域顶部，不遮挡右侧检查器', async () => {
      const clicked = await cdp.evaluate(`(() => {
        const button = [...document.querySelectorAll('#endpoint-panel button')].find(
          (item) => item.textContent.trim() === '复制地址',
        );
        if (!button) return false;
        button.click();
        return true;
      })()`);
      if (!clicked) throw new Error('未找到复制地址按钮');
      await cdp.waitUntil(`!!document.querySelector('[data-console-toast]')`, '控制台提示出现');
      const layout = await cdp.evaluate(`(() => {
        const t = document.querySelector('[data-console-toast]').getBoundingClientRect();
        const stream = document.querySelector('#stream-panel').getBoundingClientRect();
        const inspectorEl = document.querySelector('#inspector-panel');
        const inspector = inspectorEl.getBoundingClientRect();
        const inspectorVisible = inspector.width > 0 && inspector.height > 0;
        const overlap =
          inspectorVisible &&
          t.right > inspector.left + 1 &&
          t.left < inspector.right - 1 &&
          t.bottom > inspector.top + 1 &&
          t.top < inspector.bottom - 1;
        return {
          inside:
            t.left >= stream.left - 1 &&
            t.right <= stream.right + 1 &&
            t.top >= stream.top - 1 &&
            t.bottom <= stream.bottom + 1,
          overlap,
          rect: { left: Math.round(t.left), top: Math.round(t.top), right: Math.round(t.right), bottom: Math.round(t.bottom) },
          stream: { left: Math.round(stream.left), right: Math.round(stream.right) },
        };
      })()`);
      if (!layout.inside) throw new Error(`提示不在报文区域内: ${JSON.stringify(layout)}`);
      if (layout.overlap) throw new Error('提示遮挡检查器');
    });

    console.log('\n[2] 使用教程页');
    await step('从设置进入教程页并返回工作台', async () => {
      await cdp.evaluate(`document.querySelector('[data-nav="settings"]').click(); true`);
      await cdp.waitUntil(bodyHasText('外观主题'), '设置页');
      await cdp.evaluate(`document.querySelector('[data-settings-help]').click(); true`);
      await cdp.waitUntil(bodyHasText('三步开始调试'), '教程内容');
      await cdp.waitUntil(bodyHasText('命令行示例'), '教程命令示例');
      await clickButton('返回工作台');
      await cdp.waitUntil('!!document.querySelector("header nav")', '返回工作台');
      await cdp.waitUntil(`!${bodyHasText('三步开始调试')}`, '教程页关闭');
    });

    console.log('\n[3] 客户端模式');
    await step('自动化页打开客户端模式并发起真实 HTTP 请求', async () => {
      await cdp.evaluate(`document.querySelector('[data-nav="automation"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("[data-open-client]")', '自动化页');
      await cdp.evaluate(`document.querySelector('[data-open-client]').click(); true`);
      await cdp.waitUntil(`!!${DIALOG} && ${dialogHasText('客户端模式')}`, '客户端弹窗');
      await setInput('[role="dialog"] input.field', `${BASE_URL}/api/health`);
      await clickButton('发起请求', DIALOG);
      await cdp.waitUntil(dialogHasText('HTTP 200'), '客户端响应状态', 10000);
      await cdp.waitUntil(dialogHasText('成功'), '客户端请求成功');
      await clickButton('关闭', DIALOG);
      await cdp.waitUntil(`!${DIALOG}`, '客户端弹窗关闭');
      await cdp.evaluate(`document.querySelector('[data-nav="workbench"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("header nav")', '返回工作台');
    });

    console.log('\n[4] 自动化场景');
    await step('自动化页打开场景面板运行 wait 步骤并显示通过', async () => {
      await cdp.evaluate(`document.querySelector('[data-nav="automation"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("[data-open-scenario]")', '自动化页');
      await cdp.evaluate(`document.querySelector('[data-open-scenario]').click(); true`);
      await cdp.waitUntil(dialogHasText('自动化场景'), '场景弹窗');
      await setInput('#scenario-script', JSON.stringify({ steps: [{ type: 'wait', ms: 10 }] }));
      await clickButton('运行场景', DIALOG);
      await cdp.waitUntil(dialogHasText('场景通过'), '场景运行结果', 10000);
      await cdp.waitUntil(dialogHasText('等待 10 ms'), '场景步骤详情');
      await clickButton('关闭', DIALOG);
      await cdp.waitUntil(`!${DIALOG}`, '场景弹窗关闭');
      await cdp.evaluate(`document.querySelector('[data-nav="workbench"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("header nav")', '返回工作台');
    });

    console.log('\n[4.5] MCP 与 Agent 页面');
    await step('MCP 与 Agent 页面展示 MCP 端点和本地 Agent 入口且无横向溢出', async () => {
      await cdp.evaluate(`document.querySelector('[data-nav="mcp"]').click(); true`);
      await cdp.waitUntil(bodyHasText('/mcp'), 'MCP 页面');
      await cdp.waitUntil(bodyHasText('创建 Agent'), '本地 Agent 入口');
      const overflow = await cdp.evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
      if (overflow > 1) throw new Error(`MCP 页面横向溢出 ${overflow}px`);
      await cdp.evaluate(`document.querySelector('[data-nav="workbench"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("header nav")', '返回工作台');
    });

    console.log('\n[5] 录制与回放');
    await step('录制、保存、列表与回放视图', async () => {
      await clickButton('录制');
      await cdp.waitUntil(
        `[...document.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('停止'))`,
        '录制按钮进入停止状态',
      );

      // 用测试步骤中的客户端探测产生的事件之外，再通过自动化页发一条真实 HTTP 请求
      await cdp.evaluate(`document.querySelector('[data-nav="automation"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("[data-open-client]")', '自动化页');
      await cdp.evaluate(`document.querySelector('[data-open-client]').click(); true`);
      await cdp.waitUntil(dialogHasText('客户端模式'), '客户端弹窗');
      await setInput('[role="dialog"] input.field', `${BASE_URL}/api/health`);
      await clickButton('发起请求', DIALOG);
      await cdp.waitUntil(dialogHasText('HTTP 200'), '客户端响应状态', 10000);
      await clickButton('关闭', DIALOG);
      await cdp.waitUntil(`!${DIALOG}`, '客户端弹窗关闭');
      await cdp.evaluate(`document.querySelector('[data-nav="workbench"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("header nav")', '返回工作台');
      await sleep(300);

      await clickButton('停止');
      await cdp.waitUntil(bodyHasText('已保存录制'), '录制保存提示', 8000);
      await clickButton('回放');
      await cdp.waitUntil(dialogHasText('录制与回放'), '录制列表弹窗');
      await cdp.waitUntil(dialogHasText('PCAP'), '录制列表导出按钮');
      await cdp.waitUntil(dialogHasText('HAR'), '录制列表导出按钮');
      await clickButton('回放', DIALOG);
      await cdp.waitUntil(bodyHasText('退出回放'), '回放视图');
      await cdp.waitUntil(bodyHasText('播放'), '回放控制条');
      await clickButton('播放', DIALOG);
      await sleep(250);
      await clickButton('退出回放', DIALOG);
      await cdp.waitUntil(`!${bodyHasText('退出回放')}`, '退出回放视图');
    });

    console.log('\n[6] 移动端抽屉与焦点管理');
    await step('窄屏左抽屉可打开、Escape 关闭并归还焦点', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 800,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.send('Page.navigate', { url: BASE_URL });
      await cdp.waitUntil('!!document.querySelector("header nav")', '窄屏控制台');
      await cdp.evaluate(`document.querySelector('[data-panel-left]').click(); true`);
      await cdp.waitUntil(
        `document.querySelector('#endpoint-panel')?.className.includes('max-lg:translate-x-0') === true`,
        '左抽屉打开',
      );
      await cdp.waitUntil(
        `document.activeElement?.textContent?.trim() === '关闭'`,
        '焦点移到关闭按钮',
      );
      await cdp.evaluate(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`,
      );
      await cdp.waitUntil(
        `document.querySelector('#endpoint-panel')?.className.includes('-translate-x-full') === true`,
        '左抽屉关闭',
      );
      await cdp.waitUntil(
        `document.activeElement?.hasAttribute('data-panel-left') === true`,
        '焦点归还顶栏按钮',
      );
    });

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await cdp.send('Page.navigate', { url: BASE_URL });
    await cdp.waitUntil('!!document.querySelector("header nav")', '手机宽度控制台');
    await step('手机宽度导航抽屉：进入设置与教程并返回工作台', async () => {
      await cdp.evaluate(`document.querySelector('[data-mobile-nav]').click(); true`);
      await cdp.waitUntil(
        `document.querySelector('[data-nav="settings"]')?.getBoundingClientRect().left >= 0`,
        '手机导航抽屉打开',
      );
      await cdp.evaluate(`document.querySelector('[data-nav="settings"]').click(); true`);
      await cdp.waitUntil(bodyHasText('外观主题'), '手机设置页');
      await cdp.evaluate(`document.querySelector('[data-settings-help]').click(); true`);
      await cdp.waitUntil(bodyHasText('三步开始调试'), '手机端教程内容');
      await clickButton('返回工作台');
      await cdp.waitUntil('!!document.querySelector("header nav")', '手机端返回工作台');
    });

    await step('手机 390 宽度无横向溢出，场景弹窗内容不重叠且关闭按钮不竖排', async () => {
      const overflow = await cdp.evaluate(
        `document.documentElement.scrollWidth - window.innerWidth`,
      );
      if (overflow > 1) throw new Error(`控制台横向溢出 ${overflow}px`);
      if (Math.abs((await cdp.evaluate('window.innerWidth')) - 390) > 1) {
        throw new Error('手机视口布局宽度异常');
      }
      await cdp.evaluate(`document.querySelector('[data-mobile-nav]').click(); true`);
      await cdp.waitUntil(`!!document.querySelector('[data-nav="automation"]')`, '手机导航自动化入口');
      await cdp.evaluate(`document.querySelector('[data-nav="automation"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("[data-open-scenario]")', '手机自动化页');
      await cdp.evaluate(`document.querySelector('[data-open-scenario]').click(); true`);
      await cdp.waitUntil(dialogHasText('自动化场景'), '手机端场景弹窗');
      await sleep(250);
      const layout = await cdp.evaluate(`(() => {
        const dlg = document.querySelector('[role="dialog"]');
        const box = dlg.getBoundingClientRect();
        const close = [...dlg.querySelectorAll('button')].find((b) => /关闭/.test(b.textContent.trim()));
        const cr = close.getBoundingClientRect();
        const editor = dlg.querySelector('#scenario-script').getBoundingClientRect();
        const result = dlg.querySelector('[data-scenario-result]').getBoundingClientRect();
        const wrapped = [...dlg.querySelectorAll('button')].filter((b) => {
          const r = b.getBoundingClientRect();
          const text = b.textContent.replace(/\\s+/g, ' ').trim();
          return r.width > 0 && r.height > r.width * 1.5 && text.length <= 8;
        }).length;
        return {
          fits: box.left >= -1 && box.top >= -1 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1,
          closeWraps: cr.height > cr.width * 1.5,
          overlap: Math.abs(editor.left - result.left) < 20 && editor.bottom > result.top + 2,
          wrapped,
        };
      })()`);
      if (!layout.fits) throw new Error('手机端场景弹窗超出视口');
      if (layout.closeWraps) throw new Error('场景弹窗关闭按钮竖排');
      if (layout.wrapped > 0) throw new Error(`场景弹窗存在竖排换行按钮 ${layout.wrapped} 个`);
      if (layout.overlap) throw new Error('场景编辑区与运行结果面板重叠');
      await clickButton('关闭', DIALOG);
      await cdp.waitUntil(`!${DIALOG}`, '场景弹窗关闭');
      await cdp.evaluate(`document.querySelector('[data-mobile-nav]').click(); true`);
      await cdp.waitUntil(`!!document.querySelector('[data-nav="workbench"]')`, '手机导航工作台入口');
      await cdp.evaluate(`document.querySelector('[data-nav="workbench"]').click(); true`);
      await cdp.waitUntil('!!document.querySelector("header nav")', '手机返回工作台');
    });
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {
        /* 已关闭 */
      }
    }
    if (child && child.exitCode === null) child.kill();
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* Windows 下浏览器句柄可能稍晚释放 */
    }
  }

  console.log(`\nUI E2E 结果：${passed} 通过，${failed} 失败`);
  if (failed > 0) process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error('UI E2E 异常：', err);
  process.exit(1);
});
