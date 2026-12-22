import {
  base64ToBytes,
  bytesToHex,
  decodeTextPayload,
  PROTOCOLS,
  type Protocol,
  type WireEvent,
} from '@protobench/shared';

export interface StoredRecording {
  id: string;
  name: string;
  createdAt: number;
  durationMs: number;
  protocols: Protocol[];
  events: WireEvent[];
}

const DB_NAME = 'netdebug-recordings';
const STORE = 'recordings';
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('当前浏览器不支持本地录制存储'));
        return;
      }
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('打开本地录制库失败'));
    });
  }
  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('本地录制库操作失败'));
  });
}

export async function saveRecording(recording: StoredRecording): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).put(recording);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('保存录制失败'));
    tx.onabort = () => reject(tx.error ?? new Error('保存录制被中止'));
  });
}

export async function listRecordings(): Promise<StoredRecording[]> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readonly');
  const all = await requestToPromise(tx.objectStore(STORE).getAll() as IDBRequest<StoredRecording[]>);
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteRecording(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('删除录制失败'));
  });
}

export function recordingProtocols(recording: StoredRecording): Protocol[] {
  const present = new Set(recording.events.map((event) => event.protocol));
  return PROTOCOLS.filter((protocol) => present.has(protocol));
}

/* ------------------------------------------------------------------ */
/* 导出                                                                */
/* ------------------------------------------------------------------ */

