// Run with Node 22.7+ (ES module syntax detection), no browser or radio.
import test from 'node:test';
import { blockMap } from './boot-fixture.mjs';
import assert from 'node:assert/strict';
import { flashDsp, flashFirmware, flashPanelChecksum, FIRMWARE_SIZE, prepareImage, validateDSP } from './web/src/flash.js';
import { decodeSFL } from './web/src/sfl.js';
import { applyPatch, applyPatches, hexToBytes, isTargetStackable, parseDSP, serializeDSP, sha256hex } from './web/src/patch.js';
import { WebSerialTransport } from './web/src/transport.js';

function packet(...body) {
  return Uint8Array.of(...body, -body.reduce((sum, b) => sum + b, 0));
}

function image(vector = 0x7c8) {
  const data = new Uint8Array(FIRMWARE_SIZE);
  new DataView(data.buffer).setUint32(0, vector);
  data[data.length - 1] = 255;
  return data;
}

// Exercise the public writer through the last block, marker and sum check.
function radio(overrides = {}) {
  const replies = {
    0: [0], 0x55: [0xe6],
    0x20: packet(0x30, 15, 1, 13, ...Buffer.from('4C03R5F61653R')),
    0x25: packet(0x35, 9, 1, 0, 0, 0, 0, 0, 5, 255, 255),
    0x26: blockMap(),
    0x27: packet(0x37, 2, 0, 128), 0x4f: packet(0x5f, 2, 0, 0),
    0x4b: null, // each successful completion case must supply its own total
    ...overrides,
  };
  return {
    open() {}, reopen() {}, clearInput() {}, assertNoInput() {}, drainTail() { return []; },
    send(bytes) { this.cmd = bytes[0] === 0x50 && bytes.length === 6 ? 'end' : bytes[0]; },
    readExactly(n, timeout) {
      const data = this.cmd in replies ? replies[this.cmd] : [6];
      if (!data) return null;
      if (this.cmd === 0x26) {
        assert.ok(timeout > 0 && timeout <= 500 && n <= 194);
        replies[0x26] = data.slice(n);
        return data.slice(0, n);
      }
      assert.equal(data.length, n);
      return Uint8Array.from(data);
    },
  };
}

test('programming requires readback, a final ACK and valid User MAT framing', async () => {
  const run = (r) => flashFirmware(radio(r), { target: 'main', firmware: image(), readback: true });
  for (const [target, vector] of [['main', 0x7c8], ['panel', 0x10f6]]) {
    await assert.rejects(flashFirmware({}, { target, firmware: image(vector) }), /requires same-session readback/);
  }
  for (const end of [null, [0x15]]) await assert.rejects(run({ end }), /end-of-transfer/);
  for (const reply of [null, packet(0x5a, 4, 0, 0, 1, 0xce),
    packet(0x5b, 3, 0, 0, 1, 0xce), [0x5b, 4, 0, 0, 1, 0xce, 0]])
    await assert.rejects(run({ 0x4b: reply }), /User MAT|timeout/);
  for (const [cmd, n] of [[0x20, 18], [0x27, 5], [0x4f, 5]])
    await assert.rejects(run({ [cmd]: new Uint8Array(n) }), /checksum/);
});

test('inquiry logs product and inclusive bounds; unknown geometry stops before selections', async () => {
  const valid = packet(0x35, 9, 1, 0, 0, 0, 0, 0, 5, 255, 255);
  const bad = valid.slice(); bad[11]++;
  for (const [overrides, error] of [
    [{}, null],
    [{ 0x20: packet(0x30, 15, 1, 13, ...Buffer.from('4C03R5F61654R')) }, /Unexpected device/],
    [{ 0x25: packet(0x35, 9, 1, 0, 0, 0, 0, 0, 7, 255, 255) }, /0x7ffff/],
    [{ 0x25: packet(0x35, 9, 1, 0, 0, 0, 1, 0, 5, 255, 255) }, /geometry/],
    [{ 0x25: packet(0x35, 9, 1, 0, 0, 0, 0, 0, 6, 0, 0) }, /geometry/],
    [{ 0x25: packet(0x35, 9, 2, 0, 0, 0, 0, 0, 5, 255, 255) }, /one User MAT/],
    [{ 0x25: packet(0x34, 9, 1, 0, 0, 0, 0, 0, 5, 255, 255) }, /header/],
    [{ 0x25: packet(0x35, 8, 1, 0, 0, 0, 0, 0, 5, 255, 255) }, /header/],
    [{ 0x25: bad }, /checksum/], [{ 0x25: null }, /timeout/],
  ]) {
    const commands = [], logs = [], t = radio(overrides);
    const send = t.send.bind(t);
    t.send = bytes => { commands.push(bytes[0]); send(bytes); };
    const run = flashFirmware(t, { target: 'main', firmware: image(), dryRun: !error, readback: Boolean(error),
      ui: { log: msg => logs.push(msg) } });
    if (error) await assert.rejects(run, error);
    else {
      await run;
      assert.match(logs.join(' '), /4C03R5F61653R.*0x0..0x5ffff inclusive/);
    }
    const expected = [0, 0x55, 0x20];
    if (!overrides[0x20]) expected.push(0x27, 0x25);
    if (!error || overrides[0x25]?.[8] === 7) expected.push(0x26);
    assert.deepEqual(commands, expected);
  }
});

