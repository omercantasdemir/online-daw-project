import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  BrowserPlayer,
  LinearResampler,
  DEFAULT_BLOCK_FRAMES,
  DEFAULT_TARGET_MS,
  DEFAULT_WORKLET_URL,
  WORKLET_NAME,
  createBrowserAudioHost,
  type AudioHost,
  type PortLike,
  type UnderrunInfo,
  type WorkletNodeLike,
} from "./player";

const WORKLET_PATH = fileURLToPath(new URL("../../public/player-worklet.js", import.meta.url));
const WORKLET_SOURCE = readFileSync(WORKLET_PATH, "utf8");

interface WorkletProcessorInstance {
  port: PortLike;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

type WorkletProcessorCtor = new () => WorkletProcessorInstance;

/** Loads the real `web/public/player-worklet.js` into a fresh AudioWorklet-like VM realm. */
function loadRealWorklet(): { name: string; Processor: WorkletProcessorCtor } {
  let registeredName = "";
  let registeredCtor: WorkletProcessorCtor | null = null;

  class FakeAudioWorkletProcessor {
    port: PortLike;
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: () => {},
      };
    }
  }

  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor(name: string, ctor: WorkletProcessorCtor) {
      registeredName = name;
      registeredCtor = ctor;
    },
  };

  vm.runInNewContext(WORKLET_SOURCE, sandbox, { filename: "player-worklet.js" });

  if (!registeredCtor) {
    throw new Error("player-worklet.js did not call registerProcessor");
  }
  return { name: registeredName, Processor: registeredCtor };
}

interface PairedPorts {
  mainPort: PortLike;
  workletPort: PortLike;
  mainTransfers: Transferable[][];
  pauseWorkletToMain(): void;
  flushWorkletToMain(): void;
  pendingWorkletToMainCount(): number;
  injectWorkletToMain(data: unknown): void;
}

/**
 * In-memory paired MessagePort with realistic transfer-list validation
 * and optional buffering of worklet → main messages for race/underrun tests.
 */
function createPairedPorts(): PairedPorts {
  const mainTransfers: Transferable[][] = [];
  const heldWorkletMessages: unknown[] = [];
  let workletToMainPaused = false;

  const mainPort: PortLike = {
    onmessage: null,
    postMessage(message: unknown, transfer?: Transferable[]) {
      if (transfer) {
        // Real MessagePort throws DataCloneError if the same ArrayBuffer appears twice.
        const seen = new Set<Transferable>();
        for (const item of transfer) {
          if (seen.has(item)) {
            throw new DOMException("Duplicate transferable object", "DataCloneError");
          }
          seen.add(item);
        }
        mainTransfers.push([...transfer]);
      }
      workletPort.onmessage?.({ data: message });
    },
    start() {},
    close() {},
  };

  const workletPort: PortLike = {
    onmessage: null,
    postMessage(message: unknown) {
      if (workletToMainPaused) {
        heldWorkletMessages.push(message);
        return;
      }
      mainPort.onmessage?.({ data: message });
    },
  };

  return {
    mainPort,
    workletPort,
    mainTransfers,
    pauseWorkletToMain() {
      workletToMainPaused = true;
    },
    flushWorkletToMain() {
      workletToMainPaused = false;
      while (heldWorkletMessages.length > 0) {
        const next = heldWorkletMessages.shift();
        mainPort.onmessage?.({ data: next });
      }
    },
    pendingWorkletToMainCount() {
      return heldWorkletMessages.length;
    },
    injectWorkletToMain(data: unknown) {
      mainPort.onmessage?.({ data });
    },
  };
}

interface TestHarness {
  host: AudioHost;
  ports: PairedPorts;
  events: string[];
  createdNodeOptions: { name: string; options: AudioWorkletNodeOptions } | null;
  connectedToDestination: boolean;
  disconnected: boolean;
  closed: boolean;
  addModuleUrls: string[];
  getProcessor(): WorkletProcessorInstance;
  stepQuantum(frames?: number, dirtyFill?: number): {
    left: Float32Array;
    right: Float32Array;
    alive: boolean;
  };
  runQuanta(count: number, frames?: number): {
    left: Float32Array;
    right: Float32Array;
    alive: boolean;
  };
  resolveAddModule(): void;
  rejectAddModule(err: unknown): void;
}

