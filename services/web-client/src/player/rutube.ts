const titleCache = new Map<string, string | null>();

interface RutubeLocation {
  videoId: string;
  query: string;
}

/**
 * Совместимо с Room Service: поддерживаем rutube.ru / www.rutube.ru,
 * пути /video/{id}/ и /play/embed/{id}/ (в т.ч. private/{id}) и query.
 * Query приватного доступа (p=...) не теряем при построении embed.
 */
function parseRutubeLocation(sourceUrl: string): RutubeLocation | null {
  const match = /^https?:\/\/(?:www\.)?rutube\.ru\/(?:video|play\/embed)\/(?:private\/)?([A-Za-z0-9_-]+)\/?(\?.*)?$/i.exec(sourceUrl.trim());
  return match ? { videoId: match[1], query: match[2] ?? "" } : null;
}

export function getRutubeVideoId(sourceUrl: string): string | null {
  return parseRutubeLocation(sourceUrl)?.videoId ?? null;
}

export function getRutubeEmbedUrl(sourceUrl: string): string | null {
  const loc = parseRutubeLocation(sourceUrl);
  if (!loc) return null;

  const base = `https://rutube.ru/play/embed/${encodeURIComponent(loc.videoId)}/`;

  // Сохраняем query (например p=... для приватного доступа).
  return `${base}${loc.query}`;
}

export function getCachedRutubeTitle(
  videoId: string
): string | null | undefined {
  return titleCache.get(videoId);
}

/**
 * Rutube не отдаёт CORS-заголовок для браузера, поэтому в dev-режиме запросы
 * идут через Vite-прокси `/rutube-api`. Несколько вызовов с одним video id
 * кэшируются, чтобы очередь не дёргала API при каждом обновлении состояния.
 */
export async function fetchRutubeTitle(
  sourceUrl: string,
  signal?: AbortSignal
): Promise<string | null> {
  const videoId = getRutubeVideoId(sourceUrl);
  if (!videoId) return null;

  const cached = titleCache.get(videoId);
  if (cached !== undefined) return cached;

  const apiBase =
    import.meta.env.VITE_RUTUBE_API_BASE_URL?.trim() || "/rutube-api";

  const response = await fetch(
    `${apiBase}/video/${encodeURIComponent(videoId)}/?format=json`,
    { signal }
  );
  if (!response.ok) {
    throw new Error(`Rutube responded with ${response.status}`);
  }

  const data = (await response.json()) as { title?: unknown };
  const title =
    typeof data.title === "string" && data.title.trim()
      ? data.title.trim()
      : null;

  titleCache.set(videoId, title);
  return title;
}