test('collect bounded maps and stop on invalid framing or geometry, even on a live attempt', async () => {
  const bad = blockMap(); bad[12]++;
  const gap = blockMap(); gap[7]++; gap[gap.length - 1]--;
  const count = blockMap(); count[3]--; count[count.length - 1]++;
  for (const map of [bad, gap, count, blockMap(2, 16), blockMap().slice(0,-1), null,
    [0x80,0x26], [0x36,255], [0x36,0,0,0], [0x36,112]]) {
    const t = radio({ 0x26: map });
    let info;
    await assert.rejects(flashFirmware(t, { target: 'main', firmware: image(), readback: true,
      ui: { diagnostics: d => { info = d; } } }), /erase|geometry/i);
    assert.equal(info.phase, 'erase-map');
    assert.equal(info.outcome, 'stopped');
    assert.deepEqual(info.userMat, { first: 0, last: 0x5ffff });
    assert.equal(t.cmd, 0x26);
  }
  for (const width of [1, 2, 3]) {
    let report;
    await flashFirmware(radio({ 0x26: blockMap(width) }), { target: 'main', dryRun: true,
      ui: { diagnostics: d => { report = d; throw new Error('render failure'); } } });
    assert.equal(report.device, '4C03R5F61653R');
    assert.equal(report.unitBytes, 128);
    assert.equal(report.blockLengthBytes, width);
    assert.equal(report.eraseBlocks.length, 14);
    assert.equal(report.outcome, 'inquiries-complete');
    assert.equal(report.eraseAttempted, false);
    assert.equal(report.eraseAck, false);
  }
});

test('reject invalid device count, length, ASCII and code before any more commands', async () => {
  for (const [count, length, product] of [[2, 13, '4C03R5F61653R'], [1, 4, '4C03R5F61653R'],
    [1, 13, '4C03R5F61653\0'], [1, 13, '4C04R5F61653R']]) {
    const t = radio({ 0x20: packet(0x30, 15, count, length, ...Buffer.from(product)) });
    await assert.rejects(flashFirmware(t, { target: 'main', firmware: image(), readback: true }), /device/);
    assert.equal(t.cmd, 0x20);
  }
});

test('no completion or readback after interrupted programming', async () => {
  for (const cmd of [0x50, 'end']) {
    for (const reply of [null, [0x15]]) {
      const t = radio({ [cmd]: reply });
      await assert.rejects(flashFirmware(t, { target: 'main', firmware: image(), readback: true }), /ACK|end-of-transfer/);
      assert.equal(t.cmd, cmd);
    }
  }
});

test('dry run validates the selected board before opening serial', async () => {
  for (const [target, vector, other] of [['main', 0x7c8, 0x10f6], ['panel', 0x10f6, 0x7c8]]) {
    await flashFirmware(radio(), { target, firmware: image(vector), dryRun: true });
    for (const bad of [other, 0, 0xffffffff, 0x1234])
      await assert.rejects(flashFirmware({}, { target, firmware: image(bad), dryRun: true }), /reset vector/);
    await assert.rejects(flashFirmware({}, { target, firmware: new Uint8Array(1) }), /size/);
  }
});

test('preflight binds the final bytes to a board and takes a private copy', async () => {
  const firmware = image();
  const digest = await sha256hex(firmware);
  const expected = 'main:' + digest;
  const opts = { target: 'main', firmware, expected };
  await assert.rejects(prepareImage('main', { ...opts, firmware: firmware.buffer }), /Uint8Array/);
  const prepared = prepareImage('main', opts);
  firmware[100]++;
  assert.deepEqual(await prepared, image());
  for (const dryRun of [true, false]) {
    // No port functions: these must fail before an open or erase attempt.
    await assert.rejects(flashFirmware({}, { ...opts, dryRun }), /SHA-256 mismatch/);
    for (const pin of ['panel:' + digest, digest, 'main:abc', expected + '0'])
      await assert.rejects(flashFirmware({}, { ...opts, firmware: image(), expected: pin, dryRun }), /SHA-256 mismatch/);
  }
  await assert.rejects(flashFirmware({}, { target: 'main', dryRun: true, expected }), /Firmware required/);
  await assert.rejects(flashFirmware({}, { ...opts, dryRun: true, readback: true }), /real MAIN/);
  await assert.rejects(flashDsp({}, { ...opts, readback: true }), /real MAIN/);
  const logs = [];
  await flashFirmware(radio(), { target: 'main', dryRun: true, ui: { log: msg => logs.push(msg) } });
  assert.match(logs.join(' '), /Handshake only: no image/);
});

test('ordinary PANEL callers cannot start a write, even with readback', async () => {
  const firmware = image(0x10f6);
  for (let i = 4, left = 0x056805cc - 0x10 - 0xf6 - 255; left > 0; i++) {
    firmware[i] = Math.min(255, left);
    left -= firmware[i];
  }
  let report;
  const opts = { target: 'panel', firmware, expected: 'panel:' + await sha256hex(firmware),
    ui: { diagnostics: d => { report = d; } } };
  await assert.rejects(flashFirmware({}, { ...opts, readback: true }), /PANEL writes blocked/);
  assert.equal(report.phase, 'preflight');
  assert.equal(report.outcome, 'stopped');
  assert.equal(report.eraseAttempted, false);
  await flashFirmware(radio(), { ...opts, dryRun: true });
  assert.equal(report.expectedSum, 0x076605cc); // PC prediction only
  assert.equal(report.outcome, 'inquiries-complete');
  assert.equal(report.matchedBytes, 0);
});

