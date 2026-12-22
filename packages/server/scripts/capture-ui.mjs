/**
 * 用无头 Edge/Chrome 走一遍真实 UI：登录 → 切协议页 → 分配端口 → 真实收发 → 回包 → 截图。
 *
 * 用法：先启动服务端，再执行
 *   PROTOCOL=tcp node packages/server/scripts/capture-ui.mjs
 *   PROTOCOL=ws  OUT=docs/screenshots/ws.png node packages/server/scripts/capture-ui.mjs
 *
 * 环境变量：BASE_URL、PASSWORD、OUT、PROTOCOL（udp|tcp|ws）、UDP_HOST（覆盖设备端目标主机）
 */
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import https from 'node:https';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import mqtt from 'mqtt';
import WebSocket from 'ws';

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const PASSWORD = process.env.PASSWORD ?? 'test123456';
const PROTOCOL = (process.env.PROTOCOL ?? 'udp').toLowerCase();
const OUT = process.env.OUT ?? path.resolve(`docs/screenshots/${PROTOCOL}-console.png`);
const DEBUG_PORT = Number(process.env.DEBUG_PORT ?? 9222);

/** 环境变量开关：未设置、'0'、'false' 都当作关闭。 */
const enabled = (name) => {
  const value = process.env[name];
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
};

const LABEL = { udp: 'UDP', tcp: 'TCP', ws: 'WebSocket', http: 'HTTP', mqtt: 'MQTT' }[PROTOCOL];
const PAYLOAD = Buffer.from('6806000AAABBCCDD', 'hex');
const REPLY = Buffer.from('4F4B594553', 'hex');

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  for (const candidate of CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('未找到 Edge/Chrome');
}

async function waitJson(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      /* 还没起来 */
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
      }, 20000);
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

  /** 轮询直到表达式返回真值。 */
  async waitUntil(expression, label, timeoutMs = 30000, interval = 400) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.evaluate(expression);
      if (value) return value;
      await sleep(interval);
    }
    throw new Error(`等待「${label}」超时`);
  }
}

/** 建立"设备"连接，返回 { send, waitReply, close }。 */
async function createDevice(host, port) {
  if (PROTOCOL === 'udp') {
    const socket = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, resolve);
    });
    return {
      send: (buf) => socket.send(buf, port, host),
      waitReply: () =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('设备等待回包超时')), 20000);
          socket.once('message', (msg) => {
            clearTimeout(timer);
            resolve(Buffer.from(msg));
          });
        }),
      close: () => socket.close(),
    };
  }

  if (PROTOCOL === 'tcp') {
    const socket = net.createConnection({ host, port, noDelay: true });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return {
      send: (buf) => socket.write(buf),
      waitReply: () =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('设备等待回包超时')), 20000);
          socket.once('data', (chunk) => {
            clearTimeout(timer);
            resolve(Buffer.from(chunk));
          });
        }),
      close: () => socket.destroy(),
    };
  }

  const socket = new WebSocket(`ws://${host}:${port}`);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return {
    send: (buf) => socket.send(buf, { binary: true }),
    waitReply: () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('设备等待回包超时')), 20000);
        socket.once('message', (data) => {
          clearTimeout(timer);
          resolve(Buffer.from(data));
        });
      }),
    close: () => socket.close(),
  };
}

