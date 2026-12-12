// Offline only. A test-local module copy replaces just the missing witness
// and empty qualification table. Never ship a test switch in the web engine.
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { blockMap } from './boot-fixture.mjs';
import * as production from './web/src/flash.js';
import { WebSerialTransport } from './web/src/transport.js';

const size = 393216;
const image = Uint8Array.from({ length: size }, (_, i) => i % 251);
new DataView(image.buffer).setUint32(0, 0x10f6);
const expected = 'panel:' + createHash('sha256').update(image).digest('hex');
const options = { target: 'panel', expected, firmware: image, dryRun: false, verification: 'compatibility-or-full' };
const witness = { scheme: 'fixture-v1', implementation: 'a'.repeat(64), mainSha256: 'b'.repeat(64),
  loader: 'synthetic-panel-384', readBytes: 1024 };
const url = new URL('./web/src/', import.meta.url);
const source = (await readFile(new URL('flash.js', url), 'utf8')).replaceAll("from './", `from '${url}`);
async function fixture(profile, evidence = { kind: 'positive', ...profile }, stale = false) {
  const js = source.replace('const qualifiedPanelProfiles = Object.freeze([]);',
    `const qualifiedPanelProfiles = Object.freeze(${JSON.stringify([profile])});`)
    .replace("return { kind: 'absent', session };", `return { ...${JSON.stringify(evidence)}, session: ${stale ? '{}' : 'session'} };`);
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}

function packet(...body) {
  return Uint8Array.of(...body, -body.reduce((a, b) => a + b, 0));
}
const word = n => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255];
const prefix = [0, 0x55, 0x20, 0x27, 0x25, 0x26, 0x10, 0x11, 0x3f, 6, 0x40,
  0x4f, 0x4f, 0x4c, 0x4d, 0x4f, 0x43];
const responses = [ [0], [0xe6], packet(0x30, 15, 1, 13, ...Buffer.from('4C03R5F61653R')),
  packet(0x37, 2, 0, 128), packet(0x35, 9, 1, 0, 0, 0, 0, ...word(size - 1)), blockMap() ];
const status = packet(0x5f, 2, 0, 0);
const sum = image.reduce((a, b) => a + b, 0) + 0x1fe0000;

// Check actual packets and assemble the read peer's own image. A bad
// command is never answered by a permissive default ACK.
function simulated(chunk, fault = {}) {
  const port = new EventTarget();
  const commands = chunk ? prefix : prefix.filter(x => x !== 0x26);
  const stored = new Uint8Array(size);
  let opens = 0, index = 0, offset = 0, end = false, total = false, read = 0;
  const receive = bytes => {
    const cmd = bytes[0];
    if (index < commands.length) {
      const pos = index++;
      assert.equal(cmd, commands[pos]);
      if ([0x10, 0x11, 0x3f].includes(cmd)) {
        assert.equal(bytes.reduce((a, b) => a + b, 0) & 255, 0);
        if (cmd === 0x3f) assert.deepEqual([...bytes], [63, 7, 0, 192, 4, 86, 2, 4, 2, 152]);
      } else assert.equal(bytes.length, 1);
      return responses[prefix.indexOf(cmd)] ?? (cmd === 0x4f ? status : [6]);
    }
    if (!end) {
      if (offset === size) {
        assert.deepEqual([...bytes], [0x50, 255, 255, 255, 255, 0xb4]);
        assert.deepEqual(stored, image);
        end = true;
      } else {
        assert.deepEqual(bytes, packet(0x50, ...word(offset), ...image.subarray(offset, offset + 128)));
        stored.set(bytes.subarray(5, 133), offset);
        offset += 128;
      }
      return [6];
    }
    if (!total) {
      assert.deepEqual([...bytes], [0x4b]);
      total = true;
      return packet(0x5b, 4, ...word(sum));
    }
    assert.ok(chunk && read < size);
    assert.deepEqual(bytes, packet(0x52, 9, 1, ...word(read), ...word(chunk)));
    const data = stored.slice(read, read + chunk);
    read += chunk;
    if (fault.swap && read === size) data.set(data.slice(-2).reverse(), chunk - 2);
    return packet(0x52, ...word(chunk), ...data);
  };
  port.sent = 0;
  port.open = line => {
    assert.equal(line.baudRate, 19200);
    assert.ok(++opens <= (chunk ? 1 : 2));
    port.readable = new ReadableStream({ start(c) { port.input = c; } });
    port.writable = new WritableStream({ write(bytes) {
      let reply = receive(bytes);
      if (port.sent++ === fault.at && 'reply' in fault) reply = fault.reply;
      if (reply === 'disconnect') port.dispatchEvent(new Event('disconnect'));
      else if (reply) port.input.enqueue(Uint8Array.from(reply));
    } });
  };
  port.close = () => { if (fault.late) port.dispatchEvent(new Event('disconnect')); };
  return port;
}