export function downloadBlob(filename: string, data: BlobPart[], mime: string): void {
  const blob = new Blob(data, { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function recordingJsonl(recording: StoredRecording): string {
  return recording.events
    .map((event) => {
      const bytes = base64ToBytes(event.dataB64);
      return JSON.stringify({
        protocol: event.protocol,
        seq: event.seq,
        ts: event.ts,
        time: new Date(event.ts).toISOString(),
        dir: event.dir,
        peer: event.peer,
        connId: event.connId,
        topic: event.topic,
        bytes: event.bytes,
        hex: bytesToHex(bytes),
        text: bytes.length > 0 ? decodeTextPayload(bytes).text : '',
        note: event.note,
        http: event.http,
      });
    })
    .join('\n');
}

function simpleHash(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return hash;
}

const SERVER_PORTS: Record<Protocol, number> = {
  udp: 50000,
  tcp: 50001,
  http: 50002,
  ws: 50003,
  mqtt: 50004,
};

function ipv4Header(
  src: [number, number, number, number],
  dst: [number, number, number, number],
  protocol: number,
  payloadLength: number,
  id: number,
): Uint8Array {
  const total = 20 + payloadLength;
  const header = new Uint8Array(20);
  const view = new DataView(header.buffer);
  header[0] = 0x45;
  view.setUint16(2, total, false);
  view.setUint16(4, id & 0xffff, false);
  view.setUint16(6, 0x4000, false);
  header[8] = 64;
  header[9] = protocol;
  header[12] = src[0];
  header[13] = src[1];
  header[14] = src[2];
  header[15] = src[3];
  header[16] = dst[0];
  header[17] = dst[1];
  header[18] = dst[2];
  header[19] = dst[3];
  let sum = 0;
  for (let i = 0; i < 20; i += 2) sum += (header[i]! << 8) | (header[i + 1] ?? 0);
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  view.setUint16(10, ~sum & 0xffff, false);
  return header;
}

/** 把录制的报文导出为经典 PCAP（Ethernet + IPv4 + UDP/TCP），可在 Wireshark 中打开。 */
export function recordingPcap(recording: StoredRecording): Uint8Array {
  const chunks: Uint8Array[] = [];
  const globalHeader = new Uint8Array(24);
  const gv = new DataView(globalHeader.buffer);
  gv.setUint32(0, 0xa1b2c3d4, true);
  gv.setUint16(4, 2, true);
  gv.setUint16(6, 4, true);
  gv.setUint32(8, 0, true);
  gv.setUint32(12, 0, true);
  gv.setUint32(16, 262144, true);
  gv.setUint32(20, 1, true);
  chunks.push(globalHeader);

  const serverMac = [0x02, 0x00, 0x00, 0x00, 0x00, 0x01];
  const deviceMac = [0x02, 0x00, 0x00, 0x00, 0x00, 0x02];
  const serverIp: [number, number, number, number] = [10, 10, 0, 1];
  const deviceIp: [number, number, number, number] = [10, 10, 0, 2];
  let ipId = 1;

  for (const event of recording.events) {
    if (event.dir === 'sys') continue;
    if (!Number.isFinite(event.ts)) continue;
    const fullPayload = base64ToBytes(event.dataB64);
    if (fullPayload.length === 0) continue;
    const payload = fullPayload.length > 60_000 ? fullPayload.subarray(0, 60_000) : fullPayload;
    const isUdp = event.protocol === 'udp';
    const transport = isUdp ? 17 : 6;
    const srcIp = event.dir === 'in' ? deviceIp : serverIp;
    const dstIp = event.dir === 'in' ? serverIp : deviceIp;
    const srcMac = event.dir === 'in' ? deviceMac : serverMac;
    const dstMac = event.dir === 'in' ? serverMac : deviceMac;
    const serverPort = SERVER_PORTS[event.protocol];
    const devicePort = 41000 + (simpleHash(`${event.peer}:${event.connId ?? ''}`) % 1000);
    const srcPort = event.dir === 'in' ? devicePort : serverPort;
    const dstPort = event.dir === 'in' ? serverPort : devicePort;

    let transportHeader: Uint8Array;
    if (isUdp) {
      transportHeader = new Uint8Array(8);
      const tv = new DataView(transportHeader.buffer);
      tv.setUint16(0, srcPort, false);
      tv.setUint16(2, dstPort, false);
      tv.setUint16(4, 8 + payload.length, false);
      tv.setUint16(6, 0, false);
    } else {
      transportHeader = new Uint8Array(20);
      const tv = new DataView(transportHeader.buffer);
      tv.setUint16(0, srcPort, false);
      tv.setUint16(2, dstPort, false);
      tv.setUint32(4, event.seq, false);
      tv.setUint32(8, 0, false);
      transportHeader[12] = 0x50;
      transportHeader[13] = 0x18;
      tv.setUint16(14, 65535, false);
      tv.setUint16(16, 0, false);
      tv.setUint16(18, 0, false);
    }

    const ipHeader = ipv4Header(
      srcIp,
      dstIp,
      transport,
      transportHeader.length + payload.length,
      ipId++,
    );
    const ethernet = new Uint8Array(14);
    ethernet.set(dstMac, 0);
    ethernet.set(srcMac, 6);
    ethernet[12] = 0x08;
    ethernet[13] = 0x00;

    const frameLength = ethernet.length + ipHeader.length + transportHeader.length + payload.length;
    const record = new Uint8Array(16 + frameLength);
    const rv = new DataView(record.buffer);
    rv.setUint32(0, Math.floor(event.ts / 1000), true);
    rv.setUint32(4, (event.ts % 1000) * 1000, true);
    rv.setUint32(8, frameLength, true);
    rv.setUint32(12, frameLength, true);
    let offset = 16;
    record.set(ethernet, offset);
    offset += ethernet.length;
    record.set(ipHeader, offset);
    offset += ipHeader.length;
    record.set(transportHeader, offset);
    offset += transportHeader.length;
    record.set(payload, offset);
    chunks.push(record);
  }

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** 把录制中的 HTTP 请求/响应导出为 HAR 1.2。 */
export function recordingHar(recording: StoredRecording): string {
  const requests = new Map<string, WireEvent>();
  const responses = new Map<string, WireEvent>();
  for (const event of recording.events) {
    if (event.protocol !== 'http' || !event.http?.reqId) continue;
    if (event.dir === 'in' && event.http.kind === 'request') requests.set(event.http.reqId, event);
    if (event.dir === 'out' && event.http.kind === 'response') responses.set(event.http.reqId, event);
  }
  const toHeaders = (headers: Record<string, string | string[] | undefined> | undefined) =>
    Object.entries(headers ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => ({
        name,
        value: Array.isArray(value) ? value.join(', ') : String(value),
      }));

  const entries = [...requests.entries()].map(([reqId, req]) => {
    const res = responses.get(reqId);
    const reqBytes = base64ToBytes(req.dataB64);
    const resBytes = res ? base64ToBytes(res.dataB64) : new Uint8Array();
    const urlText = req.http?.url ?? '/';
    let queryString: Array<{ name: string; value: string }> = [];
    try {
      const parsed = new URL(urlText, 'http://debug.local');
      queryString = [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value }));
    } catch {
      /* 非法 URL 忽略查询串 */
    }
    const started = new Date(req.ts).toISOString();
    const time = res ? Math.max(0, res.ts - req.ts) : 0;
    const resHeaders = res?.http?.headers;
    const contentType = resHeaders?.['content-type'];
    const mimeType = Array.isArray(contentType) ? contentType[0] ?? '' : contentType ?? '';
    return {
      startedDateTime: started,
      time,
      request: {
        method: req.http?.method ?? 'GET',
        url: req.http?.url ?? '/',
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: toHeaders(req.http?.headers),
        queryString,
        headersSize: -1,
        bodySize: reqBytes.length,
        ...(reqBytes.length > 0
          ? {
              postData: {
                mimeType: req.http?.headers?.['content-type'] ?? 'application/octet-stream',
                text: decodeTextPayload(reqBytes).text,
              },
            }
          : {}),
      },
      response: {
        status: res?.http?.status ?? 0,
        statusText: '',
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: toHeaders(resHeaders),
        content: {
          size: resBytes.length,
          mimeType,
          text: resBytes.length > 0 ? decodeTextPayload(resBytes).text : '',
        },
        redirectURL: '',
        headersSize: -1,
        bodySize: resBytes.length,
      },
      cache: {},
      timings: { send: 0, wait: time, receive: 0 },
    };
  });

  return JSON.stringify(
    {
      log: {
        version: '1.2',
        creator: { name: '协议调试工作台', version: '0.1.0' },
        pages: [],
        entries,
      },
    },
    null,
    2,
  );
}