function createWorkletHarness(options?: {
  sampleRate?: number;
  initialState?: string;
  deferAddModule?: boolean;
}): TestHarness {
  const { name: registeredName, Processor } = loadRealWorklet();
  expect(registeredName).toBe(WORKLET_NAME);

  const ports = createPairedPorts();
  const events: string[] = [];
  const addModuleUrls: string[] = [];
  const destination = { kind: "destination" };

  let state = options?.initialState ?? "suspended";
  let processor: WorkletProcessorInstance | null = null;
  let createdNodeOptions: { name: string; options: AudioWorkletNodeOptions } | null = null;
  let connectedToDestination = false;
  let disconnected = false;
  let closed = false;

  let resolveMod: (() => void) | null = null;
  let rejectMod: ((err: unknown) => void) | null = null;

  const host: AudioHost = {
    get sampleRate() {
      return options?.sampleRate ?? 48000;
    },
    get state() {
      return state;
    },
    get destination() {
      return destination;
    },
    addModule(url: string) {
      events.push(`addModule:${url}`);
      addModuleUrls.push(url);
      if (options?.deferAddModule) {
        return new Promise<void>((resolve, reject) => {
          resolveMod = resolve;
          rejectMod = reject;
        });
      }
      return Promise.resolve();
    },
    createWorkletNode(name: string, nodeOptions: AudioWorkletNodeOptions): WorkletNodeLike {
      events.push(`createWorkletNode:${name}`);
      createdNodeOptions = { name, options: nodeOptions };
      processor = new Processor();
      // Wire the paired port onto the processor instance and rebind its handler.
      const prevOnMessage = processor.port.onmessage;
      processor.port = ports.workletPort;
      processor.port.onmessage = prevOnMessage;
      return {
        port: ports.mainPort,
        connect(dest: unknown) {
          events.push("connect");
          connectedToDestination = dest === destination;
        },
        disconnect() {
          events.push("disconnect");
          disconnected = true;
        },
      };
    },
    resume() {
      events.push("resume");
      state = "running";
      return Promise.resolve();
    },
    close() {
      events.push("close");
      state = "closed";
      closed = true;
      return Promise.resolve();
    },
  };

  function getProcessor(): WorkletProcessorInstance {
    if (!processor) throw new Error("Processor has not been created yet");
    return processor;
  }

  function stepQuantum(frames = 128, dirtyFill = 0) {
    const proc = getProcessor();
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    if (dirtyFill !== 0) {
      left.fill(dirtyFill);
      right.fill(dirtyFill);
    }
    const alive = proc.process([], [[left, right]]);
    return { left, right, alive };
  }

  function runQuanta(count: number, frames = 128) {
    const left = new Float32Array(count * frames);
    const right = new Float32Array(count * frames);
    let alive = true;
    for (let q = 0; q < count; q++) {
      const res = stepQuantum(frames);
      left.set(res.left, q * frames);
      right.set(res.right, q * frames);
      alive = res.alive;
    }
    return { left, right, alive };
  }

  return {
    host,
    ports,
    events,
    get createdNodeOptions() {
      return createdNodeOptions;
    },
    get connectedToDestination() {
      return connectedToDestination;
    },
    get disconnected() {
      return disconnected;
    },
    get closed() {
      return closed;
    },
    addModuleUrls,
    getProcessor,
    stepQuantum,
    runQuanta,
    resolveAddModule() {
      resolveMod?.();
    },
    rejectAddModule(err: unknown) {
      rejectMod?.(err);
    },
  };
}

describe("LinearResampler", () => {
  it("passes audio through unchanged at step 1, across blocks", () => {
    const r = new LinearResampler(1);
    const [l1] = r.process(Float32Array.from([1, 2, 3]), Float32Array.from([1, 2, 3]));
    const [l2] = r.process(Float32Array.from([4, 5]), Float32Array.from([4, 5]));
    expect([...l1, ...l2]).toEqual([1, 2, 3, 4, 5]);
  });

  it("converts 48 kHz to 44.1 kHz with the right length and a continuous ramp across blocks", () => {
    const r = new LinearResampler(48000 / 44100);
    const ramp = (from: number, n: number) => Float32Array.from({ length: n }, (_, i) => from + i);
    const out: number[] = [];
    for (let b = 0; b < 10; b++) {
      const [l] = r.process(ramp(b * 480, 480), ramp(b * 480, 480));
      out.push(...l);
    }
    // 4800 frames at 48k ≈ 4410 at 44.1k (± one at the block edge)
    expect(Math.abs(out.length - 4410)).toBeLessThanOrEqual(1);
    // a ramp stays a ramp: every step is 48000/44100 input samples, block edges included
    // (float32: values up to 4800 keep ~3 decimals)
    for (let i = 1; i < out.length; i++) expect(out[i] - out[i - 1]).toBeCloseTo(48000 / 44100, 3);
  });

  it("upsamples 44.1 kHz to 48 kHz", () => {
    const r = new LinearResampler(44100 / 48000);
    const [l] = r.process(new Float32Array(4410).fill(0.5), new Float32Array(4410).fill(0.5));
    expect(Math.abs(l.length - 4800)).toBeLessThanOrEqual(1);
    expect(l.every((v) => Math.abs(v - 0.5) < 1e-6)).toBe(true);
  });

  it("rejects a bad step", () => {
    expect(() => new LinearResampler(0)).toThrow(RangeError);
  });
});

