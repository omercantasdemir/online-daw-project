// The audio core (../wasm, built into public/wasm/) as the page sees it. It's loaded at run time,
// so the rest of the app builds and works without it.

export interface StudioLike {
  command(cmd: string, argsJson: string): string;
  project_json(): string;
  rev(): bigint;
  missing(): string;
  load_media(name: string, bytes: Uint8Array): void;
  import_audio(name: string, sampleRate: number, channels: number, planar: Float32Array, trackId: bigint, start: bigint): string;
  add_ir(sampleRate: number, channels: number, planar: Float32Array): string;
  add_model(text: string): string;
  media_wav(name: string): Uint8Array;
  peaks(name: string, framesPerPeak: number, from: number, to: number): Float32Array;
  render(out: Float32Array): void;
  status(): string;
  meters(): string;
  /** `{hz, clarity}` or `null`: the note in the newest part of the samples. */
  pitch(samples: Float32Array, sampleRate: number): string;
  bounce_wav(tailSeconds: number): Uint8Array;
  free(): void;
}

export interface StudioFactory {
  open(projectJson: string): StudioLike;
  create(name: string, sampleRate: number): StudioLike;
}

interface DawModule {
  default(): Promise<unknown>;
  Studio: { new (projectJson: string): StudioLike; create(name: string, sampleRate: number): StudioLike };
}

let loading: Promise<StudioFactory> | null = null;

/** Loads the core once per page. */
export function loadStudio(url = "/wasm/daw.js"): Promise<StudioFactory> {
  loading ??= (async () => {
    const full = new URL(url, window.location.href).href;
    const m = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ full)) as DawModule;
    await m.default();
    return {
      open: (json: string) => new m.Studio(json),
      create: (name: string, rate: number) => m.Studio.create(name, rate),
    };
  })().catch((e) => {
    loading = null; // a later try may work (e.g. the network was down)
    throw e;
  });
  return loading;
}