test('PANEL dry run reports incomplete and delayed map frames without sending another command', async () => {
  for (const length of [0, 1, 2, 32, 116, 117]) {
    const t = radio({ 0x26: blockMap().slice(0, length) });
    const commands = [], send = t.send.bind(t), read = t.readExactly.bind(t);
    t.send = b => { commands.push(b[0]); send(b); };
    let report, offset = 0, budget = 500;
    t.readExactly = async (n, timeout) => {
      if (t.cmd === 0x26) {
        assert.ok(timeout <= budget);
        budget = timeout;
        if (offset === 32 && length > offset) await new Promise(resolve => setTimeout(resolve, 15));
        if (offset === length) return null;
        offset += n;
      }
      return read(n, timeout);
    };
    const run = flashFirmware(t, { target: 'panel', dryRun: true,
      ui: { diagnostics: d => { report = d; } } });
    if (length < 117) await assert.rejects(run, /timeout or truncated/);
    else await run;
    assert.deepEqual(commands, [0, 0x55, 0x20, 0x27, 0x25, 0x26]);
    assert.equal(report.phase, 'erase-map');
    assert.equal(report.outcome, length === 117 ? 'inquiries-complete' : 'stopped');
    assert.equal(report.eraseAttempted, false);
    assert.equal(report.mapReply.receivedBytes, length);
    assert.equal(report.mapReply.expectedBytes, length < 3 ? undefined : 117);
    if (length > 32) assert.ok(report.mapReply.lastMs - report.mapReply.firstMs >= 10);
    assert.ok(report.mapReply.elapsedMs >= report.mapReply.lastMs);
    if (length < 117) assert.equal(report.eraseBlocks, undefined);
  }
});

function panelOptions(firmware = image(0x10f6)) {
  return sha256hex(firmware).then(digest => ({ target: 'panel', firmware,
    expected: 'panel:' + digest, dryRun: false, readback: false }));
}

test('only the dedicated PANEL entry accepts a pinned, explicit checksum request', async () => {
  const opts = await panelOptions();
  await assert.rejects(flashFirmware({}, opts), /requires same-session readback/);
  for (const override of [{ target: 'main' }, { target: 'dsp' }, { readback: true },
    { dryRun: undefined }, { readback: undefined }, { dryRun: 0 }, { expected: '' },
    { expected: opts.expected.replace('panel', 'main') }, { expected: 'panel:' + '0'.repeat(64) },
    { firmware: image() }, { firmware: new Uint8Array(12) }, { firmware: undefined }]) {
    await assert.rejects(flashPanelChecksum({}, { ...opts, ...override }), /options|SHA-256|vector|size|Firmware/);
  }
  const stale = radio();
  delete stale.assertNoInput;
  await assert.rejects(flashPanelChecksum(stale, opts), /assertNoInput/);
  assert.equal(stale.cmd, undefined);
});

const shortInquiries = [0, 0x55, 0x20, 0x27, 0x25];
const panelCommands = [...shortInquiries, 0x10, 0x11, 0x3f, 6, 0x40, 0x4f, 0x4f,
  0x4c, 0x4d, 0x4f, 0x43, ...Array(3072).fill(0x50), 'end', 0x4b];

test('PANEL dry run and checksum transfer share only short inquiries and send the pinned snapshot', async () => {
  // Synthetic bytes with the predicted #215 totals, not a captured reply.
  const firmware = image(0x10f6);
  for (let i = 4, left = 0x0566ca93 - 0x10 - 0xf6 - 255; left > 0; i++) {
    firmware[i] = Math.min(255, left);
    left -= firmware[i];
  }
  for (const dryRun of [true, false]) {
    const opts = await panelOptions(firmware.slice());
    const t = radio({ 0x4b: packet(0x5b, 4, 7, 0x64, 0xca, 0x93) });
    const commands = [], rates = [], logs = [], send = t.send.bind(t);
    let report, offset = 0;
    t.open = t.reopen = baud => rates.push(baud);
    t.send = bytes => {
      send(bytes);
      commands.push(t.cmd);
      if (t.cmd === 0x3f) assert.deepEqual(bytes, [0x3f, 7, 0, 0xc0, 4, 0x56, 2, 4, 2, 0x98]);
      if (t.cmd === 'end') assert.deepEqual(bytes, [0x50, 255, 255, 255, 255, 0xb4]);
      if (t.cmd === 0x50) {
        assert.equal(bytes.length, 134);
        assert.equal(new DataView(bytes.buffer).getUint32(1), offset);
        assert.deepEqual(bytes.subarray(5, 133), firmware.subarray(offset, offset + 128));
        assert.equal(bytes.reduce((a, b) => a + b, 0) & 255, 0);
        offset += 128;
      }
    };
    const run = flashPanelChecksum(t, { ...opts, dryRun,
      ui: { log: msg => logs.push(msg), diagnostics: d => { report = d; } } });
    opts.firmware.fill(0);
    await run;
    assert.deepEqual(commands, dryRun ? shortInquiries : panelCommands);
    assert.deepEqual(rates, dryRun ? [19200] : [19200, 19200]);
    assert.equal(report.verification, dryRun ? 'inquiries-only' : 'checksum');
    assert.equal(report.outcome, dryRun ? 'inquiries-complete' : 'complete');
    assert.equal(report.eraseAttempted, !dryRun);
    assert.equal(report.endAck, !dryRun);
    assert.equal(report.blockAcks, dryRun ? 0 : 3072);
    assert.equal(report.status.length, dryRun ? 0 : 3);
    assert.equal(report.rawSum, 0x0566ca93);
    assert.equal(report.expectedSum, 0x0764ca93);
    assert.equal(report.reportedSum, dryRun ? undefined : report.expectedSum);
    assert.equal('panel:' + report.imageSha256, opts.expected);
    assert.equal(report.eraseMapRequested, false);
    assert.equal(report.readback, false);
    assert.equal(report.matchedBytes, 0);
    for (const key of ['eraseBlocks', 'mapReply', 'readbackMs']) assert.ok(!(key in report));
    assert.doesNotMatch(logs.join(' '), /readback matched/i);
    if (!dryRun) assert.match(logs.join(' '), /PANEL programmed · checksum matched/);
  }
});

