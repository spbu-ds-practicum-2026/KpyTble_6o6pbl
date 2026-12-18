import { DemoGateway } from "./demo.js";
import { runScenario } from "./scenarios.js";
import { TestClient } from "./client.js";
import { SessionLease, preflightSocket } from "./session.js";

const $ = selector => document.querySelector(selector);
let busy = false;
let controller = null;
const lease = new SessionLease(sessionStorage);
const hasLease = () => !!lease.current();
const logLines = [];
const log = (client, direction, data) => {
  const record = { time: new Date().toISOString(), client, direction, data };
  logLines.push(`${record.time.slice(11, 23)} ${client} ${direction} ${JSON.stringify(data)}`);
  $("#log").textContent = logLines.slice(-500).join("\n");
  $("#log").scrollTop = $("#log").scrollHeight;
};

function render(clients) {
  $("#clients").replaceChildren(...clients.map(client => {
    const card = document.createElement("article");
    card.className = "client";
    const title = document.createElement("h2");
    title.textContent = client.name;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `initial=${client.baseline ?? "—"} / показан=${client.last ?? "—"} / буфер=[${[...client.buffer.keys()]}] / ${client.pending ? "ОТПРАВЛЯЕТСЯ" : "готов"} / сокетов=${client.connections}`;
    const list = document.createElement("ol");
    list.className = "messages";
    for (const message of client.visible) {
      const item = document.createElement("li");
      item.textContent = `#${message.messageSeq} · ${message.display_name}: ${message.text}`;
      list.append(item);
    }
    card.append(title, meta, list);
    return card;
  }));
}

async function run(numbers) {
  if (busy) return;
  const demo = $("#mode").value === "demo";
  const inviteCode = $("#invite").value.trim();
  const displayName = $("#name").value.trim();
  if (!displayName || [...displayName].length > 100) {
    $("#notice").textContent = "Введите имя тестового участника: от 1 до 100 символов.";
    $("#name").focus();
    return;
  }
  if (!demo && !/^[A-Za-z0-9_-]{1,32}$/.test(inviteCode)) {
    $("#notice").textContent = "Введите код существующей комнаты (не полную ссылку).";
    $("#invite").focus();
    return;
  }
  busy = true;
  controller = new AbortController();
  $("#leave").disabled = false;
  document.querySelectorAll("button[data-run], #all, #mode, #ws, #invite, #name").forEach(element => { element.disabled = true; });
  $("#checks").replaceChildren();
  const simulation = new DemoGateway();
  const socketURL = $("#ws").value.trim();
  const backend = demo ? {
    entry: (path, body) => simulation.entry(path, body),
    socket: session => simulation.socket(session)
  } : {
    entry: async (path, body) => {
      await preflightSocket(socketURL, controller.signal);
      return lease.acquire(socketURL, inviteCode, displayName, async () => {
        const response = await fetch(`/gateway${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(12000) });
        const data = await response.json();
        if (!response.ok) throw new Error(`${response.status}: ${data.error?.code ?? "Ошибка входа"}`);
        if (!data.token || !data.room_id || !data.invite_code) throw new Error("Некорректный EntryResult Gateway");
        return data;
      });
    },
    socket: () => new WebSocket(socketURL),
    onLeft: () => lease.release()
  };
  try {
    for (const number of numbers) {
      if (controller.signal.aborted) break;
      const output = document.getElementById(`result-${number}`);
      output.className = "running";
      output.textContent = "Выполняется…";
      const result = { mode: demo ? "DEMO" : "REAL" };
      log("runner", "start", { scenario: number, mode: result.mode });
      try {
        await runScenario(number, backend, { log, render, check: (ok, description) => {
          const item = document.createElement("li");
          item.className = ok ? "pass" : "fail";
          item.textContent = `${number} · ${ok ? "✓" : "✗"} ${description}`;
          $("#checks").append(item);
        } }, { inviteCode: demo ? undefined : inviteCode, displayName, signal: controller.signal });
        result.status = demo ? "DEMO PASS" : "PASS";
        output.className = "pass";
      } catch (error) {
        result.status = controller.signal.aborted ? "ОСТАНОВЛЕН" : "FAIL";
        result.error = error.message;
        output.className = "fail";
        log("runner", "error", { scenario: number, message: error.message });
      }
      output.textContent = `${result.status}${result.error ? `\n${result.error}` : ""}`;
      if (result.error) break; // Do not create more memberships after the first failure.
    }
  } finally {
    busy = false;
    controller = null;
    $("#leave").disabled = !hasLease();
    document.querySelectorAll("button[data-run], #all, #mode, #ws, #invite, #name").forEach(element => { element.disabled = false; });
  }
}

document.querySelectorAll("[data-run]").forEach(button => button.onclick = () => run([button.dataset.run]));
$("#all").onclick = () => run(["2.3", "2.5.1", "2.14"]);
$("#leave").onclick = async () => {
  if (busy) {
    controller?.abort();
    $("#leave").disabled = true;
    $("#notice").textContent = "Останавливаем тест и выполняем выход тестового участника…";
    return;
  }
  const saved = lease.current();
  if (!saved) return;
  busy = true;
  document.querySelectorAll("button, input, select").forEach(element => { element.disabled = true; });
  const client = new TestClient(saved.displayName, saved.session, () => new WebSocket(saved.gateway), log, () => render([client]));
  client.onLeft = () => lease.release();
  try {
    await client.leave();
    $("#notice").textContent = "Выход из комнаты подтверждён. Тестовая сессия удалена.";
  } catch (error) {
    $("#notice").textContent = `Выход не подтверждён: ${error.message}. Сохранён тот же участник; нового не создаём.`;
    log("cleanup", "error", { message: error.message });
  } finally {
    client.disconnect();
    busy = false;
    document.querySelectorAll("button, input, select").forEach(element => { element.disabled = false; });
    $("#leave").disabled = !hasLease();
  }
};
$("#mode").onchange = () => {
  $("#notice").textContent = $("#mode").value === "demo"
    ? "ДЕМО: все сервисы заменены моделью в памяти. DEMO PASS проверяет только стенд, не интеграцию и не frontend приложения."
    : "Укажите имя и код комнаты: войдёт один тестовый участник. Остальные наблюдают в своих вкладках. Сбои моделируются только у тестового участника. Во время прогона не пишите в чат.";
};

const saved = lease.current();
if (saved) {
  $("#ws").value = saved.gateway;
  $("#invite").value = saved.inviteCode;
  $("#name").value = saved.displayName;
  $("#leave").disabled = false;
  $("#notice").textContent = "Есть незавершённая сессия. Используем прежнего участника; можно повторить выход. Новый не создаётся.";
} else {
  fetch("/config").then(response => response.json()).then(config => { if (!busy && !hasLease()) $("#ws").value = config.websocket; }).catch(() => {});
}
