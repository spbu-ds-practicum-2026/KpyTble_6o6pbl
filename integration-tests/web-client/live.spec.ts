import { expect, test, type Page, type TestInfo, type WebSocketRoute } from "@playwright/test";
import { performance } from "node:perf_hooks";
import { traceFrame, type Frame } from "../shared/mock-websocket";
import { journal } from "./fixtures";

type State = {
  state_version: number;
  current_video_id: string;
  queue: { id: string; url: string }[];
  playback: { position_seconds: number; is_playing: boolean };
};
type Snapshot = Frame & { state: State; requestId?: string };
const isSnapshot = (frame: Frame): frame is Snapshot => frame.type === "sendState" && !!frame.state;
const describe = (state: State) => ({ version: state.state_version, current: state.current_video_id, queue: state.queue.map(item => item.id) });
const atPosition = (frame: Snapshot, position: number) => ({
  ...frame, state: { ...frame.state, playback: { ...frame.state.playback, position_seconds: position } }
});

type LiveClient = Awaited<ReturnType<typeof connect>> & {
  step: (text: string) => void;
  screenshot: (name: string, selector: string) => Promise<void>;
};

async function enterRoom(page: Page, info: TestInfo, run: (client: LiveClient) => Promise<void>) {
  const log = journal(info);
  const summary: string[] = [];
  const step = (text: string) => {
    summary.push(text);
    console.log(text);
    log.log("demo:step", { text });
  };
  const screenshot: LiveClient["screenshot"] = async (name, selector) => {
    try {
      const body = await page.locator(selector).screenshot({ timeout: 2000 });
      await info.attach(name, { body, contentType: "image/png" });
    } catch {
      log.log("demo:screenshot-unavailable", { name });
    }
  };
  let passed = false;
  try {
    const client = await connect(page, log.log);
    await run({ ...client, step, screenshot });
    passed = true;
  } finally {
    // Closing the test tab disconnects only the observer; do not send leaveRoom
    // while the filter is active or touch the real host session.
    await page.close();
    await info.attach("demo-summary.txt", { body: [...summary, passed ? "Итог: PASS" : "Итог: FAIL. Подробности: ошибка теста и events.jsonl."].join("\n"), contentType: "text/plain" });
    await log.attach({ print: process.env.PLOTINA_VERBOSE === "1" });
  }
}