test('PANEL stops on the failing command, without retries, a map or byte readback', async () => {
  const opts = await panelOptions(); // raw 0x205, expected 0x01fe0205
  const adjusted = packet(0x5b, 4, 1, 0xfe, 2, 5);
  const bad = adjusted.slice(); bad[6]++;
  for (const [cmd, reply, pattern] of [
    [0x20, packet(0x30, 15, 1, 13, ...Buffer.from('4C03R5F61654R')), /Unexpected device/],
    [0x27, packet(0x37, 2, 0, 64), /unit/], [0x25, null, /timeout/],
    [0x25, packet(0x35, 9, 2, 0, 0, 0, 0, 0, 5, 255, 255), /one User MAT/],
    [0x25, packet(0x35, 9, 1, 0, 0, 0, 1, 0, 5, 255, 255), /geometry/],
    [0x25, packet(0x35, 9, 1, 0, 0, 0, 0, 0, 7, 255, 255), /geometry/],
    [0x25, new Uint8Array(12), /checksum/], [0x10, null, /ACK/], [0x3f, [0x15], /config: expected 0x06/],
    [6, null, /echo/], [0x40, null, /unknown.*Keep power on/],
    [0x4f, packet(0x5f, 2, 0, 1), /error code/], [0x4d, [0x15], /unexpected/],
    [0x43, null, /ACK/], [0x50, [0x15], /ACK/], ['end', null, /end-of-transfer/],
    [0x4b, null, /timeout/], [0x4b, packet(0x5a, 4, 1, 0xfe, 2, 5), /header/],
    [0x4b, packet(0x5b, 3, 1, 0xfe, 2, 5), /header/], [0x4b, bad, /checksum/],
    [0x4b, packet(0x5b, 4, 0, 0, 2, 5), /sum mismatch/],
    [0x4b, packet(0x5b, 4, 1, 0xfe, 2, 6), /sum mismatch/], [0x4b, adjusted, /Unexpected data/],
  ]) {
    const t = radio({ [cmd]: reply }), commands = [], send = t.send.bind(t);
    t.send = bytes => { send(bytes); commands.push(t.cmd); };
    if (reply === adjusted) t.drainTail = () => t.cmd === 0x4b ? [6] : [];
    let report;
    await assert.rejects(flashPanelChecksum(t, { ...opts, ui: { diagnostics: d => { report = d; } } }), pattern);
    assert.deepEqual(commands, panelCommands.slice(0, panelCommands.indexOf(cmd) + 1));
    assert.equal(report.outcome, 'stopped');
    assert.equal(report.eraseAttempted, commands.includes(0x40));
  }
});

test('PANEL refuses surplus buffered input instead of using it as the next ACK', async () => {
  const t = radio(), tr = new WebSerialTransport({});
  t.assertNoInput = () => tr.assertNoInput();
  const read = t.readExactly.bind(t);
  t.readExactly = (...args) => {
    if (t.cmd === 6) tr.buf = Uint8Array.of(6);
    return read(...args);
  };
  await assert.rejects(flashPanelChecksum(t, await panelOptions()), /extra serial input/);
  assert.equal(t.cmd, 6);
});

