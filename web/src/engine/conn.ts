import type { EngineEvent } from "./protocol";

/** What the UI talks to: the real engine over WebSocket or the in-page mock. */
export interface Conn {
  readonly kind: "engine" | "mock";
  request<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  onEvent(fn: (e: EngineEvent) => void): () => void;
  onClose(fn: () => void): () => void;
  close(): void;
}

export class EngineError extends Error {}

/** Minimal socket surface, so tests can pass a fake. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class WsConn implements Conn {
  readonly kind = "engine" as const;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(e: EngineEvent) => void>();
  private closers = new Set<() => void>();
  private closed = false;

  private constructor(private sock: SocketLike, private timeoutMs: number) {
    sock.onmessage = (ev) => this.onMessage(String(ev.data));
    sock.onclose = () => this.handleClose();
    sock.onerror = () => this.handleClose();
  }

  /** Opens the socket and resolves once it's connected. */
  static open(url: string, make: (url: string) => SocketLike = (u) => new WebSocket(u) as unknown as SocketLike, timeoutMs = 15000): Promise<WsConn> {
    return new Promise((resolve, reject) => {
      const sock = make(url);
      const fail = () => reject(new EngineError("engine not reachable"));
      sock.onerror = fail;
      sock.onclose = fail;
      sock.onopen = () => resolve(new WsConn(sock, timeoutMs));
    });
  }

  request<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new EngineError("disconnected"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new EngineError(`${cmd}: no answer`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.sock.send(JSON.stringify({ ...args, id, cmd }));
    });
  }

  onEvent(fn: (e: EngineEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onClose(fn: () => void) {
    this.closers.add(fn);
    return () => this.closers.delete(fn);
  }

  close() {
    this.sock.close();
    this.handleClose();
  }

  private onMessage(text: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new EngineError(String(msg.error ?? "error")));
    } else if (typeof msg.event === "string") {
      for (const l of this.listeners) l(msg as unknown as EngineEvent);
    }
  }

  private handleClose() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new EngineError("disconnected"));
    }
    this.pending.clear();
    for (const c of this.closers) c();
  }
}
