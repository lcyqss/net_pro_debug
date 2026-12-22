export class PortPoolExhausted extends Error {
  constructor(base: number, size: number) {
    super(`端口池已耗尽（${base}-${base + size - 1}，共 ${size} 个）`);
    this.name = 'PortPoolExhausted';
  }
}

/**
 * 端口池。
 *
 * 只负责「挑一个没人用的号」并记录占用，是否真正 bind 成功由调用方通过
 * binder 回调告知 —— bind 失败会自动跳到下一个端口，不会把坏端口记成占用。
 *
 * 关键点：池子配多大都不会预先占用 fd，只有活跃会话才持有监听器。
 */
export class PortPool {
  private readonly used = new Set<number>();
  private cursor = 0;

  constructor(
    readonly base: number,
    readonly size: number,
  ) {
    if (size <= 0) throw new Error('端口池大小必须大于 0');
    if (base < 1024 || base + size - 1 > 65535) {
      throw new Error(`端口池区间非法：${base}-${base + size - 1}`);
    }
  }

  async acquire(binder: (port: number) => Promise<void>): Promise<number> {
    for (let i = 0; i < this.size; i++) {
      const port = this.base + ((this.cursor + i) % this.size);
      if (this.used.has(port)) continue;
      try {
        await binder(port);
      } catch {
        // 该端口被系统或其他进程占用，换下一个。
        continue;
      }
      this.used.add(port);
      this.cursor = (this.cursor + i + 1) % this.size;
      return port;
    }
    throw new PortPoolExhausted(this.base, this.size);
  }

  release(port: number): void {
    this.used.delete(port);
  }

  get inUse(): number {
    return this.used.size;
  }

  get available(): number {
    return this.size - this.used.size;
  }
}