// Synthetic totals: original and subsequent #190 MAIN builds. Use
// compensating corruption in the final block.
for (const [target, vector, rawTotal, pcTotal] of [
  ['main', 0x7c8, 0x03f60950, 0x05f40950],
  ['main', 0x7c8, 0x03f60fde, 0x05f40fde],
]) test(target + ' ' + rawTotal.toString(16) + ': require the updater total and every readback byte', async () => {
  const firmware = image(vector);
  for (let i = 4, left = rawTotal - (vector >> 8) - (vector & 255) - 255; left > 0; i++) {
    firmware[i] = Math.min(255, left);
    left -= firmware[i];
  }
  const expected = target + ':' + await sha256hex(firmware);
  const sumReply = n => packet(0x5b, 4, n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255);
  const raw = sumReply(rawTotal);
  const reported = sumReply(pcTotal);
  const bad = reported.slice(); bad[6]++;
  for (const [fault, failure, requested, sum = raw] of [
    ['valid', null, FIRMWARE_SIZE, reported],
    ['raw', /Readback matched all 384 KiB.*sum mismatch/, FIRMWARE_SIZE, raw],
    ['off by one', /sum mismatch/, FIRMWARE_SIZE, sumReply(pcTotal + 1)],
    ['sum', /sum mismatch/, FIRMWARE_SIZE, packet(0x5b, 4, 0, 0, 0, 0)],
    ['malformed', /checksum/, 0, bad], ['missing', /timeout/, 0, null],
    ['wrong byte', /User MAT .*raw image .*flash data mismatch/, 1024, reported],
    ['corruption', /flash data mismatch/, FIRMWARE_SIZE, reported],
    ['unsupported', /unsupported/, 1024, reported], ['short data', /truncated/, 1024, reported],
    ['unsupported', /unsupported/, 1024], ['timeout', /timeout/, 1024],
    ['count', /invalid read count/, 1024], ['short header', /truncated/, 1024],
    ['short data', /truncated/, 1024], ['checksum', /bad read reply checksum/, 1024],
    ['corruption', /flash data mismatch/, FIRMWARE_SIZE],
  ]) {
    const base = radio({ 0x4b: sum });
    let next = 0, reply, finished = false, sumChecked = false;
    const fake = {
      ...base,
      send(bytes) {
        base.send(bytes);
        if (base.cmd !== 0x52) return;
        assert.ok(finished && sumChecked);
        assert.equal(bytes.length, 12);
        assert.deepEqual([...bytes.slice(0, 3)], [0x52, 9, 1]);
        assert.equal(bytes.reduce((a, b) => a + b, 0) & 255, 0);
        const fields = new DataView(bytes.buffer, bytes.byteOffset);
        assert.equal(fields.getUint32(3), next);
        assert.equal(fields.getUint32(7), 1024);
        reply = packet(0x52, 0, 0, 4, 0, ...firmware.subarray(next, next + 1024));
        next += 1024;
        if (fault === 'unsupported') reply = Uint8Array.of(0xd2, 0x2b);
        if (fault === 'count') reply[1] = 255;
        if (fault === 'short header') reply = reply.slice(0, 3);
        if (fault === 'short data') reply = reply.slice(0, -2);
        if (fault === 'checksum') reply[reply.length - 1]++;
        if (fault === 'wrong byte') { reply[5]--; reply[reply.length - 1]++; }
        if (fault === 'corruption' && next === firmware.length) {
          reply[1027]++; reply[1028]--; // preserves both sums
        }
      },
      readExactly(n, timeout) {
        if (base.cmd === 'end') finished = true;
        if (base.cmd === 0x4b) sumChecked = true;
        if (base.cmd !== 0x52) return base.readExactly(n, timeout);
        assert.ok(timeout > 0 && timeout <= 3000 && n <= 1025);
        if (fault === 'timeout') return null;
        const chunk = reply.subarray(0, n);
        reply = reply.subarray(n);
        return chunk;
      },
    };
    const logs = [];
    let report;
    const run = flashFirmware(fake, { target, firmware, expected, readback: true,
      ui: { log: msg => logs.push(msg), diagnostics: d => { report = d; } } });
    if (failure) {
      await assert.rejects(run, failure);
      assert.doesNotMatch(logs.join(' '), /successfully|readback matched|Power OFF/i);
    } else {
      await run;
      assert.match(logs.join(' '), /Readback matched all 384 KiB/);
      assert.equal(report.expectedSum, pcTotal);
      assert.equal(report.baud, 57600);
      assert.equal(report.sumDelta, 0x01fe0000);
      assert.equal(target + ':' + report.imageSha256, expected);
      assert.equal(report.vector, vector);
      assert.equal(report.rawSum, rawTotal);
      assert.equal(report.reportedSum, report.expectedSum);
      assert.equal(report.matchedBytes, FIRMWARE_SIZE);
    }
    assert.equal(report.outcome, failure ? 'stopped' : 'complete');
    assert.equal(report.blockAcks, 3072);
    assert.ok(report.eraseAttempted && report.endAck && report.eraseAck);
    assert.equal(report.status.length, 3);
    assert.ok(!('firmware' in report) && !('port' in report));
    assert.equal(next, requested, fault);
  }
});

test('DSP checks length, checksum, sections, entry and terminator before sync', async () => {
  const table = (fields = {}) => {
    const data = new Uint8Array(28);
    const put = (off, n) => new DataView(data.buffer).setUint32(off, n, true);
    put(0, 28); put(8, 0x11802000); put(12, 4); put(16, 0x11802000); put(20, 1);
    for (const [off, n] of Object.entries(fields)) put(off, n);
    put(4, data.subarray(8).reduce((sum, b) => sum + b, 0));
    return data;
  };
  await flashDsp(radio(), { firmware: table(), dryRun: true });
  const corrupt = table(); corrupt[20]++;
  for (const firmware of [new Uint8Array(), corrupt, table({ 0: 27 }), table({ 8: 0x11802004 }),
    table({ 12: 0 }), table({ 12: 0xffffffff }), table({ 24: 4 })])
    await assert.rejects(flashDsp({}, { firmware }), /DSP/);
});