async function connect(page: Page, log: ReturnType<typeof journal>["log"]) {
  const invite = process.env.PLOTINA_INVITE_URL;
  if (!invite) throw new Error("Запустите через npm run test:live -- <номер> <ссылка на комнату>");
  let socket: WebSocketRoute | undefined;
  let connections = 0;
  let closes = 0;
  let latest: Snapshot | undefined;
  const seeks: number[] = [];
  const player = { position: undefined as number | undefined, canPlay: false, ad: false, buffering: false, stableSince: 0 };
  const pongs = new Set<unknown>();
  const pigs = new Set<unknown>();
  const requests = new Map<string, number>();
  const filter: { inbound?: (frame: Snapshot) => boolean } = {};
  const send = (frame: Snapshot) => {
    log("viewer:deliver", { ...traceFrame(frame), position: frame.state.playback.position_seconds });
    socket?.send(JSON.stringify(frame));
  };
  await page.exposeFunction("recordLiveCommand", (type: string, seconds?: number) => {
    player.stableSince = performance.now();
    if (type === "player:setCurrentTime" && typeof seconds === "number") {
      seeks.push(seconds);
      log("iframe:seek", { seconds });
    } else {
      log("iframe:command", { type });
    }
  });
  await page.exposeFunction("recordLivePlayer", (type: string, value?: number) => {
    if (type === "player:currentTime") {
      if (!player.ad && !player.buffering) player.position = value;
    } else {
      player.stableSince = performance.now();
      if (type === "player:canPlay") player.canPlay = true;
      if (["player:adStart", "player:advert", "player:rollState:play", "player:rollState:start", "player:rollState:playing"].includes(type)) {
        player.ad = true;
        player.position = undefined;
      }
      if (["player:adEnd", "player:rollState:complete", "player:rollState:close", "player:rollState:error"].includes(type) && player.ad) {
        player.ad = false;
        player.buffering = false;
      }
      if (["player:buffering", "player:waiting", "player:lockscreenon"].includes(type) && !player.ad) {
        player.buffering = true;
        player.position = undefined;
      }
      if (["player:ready", "player:canPlay", "player:playing", "player:lockscreenoff"].includes(type) && !player.ad) player.buffering = false;
      log("iframe:event", { type });
    }
  });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    addEventListener("message", event => {
      if (event.origin !== "https://rutube.ru" ||
          event.source !== document.querySelector<HTMLIFrameElement>('iframe[title="Rutube player"]')?.contentWindow) return;
      try {
        const frame = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
        const record = (window as unknown as { recordLivePlayer: (type: string, value?: number) => void }).recordLivePlayer;
        if (frame?.type === "player:currentTime" && Number.isFinite(frame.data?.time)) record(frame.type, frame.data.time);
        if (["player:ready", "player:canPlay", "player:adStart", "player:adEnd"].includes(frame?.type)) record(frame.type);
        const state = [frame?.data?.state, frame?.data?.status, frame?.data?.playerState]
          .find(value => typeof value === "string" && value)?.toLowerCase();
        if (frame?.type === "player:rollState") record(`player:rollState:${state}`);
        if (frame?.type === "player:changeState" && ["advert", "buffering", "waiting", "lockscreenon", "lockscreenoff", "playing", "pause", "paused"].includes(state)) {
          record(`player:${state}`);
        }
      } catch { /* ignore unrelated iframe messages */ }
    });
  });
  await page.addInitScript(() => {
    if (location.origin !== "https://rutube.ru" || !location.pathname.startsWith("/play/embed/")) return;
    addEventListener("message", event => {
      if (event.source !== parent || event.origin !== location.ancestorOrigins[0]) return;
      try {
        const frame = JSON.parse(event.data);
        if (["player:setCurrentTime", "player:play", "player:pause"].includes(frame.type)) {
          (window as unknown as { recordLiveCommand: (type: string, seconds?: number) => void }).recordLiveCommand(frame.type, frame.data?.time);
        }
      } catch { /* ignore unrelated iframe messages */ }
    });
  });
  await page.routeWebSocket(/\/ws(?:\?.*)?$/, route => {
    socket = route;
    connections++;
    log("viewer:socket-open", { connections });
    const upstream = route.connectToServer();
    route.onClose((code, reason) => { closes++; upstream.close({ code, reason }); });
    upstream.onClose((code, reason) => { closes++; route.close({ code, reason }); });
    route.onMessage(raw => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (frame.type === "getState" && typeof frame.requestId === "string") requests.set(frame.requestId, performance.now());
      if (frame.type === "pong") pongs.add(frame.pigId);
      log("viewer:out", traceFrame(frame));
      upstream.send(raw);
    });
    upstream.onMessage(raw => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (frame.type === "pig") pigs.add(frame.pigId);
      log("gateway:in", traceFrame(frame));
      if (isSnapshot(frame)) {
        latest = frame;
        if (filter.inbound?.(frame) === false) return;
      }
      route.send(raw);
    });
  });
  await page.goto(invite, { waitUntil: "domcontentloaded" });
  await page.locator("#display-name").fill(`Тест-наблюдатель ${Date.now().toString().slice(-5)}`);
  await page.getByRole("button", { name: /ВОЙТИ В КОМНАТУ/i }).click();
  await expect.poll(() => latest?.state.current_video_id, { timeout: 15_000,
    message: "Нужны доступная LAN-комната и текущее видео" }).toBeTruthy();
  await expect.poll(() => latest?.requestId, { timeout: 10_000,
    message: "Gateway должен возвращать requestId в ответе на getState" }).toBeTruthy();
  return { page, log, send, filter, seeks, requests, pongs, pigs, player,
    latest: () => latest!, connections: () => connections, closes: () => closes };
}

