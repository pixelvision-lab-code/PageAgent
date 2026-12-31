// A very small CDP client, so the harness has no dependency to install.
//
// The extension ships with zero node_modules and this repository keeps it that
// way: Node 22+ has a global WebSocket, and every command this file needs is a
// single request/response pair, so a 60-line client is enough.

export class Cdp {
  /** @param {string} url a ws:// endpoint from /json/version or /json/list */
  static async connect(url) {
    const ws = new WebSocket(url);
    const self = new Cdp(ws);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`Could not connect to ${url}`));
    });
    return self;
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ''}`));
        else resolve(msg.result);
        return;
      }
      // Events: everything the harness needs is a one-shot wait.
      for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
    };
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  once(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const list = this.listeners.get(method) || [];
      const timer = setTimeout(() => {
        this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== handler));
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== handler));
        resolve(params);
      };
      list.push(handler);
      this.listeners.set(method, list);
    });
  }

  /** Evaluate an expression in the page/sw target and return its value. */
  async eval(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(d.exception?.description || d.text || 'evaluation failed');
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

/** Node keeps a WebSocket alive after close in some versions; nothing here
 *  depends on the process surviving, so the harness can simply exit. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