test('validateDSP enforces stock/scope/eq pass, L2 bounds, l2_unloaded_low exclusion, and 192 KiB NOR ceiling', async () => {
  const mk = (entry, specs) => serializeDSP(entry, specs.map(([addr, size]) => ({ addr, data: new Uint8Array(size) })));

  // Exact section layout of stock AH065_V0205.dat (124,260 B) and ft891_scope (127,988 B).
  const stockSpecs = [
    [0x11802000, 512],
    [0x11802200, 86528],
    [0x1181d090, 6856],
    [0x1181eb60, 132],
    [0x1181ebe4, 96],
    [0x11817400, 13836],
    [0x1181aa10, 9856],
    [0x11833448, 6364],
  ];
  const stock = mk(0x11816f00, stockSpecs);
  assert.equal(stock.length, 124260);
  validateDSP(stock);
  await prepareImage('dsp', { firmware: stock });
  await flashDsp(radio(), { firmware: stock, dryRun: true });

  const scope = mk(0x11816f00, [...stockSpecs, [0x1183f000, 0x0e88]]);
  assert.equal(scope.length, 127988);
  validateDSP(scope);
  await prepareImage('dsp', { firmware: scope });
  await flashDsp(radio(), { firmware: scope, dryRun: true });

  // Sections targeting reserved l2_unloaded_low [0x11800000, 0x11802000) must fail loudly.
  for (const specs of [
    [[0x11800000, 4], [0x11802000, 4]],
    [[0x11800020, 16], [0x11802000, 4]],
    [[0x11801ffc, 4], [0x11802000, 4]],
    [[0x11801ff8, 16]],
  ]) {
    const bad = mk(0x11802000, specs);
    assert.throws(() => validateDSP(bad), /l2_unloaded_low/);
    await assert.rejects(flashDsp({}, { firmware: bad }), /l2_unloaded_low/);
  }

  // Sections targeting outside C6746 L2 SRAM [0x11800000, 0x11840000) must fail loudly.
  for (const specs of [
    [[0x11802000, 4], [0x60000000, 4]],
    [[0x11802000, 4], [0x11840000, 4]],
    [[0x11802000, 4], [0x1183fffc, 8]],
    [[0x117ffffc, 8], [0x11802000, 4]],
  ]) {
    const bad = mk(0x11802000, specs);
    assert.throws(() => validateDSP(bad), /outside C6746 L2 SRAM/);
    await assert.rejects(flashDsp({}, { firmware: bad }), /outside C6746 L2 SRAM/);
  }

  // Unaligned or overlapping sections fail loudly.
  assert.throws(() => validateDSP(mk(0x11802002, [[0x11802002, 4]])), /unaligned/);
  assert.throws(() => validateDSP(mk(0x11802000, [[0x11802000, 6]])), /unaligned/);
  assert.throws(() => validateDSP(mk(0x11802000, [[0x11802000, 16], [0x11802008, 16]])), /overlapping/);

  // 3-sector NOR ceiling: 144,628 B (ft891_eq size) and exact 196,608 B pass; 196,612 B fails by default, passes with allowOversizeDsp.
  const eqSized = mk(0x11802000, [[0x11802000, 144628 - 24]]);
  assert.equal(eqSized.length, 144628);
  validateDSP(eqSized);
  const exactCeiling = mk(0x11802000, [[0x11802000, 0x30000 - 24]]);
  assert.equal(exactCeiling.length, 196608);
  validateDSP(exactCeiling);

  const oversize = mk(0x11802000, [[0x11802000, 0x30000 - 20]]);
  assert.equal(oversize.length, 196612);
  assert.throws(() => validateDSP(oversize), /192 KiB/);
  await assert.rejects(flashDsp({}, { firmware: oversize }), /192 KiB/);
  validateDSP(oversize, { allowOversizeDsp: true });
  await prepareImage('dsp', { firmware: oversize, allowOversizeDsp: true });
});

test('SFL checks framing, line checksums, bounds and the complete image sum', () => {
  // Synthetic S0, one S1 byte at address zero, S9. Cipher continues across lines.
  const header = '; [CHECK SUM] 05F9FF02(00000-5FFFF)';
  const vs = 'VS' + String.fromCharCode(78, 90, 75, 66, 65, 70, 95, 90);
  const data = String.fromCharCode(119, 86, 89, 80, 61, 59, 54, 52, 51, 50, 72, 70);
  const end = String.fromCharCode(90, 69, 62, 66, 72, 77, 80, 82, 112, 110);
  const decode = (lines, sep = '\n') => decodeSFL(Buffer.from(lines.join(sep), 'latin1'));
  for (const sep of ['\n', '\r\n']) {
    const got = decode([header, vs, data, end], sep);
    assert.equal(got.records, 1);
    assert.equal(got.image[0], 1);
    assert.equal(got.checksum, got.expected);
  }
  for (const lines of [[], [header, data, end], [header, vs], [header, vs, data], [vs, data, end],
    [header.replace('02(', '03('), vs, data, end], [header, vs, data + 'x', end]])
    assert.throws(() => decode(lines));
  assert.throws(() => decode([header, vs, data.slice(0, -1) + 'G', end]), /checksum/);
  // S2 byte at 0x60000.
  assert.throws(() => decode([header, vs, String.fromCharCode(119, 87, 89, 81, 61, 65, 54, 52, 51, 49, 50, 54, 77, 63)]), /outside/);
});

test('patch bytes, original size and SHA are mandatory even with an explicit target', async () => {
  for (const bad of ['', '0', '0z', 'zz', 'ff 00']) assert.throws(() => hexToBytes(bad));
  const base = Uint8Array.of(1, 2);
  const hash = await sha256hex(base);
  const entry = (offset, fields = {}) => ({ target: 'main', patch: { targets: { main: {
    base_size: 2, base_sha256: hash, regions: [{ offset, hex: '03', expect: '02' }], ...fields,
  } } } });
  const first = entry('0x0', { regions: [{ offset: '0x0', hex: '03', expect: '01' }] });
  assert.deepEqual((await applyPatches(base, [first, entry('0x1')])).image, Uint8Array.of(3, 3));
  for (const item of [entry('1'), entry('0x1z'), entry('0x1', { base_size: 3 }), entry('0x1', { base_sha256: '' }), entry('0x1', { base_sha256: 'bad' })]) {
    await assert.rejects(applyPatch(base, item.patch, { target: 'main' }));
    await assert.rejects(applyPatches(base, [first, item]));
  }
  await assert.rejects(applyPatches(base, [first, first]));
  assert.deepEqual(base, Uint8Array.of(1, 2));
  await assert.rejects(applyPatches(base.buffer, [first]), /Uint8Array/);
  const pending = applyPatches(base, [first]);
  base[1] = 9;
  assert.deepEqual((await pending).image, Uint8Array.of(3, 2));
});

