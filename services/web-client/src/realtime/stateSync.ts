import type { RoomState } from "../api/protocol";

export const STATE_INTERVAL_MS = 1000;
export const STATE_TIMEOUT_MS = 500;

export class StateRequest {
  private pending: { id: string; sentAt: number } | null = null;

  start(id: string, now: number): boolean {
    if (this.pending && now - this.pending.sentAt <= STATE_TIMEOUT_MS) return false;
    this.pending = { id, sentAt: now };
    return true;
  }

  accept(id: string, now: number): number | null {
    if (id !== this.pending?.id) return null;
    const { sentAt } = this.pending;
    this.clear();
    // Estimate when the server sampled playback using the RTT midpoint.
    return now - sentAt <= STATE_TIMEOUT_MS ? (sentAt + now) / 2 : null;
  }

  clear(): void {
    this.pending = null;
  }
}

export function selectRoomState(
  current: RoomState,
  incoming: RoomState,
  measured: boolean
): RoomState | null {
  if (incoming.stateVersion > current.stateVersion) return incoming;
  if (!measured || incoming.stateVersion !== current.stateVersion ||
      incoming.playback.videoId !== current.playback.videoId) return null;
  return {
    ...current,
    playback: { ...current.playback, positionSeconds: incoming.playback.positionSeconds }
  };
}

export function positionAt(position: number, playing: boolean, sampledAt: number, at: number): number {
  return Math.max(0, position + (playing ? (at - sampledAt) / 1000 : 0));
}

interface PlaybackSample {
  stateVersion: number;
  isPlaying: boolean;
  positionSeconds: number;
  sampledAt: number;
}

export function playbackChange(previous: PlaybackSample | null, next: PlaybackSample) {
  if (!previous || next.stateVersion <= previous.stateVersion) return { transport: false, seek: false };
  const expected = positionAt(previous.positionSeconds, previous.isPlaying, previous.sampledAt, next.sampledAt);
  return {
    transport: previous.isPlaying !== next.isPlaying,
    seek: Math.abs(next.positionSeconds - expected) >
      (!previous.isPlaying && !next.isPlaying ? 0.01 : 1)
  };
}