async function assertState(page: Page, state: State) {
  await expect(page.locator(".queue-card__title")).toHaveCount(state.queue.length);
  for (const [index, item] of state.queue.entries()) {
    await expect(page.locator(".queue-card__title").nth(index)).toHaveAttribute("href", item.url);
  }
  const current = state.queue.find(item => item.id === state.current_video_id);
  if (!current) throw new Error("Снимок не содержит текущего видео в очереди");
  await expect(page.locator(".queue-card--current .queue-card__title")).toHaveAttribute("href", current.url);
}

test.setTimeout(100_000);

test("2.13 LAN — восстановление без переподключения", async ({ page }, info) => {
  await enterRoom(page, info, async c => {
    const before = c.latest().state;
    expect(before.queue.length, "В очередь нужно положить хотя бы два видео; первое должно быть текущим").toBeGreaterThanOrEqual(2);
    expect(before.current_video_id).toBe(before.queue[0].id);
    await assertState(page, before);
    const connections = c.connections();
    const closes = c.closes();
    const expected = before.queue.slice(1).map(item => item.id);
    let resumedAt: number | undefined;
    let broadcasts = 0;
    let withheld: Snapshot | undefined;
    let recovery: { frame: Snapshot; responseMs: number } | undefined;
    const firstRequest = () => [...c.requests].find(([, sentAt]) => resumedAt !== undefined && sentAt >= resumedAt);
    c.filter.inbound = frame => {
      if (resumedAt !== undefined && frame.requestId && !recovery) {
        const request = firstRequest();
        if (request?.[0] === frame.requestId) {
          const receivedAt = performance.now();
          recovery = { frame, responseMs: receivedAt - request[1] };
          c.log("recovery:reply", {
            ...traceFrame(frame), responseMs: Math.round(recovery.responseMs),
            sinceResumeMs: Math.round(receivedAt - resumedAt)
          });
        }
      }
      if (frame.state.state_version <= before.state_version) return true;
      if (!frame.requestId) { broadcasts++; c.log("viewer:drop-broadcast", describe(frame.state)); return false; }
      if (resumedAt === undefined) { withheld = frame; c.log("viewer:discard-reply", traceFrame(frame)); return false; }
      const sentAt = c.requests.get(frame.requestId);
      if (sentAt === undefined || sentAt < resumedAt) {
        c.log("viewer:discard-pre-resume-reply", traceFrame(frame));
        return false;
      }
      return true;
    };
    c.step(`Старт: v${before.state_version}, в очереди ${before.queue.length} видео, текущее — первое.`);
    c.step("Действие: удали первое видео у ведущего. Дальше ничего не нажимай.");
    await expect.poll(() => withheld?.state.queue.map(item => item.id), { timeout: 60_000 }).toEqual(expected);
    await expect.poll(() => broadcasts).toBeGreaterThan(0);
    const seen = new Set(c.pigs);
    await expect.poll(() => [...c.pongs].some(id => c.pigs.has(id) && !seen.has(id)), {
      timeout: 12_000, message: "Во время фильтрации должны пройти pig и pong"
    }).toBe(true);
    await assertState(page, before);
    c.log("diverged", { server: describe(withheld!.state), viewer: describe(before) });
    const updated = withheld!.state;
    expect(updated.current_video_id, "После удаления текущим должно стать следующее видео").toBe(expected[0]);
    const currentUrl = updated.queue.find(item => item.id === updated.current_video_id)?.url;
    expect(currentUrl, "После удаления должно быть новое текущее видео").toBeTruthy();
    const queueUrls = updated.queue.map(item => item.url);
    c.step(`Во время сбоя: сервер v${updated.state_version}, ${queueUrls.length} видео; наблюдатель всё ещё v${before.state_version}, ${before.queue.length} видео. pig/pong прошли.`);
    await c.screenshot("2.13 — очередь до восстановления", ".panel--queue .queue");
    resumedAt = performance.now();
    c.log("delivery-resumed");
    let updatedInBrowser = false;
    try {
      await page.waitForFunction(({ currentUrl, queueUrls }) => {
        const links = [...document.querySelectorAll(".queue-card__title")];
        return links.length === queueUrls.length && links.every((link, index) => link.getAttribute("href") === queueUrls[index]) &&
          document.querySelector(".queue-card--current .queue-card__title")?.getAttribute("href") === currentUrl;
      }, { currentUrl, queueUrls }, { timeout: 1500 });
      updatedInBrowser = true;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    }
    const elapsed = performance.now() - resumedAt;
    const request = firstRequest();
    const requestWaitMs = request ? Math.round(request[1] - resumedAt) : undefined;
    c.step(request ? `getState: +${requestWaitMs} мс после снятия блокировки, ID ${request[0]}` : "getState: после снятия блокировки запроса нет.");
    if (request) c.step(recovery ? `sendState: тот же ID, v${recovery.frame.state.state_version}, ответ за ${Math.round(recovery.responseMs)} мс (лимит 500 мс).` : "sendState: ответа с этим ID до тайм-аута нет.");
    expect(request, "После возобновления доставки наблюдатель не отправил getState за 1500 мс").toBeDefined();
    expect(recovery, `До тайм-аута Gateway не вернул sendState на getState ${request![0]}`).toBeDefined();
    expect(recovery!.responseMs, "Ответ Gateway на следующий getState вышел за окно 500 мс").toBeLessThanOrEqual(500);
    const reply = recovery!.frame;
    expect(describe(reply.state), "Ответ Gateway не совпадает со снимком после удаления").toEqual(describe(updated));
    expect(updatedInBrowser && elapsed <= 1500, "Ответ Gateway пришёл, но наблюдатель не показал правильную очередь и текущее видео за 1500 мс").toBe(true);
    expect(c.connections()).toBe(connections);
    expect(c.closes()).toBe(closes);
    c.log("recovered", { ...describe(reply.state), requestId: reply.requestId, requestWaitMs, responseMs: Math.round(recovery!.responseMs), elapsedMs: Math.round(elapsed), reconnects: 0 });
    c.step(`Экран: ${before.queue.length} → ${queueUrls.length} видео, текущее — следующее. ${Math.round(elapsed)} мс (лимит 1500 мс), переподключений: 0.`);
    c.step(`Рассылок отброшено: ${broadcasts}.`);
    await c.screenshot("2.13 — очередь после восстановления", ".panel--queue .queue");
    // Keep the recovered UI visible for the demo, outside the measured interval.
    info.setTimeout(info.timeout + 10_000);
    console.log("Проверки прошли. Окно наблюдателя закроется через 8 секунд.");
    await page.waitForTimeout(8_000).catch(error => {
      if (!page.isClosed()) throw error;
    });
  });
});

