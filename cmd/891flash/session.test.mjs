// Stateful Renesas H8SX/1653 MAIN bootloader tests for held dry-run sessions.
// Run with Node 22.7+, no browser or radio.
import test from 'node:test';
import assert from 'node:assert/strict';
import { blockMap } from './boot-fixture.mjs';
import { flashFirmware, FIRMWARE_SIZE, openMainSession } from './web/src/flash.js';
import { sha256hex } from './web/src/patch.js';
import { WebSerialTransport } from './web/src/transport.js';

function packet(...body) {
  return Uint8Array.of(...body, (-body.reduce((sum, b) => sum + b, 0)) & 0xff);
}

function mainImage(seed = 0x5a) {
  const data = new Uint8Array(FIRMWARE_SIZE);
  new DataView(data.buffer).setUint32(0, 0x7c8);
  for (let i = 4; i < data.length; i += 257) data[i] = (seed + i) & 0xff;
  data[data.length - 1] = seed & 0xff;
  return data;
}

/**
 * Stateful fake Renesas H8SX/1653R boot ROM behind a Web Serial SerialPort.
 * Models State 1 (bit-rate adjustment), State 2 (repeatable inquiry/selection;
 * returns 0x80 <cmd> command error on stray 0x00), and State 3 (erase/write/readback).
 * Closing/reopening the serial port does NOT reset the MCU (CP2105 is USB-bus powered);
 * only powerCycle() returns the MCU to State 1.
 */
function createStatefulMainBootloader() {
  let state = 'bitrate'; // 'bitrate' | 'confirm' | 'inquiry' | 'baud-ack' | 'program'
  let baud = 19200;
  let open = false;
  let disconnected = false;
  let readController = null;
  let rxQueue = [];
  const listeners = new Map();
  const flash = new Uint8Array(FIRMWARE_SIZE).fill(0xff);
  const log = [];

  function emit(bytes) {
    const chunk = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    if (readController) {
      readController.enqueue(chunk);
    } else {
      rxQueue.push(chunk);
    }
  }

  function handleBytes(bytes) {
    const cmd = bytes[0];
    log.push({ state, baud, cmd, len: bytes.length });

    if (state === 'bitrate') {
      if (baud === 19200 && bytes.length === 1 && cmd === 0x00) {
        state = 'confirm';
        emit([0x00]);
      }
      // Non-0x00 bytes during bit-rate adjustment fail auto-baud (no reply).
      return;
    }

    if (state === 'confirm') {
      if (baud === 19200 && bytes.length === 1 && cmd === 0x55) {
        state = 'inquiry';
        emit([0xe6]);
      } else {
        emit([0xff]);
      }
      return;
    }

    if (state === 'baud-ack') {
      if (baud === 57600 && bytes.length === 1 && cmd === 0x06) {
        state = 'inquiry';
        emit([0x06]);
      }
      return;
    }

    if (state === 'inquiry') {
      if (cmd === 0x20 && bytes.length === 1) {
        emit(packet(0x30, 15, 1, 13, ...Buffer.from('4C03R5F61653R')));
      } else if (cmd === 0x27 && bytes.length === 1) {
        emit(packet(0x37, 2, 0, 128));
      } else if (cmd === 0x25 && bytes.length === 1) {
        emit(packet(0x35, 9, 1, 0, 0, 0, 0, 0, 5, 255, 255));
      } else if (cmd === 0x26 && bytes.length === 1) {
        emit(blockMap(2, 14));
      } else if (cmd === 0x10 || cmd === 0x11) {
        emit([0x06]);
      } else if (cmd === 0x3f) {
        state = 'baud-ack';
        emit([0x06]);
      } else if (cmd === 0x40 && bytes.length === 1) {
        flash.fill(0xff);
        state = 'program';
        emit([0x06]);
      } else {
        // REJ09B0413-0200 p. 1086: Command Error in Inquiry/Selection state.
        emit([0x80, cmd]);
      }
      return;
    }

    if (state === 'program') {
      if (cmd === 0x4f && bytes.length === 1) {
        emit(packet(0x5f, 2, 0, 0));
      } else if ((cmd === 0x4c || cmd === 0x4d || cmd === 0x43) && bytes.length === 1) {
        emit([0x06]);
      } else if (cmd === 0x50) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const addr = view.getUint32(1);
        if (addr !== 0xffffffff) {
          flash.set(bytes.subarray(5, 5 + 128), addr);
        }
        emit([0x06]);
      } else if (cmd === 0x4b && bytes.length === 1) {
        let sum = 0;
        for (const b of flash) sum += b;
        const total = (sum + 0x01fe0000) >>> 0;
        emit(packet(0x5b, 4, (total >>> 24) & 0xff, (total >>> 16) & 0xff, (total >>> 8) & 0xff, total & 0xff));
      } else if (cmd === 0x52) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const addr = view.getUint32(3);
        const size = view.getUint32(7);
        const reply = new Uint8Array(1 + 4 + size + 1);
        reply[0] = 0x52;
        new DataView(reply.buffer).setUint32(1, size);
        reply.set(flash.subarray(addr, addr + size), 5);
        let sum = 0;
        for (let i = 0; i < reply.length - 1; i++) sum += reply[i];
        reply[reply.length - 1] = (-sum) & 0xff;
        emit(reply);
      } else {
        emit([0x80, cmd]);
      }
    }
  }

  const port = {
    get connected() { return !disconnected; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    async open(opts) {
      if (disconnected) throw new Error('Port disconnected');
      if (open) throw new Error('Port already open');
      open = true;
      baud = opts.baudRate;
      this.readable = new ReadableStream({
        start(controller) {
          readController = controller;
          for (const chunk of rxQueue) controller.enqueue(chunk);
          rxQueue = [];
        },
        cancel() {
          readController = null;
        },
      });
      this.writable = new WritableStream({
        write(chunk) {
          handleBytes(chunk);
        },
      });
    },
    async close() {
      open = false;
      readController = null;
    },
  };

  return {
    port,
    flash,
    log,
    get state() { return state; },
    get open() { return open; },
    powerCycle() {
      state = 'bitrate';
      baud = 19200;
      rxQueue = [];
    },
    disconnect() {
      disconnected = true;
      for (const fn of listeners.get('disconnect') || []) fn({ target: port });
    },
    injectNoise(bytes) {
      emit(bytes);
    },
  };
}

