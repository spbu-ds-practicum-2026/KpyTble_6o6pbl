import test from "node:test";
import assert from "node:assert/strict";
import { DemoGateway } from "../web/demo.js";
import { runScenario } from "../web/scenarios.js";

test("2.5.1 diagnoses missing repeat broadcast separately from successful retry", async () => {
  const gateway = new DemoGateway();
  const checks = [];
  await assert.rejects(runScenario("2.5.1", {
    entry: (path, body) => gateway.entry(path, body),
    socket: session => {
      const socket = gateway.socket(session);
      const emit = socket.emit;
      let repeatedSeq;
      socket.emit = frame => {
        if (frame.type === "commandConfirm" && frame.duplicate) repeatedSeq = frame.message.messageSeq;
        if (frame.type === "sendMessage" && frame.message.messageSeq === repeatedSeq) return;
        emit(frame);
      };
      return socket;
    }
  }, { log() {}, render() {}, check(ok, description) { checks.push({ ok, description }); } }), /Gateway не доставил повторный sendMessage/);
  assert.ok(checks.some(c => c.ok && c.description.includes("duplicate=true")));
  assert.ok(checks.some(c => c.ok && c.description.includes("Следующая отправка получила")));
  for (const room of gateway.rooms.values()) assert.equal(room.sockets.size, 0);
});

test("Manual exit cancels scenario, leaves room and closes socket", async () => {
  const gateway = new DemoGateway();
  const controller = new AbortController();
  let leaveCount = 0;
  await assert.rejects(runScenario("2.14", {
    entry: (path, body) => gateway.entry(path, body),
    socket: session => {
      const socket = gateway.socket(session);
      const send = socket.send;
      socket.send = raw => {
        if (JSON.parse(raw).type === "leaveRoom") leaveCount++;
        send(raw);
      };
      return socket;
    }
  }, {
    log(client, direction) { if (direction === "✓ display") controller.abort(); },
    render() {}, check() {}
  }, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(leaveCount, 1);
  for (const room of gateway.rooms.values()) assert.equal(room.sockets.size, 0);
});

for (const number of ["2.3", "2.5.1", "2.14"]) {
  test(`Harness self-test ${number} (simulation, not real integration)`, async () => {
    const gateway = new DemoGateway();
    const checks = [];
    const records = [];
    await runScenario(number, {
      entry: (path, body) => gateway.entry(path, body),
      socket: session => gateway.socket(session)
    }, {
      log: (client, direction, data) => records.push({ client, direction, data }),
      render: () => {},
      check: (ok, description) => { checks.push(description); assert.ok(ok, description); }
    });
    assert.ok(checks.length >= 6);
    assert.ok(!JSON.stringify(records).includes('"token":'));
    for (const room of gateway.rooms.values()) {
      assert.equal(room.sockets.size, 0, "Sockets cleaned up");
      assert.equal(room.messages.length, number === "2.14" ? 1 : 2, "Only scenario messages, no preparation spam");
      assert.ok(room.messages.every(message => !message.text.includes("Подготовка")));
    }
  });
}

test("Unsupported getChatMessages fails instead of producing a false PASS", async () => {
  const gateway = new DemoGateway();
  await assert.rejects(runScenario("2.3", {
    entry: (path, body) => gateway.entry(path, body),
    socket: session => {
      const socket = gateway.socket(session);
      const send = socket.send;
      socket.send = raw => {
        if (JSON.parse(raw).type === "getChatMessages") {
          socket.emit({ type: "commandConfirm", error: { code: "invalid_payload", message: "Unknown type" } });
        } else send(raw);
      };
      return socket;
    }
  }, { log() {}, render() {}, check() {} }), /invalid_payload/);
});

for (const number of ["2.3", "2.5.1", "2.14"]) {
  test(`Existing room with history: ${number}, no createRoom`, async () => {
    const gateway = new DemoGateway();
    const host = await gateway.entry("/rooms", { display_name: "Existing host" });
    const room = gateway.rooms.get(host.invite_code);
    for (let seq = 1; seq <= 7; seq++) room.messages.push({ messageSeq: seq, text: "Old history" });
    const calls = [];
    await runScenario(number, {
      entry: (path, body) => {
        calls.push(path);
        assert.equal(path, "/rooms/join");
        assert.equal(body.display_name, "Гряземес");
        return gateway.entry(path, body);
      },
      socket: session => gateway.socket(session)
    }, {
      log() {}, render() {},
      check: (ok, description) => assert.ok(ok, description)
    }, { inviteCode: host.invite_code, displayName: "Гряземес" });
    assert.deepEqual(calls, ["/rooms/join"]);
    assert.equal(gateway.rooms.size, 1);
    assert.equal(room.messages.length, number === "2.14" ? 8 : 9);
    assert.equal(room.sockets.size, 0);
  });
}
