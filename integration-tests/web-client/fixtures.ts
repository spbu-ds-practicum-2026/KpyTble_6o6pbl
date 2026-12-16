import { expect, type Page, type TestInfo } from "@playwright/test";
import { performance } from "node:perf_hooks";

export const videos = Object.fromEntries(["A", "B", "C"].map(id => [id, {
  id, url: `https://rutube.ru/video/test-${id}/`
}]));

export function snapshot(version: number, ids: string[], position = 5) {
  return {
    status: "active", state_version: version, control_mode: "host_only",
    censorship_enabled: false, current_video_id: ids[0],
    playback: { video_id: ids[0], position_seconds: position, is_playing: false },
    queue: ids.map((id, index) => ({ ...videos[id], position: index })),
    participants: [
      { id: "host", role: "host", display_name: "Alice", connected: true },
      { id: "viewer", role: "member", display_name: "Bob", connected: true }
    ]
  };
}

export function journal(info: TestInfo) {
  const start = performance.now();
  const lines: string[] = [];
  return {
    log(event: string, data?: unknown) {
      lines.push(JSON.stringify({ ms: Math.round(performance.now() - start), event, data }));
    },
    async attach({ print = true } = {}) {
      if (print) console.log(`\n${info.title}\n${lines.join("\n")}`);
      await info.attach("events.jsonl", { body: lines.join("\n"), contentType: "application/x-ndjson" });
    }
  };
}

export async function prepareRoom(page: Page, participant = "host") {
  await page.addInitScript(({ id }) => {
    sessionStorage.setItem("plotina.session", JSON.stringify({
      roomId: "test-room", token: `token-${id}`, participantId: id,
      role: id === "host" ? "host" : "member", displayName: id === "host" ? "Alice" : "Bob"
    }));
  }, { id: participant });
  await page.route("**/rutube-api/**", route => route.fulfill({ json: { title: "Test video" } }));
  const loads: string[] = [];
  const seeks: number[] = [];
  await page.exposeFunction("recordSeek", (time: number) => { seeks.push(time); });
  await page.route("https://rutube.ru/play/embed/**", route => {
    loads.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>
      window.emit = (type, data = {}) => parent.postMessage(JSON.stringify({ type, data }), location.ancestorOrigins[0]);
      addEventListener('message', event => {
        if (event.source !== parent || event.origin !== location.ancestorOrigins[0]) return;
        const frame = JSON.parse(event.data);
        if (frame.type === 'player:setCurrentTime') {
          window.recordSeek(frame.data.time);
          emit('player:currentTime', { time: frame.data.time });
        }
        if (frame.type === 'player:play' || frame.type === 'player:pause') {
          emit('player:changeState', { state: frame.type === 'player:play' ? 'playing' : 'pause' });
        }
      });
      window.emit('player:ready');
    </script>` });
  });
  return { loads, seeks };
}

export async function assertRoom(page: Page, ids: string[]) {
  const links = page.locator(".queue-card__title");
  await expect(links).toHaveCount(ids.length);
  for (const [index, id] of ids.entries()) await expect(links.nth(index)).toHaveAttribute("href", videos[id].url);
  await expect(page.locator(".queue-card--current .queue-card__title")).toHaveAttribute("href", videos[ids[0]].url);
  await expect(page.locator('iframe[title="Rutube player"]')).toHaveAttribute("src", `https://rutube.ru/play/embed/test-${ids[0]}/`);
}

export async function assertPosition(page: Page, position: string) {
  await expect(page.locator(".player-hud__time strong")).toHaveText(position);
}

export async function waitForPlayer(page: Page, id: string) {
  await expect.poll(async () => {
    const frame = page.frames().find(candidate => candidate.url() === `https://rutube.ru/play/embed/test-${id}/`);
    return frame?.evaluate(() => typeof (window as unknown as { emit?: unknown }).emit === "function");
  }).toBe(true);
}