test('reproduces #209: closing after dry run leaves MCU in State 2 where fresh Step 0 gets 0x80 0x00', async () => {
  const mcu = createStatefulMainBootloader();
  const fw = mainImage(0x11);
  const expected = 'main:' + await sha256hex(fw);

  const t1 = new WebSerialTransport(mcu.port);
  await flashFirmware(t1, { target: 'main', firmware: fw, expected, dryRun: true });
  await t1.close();
  assert.equal(mcu.state, 'inquiry');

  const t2 = new WebSerialTransport(mcu.port);
  await assert.rejects(
    flashFirmware(t2, { target: 'main', firmware: fw, expected, readback: true }),
    /Unexpected sync response/,
  );
  await t2.close();
  assert.equal(mcu.state, 'inquiry');
  assert.ok(!mcu.log.some(e => e.cmd === 0x10 || e.cmd === 0x40));
});

test('held MAIN session continues directly to erase, write and full readback without a second Step 0', async () => {
  const mcu = createStatefulMainBootloader();
  const fw = mainImage(0x22);
  const expected = 'main:' + await sha256hex(fw);
  const reports = [];

  const transport = new WebSerialTransport(mcu.port);
  const session = await openMainSession(transport, {
    firmware: fw,
    expected,
    ui: { diagnostics: r => reports.push(r) },
  });
  assert.equal(session.active, true);
  assert.equal(mcu.open, true);
  assert.equal(mcu.state, 'inquiry');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].outcome, 'inquiries-complete');
  assert.equal(reports[0].sessionHeld, true);
  assert.equal(reports[0].resumedSession, false);
  assert.ok(!mcu.log.some(e => e.cmd === 0x10 || e.cmd === 0x40));

  // Rechecking the open session repeats inquiries without Step 0 and keeps it active.
  const beforeRecheck = mcu.log.length;
  const recheckReport = await session.recheck({
    firmware: fw,
    expected,
    ui: { diagnostics: r => reports.push(r) },
  });
  assert.equal(recheckReport.outcome, 'inquiries-complete');
  assert.equal(recheckReport.resumedSession, true);
  assert.equal(recheckReport.sessionHeld, true);
  assert.deepEqual(mcu.log.slice(beforeRecheck).map(e => e.cmd), [0x20, 0x27, 0x25, 0x26]);
  assert.equal(session.active, true);

  // Explicit continueWrite re-verifies inquiries, skips Step 0, then selects, erases, writes and reads back.
  const beforeWrite = mcu.log.length;
  await session.continueWrite({
    target: 'main',
    firmware: fw,
    expected,
    readback: true,
    ui: { diagnostics: r => reports.push(r) },
  });
  assert.equal(session.active, false);
  assert.equal(mcu.open, false);
  assert.equal(mcu.state, 'program');
  assert.deepEqual(mcu.flash, fw);

  const writeCmds = mcu.log.slice(beforeWrite).map(e => e.cmd);
  assert.deepEqual(writeCmds.slice(0, 7), [0x20, 0x27, 0x25, 0x26, 0x10, 0x11, 0x3f]);
  assert.ok(!writeCmds.includes(0x00) && !writeCmds.includes(0x55));

  const finalReport = reports.at(-1);
  assert.equal(finalReport.outcome, 'complete');
  assert.equal(finalReport.resumedSession, true);
  assert.equal(finalReport.eraseAck, true);
  assert.equal(finalReport.matchedBytes, FIRMWARE_SIZE);

  // One-shot: cannot reuse a consumed session.
  await assert.rejects(
    session.continueWrite({ target: 'main', firmware: fw, expected, readback: true }),
    /no longer active/,
  );
});