test('a successful read cancels its pending timer', async (t) => {
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const tr = new WebSerialTransport({});
  const result = tr.readExactly(1, 1000);
  tr.buf = Uint8Array.of(6);
  tr._waiter();
  assert.deepEqual(await result, Uint8Array.of(6));
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(tr._waiter, null);
});

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeLegacyDatPatch(base, mod) {
  const regions = [];
  const n = Math.min(base.length, mod.length);
  let i = 0;
  while (i < n) {
    if (base[i] !== mod[i]) {
      let j = i + 1;
      while (j < n && base[j] !== mod[j]) j++;
      regions.push({
        offset: '0x' + i.toString(16),
        expect: toHex(base.subarray(i, j)),
        hex: toHex(mod.subarray(i, j)),
      });
      i = j;
    } else {
      i++;
    }
  }
  if (mod.length > base.length) {
    regions.push({
      offset: '0x' + base.length.toString(16),
      hex: toHex(mod.subarray(base.length)),
    });
  }
  return regions;
}

test('parseDSP rejects malformed, unaligned, out-of-L2, and overlapping .dat images', () => {
  const good = serializeDSP(0x11802000, [{ addr: 0x11802000, data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) }]);
  const parsed = parseDSP(good);
  assert.equal(parsed.entry, 0x11802000);
  assert.equal(parsed.sections.length, 1);

  const rehash = (b) => {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    v.setUint32(0, b.length, true);
    v.setUint32(4, b.subarray(8).reduce((s, x) => (s + x) >>> 0, 0), true);
    return b;
  };
  const mutate = (fn) => { const b = new Uint8Array(good); fn(b, new DataView(b.buffer)); return b; };

  const badCases = [
    new Uint8Array(8),
    mutate((b, v) => v.setUint32(0, b.length - 1, true)),
    mutate((b) => { b[4] ^= 0xff; }),
    mutate((b, v) => { v.setUint32(8, 0, true); rehash(b); }),
    mutate((b, v) => { v.setUint32(8, 0x11803000, true); rehash(b); }),
    rehash(new Uint8Array([...good, 0, 0, 0, 0])),
    rehash(good.slice(0, -4)),
    mutate((b, v) => { v.setUint32(8, 0x11802002, true); v.setUint32(16, 0x11802002, true); rehash(b); }),
    mutate((b, v) => { v.setUint32(8, 0x117ffffc, true); v.setUint32(16, 0x117ffffc, true); rehash(b); }),
    mutate((b, v) => { v.setUint32(8, 0x1183fffc, true); v.setUint32(16, 0x1183fffc, true); rehash(b); }),
    serializeDSP(0x11802000, [
      { addr: 0x11800000, data: new Uint8Array(4) },
      { addr: 0x11802000, data: new Uint8Array(8) },
    ]),
    serializeDSP(0x11802000, [
      { addr: 0x11801ffc, data: new Uint8Array(4) },
      { addr: 0x11802000, data: new Uint8Array(8) },
    ]),
    serializeDSP(0x11802000, [
      { addr: 0x11802000, data: new Uint8Array(16) },
      { addr: 0x11802008, data: new Uint8Array(16) },
    ]),
  ];
  for (const bad of badCases) {
    assert.throws(() => parseDSP(bad));
  }
});