test("2.9 LAN — поздний ответ A", async ({ page }, info) => {
  await enterRoom(page, info, async c => {
    const baseline = c.latest().state;
    expect(baseline.playback.is_playing, "Поставьте видео на паузу до запуска").toBe(false);
    const base = baseline.playback.position_seconds;
    const playerSettled = () => c.player.canPlay && !c.player.ad && !c.player.buffering && c.player.position !== undefined &&
      Math.abs(c.player.position - base) < 1 && c.seeks.length > 0 &&
      performance.now() - c.player.stableSince > 1700;
    await expect.poll(playerSettled, {
      timeout: 25_000, message: "Rutube ещё не готов: нужен canPlay и фактическая позиция около серверной без недавней буферизации"
    }).toBe(true);
    let start = c.seeks.length;
    const target = base >= 5 ? base - 3 : base + 3;
    c.step(`Старт: Rutube на паузе, v${baseline.state_version}, ${base.toFixed(3)} с.`);
    let a: Snapshot | undefined;
    let b: Snapshot | undefined;
    c.filter.inbound = frame => {
      if (frame.state.state_version !== baseline.state_version) return true;
      // Do not let the next normal poll overwrite the injected B before assertions.
      if (b) return !frame.requestId;
      if (!frame.requestId) return true;
      if (!playerSettled()) {
        // Leave normal sync running if Rutube starts buffering or an ad begins.
        a = undefined;
        c.log("2.9:wait-for-player", { ...traceFrame(frame), position: c.player.position, ad: c.player.ad,
          buffering: c.player.buffering, quietMs: Math.round(performance.now() - c.player.stableSince) });
        return true;
      }
      if (!a) { a = frame; c.log("hold-A", traceFrame(a)); return false; }
      const sentAt = c.requests.get(frame.requestId);
      const aSentAt = c.requests.get(a.requestId!);
      if (sentAt === undefined || aSentAt === undefined || sentAt - aSentAt <= 500 || performance.now() - sentAt >= 450) return false;
      b = frame;
      start = c.seeks.length;
      c.log("2.9:inject", { position: c.player.position, responseMs: Math.round(performance.now() - sentAt) });
      c.send({ ...atPosition(frame, base + 12), requestId: undefined });
      c.send(atPosition(a, base + 8));
      c.send(atPosition(b, target));
      return false;
    };
    await expect.poll(() => b?.requestId, { timeout: 15_000, message: "Не дождались своевременного B на готовом плеере" }).toBeTruthy();
    expect(c.requests.get(b!.requestId!)! - c.requests.get(a!.requestId!)!).toBeGreaterThan(500);
    const aDelay = Math.round(c.requests.get(b!.requestId!)! - c.requests.get(a!.requestId!)!);
    const latestHud = page.locator(".player-hud__time strong");
    const tenths = Math.floor(target * 10 + 1e-8);
    const clock = `${String(Math.floor(tenths / 600)).padStart(2, "0")}:${String(Math.floor(tenths / 10) % 60).padStart(2, "0")}.${tenths % 10}`;
    await expect(latestHud, "Клиент не применил позицию из своевременного ответа B").toHaveText(clock);
    c.step(`Ответ B: таймер ${clock}.`);
    try {
      await expect.poll(() => c.seeks.slice(start), { message: "Ожидали ровно одну команду Rutube — на позицию B" }).toEqual([target]);
    } catch (error) {
      const seeks = c.seeks.slice(start).map(seconds => seconds.toFixed(3));
      c.step(`Команды Rutube: ${seeks.length ? seeks.join(", ") + " с" : "нет"}; ожидалась одна на ${target.toFixed(3)} с.`);
      await c.screenshot("2.9 — таймер после B", ".player-hud__time");
      throw error;
    }
    c.log("verified", { rejected: a!.requestId, accepted: b!.requestId, target });
    c.step(`Без перемотки: рассылка ${(base + 12).toFixed(3)} с и поздний A ${(base + 8).toFixed(3)} с (прошло ≥${aDelay} мс, лимит 500 мс).`);
    c.step(`Rutube: ровно одна команда на ${target.toFixed(3)} с.`);
    await c.screenshot("2.9 — таймер после B", ".player-hud__time");
  });
});