test('held MAIN session stops before selection if radio was power-cycled while open', async () => {
  const mcu = createStatefulMainBootloader();
  const fw = mainImage(0x33);
  const expected = 'main:' + await sha256hex(fw);
  let writeReport = null;

  const session = await openMainSession(new WebSerialTransport(mcu.port), { firmware: fw, expected });
  assert.equal(session.active, true);

  // Simulate cycling external 13.8V supply while USB CP2105 stays connected.
  mcu.powerCycle();
  assert.equal(mcu.state, 'bitrate');

  const beforeWrite = mcu.log.length;
  await assert.rejects(
    session.continueWrite({
      target: 'main',
      firmware: fw,
      expected,
      readback: true,
      ui: { diagnostics: r => { writeReport = r; } },
    }),
    /model ID query: timeout/,
  );
  assert.equal(session.active, false);
  assert.equal(mcu.open, false);
  assert.equal(writeReport.phase, 'device');
  assert.equal(writeReport.outcome, 'stopped');
  assert.equal(writeReport.eraseAttempted, false);
  assert.deepEqual(mcu.log.slice(beforeWrite).map(e => e.cmd), [0x20]);
});

test('held MAIN session invalidates immediately on disconnect, stray idle bytes, or close', async () => {
  const fw = mainImage(0x44);
  const expected = 'main:' + await sha256hex(fw);

  // 1. Disconnect while idle
  {
    const mcu = createStatefulMainBootloader();
    const reasons = [];
    const session = await openMainSession(new WebSerialTransport(mcu.port), { firmware: fw, expected });
    session.onInvalidate(reason => reasons.push(reason));
    mcu.disconnect();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(session.active, false);
    assert.deepEqual(reasons, ['disconnect']);
    assert.equal(mcu.open, false);
    await assert.rejects(
      session.continueWrite({ target: 'main', firmware: fw, expected, readback: true }),
      /no longer active.*disconnect/,
    );
  }

  // 2. Unexpected idle byte from the wire
  {
    const mcu = createStatefulMainBootloader();
    const reasons = [];
    const session = await openMainSession(new WebSerialTransport(mcu.port), { firmware: fw, expected });
    session.onInvalidate(reason => reasons.push(reason));
    mcu.injectNoise([0x80]);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(session.active, false);
    assert.deepEqual(reasons, ['unexpected-input']);
    assert.equal(mcu.open, false);
    await assert.rejects(
      session.continueWrite({ target: 'main', firmware: fw, expected, readback: true }),
      /no longer active.*unexpected-input/,
    );
  }

  // 3. Explicit close & target/option guards
  {
    const mcu = createStatefulMainBootloader();
    await assert.rejects(openMainSession(new WebSerialTransport(mcu.port), { target: 'panel' }), /MAIN only/);
    await assert.rejects(openMainSession(new WebSerialTransport(mcu.port), { dryRun: false }), /read-only/);
    const session = await openMainSession(new WebSerialTransport(mcu.port), { firmware: fw, expected });
    await session.close('user-cancelled');
    assert.equal(session.active, false);
    assert.equal(session.invalidReason, 'user-cancelled');
    assert.equal(mcu.open, false);
  }
});
