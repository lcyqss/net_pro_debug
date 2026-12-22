/**
 * VPS 远程执行助手（仅本地使用，凭据不提交）。
 *
 * 凭据读取顺序：环境变量 VPS_HOST/VPS_USER/VPS_PASS → tools/.vps.env
 * 代理：环境变量 VPS_PROXY → tools/.vps.env 的 VPS_PROXY → Windows 系统代理（v2rayN 等）
 *       代理使用 HTTP CONNECT（v2rayN 的混合端口 / HTTP 端口可用，如 http://127.0.0.1:10808）
 *
 * 用法：
 *   node tools/vps.mjs run "uname -a"
 *   node tools/vps.mjs put <本地路径> <远程路径>
 *   node tools/vps.mjs get <远程路径> <本地路径>
 *
 * 需要先：cd tools && pnpm install
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'ssh2';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 读取 Windows 当前用户系统代理（v2rayN 开启系统代理时写入注册表）。 */
function detectSystemProxy() {
  if (process.platform !== 'win32') return undefined;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8' },
    );
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(out)) return undefined;
    const server = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim();
    if (!server) return undefined;
    // 可能是 "host:port" 或 "http=host:port;https=host:port"
    let hostPort = server;
    if (server.includes('=')) {
      const parts = server
        .split(';')
        .map((item) => item.trim())
        .filter(Boolean);
      const httpPart = parts.find((item) => item.toLowerCase().startsWith('http='));
      const chosen = httpPart ?? parts[0];
      hostPort = chosen?.split('=')[1]?.trim() ?? '';
    }
    return hostPort ? `http://${hostPort}` : undefined;
  } catch {
    return undefined;
  }
}

function loadEnv() {
  const fromProcess = {
    host: process.env.VPS_HOST,
    port: Number(process.env.VPS_PORT ?? 22),
    username: process.env.VPS_USER,
    password: process.env.VPS_PASS,
    proxy: process.env.VPS_PROXY,
  };
  if (fromProcess.host && fromProcess.username && fromProcess.password) {
    return { ...fromProcess, proxy: fromProcess.proxy || detectSystemProxy() };
  }

  const file = path.join(here, '.vps.env');
  if (!fs.existsSync(file)) {
    throw new Error('缺少凭据：请设置 VPS_HOST/VPS_USER/VPS_PASS，或创建 tools/.vps.env');
  }
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index === -1) continue;
    env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return {
    host: env.VPS_HOST,
    port: Number(env.VPS_PORT ?? 22),
    username: env.VPS_USER,
    password: env.VPS_PASS,
    proxy: process.env.VPS_PROXY || env.VPS_PROXY || detectSystemProxy(),
  };
}

/** 通过 HTTP CONNECT 代理打开到目标的 TCP 隧道。 */
function openProxyTunnel(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(proxyUrl.includes('://') ? proxyUrl : `http://${proxyUrl}`);
    } catch {
      reject(new Error(`代理地址不合法：${proxyUrl}`));
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new Error('当前代理仅支持 HTTP CONNECT（请填 http://127.0.0.1:10808 这类混合端口）'));
      return;
    }
    const req = http.request({
      host: url.hostname,
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: { Host: `${targetHost}:${targetPort}` },
      agent: false,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode === 200) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}`));
      }
    });
    req.on('error', (err) => reject(new Error(`连接代理失败：${err.message}`)));
    req.end();
  });
}

async function connect() {
  const config = loadEnv();
  let sock;
  if (config.proxy) {
    try {
      sock = await openProxyTunnel(config.proxy, config.host, config.port);
    } catch (err) {
      throw new Error(`${err.message}；代理=${config.proxy}`);
    }
  }
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.on('ready', () => resolve(client));
    client.on('error', (err) => {
      if (sock) sock.destroy();
      reject(err);
    });
    client.connect({
      ...(sock ? { sock } : { host: config.host, port: config.port }),
      username: config.username,
      password: config.password,
      readyTimeout: 20000,
    });
  });
}

function exec(client, command, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    client.exec(command, { pty: false }, (err, stream) => {
      if (err) return reject(err);
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        stream.close();
        reject(new Error(`命令超时：${command.slice(0, 80)}`));
      }, timeoutMs);
      stream.on('data', (d) => process.stdout.write(d));
      stream.stderr.on('data', (d) => process.stderr.write(d));
      stream.on('data', (d) => (stdout += d));
      stream.stderr.on('data', (d) => (stderr += d));
      stream.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 0, stdout, stderr });
      });
    });
  });
}

function sftpPut(client, local, remote) {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) return reject(err);
      sftp.fastPut(local, remote, (err2) => (err2 ? reject(err2) : resolve()));
    });
  });
}

function sftpGet(client, remote, local) {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) return reject(err);
      sftp.fastGet(remote, local, (err2) => (err2 ? reject(err2) : resolve()));
    });
  });
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  const client = await connect();
  try {
    if (action === 'run') {
      const result = await exec(client, args.join(' '));
      process.exitCode = result.code === 0 ? 0 : 1;
    } else if (action === 'put') {
      await sftpPut(client, args[0], args[1]);
      console.log(`已上传 ${args[0]} → ${args[1]}`);
    } else if (action === 'get') {
      await sftpGet(client, args[0], args[1]);
      console.log(`已下载 ${args[0]} → ${args[1]}`);
    } else if (action === 'upload') {
      // 本地打 tar 后用 base64 分块推送，避免依赖远端工具
      const tarball = args[0];
      const remote = args[1];
      await sftpPut(client, tarball, remote);
      console.log(`已上传 ${tarball} → ${remote}`);
    } else {
      console.error('用法：node tools/vps.mjs run|put|get <参数>');
      process.exitCode = 2;
    }
  } finally {
    client.end();
  }
}

main().catch((err) => {
  console.error('VPS 操作失败：', err.message);
  process.exit(1);
});
