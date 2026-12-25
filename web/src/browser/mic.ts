// The microphone, only for the tuner: nothing is recorded or kept.

export interface Mic {
  readonly sampleRate: number;
  /** The newest samples. */
  read(out: Float32Array<ArrayBuffer>): void;
  close(): void;
}

const SIZE = 8192;

export async function openMic(): Promise<Mic> {
  const stream = await navigator.mediaDevices.getUserMedia({
    // The phone-call clean-up would eat a sustained note.
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const ctx = new AudioContext();
  await ctx.resume();
  const an = ctx.createAnalyser();
  an.fftSize = SIZE;
  const src = ctx.createMediaStreamSource(stream);
  src.connect(an);
  return {
    sampleRate: ctx.sampleRate,
    read: (out) => an.getFloatTimeDomainData(out),
    close: () => {
      src.disconnect();
      for (const t of stream.getTracks()) t.stop();
      void ctx.close();
    },
  };
}

export const MIC_SAMPLES = SIZE;
