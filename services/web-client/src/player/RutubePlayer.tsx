import { useCallback, useEffect, useRef, useState } from "react";
import type { QueueItem } from "../api/protocol";
import { playbackChange, positionAt } from "../realtime/stateSync";
import { getRutubeEmbedUrl } from "./rutube";

interface RutubePlayerProps {
  video: QueueItem | null;
  videoTitle?: string;
  isPlaying: boolean;
  positionSeconds: number;
  sampledAt: number;
  stateVersion: number;
  canControl: boolean;
  demo: boolean;
  onPlayPause: () => void;
  onSeek: (positionSeconds: number) => void;
  onSetPlayback: (isPlaying: boolean) => void;
  onRequestSync?: () => void;
}

interface RutubeIncoming {
  type?: string;
  data?: Record<string, unknown>;
}

const MAX_PLAYING_SAMPLE_AGE_MS = 2000;
const COMMAND_SETTLE_MS = 1500;

function formatClock(value: number): string {
  const safe = Math.max(0, value);
  const minutes = Math.floor(safe / 60);
  const seconds = Math.floor(safe % 60);
  const tenths = Math.floor((safe % 1) * 10);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(
    2,
    "0"
  )}.${tenths}`;
}

function numberFrom(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stateFromPayload(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  const raw =
    (typeof data.state === "string" && data.state) ||
    (typeof data.status === "string" && data.status) ||
    (typeof data.playerState === "string" && data.playerState) ||
    "";
  return raw ? raw.toLowerCase() : null;
}

/**
 * Rutube iframe postMessage API (см. docs Rutube): player:play/pause/
 * setCurrentTime/relativelySeek и события player:ready, player:currentTime,
 * player:changeState, player:adStart/adEnd, player:rollState и т.п.
 */
export function RutubePlayer({
  video,
  videoTitle,
  isPlaying,
  positionSeconds,
  sampledAt,
  stateVersion,
  canControl,
  demo,
  onPlayPause,
  onSeek,
  onSetPlayback,
  onRequestSync
}: RutubePlayerProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const origin = "https://rutube.ru";
  const embedUrl = video ? getRutubeEmbedUrl(video.url) : null;
  const [clockAt, setClockAt] = useState(() => performance.now());
  const [localPlaying, setLocalPlaying] = useState<boolean | null>(null);
  const [adActive, setAdActive] = useState(false);
  const [durationSeconds, setDurationSeconds] = useState<number | null>(null);
  const [playerError, setPlayerError] = useState(false);
  const [diagnostic, setDiagnostic] = useState<{ at: number; local: number; server: number } | null>(null);
  const ready = useRef(false);
  const canPlaySeen = useRef(false);
  const ad = useRef(false);
  const buffering = useRef(false);
  const nativeSeekAt = useRef<number | null>(null);
  const playing = useRef<boolean | null>(null);
  const actual = useRef<{ position: number; at: number } | null>(null);
  const suppressUntil = useRef(0);
  const nextFreshAt = useRef<number | null>(null);
  const resync = useRef(true);
  const latest = useRef({ isPlaying, positionSeconds, sampledAt, stateVersion, canControl, onPlayPause, onSeek, onSetPlayback, onRequestSync });
  latest.current = { isPlaying, positionSeconds, sampledAt, stateVersion, canControl, onPlayPause, onSeek, onSetPlayback, onRequestSync };
  const applied = useRef<typeof latest.current | null>(null);
  const consumed = useRef<{ at: number; version: number } | null>(null);

  // The HUD and footer show the same room clock. An iframe observation can
  // arrive late or stop arriving; keep it separate for drift checks and debug.
  useEffect(() => {
    const tick = () => setClockAt(performance.now());
    tick();
    if (!embedUrl || !isPlaying) return;
    const timer = window.setInterval(tick, 100);
    return () => window.clearInterval(timer);
  }, [embedUrl, isPlaying, sampledAt]);

  const post = useCallback((type: string, data: Record<string, unknown> = {}) => {
    if (ready.current && !ad.current) {
      iframeRef.current?.contentWindow?.postMessage(JSON.stringify({ type, data }), origin);
    }
  }, []);

  const correct = useCallback(() => {
    if (!ready.current || ad.current) return;
    const snapshot = latest.current;
    const change = playbackChange(applied.current, snapshot);
    const commanded = change.seek || change.transport;
    if (nextFreshAt.current !== null && snapshot.sampledAt <= nextFreshAt.current && !commanded) return;
    const now = performance.now();
    // A newer server transport change must not wait for a correction cooldown
    // or for a time sample that the iframe may not emit while paused/buffering.
    if (commanded || (resync.current && !buffering.current)) {
      if (change.seek || resync.current) {
        actual.current = null;
        post("player:setCurrentTime", { time: positionAt(snapshot.positionSeconds, snapshot.isPlaying, snapshot.sampledAt, now) });
      }
      if (change.transport || resync.current) post(snapshot.isPlaying ? "player:play" : "player:pause");
      resync.current = false;
      nextFreshAt.current = null;
      nativeSeekAt.current = null;
      applied.current = snapshot;
      suppressUntil.current = now + COMMAND_SETTLE_MS;
      return;
    }
    if (buffering.current || resync.current) return;
    applied.current = snapshot;
    if (now < suppressUntil.current) return;
    const observation = actual.current;
    // Compare against the server projected to the actual iframe observation,
    // not against a guessed local position after sending a seek.
    if (observation && (!snapshot.isPlaying || now - observation.at <= MAX_PLAYING_SAMPLE_AGE_MS)) {
      const server = positionAt(snapshot.positionSeconds, snapshot.isPlaying, snapshot.sampledAt, observation.at);
      if (Math.abs(server - observation.position) > 1) {
        suppressUntil.current = now + COMMAND_SETTLE_MS;
        post("player:setCurrentTime", { time: positionAt(snapshot.positionSeconds, snapshot.isPlaying, snapshot.sampledAt, now) });
      }
    }
    if (playing.current !== snapshot.isPlaying) {
      suppressUntil.current = now + COMMAND_SETTLE_MS;
      post(snapshot.isPlaying ? "player:play" : "player:pause");
    }
  }, [post]);

  useEffect(() => {
    if (consumed.current?.at === sampledAt && consumed.current.version === stateVersion) return;
    consumed.current = { at: sampledAt, version: stateVersion };
    const now = performance.now();
    const observation = actual.current;
    setDiagnostic(!ad.current && !buffering.current && observation &&
      (!isPlaying || now - observation.at <= MAX_PLAYING_SAMPLE_AGE_MS)
      ? { at: observation.at, local: observation.position,
          server: positionAt(positionSeconds, isPlaying, sampledAt, observation.at) }
      : null);
    correct();
  }, [correct, isPlaying, positionSeconds, sampledAt, stateVersion]);

  useEffect(() => {
    if (!demo) return;
    const timer = window.setInterval(() => {
      const snapshot = latest.current;
      const now = performance.now();
      const observation = actual.current;
      setDiagnostic(!ad.current && !buffering.current && observation &&
        (!snapshot.isPlaying || now - observation.at <= MAX_PLAYING_SAMPLE_AGE_MS)
        ? { at: observation.at, local: observation.position,
            server: positionAt(snapshot.positionSeconds, snapshot.isPlaying, snapshot.sampledAt, observation.at) }
        : null);
      correct();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [correct, demo]);

  const handleLocalPlayPauseIntent = useCallback(() => {
    if (latest.current.canControl) latest.current.onPlayPause();
  }, []);

  const handleLocalSeekIntent = useCallback((delta: number) => {
    const snapshot = latest.current;
    if (!snapshot.canControl || ad.current) return;
    const now = performance.now();
    const base = actual.current?.position ?? positionAt(snapshot.positionSeconds, snapshot.isPlaying, snapshot.sampledAt, now);
    snapshot.onSeek(Math.max(0, base + delta));
  }, []);

  useEffect(() => {
    function requestFresh(): void {
      resync.current = true;
      actual.current = null;
      if (demo) {
        correct();
      } else {
        nextFreshAt.current = performance.now();
        latest.current.onRequestSync?.();
      }
    }

    function handleMessage(event: MessageEvent): void {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== origin) return;
      let message: RutubeIncoming | null;
      try {
        message = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
      } catch {
        return;
      }
      const type = message?.type;
      const data = message?.data;
      const state = stateFromPayload(data);
      const now = performance.now();
      if (type === "player:ready" || type === "player:canPlay") {
        const firstCanPlay = type === "player:canPlay" && !canPlaySeen.current;
        if (type === "player:canPlay") canPlaySeen.current = true;
        if (!ready.current || buffering.current || firstCanPlay) {
          ready.current = true;
          buffering.current = false;
          if (!ad.current) requestFresh();
        }
      } else if (type === "player:error") {
        setPlayerError(true);
      } else if (type === "player:adStart" || (type === "player:changeState" && state === "advert") ||
                 (type === "player:rollState" && ["play", "start", "playing"].includes(state ?? ""))) {
        ad.current = true;
        nativeSeekAt.current = null;
        actual.current = null;
        setAdActive(true);
        setDiagnostic(null);
      } else if (type === "player:adEnd" ||
                 (type === "player:rollState" && ["complete", "close", "error"].includes(state ?? ""))) {
        if (ad.current) {
          ad.current = false;
          buffering.current = false;
          setAdActive(false);
          requestFresh();
        }
      } else if (type === "player:durationChange" && !ad.current) {
        const duration = numberFrom(data?.duration);
        setDurationSeconds(duration !== null && duration > 0 ? duration : null);
      } else if (type === "player:currentTime" && !ad.current && !buffering.current) {
        const time = numberFrom(data?.time);
        if (time === null || time < 0) return;
        const previous = actual.current;
        actual.current = { position: time, at: now };
        // Rutube's time notifications are seconds. A discontinuity between
        // nearby observations may be a native seek; ignore commands and stalls.
        if (previous && nativeSeekAt.current === null && !resync.current && now >= suppressUntil.current && now - previous.at <= 1250 &&
            Math.abs(time - positionAt(previous.position, playing.current === true, previous.at, now)) > 2.5) {
          if (latest.current.canControl) {
            suppressUntil.current = now + COMMAND_SETTLE_MS;
            latest.current.onSeek(time);
          } else correct();
        }
      } else if (type === "player:changeState" && !ad.current) {
        if (state === "seeking") {
          nativeSeekAt.current = !resync.current && !buffering.current && now >= suppressUntil.current ? now : null;
          return;
        }
        if (state === "seeked") {
          const soughtAt = nativeSeekAt.current;
          nativeSeekAt.current = null;
          if (soughtAt !== null && actual.current && actual.current.at >= soughtAt &&
              !resync.current && now >= suppressUntil.current) {
            if (latest.current.canControl) {
              suppressUntil.current = now + COMMAND_SETTLE_MS;
              latest.current.onSeek(actual.current.position);
            } else correct();
          }
          return;
        }
        if (["buffering", "waiting", "lockscreenon"].includes(state ?? "")) {
          buffering.current = true;
          nativeSeekAt.current = null;
          actual.current = null;
          setDiagnostic(null);
          return;
        }
        if (state === "lockscreenoff" || (buffering.current && state === "playing")) {
          buffering.current = false;
          requestFresh();
        }
        if (state !== "playing" && state !== "paused" && state !== "pause") return;
        const next = state === "playing";
        const changed = playing.current !== next;
        playing.current = next;
        setLocalPlaying(next);
        if (!changed || resync.current || buffering.current || now < suppressUntil.current || next === latest.current.isPlaying) return;
        if (latest.current.canControl) {
          suppressUntil.current = now + COMMAND_SETTLE_MS;
          latest.current.onSetPlayback(next);
        } else correct();
      }
    }
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [correct, demo]);

  // Keyboard controls.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.repeat) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }

      if (event.code === "Space") {
        if (target instanceof HTMLElement && target.closest("button, a")) {
          return;
        }
        event.preventDefault();
        handleLocalPlayPauseIntent();
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        handleLocalSeekIntent(-10);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        handleLocalSeekIntent(10);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleLocalPlayPauseIntent, handleLocalSeekIntent]);

  const spinner = (
    <div className="player-caption">
      <span className="player-caption__label" title={videoTitle}>
        {videoTitle ?? "ГЛАВНЫЙ ЭКРАН"}
      </span>
      <span className="player-caption__signal">
        <span className="signal-bars" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </span>
        {adActive ? "AD" : "LIVE SYNC"}
      </span>
    </div>
  );

  if (!video) {
    return (
      <section className="player-shell">
        {spinner}
        <div className="player-empty-state">
          <span className="player-empty-state__radar" aria-hidden="true">
            ◎
          </span>
          <h2>НЕТ СИГНАЛА</h2>
          <p>В очереди пока нет выбранного видео. Закиньте ссылку — и экран оживёт.</p>
        </div>
      </section>
    );
  }

  if (!embedUrl) {
    return (
      <section className="player-shell">
        {spinner}
        <div className="player-empty-state">
          <span className="player-empty-state__radar" aria-hidden="true">
            ⚠
          </span>
          <h2>БИТЫЙ КОД ТРАНСЛЯЦИИ</h2>
          <p>Не удалось распознать ссылку Rutube.</p>
          <a href={video.url} target="_blank" rel="noreferrer">
            Открыть исходную ссылку →
          </a>
        </div>
      </section>
    );
  }

  const shownPlaying = localPlaying ?? isPlaying;
  const roomPosition = positionAt(positionSeconds, isPlaying, sampledAt, Math.max(sampledAt, clockAt));
  const displayPosition = durationSeconds === null ? roomPosition : Math.min(roomPosition, durationSeconds);
  const progress = durationSeconds ? Math.min(100, displayPosition / durationSeconds * 100) : 0;
  const showDiagnostics = demo || new URLSearchParams(window.location.search).get("syncDebug") === "1";

  return (
    <section className="player-shell">
      {spinner}
      <div className="player-frame">
        <iframe
          ref={iframeRef}
          key={video.id}
          src={embedUrl}
          title="Rutube player"
          allow="autoplay; fullscreen; picture-in-picture"
          allowFullScreen
        />
        <div className="player-vignette" aria-hidden="true" />
        <div className="player-hud">
          <button
            type="button"
            className="hud-button"
            title="Назад на 10 секунд"
            aria-label="Перемотать назад на 10 секунд"
            onClick={() => handleLocalSeekIntent(-10)}
            disabled={!canControl && !demo}
          >
            ↺<small>10</small>
          </button>

          <button
            type="button"
            className="hud-button hud-button--main"
            title={shownPlaying ? "Пауза" : "Воспроизвести"}
            aria-label={shownPlaying ? "Пауза" : "Воспроизвести"}
            onClick={handleLocalPlayPauseIntent}
            disabled={!canControl && !demo}
          >
            {shownPlaying ? "❚❚" : "▶"}
          </button>

          <button
            type="button"
            className="hud-button"
            title="Вперёд на 10 секунд"
            aria-label="Перемотать вперёд на 10 секунд"
            onClick={() => handleLocalSeekIntent(10)}
            disabled={!canControl && !demo}
          >
            ↻<small>10</small>
          </button>

          <div className="player-hud__time">
            <strong>{formatClock(displayPosition)}</strong>
            <span>{adActive ? "РЕКЛАМА" : shownPlaying ? "В ЭФИРЕ" : "ПАУЗА"}</span>
          </div>
        </div>
      </div>

      {durationSeconds !== null && (
        <div className="player-timeline" aria-label="Прогресс просмотра" role="progressbar"
          aria-valuemin={0} aria-valuemax={durationSeconds} aria-valuenow={Math.min(displayPosition, durationSeconds)}>
          <span style={{ width: `${progress}%` }} />
        </div>
      )}
      {playerError && <p className="hint">Rutube не смог загрузить видео в этом плеере.</p>}
      {showDiagnostics && (
        <div className="player-footer">
          {diagnostic ? (
            <span>
              {new Date(performance.timeOrigin + diagnostic.at).toISOString()} · Плеер: {diagnostic.local.toFixed(3)} с ·
              Сервер: {diagnostic.server.toFixed(3)} с · |Δ|: {Math.abs(diagnostic.server - diagnostic.local).toFixed(3)} с
            </span>
          ) : <span>Нет замера позиции Rutube.</span>}
        </div>
      )}

      <div className="player-footer">
        <span>
          СЕРВЕР: {formatClock(displayPosition)}
          {durationSeconds ? ` / ${formatClock(durationSeconds)}` : ""} · {isPlaying ? "PLAY" : "PAUSE"}
        </span>
        <span>Space / ← / → — управление с клавиатуры</span>
      </div>
    </section>
  );
}