test("2.12 LAN — реальные снимки не по порядку", async ({ page }, info) => {
  await enterRoom(page, info, async c => {
    const baseline = c.latest().state;
    expect(baseline.playback.is_playing, "Поставьте видео на паузу до запуска").toBe(false);
    expect(baseline.queue.length, "Нужно три видео с разными ссылками").toBeGreaterThanOrEqual(3);
    expect(baseline.current_video_id).toBe(baseline.queue[0].id);
    await assertState(page, baseline);
    let middle: Snapshot | undefined;
    let newest: Snapshot | undefined;
    let correction: { position: number; requestId: string } | undefined;
    let heldNewerVersion: number | undefined;
    let baselineSeeks = c.seeks.length;
    let correctNext = false;
    c.filter.inbound = frame => {
      if (!newest && frame.state.current_video_id === baseline.queue[1].id) {
        middle = frame;
        return false;
      }
      if (!newest && frame.state.current_video_id === baseline.queue[2].id && middle) {
        newest = frame;
        c.player.canPlay = false;
        c.player.position = undefined;
        c.player.stableSince = performance.now();
        c.send({ ...newest, requestId: undefined });
        c.send({ ...middle, requestId: undefined });
        return false;
      }
      if (newest && frame.state.state_version >= newest.state.state_version) {
        const version = newest.state.state_version;
        if (frame.state.state_version > version && heldNewerVersion !== frame.state.state_version) {
          heldNewerVersion = frame.state.state_version;
          c.log("viewer:hold-newer-version", { received: heldNewerVersion, kept: version });
        }
        if (!frame.requestId) return frame.state.state_version === version;
        const sentAt = c.requests.get(frame.requestId);
        if (sentAt === undefined || performance.now() - sentAt >= 450 || correction) return false;
        // Use the live reply's requestId and timing, but keep the snapshot
        // under test fixed even if unrelated room updates advance the server.
        const pinned = { ...newest, requestId: frame.requestId, initialMessageSeq: undefined };
        if (!correctNext) {
          c.send(pinned);
        } else {
          correction = { position: pinned.state.playback.position_seconds + 3, requestId: frame.requestId };
          c.send(atPosition(pinned, correction.position));
        }
        return false;
      }
      return true;
    };
    c.step(`Старт: v${baseline.state_version}. Нажми «Следующее» у ведущего, дождись смены видео и нажми «Следующее» ещё раз.`);
    await expect.poll(() => middle?.state.current_video_id, { timeout: 30_000 }).toBe(baseline.queue[1].id);
    await expect.poll(() => newest?.state.current_video_id, { timeout: 30_000 }).toBe(baseline.queue[2].id);
    expect(middle!.state.state_version).toBeGreaterThan(baseline.state_version);
    expect(newest!.state.state_version).toBeGreaterThan(middle!.state.state_version);
    expect(newest!.state.playback.is_playing, "Третье видео должно остаться на паузе после «Следующее»").toBe(false);
    await assertState(page, newest!.state);
    c.step(`Доставка: v${baseline.state_version} → v${newest!.state.state_version} → v${middle!.state.state_version}. Экран: третье видео и актуальная очередь.`);
    await expect.poll(() => c.player.canPlay && c.player.position !== undefined &&
      Math.abs(c.player.position - newest!.state.playback.position_seconds) < 1 &&
      c.seeks.length > baselineSeeks && performance.now() - c.player.stableSince > 1700, {
      timeout: 25_000, message: "Третье видео Rutube ещё не готово к проверке коррекции"
    }).toBe(true);
    const iframe = await page.locator('iframe[title="Rutube player"]').elementHandle();
    baselineSeeks = c.seeks.length;
    correctNext = true;
    await expect.poll(() => correction, { message: "Не пришёл своевременный ответ Gateway для контрольной коррекции" }).toBeDefined();
    await expect.poll(() => c.seeks.slice(baselineSeeks), { message: "Не получена команда коррекции для третьего видео" }).toContain(correction!.position);
    await assertState(page, newest!.state);
    expect(await iframe?.evaluate(element => element.isConnected)).toBe(true);
    c.log("verified", { versions: [baseline.state_version, newest!.state.state_version, middle!.state.state_version, newest!.state.state_version], applied: describe(newest!.state), correction, heldNewerVersion });
    c.step(`Контрольный ответ v${newest!.state.state_version}: команда перемотки на ${correction!.position.toFixed(3)} с, очередь и iframe без изменений.`);
    await c.screenshot("2.12 — очередь после коррекции", ".panel--queue .queue");
  });
});
