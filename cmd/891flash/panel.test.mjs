// Synthetic peers only. Never enumerate or open a system port.
import assert from 'node:assert/strict';
import test from 'node:test';
import { blockMap } from './boot-fixture.mjs';
import { inspectPanelMap } from './web/src/flash.js';
import { WebSerialTransport } from './web/src/transport.js';

function frame(...body) {
  return Uint8Array.of(...body, -body.reduce((a, b) => a + b, 0));
}

const inquiry = [0, 0x55, 0x20, 0x27, 0x25, 0x26];
const replies = {
  0: [0], 0x55: [0xe6],
  0x20: frame(0x30, 15, 1, 13, ...Buffer.from('4C03R5F61653R')),
  0x27: frame(0x37, 2, 0, 128),
  0x25: frame(0x35, 9, 1, 0, 0, 0, 0, 0, 5, 255, 255),
  0x26: blockMap(),
};

function peer(respond) {
  const port = new EventTarget();
  port.sent = [];
  port.open = line => {
    assert.equal(line.baudRate, 19200);
    assert.equal(line.stopBits, 2);
    port.readable = new ReadableStream({ start(c) { port.input = c; } });
    port.writable = new WritableStream({ write(bytes) {
      port.sent.push(bytes[0]);
      const reply = respond(bytes, port);
      if (reply) port.input.enqueue(Uint8Array.from(reply));
    } });
  };
  port.close = () => {};
  return port;
}

test('dedicated inquiry has only one ordered single-byte prefix and a strict, terminal map', async () => {
  const bad = blockMap(); bad[116]++;
  const wrongCount = blockMap(); wrongCount[3]--; wrongCount[116]++;
  const wrongRange = i => {
    const map = blockMap(); map[11 + i * 8]--; map[116]++;
    return map;
  };
  for (const [cmd, data] of [
    [0x20, new Uint8Array(18)], [0x27, frame(0x37, 2, 0, 64)],
    [0x25, frame(0x35, 9, 1, 0, 0, 0, 0, 0, 7, 255, 255)],
    ...[bad, wrongCount, blockMap(1), blockMap(3), blockMap(2, 15),
      ...Array.from({ length: 14 }, (_, i) => wrongRange(i)),
      [...blockMap(), 6], blockMap().slice(0, 32), blockMap().slice(0, 116)].map(m => [0x26, m]),
    [null, null],
  ]) {
    const port = peer((bytes, p) => {
      assert.equal(bytes.length, 1);
      if (bytes[0] === cmd) return data;
      if (bytes[0] === 0x26) {
        p.input.enqueue(blockMap().slice(0, 32));
        setTimeout(() => p.input.enqueue(blockMap().slice(32)), 20);
        return;
      }
      return replies[bytes[0]];
    });
    const t = new WebSerialTransport(port);
    let report;
    const operation = inspectPanelMap(t, { ui: { diagnostics: d => { report = d; } } });
    if (cmd) await assert.rejects(operation, /inquiry stopped.*No selection/);
    else {
      assert.equal(await operation, report);
      assert.equal(report.mapValidated, true);
      assert.equal(report.eraseBlocks.length, 14);
      assert.equal(report.blockLengthBytes, 2);
      assert.equal(report.mapReply.receivedBytes, 117);
      assert.ok(report.mapReply.lastMs - report.mapReply.firstMs >= 10);
    }
    await t.close();
    assert.equal(report.outcome, cmd ? 'stopped' : 'inquiries-complete');
    assert.equal(report.eraseAttempted, false);
    assert.deepEqual(port.sent, cmd ? inquiry.slice(0, inquiry.indexOf(cmd) + 1) : inquiry);
    if (cmd === 0x26 && data[1] === 0 && [32, 116].includes(data.length)) {
      assert.equal(report.mapReply.receivedBytes, data.length);
      assert.equal(report.mapReply.expectedBytes, 117);
      assert.ok(report.mapReply.elapsedMs >= 490);
    }
  }
});
