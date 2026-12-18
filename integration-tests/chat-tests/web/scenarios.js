import { TestClient, delay, id } from "./client.js";

// One participant is both sender and receiver. Other room members are human observers.
export async function runScenario(number, backend, report, options = {}) {
  const check = (condition, description) => {
    report.check(!!condition, description);
    if (!condition) throw new Error(description);
  };
  const name = options.displayName || "Test participant";
  const session = options.inviteCode
    ? await backend.entry("/rooms/join", { display_name: name, invite_code: options.inviteCode })
    : await backend.entry("/rooms", { display_name: name, control_mode: "host_only" });
  report.log("setup", "room", { room_id: session.room_id });
  const client = new TestClient(name, session, backend.socket, report.log, () => report.render([client]));
  client.onLeft = backend.onLeft;
  client.signal = options.signal;
  // Bypass the normal send queue only when intentionally injecting delivery faults.
  // Wait for command confirmation, not display, to provoke the gap in 2.3.
  const sendConfirmed = async text => {
    const commandId = id();
    client.write({ type: "sendMessage", commandId, payload: { text } });
    await client.wait(() => client.confirms.has(commandId), "подтверждение тестовой отправки");
    return client.confirms.get(commandId);
  };
  try {
    await client.connect();
    const base = client.baseline;
    const cursor = base, first = cursor + 1, second = cursor + 2;
    check(base >= 0, `Начальная граница = ${base}; история до неё не загружается`);
    check(client.last === cursor && client.visible.length === 0, `Тест начинается с текущего хвоста ${cursor}, без подготовительных сообщений`);
    if (number === "2.3") {
      let held;
      client.fault = frame => {
        if (frame.type !== "sendMessage") return false;
        if (frame.message.messageSeq === first) { held = frame; return true; }
        if (frame.message.messageSeq === second) {
          client.accept(frame);
          check(client.last === cursor && client.buffer.has(second), `№${second} в буфере, не показан раньше №${first}`);
          return true;
        }
        return false;
      };
      await sendConfirmed(`[test 2.3] Задержанное сообщение ${first}`);
      await sendConfirmed(`[test 2.3] Сообщение ${second}`);
      await client.wait(() => client.last === second, "восстановление пропуска");
      check(!!held, `Рассылка №${first} задержана у тестового участника`);
      check(client.requests.some(r => r.afterSeq === cursor && r.reason === "gap"), `Запрошен getChatMessages afterSeq=${cursor}`);
      check(client.visible.slice(-2).map(m => m.messageSeq).join() === `${first},${second}`, `Отображение: ${first}, затем ${second}`);
      client.fault = null;
      client.accept(held);
      check(client.visible.length === 2, "Поздняя рассылка не создала дубль");
    } else if (number === "2.5.1") {
      const commandId = id();
      let lostConfirm = false, cut = false;
      client.fault = frame => {
        if (frame.type === "commandConfirm" && frame.commandId === commandId) { lostConfirm = true; return true; }
        if (frame.type === "sendMessage" && frame.message.messageSeq === first) {
          cut = true;
          client.disconnect();
          return true;
        }
        return false;
      };
      client.send(`[test 2.5.1] Неподтверждённое сообщение ${first}`, commandId);
      await client.wait(() => cut, "обрыв после получения рассылки сохранённого сообщения");
      check(lostConfirm && client.pending?.commandId === commandId && client.last === cursor, "Подтверждение потеряно, сообщение не показано, отправка ожидает");
      client.fault = null;
      await client.connect();
      check(client.baseline === first && client.visible.length === 0, `Новая граница ${first}, старая история не показана`);
      client.accept({ type: "commandConfirm", commandId: "unrelated-test-command", duplicate: true, message: { messageSeq: first } });
      check(client.pending?.commandId === commandId, "Чужой commandId не завершает отправку (локальная проверка)");
      let rebroadcast = false;
      client.fault = frame => {
        if (frame.type === "sendMessage" && frame.message.messageSeq === first) { rebroadcast = true; }
        return false;
      };
      client.retry();
      await client.wait(() => client.confirms.has(commandId), `Gateway не вернул commandConfirm для повторного commandId=${commandId}`);
      const confirm = client.confirms.get(commandId);
      check(confirm?.duplicate === true && confirm.message?.messageSeq === first, `Тот же commandId вернул duplicate=true и прежний №${first}`);
      check(client.pending === null, `Подтверждение №${first} завершило отправку при initialMessageSeq=${client.baseline}`);
      check(client.visible.length === 0, "Повторная рассылка старого сообщения не показана");
      const next = await client.sendAndWait(`[test 2.5.1] Следующее сообщение ${second}`);
      check(next.message.messageSeq === second && client.visible.length === 1 && client.visible[0].messageSeq === second, `Следующая отправка получила №${second} и показана один раз`);
      try {
        await client.wait(() => rebroadcast, `Повторная рассылка sendMessage №${first} не получена`, 3000);
      } catch (error) {
        if (options.signal?.aborted || client.error) throw error;
        check(false, `Идемпотентность и следующая отправка работают, но Gateway не доставил повторный sendMessage №${first} после initialMessageSeq=${first}. Проверьте, не отсекает ли Gateway старое сообщение на границе сокета. По сценарию 2.5.1 ожидается повторная рассылка; серверную причину нужно проверить по логам Gateway.`);
      }
      check(rebroadcast, `Получена повторная рассылка №${first}, дубля в ленте нет`);
      client.fault = null;
    } else if (number === "2.14") {
      let dropped = false;
      client.fault = frame => {
        if (frame.type === "sendMessage" && frame.message.messageSeq === first) { dropped = true; return true; }
        return false;
      };
      const connections = client.connections;
      client.startPolling();
      await sendConfirmed(`[test 2.14] Последнее сообщение ${first}`);
      await client.wait(() => dropped, "отбрасывание рассылки");
      check(client.last === cursor, `Рассылка №${first} потеряна, показано до №${cursor}`);
      await client.wait(() => client.last === first, "восстановление по таймеру 2 секунды", 7000);
      check(client.requests.some(r => r.afterSeq === cursor && r.reason === "timer"), `Таймер отправил getChatMessages afterSeq=${cursor}`);
      check(client.connections === connections && client.socket?.readyState === 1, "Сокет остался открыт, переподключения нет");
      await delay(2200);
      options.signal?.throwIfAborted();
      if (client.error) throw client.error;
      check(client.visible.filter(m => m.messageSeq === first).length === 1 && client.last === first, `№${first} показан один раз, №${second} не отправлялся`);
    } else throw new Error(`Неизвестный сценарий ${number}`);
    report.render([client]);
  } finally {
    client.signal = null;
    client.fault = null;
    client.error = null;
    try {
      await client.leave();
      report.log(name, "cleanup", { message: "Выход из комнаты подтверждён" });
    }
    catch (error) {
      report.log(name, "cleanup", { warning: `Выход НЕ подтверждён: ${error.message}. Сессия сохранена; следующий запуск использует того же участника.` });
      if (backend.onLeft) throw new Error(`Не удалось подтвердить выход: ${error.message}. Не создавайте нового участника; повторите выход.`);
    }
    finally { client.disconnect(); }
  }
}