describe("BrowserPlayer + player-worklet.js", () => {
  it("pre-fills ~150 ms at 48 kHz and 44.1 kHz with zero startup underruns", async () => {
    for (const [sampleRate, expectedTarget, expectedPrefill] of [
      [48000, 7200, 8 * DEFAULT_BLOCK_FRAMES],
      [44100, 6615, 7 * DEFAULT_BLOCK_FRAMES],
    ] as const) {
      const harness = createWorkletHarness({ sampleRate });
      let renderCalls = 0;
      const player = new BrowserPlayer({
        sampleRate,
        render(frames) {
          renderCalls++;
          return [new Float32Array(frames).fill(0.25), new Float32Array(frames).fill(-0.25)];
        },
        createHost: () => harness.host,
      });

      expect(player.targetFrames).toBe(expectedTarget);
      expect(player.blockFrames).toBe(DEFAULT_BLOCK_FRAMES);

      await player.start();
      expect(player.playing).toBe(true);
      expect(player.queuedFrames).toBe(expectedPrefill);
      expect(renderCalls).toBe(expectedPrefill / DEFAULT_BLOCK_FRAMES);

      // Run a full quantum: audio is immediately present, zero underruns.
      const q = harness.stepQuantum(128, 99);
      expect(q.alive).toBe(true);
      expect(q.left[0]).toBeCloseTo(0.25, 6);
      expect(q.right[0]).toBeCloseTo(-0.25, 6);
      expect(player.underruns).toBe(0);

      await player.close();
    }
  });

  it("plays a continuous phase-accurate stereo 440 Hz sine wave across many refill cycles", async () => {
    const sampleRate = 48000;
    const freq = 440;
    const harness = createWorkletHarness({ sampleRate });
    let renderCursor = 0;

    const player = new BrowserPlayer({
      sampleRate,
      render(frames) {
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
          const phase = (2 * Math.PI * freq * (renderCursor + i)) / sampleRate;
          left[i] = Math.sin(phase);
          right[i] = Math.cos(phase);
        }
        renderCursor += frames;
        return [left, right];
      },
      createHost: () => harness.host,
    });

    await player.start();

    // Run 200 quanta = 25,600 frames (~533 ms, >3 full buffer turnovers).
    const totalQuanta = 200;
    const totalFrames = totalQuanta * 128;
    const { left, right, alive } = harness.runQuanta(totalQuanta, 128);

    expect(alive).toBe(true);
    expect(player.underruns).toBe(0);
    expect(player.playedFrames).toBe(totalFrames);

    let maxErrL = 0;
    let maxErrR = 0;
    for (let i = 0; i < totalFrames; i++) {
      const phase = (2 * Math.PI * freq * i) / sampleRate;
      maxErrL = Math.max(maxErrL, Math.abs(left[i] - Math.sin(phase)));
      maxErrR = Math.max(maxErrR, Math.abs(right[i] - Math.cos(phase)));
    }
    expect(maxErrL).toBeLessThan(1e-5);
    expect(maxErrR).toBeLessThan(1e-5);

    await player.close();
  });

  it("handles variable render quantum sizes (64, 128, 256) seamlessly", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    let cursor = 0;
    const player = new BrowserPlayer({
      sampleRate: 48000,
      render(frames) {
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
          left[i] = cursor + i;
          right[i] = -(cursor + i);
        }
        cursor += frames;
        return [left, right];
      },
      createHost: () => harness.host,
    });

    await player.start();

    const quantumSizes = [64, 128, 256, 64, 256, 128, 256, 64, 128, 256];
    let expectedIndex = 0;
    for (let cycle = 0; cycle < 10; cycle++) {
      for (const size of quantumSizes) {
        const { left, right } = harness.stepQuantum(size);
        for (let i = 0; i < size; i++) {
          expect(left[i]).toBe(expectedIndex);
          expect(right[i]).toBe(-expectedIndex);
          expectedIndex++;
        }
      }
    }
    expect(player.underruns).toBe(0);

    await player.close();
  });

  it("respects refill timing and backpressure without over-filling", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    let renderCalls = 0;
    const player = new BrowserPlayer({
      sampleRate: 48000,
      targetMs: DEFAULT_TARGET_MS,
      blockFrames: DEFAULT_BLOCK_FRAMES,
      render(frames) {
        renderCalls++;
        return [new Float32Array(frames).fill(1), new Float32Array(frames).fill(1)];
      },
      createHost: () => harness.host,
    });

    await player.start();
    // Initial prefill: 8 blocks = 8192 frames >= 7200 targetFrames.
    expect(renderCalls).toBe(8);
    expect(player.queuedFrames).toBe(8192);

    // 4 quanta (512 frames): report fires, queued drops to 7680 >= 7200 -> NO refill yet!
    harness.runQuanta(4, 128);
    expect(player.queuedFrames).toBe(7680);
    expect(renderCalls).toBe(8);

    // 4 more quanta (1024 frames total): queued drops to 7168 < 7200 -> triggers 1 refill (+1024 -> 8192)!
    harness.runQuanta(4, 128);
    expect(renderCalls).toBe(9);
    expect(player.queuedFrames).toBe(8192);

    // While worklet is idle (no quanta run), no further refills happen (pull-driven backpressure).
    expect(renderCalls).toBe(9);

    await player.close();
  });

  it("outputs hard silence on underrun, throttles sustained underruns, recovers, and ignores stopped silence", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    let allowRender = true;
    const underrunEvents: UnderrunInfo[] = [];

    const player = new BrowserPlayer({
      sampleRate: 48000,
      targetMs: 20, // 960 frames
      blockFrames: 512, // pre-fill = 2 blocks = 1024 frames
      render(frames) {
        if (!allowRender) {
          return [new Float32Array(0), new Float32Array(0)];
        }
        return [new Float32Array(frames).fill(0.5), new Float32Array(frames).fill(-0.5)];
      },
      onUnderrun(info) {
        underrunEvents.push(info);
      },
      createHost: () => harness.host,
    });

    await player.start();
    expect(player.queuedFrames).toBe(1024);

    // Stop supplying new blocks; drain the queued 1024 frames (8 quanta of 128).
    allowRender = false;
    for (let i = 0; i < 8; i++) {
      const q = harness.stepQuantum(128, 7);
      expect(q.left[0]).toBeCloseTo(0.5, 6);
      expect(q.right[127]).toBeCloseTo(-0.5, 6);
    }
    expect(player.underruns).toBe(0);
    expect(underrunEvents).toHaveLength(0);

    // 9th quantum hits leading-edge underrun: must zero dirty buffers and report immediately.
    const dry1 = harness.stepQuantum(128, 7);
    expect(dry1.left.every((v) => v === 0)).toBe(true);
    expect(dry1.right.every((v) => v === 0)).toBe(true);
    expect(underrunEvents).toHaveLength(1);
    expect(underrunEvents[0]).toMatchObject({
      count: 1,
      total: 1,
      missingFrames: 128,
      queuedFrames: 0,
    });
    expect(player.underruns).toBe(1);

    // Run 40 more dry quanta: throttled (every 32 quanta), so only 1 additional report fires.
    for (let i = 0; i < 40; i++) {
      const dry = harness.stepQuantum(128, 3);
      expect(dry.left.every((v) => v === 0)).toBe(true);
      expect(dry.right.every((v) => v === 0)).toBe(true);
    }
    expect(underrunEvents).toHaveLength(2);
    expect(underrunEvents[1]).toMatchObject({
      count: 32,
      total: 33,
      missingFrames: 32 * 128,
      queuedFrames: 0,
    });
    expect(player.underruns).toBe(33);

    // Allow rendering again; the next throttled report (or a seek) refills and recovers.
    allowRender = true;
    // Run remaining 24 dry quanta to hit the next throttled report which triggers refill().
    for (let i = 0; i < 24; i++) {
      harness.stepQuantum(128);
    }
    expect(player.queuedFrames).toBe(1024);

    // Next quantum plays real audio again and clears the underrun latch.
    const recovered = harness.stepQuantum(128);
    expect(recovered.left[0]).toBeCloseTo(0.5, 6);
    expect(recovered.right[0]).toBeCloseTo(-0.5, 6);

    // Verify a fresh starvation triggers a new leading-edge report immediately.
    const reportsBeforeSecondDry = underrunEvents.length;
    allowRender = false;
    // Remaining 896 frames = 7 quanta
    harness.runQuanta(7, 128);
    harness.stepQuantum(128);
    expect(underrunEvents).toHaveLength(reportsBeforeSecondDry + 1);
    expect(underrunEvents[underrunEvents.length - 1].count).toBe(1);

    // Stopped silence must NEVER trigger underruns.
    const underrunsBeforeStop = player.underruns;
    player.stop();
    for (let i = 0; i < 64; i++) {
      const stopped = harness.stepQuantum(128, 9);
      expect(stopped.left.every((v) => v === 0)).toBe(true);
      expect(stopped.right.every((v) => v === 0)).toBe(true);
    }
    expect(player.underruns).toBe(underrunsBeforeStop);

    await player.close();
  });

  it("flushes pendingConsumed on partial-quantum underrun so in-flight frames reconcile to zero", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    let gaveBlock = false;
    const underruns: UnderrunInfo[] = [];

    const player = new BrowserPlayer({
      sampleRate: 48000,
      targetMs: 20,
      blockFrames: 512,
      render() {
        if (!gaveBlock) {
          gaveBlock = true;
          // Return only 64 frames (< 128-frame quantum) to force a partial underrun.
          return [new Float32Array(64).fill(0.75), new Float32Array(64).fill(-0.75)];
        }
        return [new Float32Array(0), new Float32Array(0)];
      },
      onUnderrun: (info) => underruns.push(info),
      createHost: () => harness.host,
    });

    await player.start();
    expect(player.queuedFrames).toBe(64);

    const q = harness.stepQuantum(128, 5);
    for (let i = 0; i < 64; i++) {
      expect(q.left[i]).toBeCloseTo(0.75, 6);
      expect(q.right[i]).toBeCloseTo(-0.75, 6);
    }
    for (let i = 64; i < 128; i++) {
      expect(q.left[i]).toBe(0);
      expect(q.right[i]).toBe(0);
    }

    expect(underruns).toHaveLength(1);
    expect(underruns[0]).toMatchObject({
      count: 1,
      total: 1,
      missingFrames: 64,
      queuedFrames: 0,
    });
    expect(player.queuedFrames).toBe(0);
    expect(player.playedFrames).toBe(64);

    await player.close();
  });

  it("drops queued blocks immediately on stop(), seek() (playing & stopped), and repeated start()", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    let tag = 1;
    let renderCalls = 0;

    const player = new BrowserPlayer({
      sampleRate: 48000,
      render(frames) {
        renderCalls++;
        return [new Float32Array(frames).fill(tag), new Float32Array(frames).fill(-tag)];
      },
      createHost: () => harness.host,
    });

    await player.start();
    const first = harness.stepQuantum(128);
    expect(first.left[0]).toBe(1);
    expect(first.right[0]).toBe(-1);

    // Seek while playing: switch tag to 2 -> VERY NEXT quantum must immediately be 2!
    tag = 2;
    player.seek();
    expect(player.playing).toBe(true);
    expect(player.queuedFrames).toBe(8 * DEFAULT_BLOCK_FRAMES);
    const afterSeek = harness.stepQuantum(128);
    expect(afterSeek.left.every((v) => v === 2)).toBe(true);
    expect(afterSeek.right.every((v) => v === -2)).toBe(true);
    expect(player.underruns).toBe(0);

    // Repeated start() while already playing: switch tag to 3 -> drops tag 2 immediately!
    tag = 3;
    await player.start();
    const afterRestart = harness.stepQuantum(128);
    expect(afterRestart.left.every((v) => v === 3)).toBe(true);
    expect(afterRestart.right.every((v) => v === -3)).toBe(true);
    expect(player.underruns).toBe(0);

    // Stop: drops queue immediately, keeps AudioContext warm (not closed).
    player.stop();
    expect(player.playing).toBe(false);
    expect(player.queuedFrames).toBe(0);
    expect(harness.closed).toBe(false);
    const afterStop = harness.stepQuantum(128, 5);
    expect(afterStop.left.every((v) => v === 0)).toBe(true);
    expect(afterStop.right.every((v) => v === 0)).toBe(true);

    // Seek while stopped: does NOT call render() or start playback.
    const callsBeforeStoppedSeek = renderCalls;
    tag = 4;
    player.seek();
    expect(player.playing).toBe(false);
    expect(renderCalls).toBe(callsBeforeStoppedSeek);
    const stillStopped = harness.stepQuantum(128, 5);
    expect(stillStopped.left.every((v) => v === 0)).toBe(true);

    // Restart after stop uses warm context (no second addModule) and plays tag 4.
    await player.start();
    expect(harness.addModuleUrls).toEqual([DEFAULT_WORKLET_URL]);
    const resumed = harness.stepQuantum(128);
    expect(resumed.left.every((v) => v === 4)).toBe(true);

    await player.close();
  });

  it("discards stale worklet progress/underrun messages across generation boundaries", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    const underruns: UnderrunInfo[] = [];

    const player = new BrowserPlayer({
      sampleRate: 48000,
      render(frames) {
        return [new Float32Array(frames).fill(0.5), new Float32Array(frames).fill(0.5)];
      },
      onUnderrun: (info) => underruns.push(info),
      createHost: () => harness.host,
    });

    await player.start();

    // Pause worklet -> main delivery so progress messages queue up in flight.
    harness.ports.pauseWorkletToMain();
    harness.runQuanta(8, 128); // queues 2 progress messages for gen 1
    expect(harness.ports.pendingWorkletToMainCount()).toBeGreaterThan(0);

    // Seek advances generation to gen 2, then flush old gen 1 messages.
    player.seek();
    const queuedAfterSeek = player.queuedFrames;
    const playedBeforeFlush = player.playedFrames;
    harness.ports.flushWorkletToMain();

    // Stale gen 1 progress messages must be ignored.
    expect(player.queuedFrames).toBe(queuedAfterSeek);
    expect(player.playedFrames).toBe(playedBeforeFlush);

    // Also inject a stale gen 1 underrun directly -> must be ignored.
    harness.ports.injectWorkletToMain({
      type: "underrun",
      gen: 1,
      consumed: 128,
      count: 1,
      missing: 128,
      queued: 0,
    });
    expect(underruns).toHaveLength(0);
    expect(player.underruns).toBe(0);

    await player.close();
  });

  it("cancels an in-flight start() cleanly when stop() is called before addModule() resolves", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000, deferAddModule: true });
    let renderCalls = 0;

    const player = new BrowserPlayer({
      sampleRate: 48000,
      render(frames) {
        renderCalls++;
        return [new Float32Array(frames).fill(1), new Float32Array(frames).fill(1)];
      },
      createHost: () => harness.host,
    });

    const startPromise = player.start();
    // Safari user-gesture order: resume() is called synchronously before addModule() finishes.
    expect(harness.events[0]).toBe("resume");
    expect(harness.events[1]).toBe(`addModule:${DEFAULT_WORKLET_URL}`);

    // Stop while addModule() is still pending.
    player.stop();
    expect(player.playing).toBe(false);

    harness.resolveAddModule();
    await startPromise;

    expect(player.playing).toBe(false);
    expect(renderCalls).toBe(0);
    const q = harness.stepQuantum(128, 5);
    expect(q.left.every((v) => v === 0)).toBe(true);
    expect(player.underruns).toBe(0);

    await player.close();
  });

  it("handles seek() called while initial addModule() is still in flight", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000, deferAddModule: true });
    let tag = 1;

    const player = new BrowserPlayer({
      sampleRate: 48000,
      render(frames) {
        return [new Float32Array(frames).fill(tag), new Float32Array(frames).fill(-tag)];
      },
      createHost: () => harness.host,
    });

    const startPromise = player.start();
    tag = 2;
    player.seek();

    harness.resolveAddModule();
    await startPromise;
    // Allow chained microtask from seek() on initPromise to run.
    await Promise.resolve();

    expect(player.playing).toBe(true);
    const q = harness.stepQuantum(128);
    expect(q.left.every((v) => v === 2)).toBe(true);
    expect(q.right.every((v) => v === -2)).toBe(true);

    await player.close();
  });

  it("safely slices and transfers reused, shared, and subarray Float32Arrays", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    // Caller reuses a single backing ArrayBuffer for both channels AND overwrites it each call.
    const backing = new Float32Array(2048);
    let blockIndex = 0;

    const player = new BrowserPlayer({
      sampleRate: 48000,
      targetMs: 40, // 1920 frames -> 2 blocks of 1024
      blockFrames: 1024,
      render(frames) {
        blockIndex++;
        const view = backing.subarray(256, 256 + frames);
        view.fill(blockIndex);
        // Return the exact same view for left and right (same backing ArrayBuffer!).
        return [view, view];
      },
      createHost: () => harness.host,
    });

    await player.start();

    // Every transfer list had 2 distinct ArrayBuffers, neither equal to `backing.buffer`.
    expect(harness.ports.mainTransfers.length).toBe(2);
    for (const transfer of harness.ports.mainTransfers) {
      expect(transfer).toHaveLength(2);
      expect(transfer[0]).not.toBe(transfer[1]);
      expect(transfer[0]).not.toBe(backing.buffer);
      expect(transfer[1]).not.toBe(backing.buffer);
    }

    // Mutate caller's scratch buffer after start() -> queued blocks must remain untouched.
    backing.fill(-999);

    // First 1024 frames = block 1 (value 1), next 1024 frames = block 2 (value 2).
    const firstBlock = harness.runQuanta(8, 128);
    expect(firstBlock.left.every((v) => v === 1)).toBe(true);
    expect(firstBlock.right.every((v) => v === 1)).toBe(true);

    const secondBlock = harness.runQuanta(8, 128);
    expect(secondBlock.left.every((v) => v === 2)).toBe(true);
    expect(secondBlock.right.every((v) => v === 2)).toBe(true);

    await player.close();
  });

  it("handles empty render() output without looping and reports sync/async render() errors", async () => {
    // 1. Empty render() does not infinite loop.
    {
      const harness = createWorkletHarness({ sampleRate: 48000 });
      let calls = 0;
      const player = new BrowserPlayer({
        sampleRate: 48000,
        render() {
          calls++;
          return [new Float32Array(0), new Float32Array(0)];
        },
        createHost: () => harness.host,
      });

      await player.start();
      expect(calls).toBe(1);
      expect(player.queuedFrames).toBe(0);
      await player.close();
    }

    // 2. Sync render() error during start().
    {
      const harness = createWorkletHarness({ sampleRate: 48000 });
      const errors: unknown[] = [];
      const boom = new Error("render failed at start");
      const player = new BrowserPlayer({
        sampleRate: 48000,
        render() {
          throw boom;
        },
        onError: (e) => errors.push(e),
        createHost: () => harness.host,
      });

      await expect(player.start()).rejects.toBe(boom);
      expect(player.playing).toBe(false);
      expect(errors).toEqual([boom]);
      const q = harness.stepQuantum(128, 3);
      expect(q.left.every((v) => v === 0)).toBe(true);
      await player.close();
    }

    // 3. Async render() error during progress-driven refill.
    {
      const harness = createWorkletHarness({ sampleRate: 48000 });
      const errors: unknown[] = [];
      const boom = new Error("render failed mid-stream");
      let calls = 0;

      const player = new BrowserPlayer({
        sampleRate: 48000,
        targetMs: 20, // 960 frames
        blockFrames: 512, // pre-fill 2 blocks = 1024 frames
        render(frames) {
          calls++;
          if (calls > 2) throw boom;
          return [new Float32Array(frames).fill(0.4), new Float32Array(frames).fill(0.4)];
        },
        onError: (e) => errors.push(e),
        createHost: () => harness.host,
      });

      await player.start();
      expect(player.playing).toBe(true);

      // 2 quanta = 256 frames -> reportFrames is 256 -> progress triggers refill -> 3rd call throws!
      harness.runQuanta(2, 128);
      expect(errors).toEqual([boom]);
      expect(player.playing).toBe(false);

      // Worklet must immediately stop and output silence on the next quantum.
      const q = harness.stepQuantum(128, 5);
      expect(q.left.every((v) => v === 0)).toBe(true);

      await player.close();
    }
  });

  it("lazily creates host on first start(), configures stereo AudioWorkletNode, and terminates on close()", async () => {
    const harness = createWorkletHarness({ sampleRate: 48000 });
    const createHost = vi.fn(() => harness.host);

    const player = new BrowserPlayer({
      sampleRate: 48000,
      render: (frames) => [new Float32Array(frames), new Float32Array(frames)],
      createHost,
    });

    // Lazy creation: constructor does NOT open AudioContext.
    expect(createHost).not.toHaveBeenCalled();

    await player.start();
    expect(createHost).toHaveBeenCalledTimes(1);
    expect(createHost).toHaveBeenCalledWith(48000);
    expect(harness.createdNodeOptions).toEqual({
      name: WORKLET_NAME,
      options: {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      },
    });
    expect(harness.connectedToDestination).toBe(true);

    await player.close();
    expect(harness.disconnected).toBe(true);
    expect(harness.closed).toBe(true);
    expect(player.playing).toBe(false);

    // Worklet processor returns false from process() after close and outputs silence.
    const afterClose = harness.stepQuantum(128, 7);
    expect(afterClose.alive).toBe(false);
    expect(afterClose.left.every((v) => v === 0)).toBe(true);
    expect(afterClose.right.every((v) => v === 0)).toBe(true);

    // Starting after close rejects cleanly.
    await expect(player.start()).rejects.toThrow(/closed/i);
  });

  it("falls back on AudioContext sampleRate NotSupportedError and reports mismatch", async () => {
    const origAudioContext = globalThis.AudioContext;
    const origWorkletNode = globalThis.AudioWorkletNode;

    const constructedWith: Array<AudioContextOptions | undefined> = [];
    const closedContexts: number[] = [];

    class StubAudioContext {
      sampleRate = 44100;
      state = "running";
      destination = { kind: "dest" };
      audioWorklet = {
        addModule: vi.fn(async () => {}),
      };
      constructor(opts?: AudioContextOptions) {
        constructedWith.push(opts);
        if (opts?.sampleRate === 384000) {
          throw new DOMException("Unsupported sample rate", "NotSupportedError");
        }
      }
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {
        closedContexts.push(this.sampleRate);
      });
    }

    const nodes: StubAudioWorkletNode[] = [];
    class StubAudioWorkletNode {
      port = { onmessage: null, postMessage: vi.fn(), start: vi.fn(), close: vi.fn() } satisfies PortLike;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor(
        public ctx: unknown,
        public name: string,
        public opts: AudioWorkletNodeOptions,
      ) {
        nodes.push(this);
      }
    }

    try {
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = StubAudioContext;
      (globalThis as unknown as { AudioWorkletNode: unknown }).AudioWorkletNode =
        StubAudioWorkletNode;

      const mismatch = vi.fn();
      const player = new BrowserPlayer({
        sampleRate: 384000,
        render: (frames) => [new Float32Array(frames), new Float32Array(frames)],
        onSampleRateMismatch: mismatch,
      });

      await player.start();

      // Tried requested rate first, fell back to default constructor.
      expect(constructedWith).toEqual([{ sampleRate: 384000 }, undefined]);
      expect(player.sampleRate).toBe(44100);
      expect(player.targetFrames).toBe(Math.round((44100 * DEFAULT_TARGET_MS) / 1000));
      expect(mismatch).toHaveBeenCalledWith(44100, 384000);

      // ...and the audio is resampled to the context's rate: each 1024-frame render at
      // 384 kHz becomes ~118 frames at 44.1 kHz, so the pitch stays right.
      const pushes = nodes[0].port.postMessage.mock.calls
        .map((c) => c[0] as { type: string; left?: Float32Array })
        .filter((m) => m.type === "push");
      expect(pushes.length).toBeGreaterThan(0);
      for (const m of pushes) expect(Math.abs(m.left!.length - (1024 * 44100) / 384000)).toBeLessThan(2);

      await player.close();
      expect(closedContexts).toEqual([44100]);
    } finally {
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = origAudioContext;
      (globalThis as unknown as { AudioWorkletNode: unknown }).AudioWorkletNode = origWorkletNode;
    }
  });

  it("throws a clear error and closes context when audioWorklet is unavailable", () => {
    const origAudioContext = globalThis.AudioContext;
    const closeSpy = vi.fn(async () => {});

    class NoWorkletAudioContext {
      sampleRate = 48000;
      state = "suspended";
      destination = {};
      audioWorklet = undefined;
      resume = vi.fn(async () => {});
      close = closeSpy;
    }

    try {
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = NoWorkletAudioContext;
      expect(() => createBrowserAudioHost(48000)).toThrow(/AudioWorklet/i);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as unknown as { AudioContext: unknown }).AudioContext = origAudioContext;
    }
  });
});
