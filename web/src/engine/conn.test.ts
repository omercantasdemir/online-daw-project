import { describe, expect, it } from "vitest";
import { type SocketLike, WsConn } from "./conn";

class FakeSocket implements SocketLike {
  readyState = 1;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.onclose?.({});
  }
  serverSays(o: unknown) {
    this.onmessage?.({ data: JSON.stringify(o) });
  }
}

describe("WsConn", () => {
  it("matches replies to requests, passes events, fails pending requests on close", async () => {
    const sock = new FakeSocket();
    const open = WsConn.open("ws://x", () => sock);
    sock.onopen?.({});
    const c = await open;
    const events: string[] = [];
    c.onEvent((e) => events.push(e.event));
    const a = c.request("track.add", { name: "G" });
    const b = c.request("nope");
    const [ma, mb] = sock.sent.map((s) => JSON.parse(s));
    expect(ma).toMatchObject({ cmd: "track.add", name: "G", id: 1 });
    sock.serverSays({ id: mb.id, ok: false, error: "unknown command" });
    sock.serverSays({ event: "status", position: 5 });
    sock.serverSays({ id: ma.id, ok: true, result: { track_id: 3 } });
    await expect(a).resolves.toEqual({ track_id: 3 });
    await expect(b).rejects.toThrow("unknown command");
    expect(events).toEqual(["status"]);
    let closed = false;
    c.onClose(() => (closed = true));
    const pending = c.request("transport.play");
    sock.close();
    await expect(pending).rejects.toThrow("disconnected");
    expect(closed).toBe(true);
  });

  it("rejects when the engine isn't there", async () => {
    const sock = new FakeSocket();
    const open = WsConn.open("ws://x", () => sock);
    sock.onerror?.({});
    await expect(open).rejects.toThrow("not reachable");
  });
});