async function exercise(engine, chunk, fault, opts = options) {
  const port = simulated(chunk, fault ?? {}), t = new WebSerialTransport(port);
  let report;
  const run = engine.flashPanelVerified(t, { ...opts, ui: { diagnostics: d => { report = d; } } });
  try {
    if (fault && !fault.late) {
      await assert.rejects(run, fault.reason);
      assert.equal(report.outcome, 'stopped');
      assert.equal(report.eraseAttempted, fault.at >= prefix.indexOf(0x40));
      assert.equal(port.sent, fault.at + 1);
      if (fault.swap) assert.equal(report.mismatchOffset, size - 2);
      return;
    }
    const result = await run;
    assert.equal(result.verification, chunk ? 'checksum+readback' : 'checksum');
    assert.equal(report.outcome, 'complete');
    assert.equal(report.blockAcks, 3072);
    assert.equal(report.status.length, 3);
    assert.ok(report.endAck && report.eraseAck);
    assert.equal(report.reportedSum, sum);
    assert.equal(report.expectedSum, sum);
    assert.equal(report.matchedBytes, chunk ? size : 0);
    assert.equal(Boolean(report.mapValidated), Boolean(chunk));
    assert.equal(report.readBytes, chunk || undefined);
    if (fault?.late) await assert.rejects(t.closeChecked(), /disconnect/);
    else await t.closeChecked();
  } finally { if (report?.outcome !== 'complete') await t.close(); }
}

test('production has no relay grant; absent permits deliberate compatibility only', async () => {
  await exercise(production, 0);
  for (const override of [{ readback: false }, { readback: true }, { verification: 'checksum' },
    { verification: undefined }, { target: 'main' }, { dryRun: true }, { expected: '' },
    { expected: 'panel:' + '0'.repeat(64) }, { firmware: undefined }]) {
    await assert.rejects(production.flashPanelVerified({}, { ...options, ...override }), /intent|SHA-256|Firmware/);
  }
  const port = { open() {} };
  await assert.rejects(production.flashPanelVerified(port, { ...options, verification: 'require-full',
    profile: witness, evidence: witness, readBytes: 128 }), /qualified running relay/);
  const engine = await fixture(witness);
  const { verification, ...legacy } = options;
  await assert.rejects(engine.flashPanelChecksum(port, { ...legacy, readback: false }), /qualified/);
  for (const change of [{ kind: 'incompatible' }, { kind: 'error' }, { scheme: 'v2' }, { loader: 'other' },
    { implementation: 'same-version' }, { mainSha256: 'other' }, { readBytes: 128 }, { stale: true }]) {
    const fake = await fixture(witness, { kind: 'positive', ...witness, ...change }, change.stale);
    await assert.rejects(fake.flashPanelVerified(port, options), /stale|qualified/);
  }
});

test('one continuous PANEL operation per qualified chunk size; immutable bytes and both checks', async () => {
  for (const chunk of [16, 128, 1024]) {
    const engine = await fixture({ ...witness, readBytes: chunk });
    const firmware = image.slice();
    const run = exercise(engine, chunk, null, { ...options, firmware,
      verification: chunk === 128 ? 'require-full' : 'compatibility-or-full' });
    firmware.fill(0);
    await run;
  }
});

test('every failed transition is terminal; never retry, downgrade or resize', async () => {
  const engine = await fixture(witness);
  for (let at = 0; at < prefix.length; at++) {
    const cmd = prefix[at];
    const reply = cmd === 0x4f ? packet(0x5f, 2, 0, 1) : cmd === 0x26 ? blockMap(1) :
      at >= 2 && at < 5 ? new Uint8Array(responses[at].length) : [0x15];
    await exercise(engine, 1024, { at, reply, reason: /sync|checksum|map|ACK|error|unexpected|rejected|expected/i });
  }
  const end = prefix.length + 3072, read = end + 2;
  const data = packet(0x52, ...word(1024), ...image.slice(0, 1024));
  const bad = data.slice(); bad[1029]++;
  for (const [at, reply, reason] of [
    [5, blockMap().slice(0, 32), /truncated/], [5, [...blockMap(), 6], /Unexpected/],
    [9, [6, 6], /extra/], [12, packet(0x5f, 2, 1, 0), /state/],
    [prefix.length, [0x15], /no ACK/], [end - 1, 'disconnect', /disconnect/], [end, [0x15], /end-of-transfer/],
    [end + 1, new Uint8Array(7), /checksum/], [end + 1, packet(0x5b, 4, ...word(sum - 0x1fe0000)), /sum mismatch/],
    [read, [0xd2, 0x2b], /unsupported/], [read, [0x52, ...word(128)], /count/],
    [read, null, /timeout/], [read, bad, /checksum/], [read, [...data, 6], /extra/],
    [read + 383, data.slice(0, -1), /truncated/], [read + 383, 'disconnect', /disconnect/],
  ]) await exercise(engine, 1024, { at, reply, reason });
  await exercise(engine, 1024, { at: read + 383, swap: true, reason: /mismatch/ });
  await exercise(engine, 1024, { late: true });
});
