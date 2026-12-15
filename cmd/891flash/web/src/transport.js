// transport.js — Web Serial transport for the FT-891 flasher.
//
// Wraps a SerialPort with a background read pump so readExactly() can time out
// without abandoning a pending read() (validated in the phase-1 smoke test).
// The flasher talks only to this interface, so a WebUSB CP210x backend could be
// dropped in later with the same shape: open / send / readExactly / clearInput
// / reopen / close.
//
// Match YFSW023's 8-N-2 host framing. This can't pace the PANEL boot
// ROM's replies to MAIN, which relays them over a separate SCI link.

import { sleep } from './util.js';

const LINE = { dataBits: 8, stopBits: 2, parity: 'none', flowControl: 'none' };

export class WebSerialTransport {
  /** @param {SerialPort} port a port from navigator.serial.requestPort() */
  constructor(port) {
    this.port = port;
    // A disconnect permanently retires this session, including during the
    // close/open interval Web Serial requires for the baud change.
    this._disconnect = () => {
      this._lost = new Error('Serial port disconnected');
      this._waiter?.();
      this._fireIdle('disconnect', this._lost);
    };
    this._reader = null;
    this._writer = null;
    this._pumping = false;
    this.buf = new Uint8Array(0);
    this._waiter = null;
    this._idleWatcher = null;
  }

  async open(baud) {
    this.port.addEventListener?.('disconnect', this._disconnect);
    if (this._lost) throw this._lost;
    await this.port.open({ baudRate: baud, ...LINE });
    this._start();
  }

  _start() {
    if (this._lost) throw this._lost;
    this._readError = null;
    this.buf = new Uint8Array(0);
    this._waiter = null;
    this._writer = this.port.writable.getWriter();
    this._reader = this.port.readable.getReader();
    this._pumping = true;
    this._pump();
  }

  async _pump() {
    try {
      while (this._pumping) {
        const { value, done } = await this._reader.read();
        if (done) throw new Error('serial input closed');
        if (value && value.length) {
          const m = new Uint8Array(this.buf.length + value.length);
          m.set(this.buf); m.set(value, this.buf.length); this.buf = m;
          if (this._waiter) this._waiter();
          else if (this._idleWatcher) this._fireIdle('unexpected-input', new Error('Unexpected serial input while idle'));
        }
      }
    } catch (err) {
      if (this._pumping) {
        this._readError = err;
        if (this._waiter) this._waiter();
        this._fireIdle('read-error', err);
      }
    }
  }

  /** Monitor an open, idle session for disconnect, stream close, or stray bytes. */
  watchIdle(fn) {
    this._idleWatcher = typeof fn === 'function' ? fn : null;
    if (!this._idleWatcher) return;
    if (this._lost) this._fireIdle('disconnect', this._lost);
    else if (this._readError) this._fireIdle('read-error', this._readError);
    else if (!this._pumping) this._fireIdle('closed', new Error('Serial transport closed'));
    else if (this.buf.length) this._fireIdle('unexpected-input', new Error('Unexpected serial input while idle'));
  }

  _fireIdle(reason, err) {
    const fn = this._idleWatcher;
    if (!fn) return;
    this._idleWatcher = null;
    try { fn(reason, err); } catch (_) {}
  }

  isOpen() {
    return Boolean(this._pumping && !this._lost && !this._readError);
  }

  async send(bytes) {
    if (this._lost || this._readError) throw this._lost || this._readError;
    await this._writer.write(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
  }

  assertNoInput() {
    if (this._lost || this._readError) throw this._lost || this._readError;
    if (this.buf.length) throw new Error('Unexpected extra serial input');
  }

  clearInput() { this.buf = new Uint8Array(0); }

  /** Read exactly n bytes within timeoutMs; Uint8Array, or null on timeout. */
  async readExactly(n, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    while (this.buf.length < n) {
      if (this._lost || this._readError) throw this._lost || this._readError;
      const rem = deadline - performance.now();
      if (rem <= 0) break;
      await new Promise((res) => {
        const wake = () => {
          clearTimeout(timer);
          this._waiter = null;
          res();
        };
        const timer = setTimeout(wake, rem);
        this._waiter = wake;
      });
    }
    if (this._lost) throw this._lost;
    if (this.buf.length < n) return null;
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  /** Read up to max bytes with a short timeout (diagnostics only). */
  async drainTail(max, timeoutMs) {
    const r = await this.readExactly(max, timeoutMs);
    if (r) return r;
    const out = this.buf.slice(0, max);
    this.buf = this.buf.slice(out.length);
    return out;
  }

  async _teardown() {
    this._idleWatcher = null;
    this._pumping = false;
    try { if (this._writer) this._writer.releaseLock(); } catch (_) {}
    try { await this._reader.cancel(); } catch (_) {}
    try { this._reader.releaseLock(); } catch (_) {}
    this._writer = null;
    this._reader = null;
  }

  /** Close and reopen the same port at a new baud (the step-6 baud switch). */
  async reopen(baud) {
    await this._teardown();
    await this.port.close();
    await sleep(50);
    if (this._lost || this._readError) throw this._lost || this._readError;
    await this.port.open({ baudRate: baud, ...LINE });
    this._start();
  }

  // A hosted PANEL write is not settled until cleanup finishes. Keep the
  // disconnect listener through close; don't turn a failed close into success.
  async closeChecked() {
    try {
      this.assertNoInput();
      await this._teardown();
      await this.port.close();
      this.assertNoInput();
    } finally {
      this.port.removeEventListener?.('disconnect', this._disconnect);
    }
  }

  async close() {
    this.port.removeEventListener?.('disconnect', this._disconnect);
    await this._teardown();
    try { await this.port.close(); } catch (_) {}
  }
}
