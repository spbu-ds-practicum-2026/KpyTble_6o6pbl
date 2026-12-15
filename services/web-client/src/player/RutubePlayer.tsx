import { useCallback, useEffect, useRef, useState } from "react";
import type { QueueItem } from "../api/protocol";
import { getRutubeEmbedUrl } from "./rutube";

interface RutubePlayerProps {
  video: QueueItem | null;
  videoTitle?: string;
  isPlaying: boolean;
  positionSeconds: number;
  canControl: boolean;
  demo: boolean;
  onPlayPause: () => void;
  onSeek: (positionSeconds: number) => void;
  onSetPlayback: (isPlaying: boolean) => void;
  onRequestSync?: () => void;
}

interface PlayerMessage {
  type: string;
  data?: Record<string, unknown>;
}

interface RutubeIncoming {
  type?: string;
  data?: Record<string, unknown>;
}

const SYNC_JUMP_THRESHOLD_SECONDS = 2;
const SYNC_EXPECTED_TOLERANCE_SECONDS = 0.9;
const DRIFT_CHECK_MS = 1000;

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

function isRutubeOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.protocol === "https:" &&
      (url.hostname === "rutube.ru" || url.hostname.endsWith(".rutube.ru"))
    );
  } catch {
    return false;
  }
}

function numberFrom(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stateFromPayload(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  const raw =
    (typeof data.state === "string" && data.state) ||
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
  canControl,
  demo,
  onPlayPause,
  onSeek,
  onSetPlayback,
  onRequestSync
}: RutubePlayerProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);
  const pendingRef = useRef<PlayerMessage[]>([]);

  const [displayPosition, setDisplayPosition] = useState(positionSeconds);
  const [localPlaying, setLocalPlaying] = useState(isPlaying);
  const [adActive, setAdActive] = useState(false);
  const [durationSeconds, setDurationSeconds] = useState<number | null>(null);

  const serverPosRef = useRef(positionSeconds);
  const serverPosAtRef = useRef(performance.now());
  const serverPlayingRef = useRef(isPlaying);

  const localPosRef = useRef(positionSeconds);
  const localPosAtRef = useRef(performance.now());
  const localPlayingRef = useRef(isPlaying);
  const hasLocalTimeRef = useRef(false);

  const expectedSeekRef = useRef<{ position: number; at: number } | null>(null);
  const lastVideoIdRef = useRef<string | null | undefined>(undefined);
  const pendingServerSyncRef = useRef<{ pos: number; playing: boolean } | null>(null);
  const lastSentPlaybackRef = useRef<{ value: boolean; at: number } | null>(null);
  const suppressLocalCommandUntilRef = useRef(0);

  const canControlRef = useRef(canControl);
  const demoRef = useRef(demo);
  const onSeekRef = useRef(onSeek);
  const onSetPlaybackRef = useRef(onSetPlayback);
  const onPlayPauseRef = useRef(onPlayPause);
  const onRequestSyncRef = useRef(onRequestSync);

  canControlRef.current = canControl;
  demoRef.current = demo;
  onSeekRef.current = onSeek;
  onSetPlaybackRef.current = onSetPlayback;
  onPlayPauseRef.current = onPlayPause;
  onRequestSyncRef.current = onRequestSync;
  localPlayingRef.current = localPlaying;
  serverPlayingRef.current = isPlaying;

  const embedUrl = video ? getRutubeEmbedUrl(video.url) : null;

  const sendPlayerMessage = useCallback((message: PlayerMessage): void => {
    if (!readyRef.current) {
      pendingRef.current.push(message);
      return;
    }
    iframeRef.current?.contentWindow?.postMessage(
      JSON.stringify(message),
      "*"
    );
  }, []);

  const applyLocalPlayback = useCallback(
    (playing: boolean) => {
      setLocalPlaying(playing);
      localPlayingRef.current = playing;
      localPosAtRef.current = performance.now();
      sendPlayerMessage({
        type: playing ? "player:play" : "player:pause",
        data: {}
      });
    },
    [sendPlayerMessage]
  );

  const applyLocalSeek = useCallback(
    (position: number, syncServer: boolean) => {
      const safe = Math.max(0, position);
      const now = performance.now();
      localPosRef.current = safe;
      localPosAtRef.current = now;
      hasLocalTimeRef.current = true;
      setDisplayPosition(safe);
      expectedSeekRef.current = { position: safe, at: now };
      sendPlayerMessage({
        type: "player:setCurrentTime",
        data: { time: safe }
      });
      if (syncServer && !demoRef.current && canControlRef.current) {
        suppressLocalCommandUntilRef.current = Date.now() + 1500;
        onSeekRef.current(safe);
      }
    },
    [sendPlayerMessage]
  );

  const flushPending = useCallback((): void => {
    readyRef.current = true;
    const pending = pendingRef.current.splice(0);
    for (const message of pending) {
      iframeRef.current?.contentWindow?.postMessage(
        JSON.stringify(message),
        "*"
      );
    }
  }, []);

  const applyServerSnapshot = useCallback(
    (force: boolean) => {
      if (!video) return;
      if (adActive && !force) return;

      const now = performance.now();
      const elapsed = serverPlayingRef.current
        ? Math.max(0, (now - serverPosAtRef.current) / 1000)
        : 0;
      const desired = Math.max(0, serverPosRef.current + elapsed);

      const localElapsed = localPlayingRef.current
        ? Math.max(0, (now - localPosAtRef.current) / 1000)
        : 0;
      const local = Math.max(0, localPosRef.current + localElapsed);

      // Если мы сами только что перемотили — не дёргаем обратно, пока сервер
      // не подтвердит близкую позицию.
      const expected = expectedSeekRef.current;
      if (expected && !force) {
        const age = now - expected.at;
        if (
          age < 4000 &&
          Math.abs(desired - expected.position) > SYNC_EXPECTED_TOLERANCE_SECONDS
        ) {
          return;
        }
        if (
          Math.abs(desired - expected.position) <= SYNC_EXPECTED_TOLERANCE_SECONDS
        ) {
          expectedSeekRef.current = null;
        } else if (age >= 4000) {
          expectedSeekRef.current = null;
        }
      }

      if (localPlayingRef.current !== serverPlayingRef.current || force) {
        applyLocalPlayback(serverPlayingRef.current);
      }

      const drift = desired - local;
      if (force || !hasLocalTimeRef.current || Math.abs(drift) > SYNC_JUMP_THRESHOLD_SECONDS) {
        applyLocalSeek(desired, false);
      } else {
        setDisplayPosition(local);
      }
    },
    [adActive, applyLocalPlayback, applyLocalSeek, video]
  );

  // Reset on video change.
  useEffect(() => {
    const videoId = video?.id ?? null;
    if (videoId === lastVideoIdRef.current) return;
    lastVideoIdRef.current = videoId;
    readyRef.current = false;
    pendingRef.current = [];
    hasLocalTimeRef.current = false;
    expectedSeekRef.current = null;
    setAdActive(false);
    setDurationSeconds(null);

    localPosRef.current = positionSeconds;
    localPosAtRef.current = performance.now();
    setDisplayPosition(positionSeconds);
    setLocalPlaying(isPlaying);
    localPlayingRef.current = isPlaying;
    pendingServerSyncRef.current = { pos: positionSeconds, playing: isPlaying };

    // Команды пойдут в очередь до ready.
    sendPlayerMessage({ type: "player:setCurrentTime", data: { time: positionSeconds } });
    sendPlayerMessage({ type: isPlaying ? "player:play" : "player:pause", data: {} });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.id]);

  // Server state -> local player.
  useEffect(() => {
    serverPosRef.current = positionSeconds;
    serverPosAtRef.current = performance.now();
    serverPlayingRef.current = isPlaying;

    if (!video) {
      setDisplayPosition(positionSeconds);
      setLocalPlaying(isPlaying);
      return;
    }

    if (!readyRef.current) {
      pendingServerSyncRef.current = { pos: positionSeconds, playing: isPlaying };
      return;
    }

    applyServerSnapshot(false);
  }, [applyServerSnapshot, isPlaying, positionSeconds, video]);

  // Periodic drift correction using actual local estimate (not "sent seek + elapsed" only).
  useEffect(() => {
    if (demo || !video) return;
    const timer = window.setInterval(() => {
      if (!readyRef.current || adActive) return;
      const now = performance.now();
      const serverElapsed = serverPlayingRef.current
        ? Math.max(0, (now - serverPosAtRef.current) / 1000)
        : 0;
      const desired = Math.max(0, serverPosRef.current + serverElapsed);

      const localElapsed = localPlayingRef.current
        ? Math.max(0, (now - localPosAtRef.current) / 1000)
        : 0;
      const local = Math.max(0, localPosRef.current + localElapsed);
      setDisplayPosition(local);

      const expected = expectedSeekRef.current;
      if (expected && Math.abs(desired - expected.position) > SYNC_EXPECTED_TOLERANCE_SECONDS) {
        return;
      }
      if (Math.abs(desired - local) > SYNC_JUMP_THRESHOLD_SECONDS) {
        applyLocalSeek(desired, false);
      }
    }, DRIFT_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [adActive, applyLocalSeek, demo, video]);

  // Demo local clock.
  useEffect(() => {
    if (!demo || !localPlaying) return;
    const timer = window.setInterval(() => {
      setDisplayPosition((value) => value + 0.1);
      localPosRef.current += 0.1;
      localPosAtRef.current = performance.now();
    }, 100);
    return () => window.clearInterval(timer);
  }, [demo, localPlaying, video?.id]);

  const handleLocalPlayPauseIntent = useCallback(() => {
    if (demoRef.current) {
      onPlayPauseRef.current();
      return;
    }
    if (!canControlRef.current) {
      // Без прав возвращаем локальное воспроизведение к серверному.
      applyServerSnapshot(true);
      return;
    }
    // Оптимистично применяем локально, сервер подтвердит sendState.
    const next = !localPlayingRef.current;
    suppressLocalCommandUntilRef.current = Date.now() + 1500;
    lastSentPlaybackRef.current = { value: next, at: Date.now() };
    // Не шлём лишний setPlayback, если это наш же ожидаемый переход.
    onSetPlaybackRef.current(next);
  }, [applyServerSnapshot]);

  const handleLocalSeekIntent = useCallback(
    (delta: number) => {
      const now = performance.now();
      const localElapsed = localPlayingRef.current
        ? Math.max(0, (now - localPosAtRef.current) / 1000)
        : 0;
      const local = Math.max(0, localPosRef.current + localElapsed);
      const target = Math.max(0, local + delta);

      if (demoRef.current) {
        applyLocalSeek(target, false);
        onSeekRef.current(target);
        return;
      }
      if (!canControlRef.current) {
        applyServerSnapshot(true);
        return;
      }
      if (adActive) return; // во время рекламы не корректируем контент.
      applyLocalSeek(target, true);
    },
    [adActive, applyLocalSeek, applyServerSnapshot]
  );

  // Incoming messages from Rutube iframe.
  useEffect(() => {
    function handleMessage(event: MessageEvent): void {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (!isRutubeOrigin(event.origin)) return;
      if (typeof event.data !== "string") return;

      let message: RutubeIncoming | null = null;
      try {
        message = JSON.parse(event.data) as RutubeIncoming;
      } catch {
        return;
      }
      const type = message?.type;
      if (!type) return;

      if (type === "player:ready") {
        flushPending();
        // После готовности применяем свежий снимок, а не старые локальные догадки.
        const pending = pendingServerSyncRef.current;
        if (pending) {
          serverPosRef.current = pending.pos;
          serverPosAtRef.current = performance.now();
          serverPlayingRef.current = pending.playing;
        }
        applyServerSnapshot(true);
        return;
      }

      // События рекламы: не трогаем контент во время рекламы.
      if (type === "player:adStart") {
        setAdActive(true);
        return;
      }
      // Документированный Rutube API использует для рекламы player:rollState,
      // но старые эмбеды иногда шлют adStart/adEnd — оставляем совместимость.
      if (type === "player:adEnd" || type === "player:playComplete") {
        if (adActive) {
          setAdActive(false);
          // После рекламы запрашиваем актуальный снимок. Плеер применит его,
          // когда придёт свежий positionSeconds/isPlaying от сервера.
          onRequestSyncRef.current?.();
          window.setTimeout(() => onRequestSyncRef.current?.(), 300);
          window.setTimeout(() => onRequestSyncRef.current?.(), 1000);
        }
        if (type === "player:adEnd") return;
      }
      if (type === "player:rollState") {
        const state = stateFromPayload(message.data);
        if (state === "play" || state === "start" || state === "playing") {
          setAdActive(true);
        } else if (state === "complete" || state === "close" || state === "error") {
          setAdActive(false);
          onRequestSyncRef.current?.();
          window.setTimeout(() => onRequestSyncRef.current?.(), 300);
          window.setTimeout(() => onRequestSyncRef.current?.(), 1000);
        }
        return;
      }

      if (type === "player:currentTime") {
        const time = numberFrom(message.data?.time);
        if (time !== null) {
          // Обновляем фактическую локальную позицию только когда не в рекламе.
          if (!adActive) {
            localPosRef.current = Math.max(0, time);
            localPosAtRef.current = performance.now();
            hasLocalTimeRef.current = true;
            setDisplayPosition(Math.max(0, time));
          }
        }
        return;
      }

      if (type === "player:durationChange") {
        const duration = numberFrom(message.data?.duration);
        if (duration !== null && duration > 0) {
          setDurationSeconds(duration);
        }
        return;
      }

      if (type === "player:changeState") {
        const raw = stateFromPayload(message.data);
        if (!raw) return;
        // lockScreenOn/Off — заглушка/буферизация/ ADS, не пользовательская пауза.
        if (raw === "lockscreenon" || raw === "lockscreenoff") return;
        const playing =
          raw === "playing" ? true : raw === "paused" || raw === "stopped" ? false : null;
        if (playing === null) return;

        // Игнорируем эхо наших собственных команд.
        const lastSent = lastSentPlaybackRef.current;
        if (
          lastSent &&
          Date.now() - lastSent.at < 2000 &&
          lastSent.value === playing
        ) {
          return;
        }

        // Не считаем события рекламы/буферизации пользовательским действием.
        if (adActive) return;

        // Локальная реальность плеера.
        localPlayingRef.current = playing;
        setLocalPlaying(playing);
        localPosAtRef.current = performance.now();

        if (demoRef.current) return;
        if (!canControlRef.current) {
          // Зритель/без прав: вернуть к серверному.
          if (playing !== serverPlayingRef.current) {
            window.setTimeout(() => applyServerSnapshot(true), 0);
          }
          return;
        }

        // Если изменение не совпадает с сервером и не похоже на наше эхо —
        // трактуем как действие пользователя встроенными кнопками Rutube.
        if (Date.now() < suppressLocalCommandUntilRef.current) return;
        if (playing !== serverPlayingRef.current) {
          suppressLocalCommandUntilRef.current = Date.now() + 1500;
          lastSentPlaybackRef.current = { value: playing, at: Date.now() };
          onSetPlaybackRef.current(playing);
        }
        return;
      }
    }

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [adActive, applyServerSnapshot, flushPending]);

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

  const shownPlaying = localPlaying;
  const safeDuration =
    durationSeconds !== null && durationSeconds > 0 ? durationSeconds : null;
  const progress = safeDuration
    ? Math.min(100, Math.max(0, (displayPosition / safeDuration) * 100))
    : Math.min(100, Math.max(0, (displayPosition % 300) / 300 * 100));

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

      <div
        className="player-timeline"
        aria-label="Прогресс просмотра"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={safeDuration ?? 300}
        aria-valuenow={Math.min(displayPosition, safeDuration ?? 300)}
      >
        <span style={{ width: `${progress}%` }} />
      </div>

      <div className="player-footer">
        <span>
          СЕРВЕР: {formatClock(positionSeconds)}
          {safeDuration ? ` / ${formatClock(safeDuration)}` : ""} · {isPlaying ? "PLAY" : "PAUSE"}
        </span>
        <span>Space / ← / → — управление с клавиатуры</span>
      </div>
    </section>
  );
}
