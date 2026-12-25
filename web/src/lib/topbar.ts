import { framesPerBar, type Project, type Status } from "@/engine/protocol";

export const MIN_TEMPO_BPM = 20;
export const MAX_TEMPO_BPM = 400;
export const TIME_SIGNATURES = ["4/4", "3/4", "6/8", "7/8", "5/4", "12/8"] as const;

/** Formats the top-bar audio device status summary (or the no-device fallback text). */
export function formatAudioStatus(
  status: Pick<Status, "audio" | "input_xruns">,
  noDeviceLabel: string,
  text: (khz: number, buf: string, xruns: number) => string = (khz, buf, xruns) => `${khz} kHz · ${buf} · xruns ${xruns}`,
): string {
  if (!status.audio) return noDeviceLabel;
  return text(status.audio.sample_rate / 1000, String(status.audio.buffer_frames ?? "?"), status.input_xruns);
}

/** Validates a typed tempo input and returns the new BPM if it is valid and differs from `currentBpm`. */
export function parseTempoBpm(raw: string, currentBpm: number): number | null {
  if (!raw.trim()) return null;
  const bpm = Number(raw);
  if (!Number.isFinite(bpm) || bpm < MIN_TEMPO_BPM || bpm > MAX_TEMPO_BPM) return null;
  return bpm === currentBpm ? null : bpm;
}

/** Computes the next `transport.loop` payload when toggling loop from the top bar. */
export function nextLoopRange(
  project: Pick<Project, "loop_range" | "loop_enabled" | "sample_rate" | "tempo_bpm" | "time_signature">,
  position: number,
): { start: number; end: number; enabled: boolean } {
  if (project.loop_range) {
    return {
      start: project.loop_range.start,
      end: project.loop_range.end,
      enabled: !project.loop_enabled,
    };
  }
  const bar = framesPerBar(project);
  const start = Math.floor(Math.max(0, position) / bar) * bar;
  return {
    start: Math.round(start),
    end: Math.round(start + bar * 4),
    enabled: true,
  };
}