async function main() {
  const browser = findBrowser();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'netdebug-shot-'));
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  try {
    await waitJson(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
    const targets = await waitJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可用的页面目标');

    const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const cdp = new Cdp(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: Number(process.env.WIDTH ?? 1440),
      height: Number(process.env.HEIGHT ?? 900),
      deviceScaleFactor: 1,
      mobile: false,
    });

    // THEME=dark|light 可以强制配色方案，用来分别截图两套主题
    if (process.env.THEME) {
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: process.env.THEME }],
      });
    }

    console.log(`→ 打开页面（${PROTOCOL}）`);
    await cdp.send('Page.navigate', { url: BASE_URL });

    await cdp.waitUntil('!!document.querySelector("input[type=password]")', '登录表单');

    // NO_LOGIN：只截登录页
    if (enabled('NO_LOGIN')) {
      await sleep(600);
      const loginShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT, Buffer.from(loginShot.data, 'base64'));
      console.log(`→ 截图已保存：${OUT}`);
      ws.close();
      return;
    }

    console.log('→ 登录');
    await cdp.evaluate(`(() => {
      const username = ${JSON.stringify(process.env.LOGIN_USER ?? '')};
      if (username) {
        const userInput = document.querySelector('input[type=text]');
        if (userInput) {
          userInput.value = username;
          userInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      const input = document.querySelector('input[type=password]');
      input.value = ${JSON.stringify(PASSWORD)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('form').requestSubmit();
      return true;
    })()`);

    await cdp.waitUntil('!!document.querySelector("header nav")', '控制台');

    if (PROTOCOL === 'admin') {
      console.log('→ 创建演示账号');
      for (const name of ['alice', 'bob']) {
        await cdp.evaluate(
          `fetch('/api/admin/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: ${JSON.stringify(name)}, password: 'user-pass-123' }) }).then(r => r.status)`,
        );
      }

      console.log('→ 打开用户管理');
      await cdp.evaluate(`(() => {
        const button = document.querySelector('[data-admin-link]');
        if (!button) throw new Error('找不到「管理」入口');
        button.click();
        return true;
      })()`);
      await cdp.waitUntil('document.body.innerText.includes("新建账号")', '用户管理页');
      await sleep(1000);

      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
      console.log(`→ 截图已保存：${OUT}`);
      ws.close();
      return;
    }

    if (PROTOCOL !== 'udp') {
      console.log(`→ 切换到 ${LABEL} 标签页`);
      await cdp.evaluate(`(() => {
        const button = [...document.querySelectorAll('header nav button')]
          .find((b) => b.textContent.trim() === ${JSON.stringify(LABEL)});
        button.click();
        return true;
      })()`);
    }

    const address = await cdp
      .waitUntil('document.querySelector("code")?.textContent?.trim() ?? ""', '端口分配')
      .catch(async (err) => {
        const dump = await cdp.evaluate('document.body.innerText.replace(/\\s+/g, " ").slice(0, 300)');
        console.error('  页面当前内容:', dump);
        throw err;
      });
    if (!address.includes(':')) throw new Error('页面没有显示分配到的端口');

    const host = process.env.UDP_HOST ?? address.slice(0, address.lastIndexOf(':'));
    const port = Number(address.slice(address.lastIndexOf(':') + 1));
    console.log(`→ 分配到的地址：${address}`);

    let pendingAbort = null;
    let mqttClient = null;

    if (PROTOCOL === 'http') {
      // HTTP 是请求-响应模型：设备发请求 → 页面挂起 → 页面回写响应
      console.log(`→ 设备请求 http://${host}:${port}/api/demo?from=netdebug`);
      const responsePromise = fetch(`http://${host}:${port}/api/demo?from=netdebug`, {
        headers: { 'X-Debug-Client': 'netdebug-e2e' },
      });

      await cdp.waitUntil('document.querySelectorAll("[data-row]").length >= 1', '请求上屏');
      await sleep(400);

      console.log('→ 页面回写响应（默认 200 / JSON）');
      await cdp.evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '发送响应');
        if (!button) throw new Error('找不到「发送响应」按钮');
        button.click();
        return true;
      })()`);

      const response = await responsePromise;
      const body = await response.text();
      console.log(`→ 设备收到响应：HTTP ${response.status} ${body}`);
      if (response.status !== 200) throw new Error(`响应码异常：${response.status}`);

      // 再发一个请求保持挂起，截图里能同时看到「已响应」和「等待响应」
      console.log('→ 再发一个请求并保持挂起');
      pendingAbort = new AbortController();
      void fetch(`http://${host}:${port}/user/42?verbose=1`, {
        headers: { 'X-Debug-Client': 'netdebug-e2e' },
        signal: pendingAbort.signal,
      }).catch(() => null);
      await cdp.waitUntil(
        'document.body.innerText.includes("挂起请求（1）")',
        '挂起请求出现',
        10000,
      );
    } else if (PROTOCOL === 'mqtt') {
      console.log(`→ 设备连接 mqtt://${host}:${port}`);
      const client = mqtt.connect(`mqtt://${host}:${port}`, {
        clientId: 'ui-capture-client',
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: 30000,
      });
      await once(client, 'connect');
      client.subscribe('#', { qos: 1 });
      await sleep(500);

      console.log('→ 设备发布 device/status = online');
      client.publish('device/status', Buffer.from('online'), { qos: 1 });

      await cdp.waitUntil('document.querySelectorAll("[data-row]").length >= 1', '报文上屏');
      await sleep(400);

      // 页面用默认主题 debug/topic 发布 hello
      const receive = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('设备等待服务端发布超时')), 20000);
        client.on('message', (topic, payload) => {
          if (topic !== 'debug/topic') return;
          clearTimeout(timer);
          resolve({ topic, payload: payload.toString('utf8') });
        });
      });

      console.log('→ 页面发布 debug/topic = hello');
      await cdp.evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '发布');
        if (!button) throw new Error('找不到「发布」按钮');
        button.click();
        return true;
      })()`);

      const received = await receive;
      console.log(`→ 设备收到 ${received.topic}: ${received.payload}`);
      if (received.payload !== 'hello') throw new Error('Payload 不一致');

      // 保留连接到截图完成，否则面板上会显示「客户端离线」
      mqttClient = client;
    } else {
      const device = await createDevice(host, port);
      await sleep(300);

      if (process.env.RULES === 'auto') {
        // 在页面上真的点开「自动响应」并应用，验证 UI → 服务端这条链路
        console.log('→ 页面上开启自动响应规则');
        await cdp.evaluate(`(() => {
          const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '自动响应');
          if (!button) throw new Error('找不到「自动响应」按钮');
          button.click();
          return true;
        })()`);
        await sleep(400);
        await cdp.evaluate(`(() => {
          const input = document.querySelector('input.field');
          input.value = 'AUTO-OK';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        await sleep(300);
        await cdp.evaluate(`(() => {
          const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '应用规则');
          if (!button) throw new Error('找不到「应用规则」按钮');
          button.click();
          return true;
        })()`);
        await sleep(600);

        console.log(`→ 设备发送 ${PAYLOAD.toString('hex').toUpperCase()}`);
        const autoWait = device.waitReply();
        device.send(PAYLOAD);
        const autoReply = await autoWait;
        console.log(`→ 设备收到自动响应：${autoReply.toString()}`);
        if (autoReply.toString() !== 'AUTO-OK') throw new Error('自动响应内容不一致');

        await cdp.waitUntil('document.querySelectorAll("[data-row]").length >= 2', '自动响应上屏');
        await sleep(400);
        device.close();
      } else {
        console.log(`→ 设备发送 ${PAYLOAD.toString('hex').toUpperCase()}`);
        device.send(PAYLOAD);

        await cdp.waitUntil('document.querySelectorAll("[data-row]").length >= 1', '报文上屏');
        await sleep(300);

        console.log(`→ 页面回包 ${REPLY.toString('hex').toUpperCase()}`);
        const replyPromise = device.waitReply();

        await cdp.evaluate(`(() => {
          const input = document.querySelector('input.field');
          input.value = '${REPLY.toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim()}';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        await sleep(300);
        await cdp.evaluate(`(() => {
          const buttons = [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === '发送');
          buttons[buttons.length - 1].click();
          return true;
        })()`);

        const reply = await replyPromise;
        console.log(`→ 设备收到回包：${reply.toString('hex')}`);
        if (!reply.equals(REPLY)) throw new Error('回包内容不一致');
        device.close();
      }
    }

    // COMPOSER：验证 Ctrl+Enter 发送、发送历史与「发送后清空」
    if (enabled('COMPOSER')) {
      const result = await cdp.evaluate(`(async () => {
        const input = document.querySelector('[data-composer] input');
        if (!input) throw new Error('找不到发送输入框');
        const setValue = (value) => {
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const pressSend = () =>
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
        setValue('AA BB');
        pressSend();
        await new Promise((r) => setTimeout(r, 400));
        setValue('CC DD');
        pressSend();
        await new Promise((r) => setTimeout(r, 600));
        const store = JSON.parse(localStorage.getItem('nd.composer.history') ?? '{}');
        const chips = [...document.querySelectorAll('[data-composer] button')]
          .map((b) => b.textContent.trim())
          .filter((t) => /^[0-9A-Fa-f ]+$/.test(t));
        return { cleared: input.value === '', history: store.udp?.hex ?? [], chips };
      })()`);
      console.log('→ 发送历史:', JSON.stringify(result));
      if (!result.cleared) throw new Error('发送后输入框没有清空');
      if (!result.history.includes('CC DD')) throw new Error('发送历史未记录 CC DD');
      console.log('→ 发送区校验通过');
    }

    // JSONTEXT：验证换行不会被 ⏎ 之类的标记污染（复制出去必须能直接用）
    if (enabled('JSONTEXT') && port) {
      const payload = '{"type":"shell",\n  "data":{"command":"get_log","path":"/var/log"}}';
      const socket = dgram.createSocket('udp4');
      await new Promise((resolve) => socket.bind(0, resolve));
      // 必须在 send 回调里关闭，否则数据报可能还没发出去就被丢掉了
      await new Promise((resolve, reject) => {
        socket.send(Buffer.from(payload, 'utf8'), port, host, (err) => {
          socket.close();
          if (err) reject(err);
          else resolve();
        });
      });
      await sleep(1500);

      const rowTexts = await cdp.evaluate(
        `[...document.querySelectorAll('[data-row]')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim().slice(0, 50))`,
      );
      console.log('→ 当前报文行:', JSON.stringify(rowTexts));

      await cdp.evaluate(`(() => {
        const rows = [...document.querySelectorAll('[data-row]')];
        const target = rows.find((row) => row.textContent.includes('shell')) ?? rows[rows.length - 1];
        target.click();
        return true;
      })()`);
      await sleep(600);

      const shown = await cdp.evaluate(
        `document.querySelector('[data-inspector] pre')?.textContent ?? ''`,
      );
      console.log('→ 详情文本:', JSON.stringify(shown.slice(0, 60)));
      if (!shown.includes('shell')) throw new Error('选中的不是 JSON 报文');
      if (shown.includes('⏎')) throw new Error('文本里出现了 ⏎ 标记');
      if (!shown.includes('\n')) throw new Error('换行在显示时丢失了');
      console.log('→ 文本显示干净，无转义标记');
    }

    // BURST：灌一批报文，验证虚拟滚动只渲染可视区
    const burst = Number(process.env.BURST ?? 0);
    if (burst > 0) {
      console.log(`→ 灌入 ${burst} 条报文`);
      const socket = dgram.createSocket('udp4');
      await new Promise((resolve) => socket.bind(0, resolve));
      for (let i = 0; i < burst; i++) {
        socket.send(Buffer.from('A1B2C3D4', 'hex'), port, host);
        if (i % 20 === 0) await sleep(20);
      }
      socket.close();
      await sleep(3000);

      const stats = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('[data-row]');
        const text = document.body.innerText;
        const match = text.match(/(\\d+)\\s*条/);
        const first = rows[0];
        return { rendered: rows.length, reported: match ? Number(match[1]) : null, rowHeight: first ? first.getBoundingClientRect().height : 0 };
      })()`);
      console.log('→ 列表统计', JSON.stringify(stats));
      if (stats.rendered > 60) {
        throw new Error(`虚拟滚动失效：渲染了 ${stats.rendered} 行`);
      }
      console.log('→ 虚拟滚动生效');

      // 搜索过滤：先全中，再无匹配
      const hit = await cdp.evaluate(`(() => {
        const input = document.querySelector('input[placeholder^="搜索"]');
        input.value = 'a1b2';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(400);
      const hitCount = await cdp.evaluate(`(() => {
        const m = document.body.innerText.match(/(\\d+)\\s*\\/\\s*(\\d+)\\s*条/);
        return m ? { shown: Number(m[1]), total: Number(m[2]) } : { shown: -1, total: -1 };
      })()`);
      console.log('→ 搜索 a1b2:', JSON.stringify(hitCount));

      await cdp.evaluate(`(() => {
        const input = document.querySelector('input[placeholder^="搜索"]');
        input.value = 'zzzz';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(400);
      const missCount = await cdp.evaluate(`(() => {
        const m = document.body.innerText.match(/(\\d+)\\s*\\/\\s*(\\d+)\\s*条/);
        return m ? { shown: Number(m[1]), total: Number(m[2]) } : { shown: -1, total: -1 };
      })()`);
      console.log('→ 搜索 zzzz:', JSON.stringify(missCount));
      if (missCount.shown !== 0) throw new Error('搜索未过滤出 0 条');
      if (hitCount.shown <= 0) throw new Error('搜索 a1b2 应有命中');
      console.log('→ 搜索过滤生效');

      // 恢复空查询，截图里保留真实报文流
      await cdp.evaluate(`(() => {
        const input = document.querySelector('input[placeholder^="搜索"]');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(500);
    }

    // SELECT：点选一条报文，展示检查器详情
    if (enabled('SELECT')) {
      await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('[data-row]');
        const target = rows[rows.length - 1];
        if (!target) throw new Error('没有可点击的报文行');
        target.click();
        return true;
      })()`);
      await sleep(600);

      // 检查器是浮层时不能有遮罩：否则第一次点击会被遮罩吃掉，切报文要点两下
      const layer = await cdp.evaluate(`(() => {
        const inspector = document.querySelector('[data-inspector]');
        const open = Boolean(inspector && inspector.getBoundingClientRect().width > 0);
        const scrim = [...document.querySelectorAll('div')].some(
          (el) =>
            String(el.className).includes('bg-black/40') &&
            el.getBoundingClientRect().width > 0,
        );
        return { open, scrim };
      })()`);
      if (layer.open && layer.scrim) throw new Error('检查器打开时不应有遮罩');
      console.log('→ 检查器浮层无遮罩:', JSON.stringify(layer));

      // 再点另一条，确认一次点击就能切换
      const switched = await cdp.evaluate(`(() => {
        const rows = document.querySelectorAll('[data-row]');
        const target = rows[rows.length - 2];
        if (!target) return null;
        target.click();
        return true;
      })()`);
      if (switched) {
        await sleep(400);
        const selectedText = await cdp.evaluate(
          `document.querySelector('[data-inspector]')?.innerText.slice(0, 40) ?? ''`,
        );
        console.log('→ 一次点击切换后的详情:', JSON.stringify(selectedText));
      }
    }

    // TAB：点击检查器里的标签页（详情 / 规则 / 设置）
    if (process.env.TAB) {
      const label = process.env.TAB;
      await cdp.evaluate(`(() => {
        const root = document.querySelector('[data-inspector]');
        if (!root) throw new Error('找不到检查器');
        const button = [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)});
        if (!button) throw new Error('找不到标签页：' + ${JSON.stringify(label)});
        button.click();
        return true;
      })()`);
      await sleep(500);
    }

    // TLS：切到 HTTPS 后发一个 https 请求，验证地址与报文流
    if (enabled('TLS') && PROTOCOL === 'http') {
      await cdp.evaluate(`(() => {
        const button = document.querySelector('[data-inspector] [data-tls-toggle]');
        if (!button) throw new Error('找不到 TLS 开关');
        button.click();
        return true;
      })()`);
      await sleep(1200);

      const address = await cdp.evaluate(
        `document.querySelector('main aside code')?.textContent?.trim() ?? ''`,
      );
      const debugInfo = await cdp.evaluate(`(() => {
        const toggle = document.querySelector('[data-inspector] [data-tls-toggle]');
        const panel = document.querySelector('[data-inspector]');
        return {
          className: toggle ? toggle.className : null,
          disabled: toggle ? toggle.disabled : null,
          inspectorText: panel ? panel.innerText.replace(/\\s+/g, ' ').slice(0, 160) : null,
        };
      })()`);
      console.log('→ 切换后地址:', address, JSON.stringify(debugInfo));
      if (!address.startsWith('https://')) throw new Error('地址没有变成 https://');

      await new Promise((resolve, reject) => {
        const req = https.request(
          { host, port, path: '/secure/hello', method: 'GET', rejectUnauthorized: false },
          (res) => {
            res.resume();
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
        req.end();
      });
      await sleep(800);
      console.log('→ HTTPS 请求已发出');
    }

    // DRAWER：在窄屏下打开左/右抽屉，用于验证关闭入口
    if (enabled('DRAWER')) {
      const which = process.env.DRAWER === 'right' ? 'right' : 'left';
      await cdp.evaluate(`(() => {
        const button = document.querySelector('[data-panel-${which}]');
        if (!button) throw new Error('找不到面板开关');
        button.click();
        return true;
      })()`);
      await sleep(700);
      const closeVisible = await cdp.evaluate(`(() => {
        const aside = document.querySelectorAll('main aside')[${which === 'left' ? 0 : 1}];
        if (!aside) return false;
        const button = [...aside.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭');
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })()`);
      console.log(`→ 已打开 ${which} 抽屉，关闭按钮可见:`, closeVisible);
      if (!closeVisible) throw new Error('抽屉里没有可见的关闭按钮');
    }

    // PANELS：验证左右面板可以在桌面端收起/展开
    if (enabled('PANELS')) {
      const measure = () =>
        cdp.evaluate(`(() => {
          const asides = [...document.querySelectorAll('main aside')];
          return asides.map((a) => Math.round(a.getBoundingClientRect().width));
        })()`);

      const before = await measure();
      await cdp.evaluate(`(() => { document.querySelector('[data-panel-left]').click(); return true; })()`);
      await sleep(400);
      const collapsed = await measure();
      await cdp.evaluate(`(() => { document.querySelector('[data-panel-left]').click(); return true; })()`);
      await sleep(400);
      const restored = await measure();

      console.log('→ 面板宽度:', JSON.stringify({ before, collapsed, restored }));
      if (collapsed[0] !== 0) throw new Error('左面板没有收起');
      if (!(before[0] > 0 && restored[0] > 0)) throw new Error('左面板没有恢复');
      console.log('→ 面板折叠正常');
    }

    await sleep(500);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
    console.log(`→ 截图已保存：${OUT}`);

    pendingAbort?.abort();
    mqttClient?.end(true);
    ws.close();
  } finally {
    child.kill();
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('截图失败：', err);
  process.exit(1);
});