test('DSP dat-l2 solo, dat-l2 stacking, legacy dat lift, overlap errors and 192 KiB ceiling', async () => {
  const sec0 = new Uint8Array(64).fill(0x11);
  const sec1 = new Uint8Array(32).fill(0x22);
  const stock = serializeDSP(0x11802000, [
    { addr: 0x11802000, data: sec0 },
    { addr: 0x11810000, data: sec1 },
  ]);
  const stockHash = await sha256hex(stock);

  const caveA = new Uint8Array(16).fill(0xa1);
  const sec0A = new Uint8Array(sec0);
  sec0A.set([0xaa, 0xbb, 0xcc], 0x10);
  const wantSoloA = serializeDSP(0x11802000, [
    { addr: 0x11802000, data: sec0A },
    { addr: 0x11810000, data: sec1 },
    { addr: 0x1183e000, data: caveA },
  ]);
  const soloAHash = await sha256hex(wantSoloA);

  const patchA = {
    id: 'mod-a', name: 'Mod A', dsp_release: '02-05', hardware_guard: { min_dsp: '02-05' },
    targets: {
      dsp: {
        format: 'dat-l2', base_name: 'stock.dat', base_size: stock.length,
        base_sha256: stockHash, result_sha256: soloAHash,
        sections: [{ address: '0x1183e000', hex: toHex(caveA) }],
        regions: [{ offset: '0x11802010', expect: '111111', hex: 'aabbcc' }],
      },
    },
  };
  assert.equal(isTargetStackable(patchA.targets.dsp), true);

  // Solo dat-l2 via applyPatch and applyPatches.
  const soloRes = await applyPatch(stock, patchA, { target: 'dsp' });
  assert.deepEqual(soloRes.image, wantSoloA);
  assert.equal(soloRes.resultHash, soloAHash);

  const caveB = new Uint8Array(12).fill(0xb2);
  const patchB = {
    id: 'mod-b', name: 'Mod B',
    targets: {
      dsp: {
        format: 'dat-l2', base_name: 'stock.dat', base_size: stock.length, base_sha256: stockHash,
        sections: [{ address: '0x1183d000', hex: toHex(caveB) }],
        regions: [{ offset: '0x11810004', expect: '2222', hex: 'ddee' }],
      },
    },
  };

  // Stack dat-l2 + dat-l2 in BOTH orders.
  const eA = { patch: patchA, target: 'dsp', name: 'Mod A' };
  const eB = { patch: patchB, target: 'dsp', name: 'Mod B' };
  for (const order of [[eA, eB], [eB, eA]]) {
    const { image: stacked, applied } = await applyPatches(stock, order);
    assert.equal(applied.length, 2);
    const p = parseDSP(stacked);
    assert.equal(p.sections.length, 4);
    assert.deepEqual([...p.sections[0].data.subarray(0x10, 0x13)], [0xaa, 0xbb, 0xcc]);
    assert.deepEqual([...p.sections[1].data.subarray(0x04, 0x06)], [0xdd, 0xee]);
    const byAddr = new Map(p.sections.slice(2).map((s) => [s.addr, s.data]));
    assert.deepEqual(byAddr.get(0x1183e000), caveA);
    assert.deepEqual(byAddr.get(0x1183d000), caveB);
  }

  // Legacy "dat" patch + "dat-l2" patch in BOTH orders.
  const legacySec0 = new Uint8Array(sec0);
  legacySec0.set([0x13, 0x9c, 0x60], 0x20);
  const legacyCave = new Uint8Array(24).fill(0x5a);
  const legacyMod = serializeDSP(0x11802000, [
    { addr: 0x11802000, data: legacySec0 },
    { addr: 0x11810000, data: sec1 },
    { addr: 0x1183f000, data: legacyCave },
  ]);
  const legacyPatch = {
    id: 'legacy-scope', name: 'Legacy Scope',
    targets: {
      dsp: {
        format: 'dat', base_name: 'stock.dat', base_size: stock.length,
        result_size: legacyMod.length, base_sha256: stockHash,
        result_sha256: await sha256hex(legacyMod),
        regions: makeLegacyDatPatch(stock, legacyMod),
      },
    },
  };
  assert.equal(isTargetStackable(legacyPatch.targets.dsp), true);
  const eLegacy = { patch: legacyPatch, target: 'dsp', name: 'Legacy Scope' };
  for (const order of [[eLegacy, eA], [eA, eLegacy]]) {
    const { image: stacked } = await applyPatches(stock, order);
    const p = parseDSP(stacked);
    assert.equal(p.sections.length, 4);
    assert.deepEqual([...p.sections[0].data.subarray(0x10, 0x13)], [0xaa, 0xbb, 0xcc]);
    assert.deepEqual([...p.sections[0].data.subarray(0x20, 0x23)], [0x13, 0x9c, 0x60]);
    const byAddr = new Map(p.sections.slice(2).map((s) => [s.addr, s.data]));
    assert.deepEqual(byAddr.get(0x1183f000), legacyCave);
    assert.deepEqual(byAddr.get(0x1183e000), caveA);
  }

  // Legacy "dat" missing expect on in-base region is not stackable second.
  const legacyNoExp = structuredClone(legacyPatch);
  legacyNoExp.id = 'legacy-noexp';
  for (const r of legacyNoExp.targets.dsp.regions) delete r.expect;
  assert.equal(isTargetStackable(legacyNoExp.targets.dsp), false);
  await assert.rejects(
    applyPatches(stock, [eA, { patch: legacyNoExp, target: 'dsp', name: 'NoExp' }]),
    /no "expect" bytes/,
  );

  // Hook overlap and cave overlap errors.
  const hookOverlap = {
    id: 'hook-ov', name: 'Hook Overlap',
    targets: {
      dsp: {
        format: 'dat-l2', base_name: 'stock.dat', base_size: stock.length, base_sha256: stockHash,
        regions: [{ offset: '0x11802011', expect: '11', hex: '99' }],
      },
    },
  };
  await assert.rejects(
    applyPatches(stock, [eA, { patch: hookOverlap, target: 'dsp', name: 'Hook Overlap' }]),
    /expected|overlaps/,
  );

  const caveOverlap = {
    id: 'cave-ov', name: 'Cave Overlap',
    targets: {
      dsp: {
        format: 'dat-l2', base_name: 'stock.dat', base_size: stock.length, base_sha256: stockHash,
        sections: [{ address: '0x1183e008', hex: toHex(new Uint8Array(16)) }],
      },
    },
  };
  await assert.rejects(
    applyPatches(stock, [eA, { patch: caveOverlap, target: 'dsp', name: 'Cave Overlap' }]),
    /overlaps/,
  );

  // 192 KiB (0x30000) ceiling rejected by default, allowed with allowOversizeDsp.
  const bigStock = serializeDSP(0x11802000, [{ addr: 0x11802000, data: new Uint8Array(0x2f000) }]);
  const bigPatch = {
    id: 'big', name: 'Big',
    targets: {
      dsp: {
        format: 'dat-l2', base_name: 'big.dat', base_size: bigStock.length,
        base_sha256: await sha256hex(bigStock),
        sections: [{ address: '0x11834000', hex: toHex(new Uint8Array(0x2000)) }],
      },
    },
  };
  await assert.rejects(applyPatch(bigStock, bigPatch, { target: 'dsp' }), /192 KiB/);
  const okBig = await applyPatch(bigStock, bigPatch, { target: 'dsp', allowOversizeDsp: true });
  assert.ok(okBig.image.length > 0x30000);
});
