#!/usr/bin/env node
/**
 * test-hds.js — OWON HDS200 series (HDS242 / HO5xS) SCPI protocol tests
 *
 * Covers:
 *   1. ':READ?' response parsing (SI prefixes, labels, units, OL)
 *   2. Line assembly from the serial byte stream (CR / LF / CRLF / chunks)
 *   3. Auto-detection from the '*IDN?' probe response
 *   4. Probe-response discrimination (Metex CR-only replies are not SCPI)
 *   5. Regression: FS9721 / binary-OWON / Metex still auto-detect
 *   6. End-to-end session against a mock Web Serial HDS242
 *
 * Run:  node test-hds.js
 */

const { Multimeter } = require('./multimeter.js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? ' — ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ── 1. ':READ?' response parsing ───────────────────────────────── */
console.log('1) _parseOWONHDS response parsing');
{
  const m = new Multimeter();
  const cases = [
    // [input, expected value, expected mode, expected unit, expected display]
    ['V=28.00mV', 0.028, 'DCV', 'V', '28 mV'],
    ['V=12.34V', 12.34, 'DCV', 'V', '12.34 V'],
    ['Va=230.0V', 230.0, 'ACV', 'V', '230 V'],
    ['R=4.700kΩ', 4700, 'OHM', 'Ω', '4.7 kΩ'],
    ['R=4.700k' + String.fromCharCode(0xCE, 0xA9), 4700, 'OHM', 'Ω', '4.7 kΩ'], // raw UTF-8 Ω
    ['R=10.00MΩ', 1e7, 'OHM', 'Ω', '10 MΩ'],
    ['I=10.5uA', 1.05e-5, 'DCA', 'A', '10.5 uA'],
    ['Ia=125.0mA', 0.125, 'ACA', 'A', '125 mA'],
    ['C=225nF', 2.25e-7, 'CAP', 'F', '225 nF'],
    ['F=60.96kHz', 60960, 'FREQ', 'Hz', '60.96 kHz'],
    ['T=25.5°C', 25.5, 'TEMP', '°C', '25.5 °C'],
    ['D=0.578V', 0.578, 'DIODE', 'V', '578 mV'],
    ['BEEP=0.001Ω', 0.001, 'CONT', 'Ω', '1 mΩ'],
  ];
  for (const [input, val, mode, unit, display] of cases) {
    const r = m._parseOWONHDS(input);
    const valOk = r && Math.abs(r.value - val) <= Math.abs(val) * 1e-9 + 1e-15;
    check(`${input} → ${val} ${mode}`, valOk && r.mode === mode && r.unit === unit,
      r ? `got ${r.value} ${r.mode} ${r.unit}` : 'null');
    check(`   display "${display}"`, r && r.display === display, r && `got "${r.display}"`);
  }
  check('OL defaults DCV', new Multimeter()._parseOWONHDS('OL').ol === true);
  m._lastSCPIMode = 'OHM';
  check('OL keeps last mode', m._parseOWONHDS('OL').mode === 'OHM');
  check('bare number defaults DCV', new Multimeter()._parseOWONHDS('3.280').mode === 'DCV');
  m._lastSCPIMode = 'TEMP';
  check('bare number keeps last mode', m._parseOWONHDS('3.280').mode === 'TEMP');
  for (const bad of ['scpion', 'OWON,HDS242,26190843,V8.5.0', '', '---', 'V=']) {
    check(`"${bad}" rejected as a reading`, m._parseOWONHDS(bad) === null);
  }
}

/* ── 2. Line assembly from byte stream ──────────────────────────── */
console.log('2) _processBufferSCPI line assembly (CR, LF, CRLF, split chunks)');
{
  const m = new Multimeter();
  const readings = [];
  m._detectedProtocol = 'owon-hds';
  m.on('reading', r => readings.push(r));
  const feed = (str) => {
    // These are answers to a ':READ?' of this session that just timed out —
    // a line nobody asked for would be history and is discarded (see 14 N)
    m._slowOutstanding = true;
    m._slowOutstandingAt = Date.now();
    for (const ch of str) m._buffer.push(ch.charCodeAt(0));
    m._processBuffer();
  };
  feed('V=1.2\r');       // CR-terminated
  feed('V=3.4\n');       // LF-terminated
  feed('V=5.6');         // partial line…
  feed('78V\r\n');       // …completed + CRLF
  feed(':READ? lol\r\n'); // junk line ignored
  check('3 readings assembled', readings.length === 3, `got ${readings.length}`);
  check('junk line that merely contains "ol" is not an overload reading',
    !readings.some(r => r.ol), readings.map(r => r.display).join(','));
  check('values 1.2/3.4/5.678',
    Math.abs(readings[0].value - 1.2) < 1e-9 &&
    Math.abs(readings[1].value - 3.4) < 1e-9 &&
    Math.abs(readings[2].value - 5.678) < 1e-9,
    JSON.stringify(readings.map(r => r.value)));
  check('no leftover bytes', m._buffer.length === 0);
}

/* ── 3. Auto-detection from probe response ──────────────────────── */
console.log('3) auto-detect via *IDN? probe response');
{
  const m = new Multimeter();
  let protoEvt = null;
  m.on('protocol', p => protoEvt = p);
  m._protocol = 'auto';
  m._probeSentAt = Date.now();
  m._initSCPISession = () => { m.sessionStarted = true; };
  for (const c of 'OWON,HDS242,26190843,V8.5.0\r\n') m._buffer.push(c.charCodeAt(0));
  m._tryDetectProtocol();
  check('detected owon-hds', m._detectedProtocol === 'owon-hds');
  check('protocol event fired', protoEvt === 'owon-hds');
  check('session started', m.sessionStarted === true);
  check('buffer consumed', m._buffer.length === 0);

  const m5 = new Multimeter();
  m5._protocol = 'auto';
  m5._probeSentAt = Date.now();
  for (const c of 'SIGLENT,SDS1102,01234,1.1.1\n') m5._buffer.push(c.charCodeAt(0));
  m5._tryDetectProtocol();
  check('foreign IDN ignored', m5._detectedProtocol !== 'owon-hds');
}

/* ── 4. Probe-response discrimination ───────────────────────────── */
console.log('4) probe response discrimination');
{
  const m7 = new Multimeter();
  m7._protocol = 'auto';
  m7._probeSentAt = Date.now();
  for (const c of 'DCV  1.234 V \r') m7._buffer.push(c.charCodeAt(0));
  m7._tryDetectProtocol();
  check('CR-only metex reply not misdetected', m7._detectedProtocol !== 'owon-hds');

  const m8 = new Multimeter();
  m8._protocol = 'auto';
  m8._probeSentAt = Date.now();
  m8._initSCPISession = () => { m8.sessionStarted = true; };
  for (const c of 'V=3.30V\n') m8._buffer.push(c.charCodeAt(0));
  m8._tryDetectProtocol();
  check('LF value line detected as owon-hds', m8._detectedProtocol === 'owon-hds' && m8.sessionStarted === true);
}

/* ── 5. Regression: existing protocols still auto-detect ────────── */
console.log('5) existing protocol regression');
{
  const m = new Multimeter();
  m._protocol = 'auto';
  const readings = [];
  m.on('reading', r => readings.push(r));
  const frame = [0x01, 0x12, 0x22, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
  let sum = 0; for (let i = 0; i < 13; i++) sum += frame[i];
  frame[13] = sum & 0x0F;
  m._buffer = frame.slice();
  m._processBuffer();
  check('FS9721 auto-detected', m._detectedProtocol === 'fs9721');
  check('FS9721 reading parsed', readings.length === 1 && readings[0].mode === 'DCV');
}
{
  const m = new Multimeter();
  m._protocol = 'auto';
  const readings = [];
  m.on('reading', r => readings.push(r));
  m._buffer = [0xAB, 0x00, 0x02, 0x00, 0x00, 0x12, 0x34, 0x00, 0x00, 0x00, 0x0D];
  m._processBuffer();
  check('binary OWON auto-detected', m._detectedProtocol === 'owon');
  check('binary OWON reading 12.34 V', readings.length === 1 && Math.abs(readings[0].value - 12.34) < 1e-9);
}
{
  const m = new Multimeter();
  m._protocol = 'auto';
  const frame = Array.from('DCV  1.23 V  ').map(c => c.charCodeAt(0)); frame.push(0x0D);
  m._buffer = frame.slice();
  m._processBuffer();
  check('Metex auto-detected', m._detectedProtocol === 'metex');
}

/* ── 6. End-to-end session with a mock Web Serial HDS242 ────────── */
console.log('6) end-to-end session (mock Web Serial)');

class MockHDS {
  // Silent until addressed; replies to *IDN?, :SCPI:DISP?, :READ? after 60 ms
  constructor() {
    this._rxBuf = '';
    this._chunks = [];
    this._closed = false;
    this.readCount = 0;
    this.readable = {
      getReader: () => ({
        read: async () => {
          if (this._closed) return { value: undefined, done: true };
          if (!this._chunks.length) {
            await sleep(20);
            if (!this._chunks.length) return { value: new Uint8Array(0), done: false };
          }
          return { value: this._chunks.shift(), done: false };
        },
        releaseLock: () => {},
        cancel: async () => {},
      }),
    };
    this.writable = {
      getWriter: () => ({
        write: async (u8) => {
          this._rxBuf += new TextDecoder().decode(u8);
          let idx;
          while ((idx = this._rxBuf.indexOf('\n')) >= 0) {
            this._respond(this._rxBuf.slice(0, idx).trim());
            this._rxBuf = this._rxBuf.slice(idx + 1);
          }
        },
        releaseLock: () => {},
      }),
    };
  }
  async open() { this._closed = false; }
  async close() { this._closed = true; }
  getInfo() { return { usbVendorId: 0x5345, usbProductId: 0x1234 }; }
  _respond(cmd) {
    let resp = null;
    if (cmd === '*IDN?') resp = 'OWON,HDS242,26190843,V8.5.0';
    else if (cmd === ':SCPI:DISP?') resp = 'scpiON';
    else if (cmd === ':READ?') {
      this.readCount++;
      resp = this.readCount <= 2 ? 'V=28.00mV' : (this.readCount <= 4 ? 'R=4.700kΩ' : 'V=12.34V');
    }
    if (resp !== null) setTimeout(() => this._chunks.push(new TextEncoder().encode(resp + '\r\n')), 60);
  }
}

const mockPort = new MockHDS();
Object.defineProperty(globalThis, 'navigator', {
  value: { serial: { requestPort: async () => mockPort, getPorts: async () => [mockPort] } },
  configurable: true,
});

(async () => {
  const meter = new Multimeter();
  const readings = [], statuses = [], protos = [];
  meter.on('reading', r => readings.push(r));
  meter.on('status', s => statuses.push(s));
  meter.on('protocol', p => protos.push(p));

  const ok = await meter.connect();
  check('connected', ok === true);
  await sleep(4600); // 1.8s probe + session init + several 500ms polls
  check('protocol detected', meter._detectedProtocol === 'owon-hds', `got ${meter._detectedProtocol}`);
  check('protocol event', protos.includes('owon-hds'));
  check('readings received', readings.length >= 3, `got ${readings.length}`);
  check('first reading 28 mV DCV',
    readings[0] && Math.abs(readings[0].value - 0.028) < 1e-9 && readings[0].mode === 'DCV');
  const ohm = readings.find(r => r.mode === 'OHM');
  check('ohm reading 4700', ohm && Math.abs(ohm.value - 4700) < 1e-6, ohm && `${ohm.value} ${ohm.display}`);
  check('status mentions OWON HDS SCPI', statuses.some(s => /OWON HDS SCPI/.test(s)));
  check('trend history filled', meter.getTrendHistory().length >= 3);

  await meter.disconnect();
  check('poll timer stopped', meter._scpiPollTimer === null);
  check('disconnected', meter.connected === false);

  /* ── 7. v6.0.20 tester round: fast dialect, RATE presets, reconnect ── */
  console.log('7) v6.0.20 — :DMM:MEAS? dialect, RATE presets, reconnect fallback');
  {
    // Meter that answers ONLY the fast dialect (some HDS242 firmware does)
    class MockHDSFast extends MockHDS {
      _respond(cmd) {
        let resp = null;
        if (cmd === '*IDN?') resp = 'OWON,HDS242,26190843,V8.5.0';
        else if (cmd === ':SCPI:DISP?') resp = 'scpiON';
        else if (cmd === ':DMM:MEAS?') { this.measCount = (this.measCount || 0) + 1; resp = '3.30'; }
        if (resp !== null) setTimeout(() => this._chunks.push(new TextEncoder().encode(resp + '\r\n')), 30);
      }
    }
    const fastPort = new MockHDSFast();
    navigator.serial.requestPort = async () => fastPort;
    const meter2 = new Multimeter();
    meter2._confQueryTimeoutMs = 100; // CONFigure is silent on this firmware
    meter2._trialTimeoutMs = 100;     // so is ':READ?' — keep its trials short
    const readings2 = [];
    meter2.on('reading', r => readings2.push(r));
    const ok2 = await meter2.connect(null, 'owon-hds');
    check('fast-dialect meter connected', ok2 === true);
    await sleep(2200); // session init (400 ms gap) + a few polls
    check('polls the fast :DMM:MEAS? dialect',
      fastPort.measCount >= 3 && (meter2._scpiReadCmd || ':DMM:MEAS?') === ':DMM:MEAS?',
      `meas=${fastPort.measCount} cmd=${meter2._scpiReadCmd}`);
    check('fast readings arrive', readings2.length >= 3, `got ${readings2.length}`);

    // RATE presets: clamped, and live re-armed on a running session
    meter2.setPollInterval(100);
    check('setPollInterval live while connected',
      meter2.getPollInterval() === 100 && meter2._scpiPollTimer !== null);
    meter2.setPollInterval(5);
    check('rate clamped to >= 50ms', meter2.getPollInterval() === 50);
    meter2.setPollInterval(9999);
    check('rate clamped to <= 2000ms', meter2.getPollInterval() === 2000);

    // Reconnect fallback: a granted port whose getInfo() carries no USB IDs
    // (Chromium's internal usbserial driver) — a lone granted port wins.
    const anonPort = new MockHDS();
    anonPort.getInfo = () => ({});
    navigator.serial.getPorts = async () => [anonPort];
    meter2._transport = 'serial';
    meter2.port = null;                    // simulate the dropped link
    meter2.connected = false;
    meter2._resetSCPISession();
    const recStatuses = [];
    meter2.on('status', s => recStatuses.push(s));
    await meter2._tryReconnectHDS();
    check('serial reconnect via anonymous granted port',
      meter2.port === anonPort && meter2.connected === true,
      meter2.port ? 'port set' : 'port not set');
    check('reconnect status emitted', recStatuses.some(s => /reconnected/.test(s)));

    await meter2.disconnect();
    check('fast meter disconnected', meter2.connected === false);
  }

  /* ── 8. v6.0.21 — silent-meter recovery (tester regression round 3) ── */
  console.log('8) v6.0.21 — silent meter: probe-before-commit, detect deadline, full reset');
  {
    // USB device that opens fine but never answers SCPI (meter asleep/wedged)
    class MockSilentUSB {
      constructor() {
        this.vendorId = 0x5345;
        this.productId = 0x1234;
        this.opened = false;
        this.closeCount = 0;
        this.claimed = false;
      }
      async open() { this.opened = true; }
      async close() { this.opened = false; this.closeCount++; }
      async selectConfiguration() { }
      async claimInterface() { this.claimed = true; }
      async transferOut() { return { status: 'ok' }; }
      async transferIn() { return { status: 'stall', data: null }; } // silence, instantly
    }
    const silentUsb = new MockSilentUSB();
    navigator.usb = {
      getDevices: async () => [silentUsb],
      requestDevice: async () => silentUsb,
      addEventListener: () => { },
    };

    // A) probe-before-commit: connect() must NOT hold the silent device
    navigator.serial.requestPort = async () => { const e = new Error('no port chosen'); e.name = 'NotFoundError'; throw e; };
    const m3 = new Multimeter();
    m3._handshakeFirstMs = 150;
    m3._handshakeNextMs = 100;
    const okProbe = await m3.connect();
    check('silent USB device → connect() fails cleanly', okProbe === false);
    check('probe released the silent device (no hostage claim)', silentUsb.closeCount >= 1,
      `closeCount=${silentUsb.closeCount}`);
    check('no session left running after failed connect', m3._running === false && m3.connected === false);

    // B) reconnect loop on a dropped USB session: probes before committing,
    //    releases the device every attempt, and gives up with a FULL reset
    //    (_running=false → replug listeners go dormant → picker sees the meter)
    const m4 = new Multimeter();
    const closeBefore = silentUsb.closeCount;
    m4._transport = 'usb';
    m4._running = true;      // session that lost its link
    m4.connected = false;
    m4._reconnectAttempts = 2;
    m4._reconnectDelayMs = 30;
    m4._reconnectHandshakeFirstMs = 100;
    m4._reconnectHandshakeNextMs = 60;
    const m4errors = [];
    m4.on('error', e => m4errors.push(e));
    await m4._tryReconnectHDS();
    check('reconnect gave up with error message', m4errors.length === 1 && /stopped answering/.test(m4errors[0]),
      m4errors[0] || 'no error');
    check('give-up fully resets _running (listeners dormant)', m4._running === false);
    check('give-up resets transport to serial', m4._transport === 'serial');
    check('give-up drops the USB device handle', m4._usbDev === null);
    check('silent device released on EVERY attempt', silentUsb.closeCount >= closeBefore + 2,
      `closeCount=${silentUsb.closeCount} (was ${closeBefore})`);
  }
  {
    // C) serial auto-detect deadline: a connected-but-silent port must not
    //    sit at "DISCONNECT + no data + no name" forever (tester, v6.0.20)
    class MockSilentPort {
      constructor() { this.opened = false; }
      async open() { this.opened = true; }
      async close() { this.opened = false; }
      getInfo() { return { usbVendorId: 0x5345, usbProductId: 0x1234 }; }
      get readable() {
        return {
          getReader: () => ({
            read: async () => ({ value: undefined, done: true }),
            releaseLock: () => { },
            cancel: async () => { },
          }),
        };
      }
      get writable() { return { getWriter: () => ({ write: async () => { }, releaseLock: () => { } }) }; }
    }
    const silentPort = new MockSilentPort();
    navigator.serial.requestPort = async () => silentPort;
    navigator.serial.getPorts = async () => [silentPort];
    const m5 = new Multimeter();
    m5._detectTimeoutMs = 600;
    const m5errors = [];
    m5.on('error', e => m5errors.push(e));
    const ok5 = await m5.connect();
    check('silent serial port "connects" (button would say DISCONNECT)', ok5 === true);
    await sleep(1300);
    check('detect deadline fired with actionable error',
      m5errors.some(e => /No response from the meter/.test(e)), m5errors.join(' | '));
    check('deadline fully reset the session (CONNECT works again)',
      m5.connected === false && m5._running === false && m5.port === null);
  }
  {
    // D) dialect rotation: firmware that answers ':DMM:MEAS?' with a
    //    CSV-style line the parser rejects must rotate to ':READ?' instead
    //    of hammering garbage forever (v6.0.20 lock-in trap)
    class MockCSVMeter extends MockHDS {
      _respond(cmd) {
        let resp = null;
        if (cmd === '*IDN?') resp = 'OWON,HDS242,26190843,V8.5.0';
        else if (cmd === ':SCPI:DISP?') resp = 'scpiON';
        else if (cmd === ':DMM:MEAS?') resp = 'VOLT,3.2800E+00'; // parser-rejecting reply
        else if (cmd === ':READ?') resp = 'V=9.99V';
        if (resp !== null) setTimeout(() => this._chunks.push(new TextEncoder().encode(resp + '\r\n')), 15);
      }
    }
    const csvPort = new MockCSVMeter();
    navigator.serial.requestPort = async () => csvPort;
    navigator.serial.getPorts = async () => [csvPort];
    const m6 = new Multimeter();
    m6.setPollInterval(60);
    m6._confQueryTimeoutMs = 100;
    m6._trialTimeoutMs = 100;
    const readings6 = [];
    m6.on('reading', r => readings6.push(r));
    const ok6 = await m6.connect(null, 'owon-hds');
    check('CSV-dialect meter connected', ok6 === true);
    await sleep(3000); // auto-detect (1.8 s) + session init + first polls
    check('reads via labeled :READ? instead of hammering the garbage dialect',
      m6._labeledOk === true && m6._lastPollCmd === ':READ?',
      `labeledOk=${m6._labeledOk} cmd=${m6._lastPollCmd}`);
    check('readings flow after rotation', readings6.some(r => Math.abs(r.value - 9.99) < 1e-9),
      `got ${readings6.length} readings`);
    await m6.disconnect();
  }

  /* ── 9. v6.0.22 — USB read loop vs the tester's V11-firmware HDS242 ──
     Mirko's report: pyusb (3 s timeouts, stale-flush) talks to this meter
     over raw bulk USB; BoardScope's per-query race pairing did not. The
     persistent read loop + pending-slot query must match that behavior. */
  console.log('9) v6.0.22 — USB read loop: IDN-only meter, stale packet, late reply');
  // Raw bulk-USB meter mock: commands arrive via transferOut, replies are
  // 64-byte-capable packets fetched by the driver's read loop via transferIn.
  // Shared with section 10's mode-sync scenarios.
  class MockUSBMeter {
    constructor() {
      this.vendorId = 0x5345;
      this.productId = 0x1234;
      this.opened = false;
      this.closeCount = 0;
      this._rx = [];          // queued reply packets
      this._lastCmd = null;
      this.writeCount = 0;
    }
    async open() { this.opened = true; }
    async close() { this.opened = false; this.closeCount++; }
    async selectConfiguration() { }
    async claimInterface() { }
    async transferOut(ep, data) {
      this._lastCmd = new TextDecoder().decode(data).trim();
      this.writeCount++;
      this._enqueue(this._lastCmd);
      return { status: 'ok' };
    }
    _enqueue(cmd) { }        // behavior hook — overridden per scenario
    async transferIn() {
      if (this._rx.length) {
        const data = this._rx.shift();
        return { status: 'ok', data: new DataView(data.buffer, data.byteOffset, data.byteLength) };
      }
      await sleep(20);       // nothing queued — pend briefly like real USB
      return { status: 'ok', data: new DataView(new ArrayBuffer(0)) };
    }
    reply(str) { this._rx.push(new TextEncoder().encode(str + '\r\n')); }
  }

  const installUSB = (dev) => {
    navigator.usb = {
      getDevices: async () => [dev],
      requestDevice: async () => dev,
      addEventListener: () => { },
    };
    navigator.serial.requestPort = async () => {
      const e = new Error('no port chosen'); e.name = 'NotFoundError'; throw e;
    };
  };
  {

    // A) Mirko's V11 firmware: answers ONLY *IDN? (proven working in his
    //    pyusb test) — BoardScope must connect on the IDN handshake.
    class MockIDNOnly extends MockUSBMeter {
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        // :SCPI:DISP? / :READ? / :DMM:MEAS? — silence (pend → timeout)
      }
    }
    const idnDev = new MockIDNOnly();
    installUSB(idnDev);
    const m7 = new Multimeter();
    m7._handshakeFirstMs = 300;
    m7._handshakeNextMs = 150;
    const statuses7 = [];
    m7.on('status', s => statuses7.push(s));
    const ok7 = await m7.connect();
    check('IDN-only V11 meter connects over raw USB', ok7 === true && m7.connected === true);
    await sleep(1600); // session init: DISP timeout + *IDN? reply
    check('instrument name shown from *IDN?', statuses7.some(s => /OWON HDS242 — SCPI active/.test(s)),
      statuses7.join(' | ').slice(0, 120));
    await m7.disconnect();

    // B) stale packet queued at claim time — must not desync the session
    class MockStaleUSB extends MockUSBMeter {
      constructor() {
        super();
        this.reply('V=99.99V'); // leftover junk waiting on the endpoint
      }
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('3.30');
      }
    }
    const staleDev = new MockStaleUSB();
    installUSB(staleDev);
    const m8 = new Multimeter();
    m8._handshakeFirstMs = 300;
    m8._handshakeNextMs = 150;
    m8._confQueryTimeoutMs = 100; // CONFigure silent on this firmware
    m8._trialTimeoutMs = 100;     // so is ':READ?'
    m8.setPollInterval(100);
    const readings8 = [];
    m8.on('reading', r => readings8.push(r));
    const ok8 = await m8.connect();
    check('connect survives a stale packet on the endpoint', ok8 === true);
    await sleep(1800);
    const display8 = r => `${r.mode} ${r.display}`;
    check('stale reading did not poison later replies',
      readings8.some(r => Math.abs(r.value - 3.3) < 1e-9),
      readings8.map(r => display8(r)).join(','));
    check('…and is not shown at all (nobody in this session asked for it)',
      !readings8.some(r => Math.abs(r.value - 99.99) < 1e-6),
      readings8.map(r => display8(r)).join(','));
    await m8.disconnect();

    // C) slow reply past the poll timeout — arrives as a reading, not lost
    class MockSlowUSB extends MockUSBMeter {
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') {
          setTimeout(() => this.reply('V=5.55V'), 500); // slower than the poll timeout
        }
      }
    }
    const slowDev = new MockSlowUSB();
    installUSB(slowDev);
    const m9 = new Multimeter();
    m9._handshakeFirstMs = 300;
    m9._handshakeNextMs = 150;
    m9._confQueryTimeoutMs = 100; // CONFigure silent on this firmware
    m9._trialTimeoutMs = 100;     // so is ':READ?'
    m9.setPollInterval(200);
    const readings9 = [];
    m9.on('reading', r => readings9.push(r));
    const ok9 = await m9.connect();
    check('slow-reply meter connected', ok9 === true);
    await sleep(2000);
    check('late reply still arrives as a reading',
      readings9.some(r => Math.abs(r.value - 5.55) < 1e-9),
      readings9.map(r => r.display).join(','));
    await m9.disconnect();

    // D) diagnostics trail exists (LOG button / terminal feed)
    const m10 = new Multimeter();
    m10._dbg('test line');
    check('debug ring buffer records the trail',
      m10.getDebugLog().some(l => /test line/.test(l)));
  }

  /* ── 10. v6.0.23 — mode tracking on bare-number dialects (Mirko: knob
     turns stayed in DCV). Root cause: the :DMM:CONFigure? sync was gated
     on _scpiReadCmd === ':DMM:MEAS?', which stays null when the fast
     dialect answers from poll #1 — the sync never ran. */
  console.log('10) v6.0.23 — knob-turn mode sync (CONFigure + labeled probe)');
  {
    // A) firmware answers CONFigure: knob turn VOLTage→RESistance shows up
    class MockKnobUSB extends MockUSBMeter {
      constructor() {
        super();
        this._confCount = 0;
      }
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('3.30');
        else if (cmd === ':DMM:CONFigure?') {
          this._confCount++;
          // first two syncs: voltage; after that the "knob" is on ohms
          this.reply(this._confCount <= 2 ? 'VOLTage DC' : 'RESistance');
        }
      }
    }
    const knobDev = new MockKnobUSB();
    installUSB(knobDev);
    const mK = new Multimeter();
    mK._handshakeFirstMs = 200;
    mK._handshakeNextMs = 100;
    mK._confSyncMs = 400;
    mK._confProvenMs = 400; // v6.0.24 split: proven cadence is its own knob
    mK._confQueryTimeoutMs = 150;
    mK.setPollInterval(80);
    const readingsK = [];
    mK.on('reading', r => readingsK.push(r));
    const okK = await mK.connect();
    check('knob-meter connected', okK === true);
    await sleep(2400); // several CONFigure syncs (400ms cadence)
    check('mode follows knob turn via :DMM:CONFigure?',
      readingsK.some(r => r.mode === 'OHM'),
      readingsK.map(r => r.mode).join(','));
    await mK.disconnect();
  }
  {
    // B) CONFigure silent + :READ? labeled — the labeled probe must carry
    //    the mode when the fast dialect gives bare numbers
    class MockSilentConfUSB extends MockUSBMeter {
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('1.00');
        else if (cmd === ':READ?') this.reply('R=4.700kΩ');
        // :DMM:CONFigure? — silence (pend → timeout)
      }
    }
    const scDev = new MockSilentConfUSB();
    installUSB(scDev);
    const mS = new Multimeter();
    mS._handshakeFirstMs = 200;
    mS._handshakeNextMs = 100;
    mS._confSyncMs = 250;
    mS._confQueryTimeoutMs = 150;
    mS.setPollInterval(80);
    const readingsS = [];
    mS.on('reading', r => readingsS.push(r));
    const okS = await mS.connect();
    check('silent-CONFigure meter connected', okS === true);
    await sleep(3000); // 2 sync attempts + every-8th-poll labeled probe
    check('labeled :READ? probe carries the mode (OHM, not stuck DCV)',
      readingsS.some(r => r.mode === 'OHM'),
      readingsS.map(r => r.mode).join(','));
    await mS.disconnect();
  }
  {
    // C) neither CONFigure nor :READ? answers — probe disables itself and
    //    polling keeps flowing (mode stays DCV; diagnostics show why)
    class MockDeafUSB extends MockUSBMeter {
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('2.50');
        // :DMM:CONFigure? and :READ? — silence
      }
    }
    const deafDev = new MockDeafUSB();
    installUSB(deafDev);
    const mD = new Multimeter();
    mD._handshakeFirstMs = 200;
    mD._handshakeNextMs = 100;
    mD._confSyncMs = 250;
    mD._confQueryTimeoutMs = 150;
    mD.setPollInterval(60);
    const readingsD = [];
    mD.on('reading', r => readingsD.push(r));
    const okD = await mD.connect();
    check('deaf-config meter connected', okD === true);
    await sleep(7000); // 3 silent probes × 1s USB timeout + sync blocks
    check('readings keep flowing without mode info',
      readingsD.length >= 5, `got ${readingsD.length}`);
    check('probe disabled itself after 3 silent tries',
      mD._readProbeDisabled === true && mD.getDebugLog().some(l => /mode probe .* disabled/.test(l)));
    await mD.disconnect();
  }

  /* ── 11. v6.0.24 — Mirko round 2: Ω→DCV never switched, AC never showed,
     knob updates took 2-3 s. Root causes: the CONFigure mapper matched the
     literal word 'volt' only (terse/echo/range-style voltage replies fell
     through and kept the old mode), the AC/DC flavor had no source when the
     echo lacks a qualifier, and the sync cadence was a flat 3 s. */
  console.log('11) v6.0.24 — CONFigure mapping variants, AC/DC flavor, ~1s sync');
  {
    // A) direct mapping table — every plausible reply spelling
    const mV = new Multimeter();
    const cases = [
      // long SCPI forms
      ['VOLTage DC', 'DCV'], ['VOLTage AC', 'ACV'],
      ['CURRent DC', 'DCA'], ['CURRent AC', 'ACA'],
      ['RESistance', 'OHM'], ['CAPacitance', 'CAP'], ['DIODe', 'DIODE'],
      ['CONTinuity', 'CONT'], ['FREQuency', 'FREQ'], ['DUTY', 'DUTY'],
      ['TEMPerature', 'TEMP'],
      // terse echo styles that v6.0.23 fell through on (Ω→DCV bug)
      ['DCV', 'DCV'], ['ACV', 'ACV'], ['V DC', 'DCV'], ['V AC', 'ACV'],
      ['VDC', 'DCV'], ['VAC', 'ACV'], ['DC', 'DCV'], ['AC', 'ACV'],
      // range-style replies (pyusb reference parses these shapes too)
      ['20V', 'DCV'], ['200mV', 'DCV'], ['20MOhm', 'OHM'],
      ['20MΩ', 'OHM'], ['20nF', 'CAP'],
      // current range style
      ['50mA', 'DCA'], ['5A', 'DCA'],
      // qualifier + value echo
      ['VOLTage DC,+3.2800E+00', 'DCV'],
      ['VOLTage AC,+2.3000E+02', 'ACV'],
      // traps: 'capacitance' contains 'ac' — must NOT read as AC
      ['CAPacitance', 'CAP'], ['20nF,AC-range', 'CAP'],
      // unknown replies stay unmapped
      ['AUTO', null], ['scpion', null], ['OWON,HDS242,26190843,V11.0.0', null],
    ];
    for (const [reply, want] of cases) {
      mV._scpiFlavor = { volt: null, curr: null };
      mV._acProbeWanted = false;
      mV._lastSCPIMode = null;
      const got = mV._syncModeFromConfig(reply);
      check(`CONFigure ${JSON.stringify(reply)} → ${want}`,
        got === want && (want === null || mV._lastSCPIMode === want),
        `got ${got} / last=${mV._lastSCPIMode}`);
    }
    check('qualifier-less voltage queues a flavor probe',
      mV._syncModeFromConfig('20V') === 'DCV' && mV._acProbeWanted === true);
    check('qualified voltage does not queue a probe',
      (mV._syncModeFromConfig('VOLTage AC') === 'ACV') && mV._acProbeWanted === false);
  }
  {
    // B) end-to-end: knob Ω → range-style '20V' echo (no qualifier) → DCV
    //    shows; SELECT→AC with no qualifier → flavor probe via labeled
    //    :READ? ('Va=…') upgrades to ACV; further qualifier-less syncs keep
    //    AC (no DCV flapping)
    class MockRangeEchoUSB extends MockUSBMeter {
      constructor() { super(); this.stage = 'ohm'; }
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('3.30');
        else if (cmd === ':DMM:CONFigure?') {
          if (this.stage === 'ohm') this.reply('RESistance');
          else if (this.stage === 'dcv') this.reply('20V');
          else this.reply('VOLTage'); // SELECT pressed — echo lost the qualifier
        } else if (cmd === ':READ?') {
          this.reply(this.stage === 'acv' ? 'Va=230.0V' : 'V=3.30V');
        }
      }
    }
    const reDev = new MockRangeEchoUSB();
    installUSB(reDev);
    const mR = new Multimeter();
    mR._handshakeFirstMs = 200;
    mR._handshakeNextMs = 100;
    mR._confSyncMs = 240;
    mR._confProvenMs = 240;
    mR._confQueryTimeoutMs = 150;
    mR.setPollInterval(80);
    const modesR = [];
    mR.on('reading', r => modesR.push(r.mode));
    const okR = await mR.connect();
    check('range-echo meter connected', okR === true);
    await sleep(1200);
    check('OHM shown', modesR.some(md => md === 'OHM'), modesR.join(','));
    // knob → V position; firmware echoes range-style '20V' (no qualifier)
    reDev.stage = 'dcv';
    const t0 = Date.now();
    await sleep(1400);
    check(`Ω→DCV via range-style echo (v6.0.23 bug), shown in ${Date.now() - t0}ms`,
      modesR.some(md => md === 'DCV'), modesR.join(','));
    // SELECT → AC; echo 'VOLTage' has no qualifier — labeled probe resolves
    reDev.stage = 'acv';
    await sleep(1800);
    check('AC shown via flavor probe (Va label)', modesR.some(md => md === 'ACV'),
      modesR.join(','));
    const acIdx = modesR.indexOf('ACV');
    await sleep(1200);
    check('AC persists — no DCV flap on qualifier-less syncs',
      !modesR.slice(acIdx + 1).includes('DCV'), modesR.join(','));
    await mR.disconnect();
  }
  {
    // C) explicit qualifier: SELECT→AC reflects on the next CONFigure sync
    //    with no probe round-trip
    class MockQualifiedUSB extends MockUSBMeter {
      constructor() { super(); this.ac = false; }
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('230.0');
        else if (cmd === ':DMM:CONFigure?') this.reply(this.ac ? 'VOLTage AC' : 'VOLTage DC');
        else if (cmd === ':READ?') this.reply('V=230.0V');
      }
    }
    const qDev = new MockQualifiedUSB();
    installUSB(qDev);
    const mQ = new Multimeter();
    mQ._handshakeFirstMs = 200;
    mQ._handshakeNextMs = 100;
    mQ._confSyncMs = 240;
    mQ._confProvenMs = 240;
    mQ._confQueryTimeoutMs = 150;
    mQ.setPollInterval(80);
    const modesQ = [];
    mQ.on('reading', r => modesQ.push(r.mode));
    const okQ = await mQ.connect();
    check('qualified meter connected', okQ === true);
    await sleep(1000);
    check('DCV shown', modesQ.some(md => md === 'DCV'), modesQ.join(','));
    qDev.ac = true;
    const tQ = Date.now();
    await sleep(1200);
    check(`SELECT→AC shows within ${Date.now() - tQ}ms of the sync`,
      modesQ.some(md => md === 'ACV'), modesQ.join(','));
    check('no flavor probe needed for qualified echoes', mQ._acProbeWanted === false);
    await mQ.disconnect();
  }

  /* ── 12. v6.0.24 — scope module: OWON HDS via WebUSB bulk (Mirko: the
     Oscilloscope CONNECT popup only showed his keyboard/mouse — the HDS is
     a raw bulk device and was in neither the WebUSB filters nor the serial
     picker). */
  console.log('12) v6.0.24 — scope module HDSBulkDriver (chooser + capture + recovery)');
  {
    class MockHDSScope {
      constructor() {
        this.vendorId = 0x5345;
        this.productId = 0x1234;
        this.opened = false;
        this.openCount = 0;
        this._rx = [];
        this.commands = [];
        this.failNextTransferIn = false;
        this.wave = '0.1,0.2,0.3,-0.4';
      }
      async open() { this.openCount++; this.opened = true; }
      async close() { this.opened = false; }
      async selectConfiguration() { }
      async claimInterface() { }
      async transferOut(ep, data) {
        const cmd = new TextDecoder().decode(data).trim();
        this.commands.push(cmd);
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':WAV:DATA?') this.reply(this.wave);
        return { status: 'ok' };
      }
      reply(str) { this._rx.push(new TextEncoder().encode(str + '\r\n')); }
      replySplit(a, b) {
        this._rx.push(new TextEncoder().encode(a));
        this._rx.push(new TextEncoder().encode(b));
      }
      async transferIn() {
        if (this.failNextTransferIn) { this.failNextTransferIn = false; throw new Error('link dead'); }
        if (this._rx.length) {
          const data = this._rx.shift();
          return { status: 'ok', data: new DataView(data.buffer, data.byteOffset, data.byteLength) };
        }
        await sleep(5);
        return { status: 'ok', data: new DataView(new ArrayBuffer(0)) };
      }
    }

    const { Oscilloscope, HDSBulkDriver } = require('./oscilloscope.js');
    check('HDSBulkDriver matches 5345:1234', HDSBulkDriver.matches({ vendorId: 0x5345, productId: 0x1234 }));
    check('HDSBulkDriver rejects other VIDs', !HDSBulkDriver.matches({ vendorId: 0x04B4, productId: 0x6022 }));

    // A) the chooser must OFFER the HDS and the connection must land on it
    const scopeDev = new MockHDSScope();
    let lastFilters = null;
    navigator.usb = {
      getDevices: async () => [scopeDev],
      requestDevice: async (opts) => { lastFilters = opts && opts.filters; return scopeDev; },
      addEventListener: () => { },
    };
    const osc = new Oscilloscope();
    osc.on('error', e => console.log('   [scope error]', e.message));
    const ok = await osc.connect();
    check('scope module connects to the HDS via WebUSB', ok === true);
    check('chooser filters include the HDS VID:PID',
      lastFilters && lastFilters.some(f => f.vendorId === 0x5345 && f.productId === 0x1234),
      lastFilters && JSON.stringify(lastFilters));
    check('routed to the hds bulk driver', osc._driver === 'hds');
    check('IDN handshake named the model', osc._hds.model.includes('HDS242'), osc._hds.model);
    const wf = await osc.capture(0.001);
    check('capture produced a waveform via :WAV:DATA?',
      wf && wf.driver === 'hds' && wf.ch1.length === 4 && Math.abs(wf.ch1[1] - 0.2) < 1e-5,
      wf && `${wf.driver} n=${wf.ch1.length}`);
    check('scope configure commands sent',
      scopeDev.commands.some(c => c.startsWith(':WAV:POIN')) && scopeDev.commands.includes(':SING'));
    await osc.disconnect();
    check('device released on disconnect', scopeDev.opened === false);

    // B) split bulk packets reassemble into one reply
    const dev2 = new MockHDSScope();
    navigator.usb = { getDevices: async () => [dev2], requestDevice: async () => dev2, addEventListener: () => { } };
    const osc2 = new Oscilloscope();
    osc2.on('error', e => console.log('   [scope error]', e.message));
    await osc2.connect();
    dev2.replySplit('0.5,0.', '6,0.7\n');  // one :WAV:DATA? line in two packets
    const wf2 = await osc2.capture(0.001);
    check('split bulk packets reassemble', wf2 && wf2.ch1.length === 3 && Math.abs(wf2.ch1[2] - 0.7) < 1e-5,
      wf2 && `n=${wf2.ch1.length}`);
    await osc2.disconnect();

    // C) firmware link drop → self-heal on the fast retry path
    const dev3 = new MockHDSScope();
    navigator.usb = { getDevices: async () => [dev3], requestDevice: async () => dev3, addEventListener: () => { } };
    const osc3 = new Oscilloscope();
    const evts3 = [];
    osc3.on('connected', e => evts3.push(e));
    osc3.on('disconnected', () => evts3.push({ lost: true }));
    osc3.on('error', e => console.log('   [scope error]', e.message));
    await osc3.connect();
    osc3._hds._retryDelayMs = 20;
    dev3.failNextTransferIn = true;
    await sleep(400);
    check('HDS link drop self-heals (reconnected event)',
      evts3.some(e => e.reconnected === true) && osc3.connected === true,
      JSON.stringify(evts3));
    await osc3.disconnect();
  }

  /* ── 13. v6.0.25 — Mirko round 3: "when i select AC/DC it stay stuck in
     the last mode selected (cap/res)". An unmapped-but-nonempty CONFigure
     reply was silently ignored, so the display kept the last mapped mode;
     and once :READ? probing had been disabled by 3 timeouts nothing could
     ever recover it. Now an unmapped reply queues a labeled :READ? probe
     (the reading's function label settles the mode), a disabled probe
     re-arms with a bounded budget, and OL probe replies stop the queue. */
  console.log('13) v6.0.25 — unmapped CONFigure echo: labeled rescue probe, re-arm, OL bound');
  {
    // A) end-to-end: CAP → knob to V + SELECT→AC, CONFigure replies 'AUTO'
    //    (names no function) — the labeled :READ? must carry ACV
    class MockAutoEchoUSB extends MockUSBMeter {
      constructor() { super(); this.stage = 'cap'; }
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('3.30');
        else if (cmd === ':DMM:CONFigure?') {
          if (this.stage === 'cap') this.reply('CAPacitance');
          else this.reply('AUTO'); // unmapped spelling — names no function
        } else if (cmd === ':READ?') {
          this.reply(this.stage === 'acv' ? 'Va=230.0V' : 'V=3.30V');
        }
      }
    }
    const aDev = new MockAutoEchoUSB();
    installUSB(aDev);
    const mA = new Multimeter();
    mA._handshakeFirstMs = 200;
    mA._handshakeNextMs = 100;
    mA._confSyncMs = 240;
    mA._confProvenMs = 240;
    mA._confQueryTimeoutMs = 150;
    mA.setPollInterval(80);
    const modesA = [];
    mA.on('reading', r => modesA.push(r.mode));
    const okA = await mA.connect();
    check('auto-echo meter connected', okA === true);
    await sleep(1200);
    check('CAP shown first', modesA.some(md => md === 'CAP'), modesA.join(','));
    aDev.stage = 'acv';
    const tA = Date.now();
    await sleep(2000);
    check(`unmapped echo rescued by labeled probe — ACV in ${Date.now() - tA}ms, not stuck on CAP`,
      modesA.some(md => md === 'ACV'), modesA.join(','));
    check('mode probe logged for the unmapped echo',
      mA.getDebugLog().some(l => /mode probe :READ\? → ACV/.test(l)));
    await mA.disconnect();
  }
  {
    // B) direct semantics — what the last CONFigure reply lacked, and the
    //    time-based (never session-long) probe pause
    const mP = new Multimeter();
    mP._syncModeFromConfig('AUTO');
    check('unmapped reply is flagged (no function named)', mP._modeProbeWanted === true);
    mP._syncModeFromConfig('CAPacitance');
    check('mapped reply clears the flag', mP._modeProbeWanted === false);
    mP._probeDullStreak = 3;
    mP._syncModeFromConfig('AUTO');
    check('an OL streak does not silence later unmapped replies', mP._modeProbeWanted === true);
    const mR2 = new Multimeter();
    mR2._readProbeDisabled = true;
    mR2._probePauseUntil = Date.now() + 400;
    check('paused probe stays quiet inside its backoff', mR2._probeDue() === false);
    await sleep(500);
    check('…and re-arms by itself once the backoff elapsed (v6.0.25: 3 re-arms per session, then dead)',
      mR2._probeDue() === true && mR2._readProbeDisabled === false);
    mR2._probeAt = Date.now();
    check('trials keep a gap so readings run in between', mR2._probeDue() === false);
  }
  {
    // C) CONFigure permanently unmapped + :READ? replies OL — probes must
    //    stop re-queueing after 3 uninformative replies; readings keep flowing
    class MockAutoOLUSB extends MockUSBMeter {
      _enqueue(cmd) {
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') this.reply('3.30');
        else if (cmd === ':DMM:CONFigure?') this.reply('AUTO');
        else if (cmd === ':READ?') this.reply('OL');
      }
    }
    const oDev = new MockAutoOLUSB();
    installUSB(oDev);
    const mO = new Multimeter();
    mO._handshakeFirstMs = 200;
    mO._handshakeNextMs = 100;
    mO._confSyncMs = 240;
    mO._confProvenMs = 240;
    mO._confQueryTimeoutMs = 150;
    mO.setPollInterval(80);
    let oReadings = 0;
    mO.on('reading', () => oReadings++);
    const okO = await mO.connect();
    check('auto+OL meter connected', okO === true);
    await sleep(2500);
    check('OL probe replies counted to the bound', mO._probeDullStreak >= 3, `streak=${mO._probeDullStreak}`);
    check('probe throttled at the bound (paused, not banned)', mO._readProbeDisabled === true);
    check('readings keep flowing through the OL probes', oReadings >= 5, `got ${oReadings}`);
    await mO.disconnect();
  }

  /* ── 14. v6.0.26 — Mirko round 4: "if I'm in RESISTANCE and press DC, the
     software displays the DC value, but the icon in the upper-right corner
     still shows resistance … the same happens with CAP and CONT. Switching
     DC/AC doesn't work. Sometimes a SHORT alert appears underneath the
     value."
     Root cause: OWON's Multimeter SCPI document defines ':READ?' as
     '<function> <value><unit>' — 'DCV 0.300000V' — and on this firmware it is
     the ONLY reply that names the AC/DC state. The parser had rejected that
     shape since v6.0.18, so every mode rescue of v6.0.23–25 was discarded as
     unparseable, and the rescue probe had session-long dead ends on top. */
  console.log('14) v6.0.26 — documented :READ? shape, labeled lane, no dead-end mode tracking');
  {
    // A) parser — OWON's documented '<function> <value><unit>' shapes
    const mD = new Multimeter();
    const cases = [
      ['DCV 0.300000V', 0.3, 'DCV', 'V', '300 mV'],
      ['ACV 230.0V', 230, 'ACV', 'V', '230 V'],
      ['DCA 1.500A', 1.5, 'DCA', 'A', '1.5 A'],
      ['ACA 125.0mA', 0.125, 'ACA', 'A', '125 mA'],
      ['RES 4.7000E+03Ω', 4700, 'OHM', 'Ω', '4.7 kΩ'],
      ['DIOD 0.578000V', 0.578, 'DIODE', 'V', '578 mV'],
      ['BEEP 0.001Ω', 0.001, 'CONT', 'Ω', '1 mΩ'],
      ['CAP 2.2500E-07F', 2.25e-7, 'CAP', 'F', '225 nF'],
      ['FREQ 60.96kHz', 60960, 'FREQ', 'Hz', '60.96 kHz'],
      ['TEMP 25.5°C', 25.5, 'TEMP', '°C', '25.5 °C'],
      // coupling word + unit names the family
      ['DC 0.300000V', 0.3, 'DCV', 'V', '300 mV'],
      ['AC 0.300000V', 0.3, 'ACV', 'V', '300 mV'],
      ['DC 1.5A', 1.5, 'DCA', 'A', '1.5 A'],
      // other spellings seen in OWON gear
      ['VDC 3.30V', 3.3, 'DCV', 'V', '3.3 V'],
      ['VAC 230V', 230, 'ACV', 'V', '230 V'],
      ['V DC 3.30V', 3.3, 'DCV', 'V', '3.3 V'],
      ['V AC 230V', 230, 'ACV', 'V', '230 V'],
      ['Diode 0.578V', 0.578, 'DIODE', 'V', '578 mV'],
      ['Continuity 0.5Ω', 0.5, 'CONT', 'Ω', '500 mΩ'],
      ['Resistance 470Ω', 470, 'OHM', 'Ω', '470 Ω'],
      ['Capacitance 225nF', 2.25e-7, 'CAP', 'F', '225 nF'],
      // function word with no unit
      ['DCV 0.3', 0.3, 'DCV', 'V', '300 mV'],
      ['ACV 0.3', 0.3, 'ACV', 'V', '300 mV'],
      ['BEEP 0.001', 0.001, 'CONT', 'Ω', '1 mΩ'],
      // overload that names its function
      ['ACV OL', Infinity, 'ACV', 'V', 'OL'],
    ];
    for (const [input, val, mode, unit, display] of cases) {
      mD._lastSCPIMode = null;
      const r = mD._parseOWONHDS(input);
      const valOk = val === Infinity ? (r && r.ol === true)
        : (r && Math.abs(r.value - val) <= Math.abs(val) * 1e-9 + 1e-15);
      check(`${input} → ${mode}`, valOk && r.mode === mode && r.unit === unit,
        r ? `got ${r.value} ${r.mode} ${r.unit}` : 'null');
      check('   display "' + display + '"', r && r.display === display, r && `got "${r.display}"`);
      check('   stamped as meter-confirmed', r && r.labeled === true && r.modeAt === r.timestamp);
    }
    mD._lastSCPIMode = 'TEMP';
    const bare = mD._parseOWONHDS('3.280');
    check('bare number still keeps the last mode, flagged as inherited',
      bare.mode === 'TEMP' && bare.labeled === false);
    for (const bad of ['scpion', 'OWON,HDS242,26190843,V11.0.0', '', '---', 'V=', ':READ? lol', 'VOLTage DC']) {
      check(`"${bad}" still rejected as a reading`, mD._parseOWONHDS(bad) === null);
    }
  }
  {
    // Mirko's HDS242 (V11 firmware), after the pyusb reference for this
    // family: ':DMM:MEAS?' is a bare base-unit number; ':READ?' answers only
    // after the next conversion; ':DMM:CONFigure?' names every function
    // except the AC/DC ones.
    const V11 = {
      res:   { meas: '4700',   conf: 'RESistance',  doc: 'RES 4.7000E+03Ω', eq: 'R=4.700kΩ' },
      cap:   { meas: '5.02E-8', conf: 'CAPacitance', doc: 'CAP 5.0200E-08F', eq: 'C=50.20nF' },
      cont:  { meas: '0',      conf: 'CONTinuity',  doc: 'BEEP 0.000000Ω',  eq: 'BEEP=0.000Ω' },
      dcv:   { meas: '0.0003', conf: null,          doc: 'DCV 3.0000E-04V', eq: 'V=0.3000mV' },
      acv:   { meas: '0.0012', conf: null,          doc: 'ACV 1.2000E-03V', eq: 'Va=1.200mV' },
    };
    class MockV11USB extends MockUSBMeter {
      // opts.fn: meter function · opts.style: ':READ?' shape ('doc' | 'eq')
      // opts.vConf: CONFigure in the AC/DC states (null = silent, 'AUTO' = token
      // naming no function) · opts.readDelay: ':READ?' blocks until the next
      // conversion · opts.readDead: ':READ?' never answers
      constructor(opts = {}) {
        super();
        this.fn = opts.fn || 'res';
        this.style = opts.style || 'doc';
        this.vConf = opts.vConf === undefined ? null : opts.vConf;
        this.readDelay = opts.readDelay || 0;
        this.readDead = !!opts.readDead;
      }
      _enqueue(cmd) {
        const st = V11[this.fn];
        const conf = (this.fn === 'dcv' || this.fn === 'acv') ? this.vConf : st.conf;
        if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
        else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
        else if (cmd === ':DMM:MEAS?') { this.measCount = (this.measCount || 0) + 1; this.reply(st.meas); }
        else if (cmd === ':DMM:CONFigure?') { if (conf) this.reply(conf); }
        else if (cmd === ':READ?') {
          this.readCount = (this.readCount || 0) + 1;
          if (!this.readDead) setTimeout(() => this.reply(st[this.style]), this.readDelay);
        }
      }
    }
    const tuneV11 = (m) => {
      m._handshakeFirstMs = 200;
      m._handshakeNextMs = 100;
      m._confSyncMs = 240;
      m._confProvenMs = 240;
      m._confQueryTimeoutMs = 150;
      m._probeTimeoutMs = 400;
      m._probeGapMs = 0;
      m._confRetryMs = 1000;
      m.setPollInterval(80);
    };
    // Press a key on the meter and wait for the label to follow
    const pressKey = async (rs, dev, fn, want, label, ms = 1500) => {
      const from = rs.length;
      const t0 = Date.now();
      dev.fn = fn;
      await sleep(ms);
      const seen = rs.slice(from);
      const idx = seen.findIndex(r => r.mode === want);
      check(`${label} → ${want}`, idx >= 0 && seen[seen.length - 1].mode === want,
        seen.map(r => r.mode).join(','));
      return { seen, idx, t0 };
    };

    // B) end-to-end: the exact sequences from the report, CONFigure silent
    //    in the AC/DC states, ':READ?' slow (~1 s conversion) + documented shape
    for (const [style, vConf, tag] of [['doc', null, 'documented shape, CONFigure silent'],
                                        ['eq', 'AUTO', 'Va= shape, CONFigure unmapped']]) {
      const dev = new MockV11USB({ fn: 'res', readDelay: 120, style, vConf });
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      const rs = [];
      m.on('reading', r => rs.push({ ...r, at: Date.now() }));
      const ok = await m.connect();
      check(`V11 meter connected (${tag})`, ok === true);
      await sleep(800);
      check('RESISTANCE named by CONFigure → OHM',
        rs.length > 2 && rs[rs.length - 1].mode === 'OHM', rs.map(r => r.mode).join(','));
      check('the opening reading is not issued until CONFigure has named the function',
        rs[0] && rs[0].mode === 'OHM' && rs[0].modeAt > 0 && !rs.some(r => r.mode !== 'OHM'),
        rs.slice(0, 4).map(r => `${r.mode}@${r.modeAt}`).join(' '));

      let p = await pressKey(rs, dev, 'dcv', 'DCV', 'DC key from RESISTANCE');
      check(`…label follows within ~1 s (${p.seen[p.idx] && p.seen[p.idx].at - p.t0}ms, was stuck on OHM)`,
        p.idx >= 0 && p.seen[p.idx].at - p.t0 < 1100);
      check('…unit under the value switches Ω → V',
        p.seen[p.idx] && p.seen[p.idx].unit === 'V' && /uV/.test(p.seen[p.idx].display),
        p.seen[p.idx] && p.seen[p.idx].display);
      p = await pressKey(rs, dev, 'acv', 'ACV', 'DC/AC key → AC');
      check('…AC reads in volts', p.idx >= 0 && p.seen[p.idx].unit === 'V');
      p = await pressKey(rs, dev, 'cap', 'CAP', 'CAP key');
      p = await pressKey(rs, dev, 'dcv', 'DCV', 'DC key from CAP');
      p = await pressKey(rs, dev, 'cont', 'CONT', 'CONT key');
      p = await pressKey(rs, dev, 'dcv', 'DCV', 'DC key from CONT');
      check('…no reading stays tagged CONT once the DC reading lands',
        p.idx >= 0 && p.seen.slice(p.idx).every(r => r.mode !== 'CONT'));
      check('…and no DC value is ever issued tagged CONT (held back until the meter names DC)',
        p.idx >= 0 && !p.seen.slice(0, p.idx).some(r => Math.abs(r.value - 0.0003) < 1e-12),
        p.seen.slice(0, p.idx).map(r => `${r.mode}=${r.value}`).join(','));
      check('…the stale CONT-tagged window is short (no lasting false SHORT)',
        p.idx >= 0 && p.idx < 8, `stale readings: ${p.idx}`);
      await m.disconnect();

      // Closing BS while the meter is on AC and reopening it: the label must
      // not stay on the DCV default.
      const dev2 = new MockV11USB({ fn: 'acv', readDelay: 120, style, vConf });
      installUSB(dev2);
      const m2 = new Multimeter();
      tuneV11(m2);
      const rs2 = [];
      m2.on('reading', r => rs2.push(r));
      await m2.connect();
      await sleep(1500);
      check('reopen on AC: the very first reading is ACV — the DCV default is never shown (was all session)',
        rs2.length > 2 && rs2[0].mode === 'ACV' && !rs2.some(r => r.mode !== 'ACV'),
        rs2.map(r => `${r.mode}@${r.modeAt}`).join(' '));
      await m2.disconnect();
    }

    // C) ':READ?' dead + CONFigure silent: no source for the AC/DC label —
    //    readings must keep flowing (bounded stalls), and the probe must
    //    recover by itself when the firmware starts answering. v6.0.25 stayed
    //    dead for the whole session after 3 timeouts.
    {
      const dev = new MockV11USB({ fn: 'res', readDead: true });
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      m._trialTimeoutMs = 150;
      m._probeGapMs = 600;         // readings run between silent trials
      m._probePauseMs = 400;
      m._probePauseMaxMs = 800;
      const rs = [];
      m.on('reading', r => rs.push({ ...r, at: Date.now() }));
      await m.connect();
      await sleep(800);
      dev.fn = 'dcv';
      const from = rs.length;
      const trials0 = dev.readCount || 0;
      await sleep(2400);
      const seen = rs.slice(from);
      const trials = dev.readCount - trials0;
      check('readings keep flowing while :READ? is dead', seen.length >= 10, `got ${seen.length}`);
      check('dead probe was tried, then throttled (no hammering)',
        trials >= 3 && m.getDebugLog().some(l => /mode probe .*disabled/.test(l)), `trials=${trials}`);
      check('…and stays a small share of the polls', seen.length >= 3 * trials,
        `readings=${seen.length} trials=${trials}`);
      check('diagnostics say why the label is stale',
        m.getDebugLog().some(l => /mode probe .*disabled/.test(l)) &&
        m.getDebugLog().some(l => /CONFigure\? → timeout/.test(l)));
      check('stale label is marked unconfirmed while no source can name the function',
        seen.length > 0 && seen[seen.length - 1].modeAt === 0, `modeAt=${seen.length && seen[seen.length - 1].modeAt}`);
      dev.readDead = false;
      await sleep(1800);
      check(':READ? wakes up → DCV shown (v6.0.25: dead for the session)',
        rs[rs.length - 1].mode === 'DCV', rs.slice(-6).map(r => r.mode).join(','));
      await m.disconnect();
    }

    // D) a run of OL replies must not ban the probe: CONFigure never answers,
    //    probes open in CONT → ':READ?' says OL; then the DC key.
    {
      class MockOLOnly extends MockUSBMeter {
        constructor() { super(); this.fn = 'cont'; }
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') this.reply(this.fn === 'cont' ? 'OL' : '0.0003');
          else if (cmd === ':READ?') this.reply(this.fn === 'cont' ? 'OL' : 'DCV 3.0000E-04V');
        }
      }
      const dev = new MockOLOnly();
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      m._probeDullPauseMs = 200;
      m._probeDullPauseMaxMs = 400;
      const rs = [];
      m.on('reading', r => rs.push(r));
      await m.connect();
      await sleep(2000); // several OL replies — the probe throttles, it must not stop
      check('OL replies throttle the probe, they do not ban it',
        m._probeDullStreak >= 3 && rs[rs.length - 1].ol === true,
        `streak=${m._probeDullStreak}`);
      dev.fn = 'dcv';
      await sleep(1500);
      check('DC key after a run of OL replies still resolves (v6.0.25: _probeOls lock-out)',
        rs[rs.length - 1].mode === 'DCV', rs.slice(-5).map(r => r.mode).join(','));
      await m.disconnect();
    }

    // E) fast lane: on-demand mode confirmation (the display asks before it
    //    raises a SHORT/rail hint on a reading whose tag may be stale)
    {
      class MockResUSB extends MockUSBMeter {
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') this.reply('0.0003');
          else if (cmd === ':DMM:CONFigure?') { this.confCount = (this.confCount || 0) + 1; this.reply('CONTinuity'); }
        }
      }
      const dev = new MockResUSB();
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      m.setPollInterval(600);       // slow enough that no natural tick lands inside the check
      m._confProvenMs = 5000;
      const rs = [];
      m.on('reading', r => rs.push({ ...r, at: Date.now() }));
      await m.connect();
      await sleep(700);
      check('CONT named by CONFigure → fast lane', rs.length > 0 && rs[rs.length - 1].mode === 'CONT');
      await sleep(650);             // let the in-flight poll finish
      const c0 = dev.confCount;
      const n0 = rs.length;
      const tReq = Date.now();
      m.requestModeSync();
      await sleep(250);
      const got = rs.slice(n0);
      check('requestModeSync asks CONFigure right away', dev.confCount >= c0 + 1, `conf ${c0} → ${dev.confCount}`);
      check('…and re-issues the current reading stamped with the fresh confirmation',
        got.some(r => r.modeAt >= tReq - 5 && r.mode === 'CONT'),
        got.map(r => `${r.mode}@${r.modeAt - tReq}`).join(' '));
      check('…rate-limited: a second request inside the window is a no-op', (() => {
        const c1 = dev.confCount;
        m.requestModeSync();
        return dev.confCount === c1;
      })());
      await m.disconnect();
    }

    // F) answers that land in another query's slot
    {
      const mF = new Multimeter();
      mF._lastSCPIMode = 'OHM';
      mF._confMode = 'OHM';
      mF._confQualified = true;
      const rsF = [];
      mF.on('reading', r => rsF.push(r));
      const lateRead = { slow: true, conf: false };  // a ':READ?' had timed out before this line
      const lateConf = { slow: false, conf: true };  // a CONFigure query had timed out before this line
      check('late labeled reply is used as a reading, not read as a CONFigure echo',
        mF._adoptConfigReply('DCV 3.0000E-04V', false, lateRead) === null && rsF.length === 1 &&
        rsF[0].mode === 'DCV' && mF._lastSCPIMode === 'DCV');
      check('…CONFigure counts as unanswered (its own reply never came)',
        mF._confResolves() === false);
      rsF.length = 0;
      check('echo carrying a value is an echo, not a duplicate reading',
        mF._adoptConfigReply('VOLTage DC,+3.2800E+00', false) === 'DCV' && rsF.length === 0 &&
        mF._confResolves() === true);
      rsF.length = 0;
      check('a named overload in that slot is the late reading too (AC key, open leads)',
        mF._adoptConfigReply('ACV OL', false, lateRead) === null && rsF.length === 1 &&
        rsF[0].mode === 'ACV' && rsF[0].ol === true && mF._confResolves() === false,
        `${rsF.length} readings, resolves=${mF._confResolves()}`);
      check('…and confirms the function — it does not throttle the labeled lane',
        mF._labeledOk === true && mF._readProbeDisabled === false && mF._probeDullStreak === 0,
        `labeledOk=${mF._labeledOk} paused=${mF._readProbeDisabled} dull=${mF._probeDullStreak}`);
      mF._lastPolledMode = null;
      check('a real echo still maps and resolves',
        mF._adoptConfigReply('RESistance', false) === 'OHM' && mF._confResolves() === true);
      check('…also when it is the late answer of a timed-out CONFigure query',
        mF._adoptConfigReply('CAPacitance', false, lateConf) === 'CAP' && mF._confResolves() === true);
      // the meter reads one function, CONFigure claims another: trust the reading
      mF._lastPolledMode = 'ACV';
      mF._labeledAt = Date.now();
      mF._confResolvedAt = Date.now() - 1000; // …and it is newer than the last reply that named a function
      mF._adoptConfigReply('VOLTage DC', false);
      check('CONFigure contradicting a recent labeled reading does not take over',
        mF._confResolves() === false && mF._lastSCPIMode === 'ACV');
      mF._labeledAt = Date.now() - 10000;
      check('…but a stale one (labeled lane long gone) no longer vetoes',
        mF._adoptConfigReply('VOLTage DC', false) === 'DCV' && mF._confResolves() === true);
      // …so does one older than a CONFigure reply that named a function since:
      // the fast lane has been running, the labeled reading is history
      mF._lastPolledMode = 'OHM';
      mF._labeledAt = Date.now() - 500;
      check('a labeled reading from before the fast lane took over is no veto either',
        mF._adoptConfigReply('CAPacitance', false) === 'CAP' && mF._confResolves() === true);
      // CONFigure query timeout follows the firmware's own answer speed
      const mT = new Multimeter();
      check('CONFigure timeout: the full maximum until the firmware showed its speed',
        mT._confTimeout() === 600);
      mT._noteConfReply(15); mT._noteConfReply(40);
      check('…then a margin over the slowest reply seen (was a flat 600 ms per silent state)',
        mT._confTimeout() === 310, `got ${mT._confTimeout()}`);
      mT._noteConfReply(900); // a very late (adopted) answer widens it again
      check('…and widens again when an answer turns out to be slow', mT._confTimeout() === 600);
      mT._confQueryTimeoutMs = 150;
      check('…never above the configured maximum', mT._confTimeout() === 150);
    }

    // G) an answer nobody can read is logged verbatim — next bug report
    //    carries the exact string (the LOG button)
    {
      class MockOddUSB extends MockUSBMeter {
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') this.reply('0.0003');
          else if (cmd === ':READ?') this.reply('FOO BAR BAZ');
        }
      }
      const dev = new MockOddUSB();
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      m._probeDullPauseMs = 200;
      m._probeDullPauseMaxMs = 400;
      await m.connect();
      await sleep(1600);
      check('unparseable :READ? reply is logged verbatim',
        m.getDebugLog().some(l => /unparsed :READ\? reply "FOO BAR BAZ"/.test(l)),
        m.getDebugLog().filter(l => /READ\?/.test(l)).join(' | '));
      await m.disconnect();
    }

    // H) CONFigure answers, but slower than its query timeout: the late echo
    //    lands in the next reading's slot. It must be adopted as the echo —
    //    not counted as garbage (5 of those used to rotate the dialect for good).
    {
      class MockSlowConfUSB extends MockUSBMeter {
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') this.reply('4700');
          else if (cmd === ':DMM:CONFigure?') {
            this.confCount = (this.confCount || 0) + 1;
            // quick at first (the timeout narrows to a margin over ~10 ms), then slower than that
            setTimeout(() => this.reply('RESistance'), this.confCount <= 3 ? 10 : 500);
          }
        }
      }
      const dev = new MockSlowConfUSB();
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      m._confQueryTimeoutMs = 600;   // the production maximum — this test is about how it narrows
      m._trialTimeoutMs = 100;
      const rs = [];
      m.on('reading', r => rs.push(r));
      await m.connect();
      await sleep(1000);             // first three CONFigure syncs, each answered in ~10 ms
      const narrowed = m._confTimeout();
      check('CONFigure timeout narrowed to a margin over the firmware’s own quick answers',
        narrowed >= 200 && narrowed <= 400, `got ${narrowed}`);
      await sleep(2400);             // the 4th answer takes 500 ms — past that narrowed timeout
      check('late CONFigure echo adopted — function resolved', m._confResolves() === true && m._lastSCPIMode === 'OHM',
        `resolves=${m._confResolves()} mode=${m._lastSCPIMode}`);
      check('…and the timeout widened so later syncs catch the answer in time', m._confTimeout() === 600,
        `got ${m._confTimeout()}`);
      check('…readings keep coming from the fast dialect (no garbage rotation)',
        m._scpiReadCmd === null && m._lastPollCmd === ':DMM:MEAS?' && rs.length >= 10,
        `cmd=${m._lastPollCmd} n=${rs.length}`);
      check('…and logged', m.getDebugLog().some(l => /late :DMM:CONFigure\? answer adopted/.test(l)));
      await m.disconnect();
    }

    // I) ':READ?' slower than a trial's timeout (the tester's meter blocks
    //    until its next conversion): the late answer still proves the labeled
    //    dialect works — it must not be written off as dead, even though a
    //    fast reading lands in between (production trial gap).
    {
      const dev = new MockV11USB({ fn: 'res', readDelay: 300 });
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      m._trialTimeoutMs = 120;       // shorter than the 300 ms ':READ?' answer
      m._probeTimeoutMs = 600;
      m._probeGapMs = 1500;          // production gap: a fast reading lands before the late answer
      const rs = [];
      m.on('reading', r => rs.push(r));
      await m.connect();
      await sleep(700);
      dev.fn = 'dcv';
      const t0 = Date.now();
      await sleep(1800);
      const first = rs.find(r => r.timestamp >= t0 && r.mode === 'DCV');
      check('slow :READ? is recognized from its late answer → labeled lane',
        m._labeledOk === true && rs[rs.length - 1].mode === 'DCV',
        `labeledOk=${m._labeledOk} last=${rs[rs.length - 1].mode}`);
      check(`…label follows in ${first ? first.timestamp - t0 : 'NEVER'}ms`, !!first && first.timestamp - t0 < 1300);
      const since = first ? rs.indexOf(first) : rs.length;
      check('…no reading falls back to the old tag once the labeled lane is up',
        rs.slice(since).every(r => r.mode === 'DCV') && rs.slice(since).filter(r => r.labeled).length >= 2,
        rs.slice(since).map(r => `${r.mode}${r.labeled ? '' : '*'}`).join(','));
      await m.disconnect();
    }

    // J) labeled replies that stop naming a function are no reason to stay on
    //    the slow lane
    {
      class MockHalfLabeledUSB extends MockUSBMeter {
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') { this.measCount = (this.measCount || 0) + 1; this.reply('0.0003'); }
          else if (cmd === ':READ?') {
            this.readCount = (this.readCount || 0) + 1;
            this.reply(this.readCount <= 3 ? 'DCV 3.0000E-04V' : '3.0000E-04'); // label disappears
          }
        }
      }
      const dev = new MockHalfLabeledUSB();
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      m._probeDullPauseMs = 4000;    // long enough to observe the fallback
      const rs = [];
      m.on('reading', r => rs.push(r));
      await m.connect();
      await sleep(900);              // 3 labeled replies → labeled lane
      check('labeled lane taken while replies name the function', m._labeledOk === true && rs.some(r => r.labeled));
      await sleep(900);              // replies went bare → back to the fast dialect
      check('…and given up once they stop naming it (no slow lane for nothing)',
        m._labeledOk === false && m._readProbeDisabled === true && m._lastPollCmd === ':DMM:MEAS?',
        `labeledOk=${m._labeledOk} paused=${m._readProbeDisabled} cmd=${m._lastPollCmd}`);
      check('…readings keep flowing', rs.length >= 8, `got ${rs.length}`);
      await m.disconnect();
    }

    // K) the AC key with open leads: ':READ?' answers 'ACV OL'. The overload
    //    carries the function word, so it confirms AC like any labeled reply —
    //    it must not count as "names no function", throttle the labeled lane
    //    and leave the AC label dimmed
    {
      class MockAcOpenUSB extends MockUSBMeter {
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') this.reply('OL');
          else if (cmd === ':READ?') this.reply('ACV OL');
          // ':DMM:CONFigure?' stays silent in the AC/DC states
        }
      }
      installUSB(new MockAcOpenUSB());
      const m = new Multimeter();
      tuneV11(m);
      m._probeDullPauseMs = 200;   // a throttle would show within the window
      m._probeDullPauseMaxMs = 400;
      const rs = [];
      m.on('reading', r => rs.push(r));
      await m.connect();
      await sleep(2500);
      const last = rs[rs.length - 1];
      check('open leads in AC: ACV, OL, and the label confirmed by the meter',
        rs.length > 4 && last.mode === 'ACV' && last.ol === true && last.labeled === true &&
        last.modeAt > 0,
        `${rs.length} readings, last ${last.mode}/OL=${last.ol}/labeled=${last.labeled}/modeAt=${last.modeAt}`);
      check('…the labeled lane stays on — an overload that names the function is no reason to throttle it',
        m._labeledOk === true && m._readProbeDisabled === false && m._probeDullStreak === 0,
        `labeledOk=${m._labeledOk} paused=${m._readProbeDisabled} dull=${m._probeDullStreak}`);
      check('…and the label is still confirmed after seconds of OL (not dimmed as unconfirmed)',
        Date.now() - last.modeAt < 1500, `${Date.now() - last.modeAt}ms old`);
      check('…nothing throttled in the log',
        !m.getDebugLog().some(l => /names no function|silent 3/.test(l)),
        m.getDebugLog().filter(l => /mode probe/.test(l)).join(' | '));
      await m.disconnect();
    }

    // L) firmware whose ':DMM:MEAS?' is dead and whose ':READ?' answers BARE
    //    numbers (a shape the driver's own header lists): once that dialect is
    //    locked, CONFigure must still be asked — it never was, so the label
    //    stayed on whatever the opening sync had found, for the whole session
    {
      class MockSlowBareUSB extends MockUSBMeter {
        constructor() { super(); this.fn = 'res'; }
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') { /* dead on this firmware */ }
          else if (cmd === ':READ?') this.reply(this.fn === 'res' ? '4700' : '2.2500E-07');
          else if (cmd === ':DMM:CONFigure?') {
            this.confCount = (this.confCount || 0) + 1;
            this.reply(this.fn === 'res' ? 'RESistance' : 'CAPacitance');
          }
        }
      }
      const dev = new MockSlowBareUSB();
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      const rs = [];
      m.on('reading', r => rs.push(r));
      await m.connect();
      await sleep(1900);          // the dead fast dialect costs its 1 s timeout once
      check('locked :READ? dialect answering bare numbers: the function still comes from CONFigure',
        m._scpiReadCmd === ':READ?' && rs.length > 1 && rs[rs.length - 1].mode === 'OHM',
        `cmd=${m._scpiReadCmd} ${rs.slice(-4).map(r => r.mode).join(',')}`);
      dev.fn = 'cap';
      await sleep(1200);
      check('…and follows the meter (CONFigure used to be never asked again — stuck all session)',
        rs[rs.length - 1].mode === 'CAP' && /nF/.test(rs[rs.length - 1].display),
        rs.slice(-4).map(r => `${r.mode} ${r.display}`).join(' | '));
      m._confProvenMs = 5000;     // no cadence sync inside the next check
      await sleep(400);
      const c1 = dev.confCount;
      m.requestModeSync();
      await sleep(200);
      check('…the display\'s on-demand confirmation works on that dialect too',
        dev.confCount >= c1 + 1, `conf ${c1} → ${dev.confCount}`);
      await m.disconnect();
    }

    // M) the label follows the value quickly after a key press: a bare reading
    //    that jumped ≥1000× asks CONFigure at once instead of waiting out the
    //    cadence (1 s in production — plus a timeout in the silent state) —
    //    and when CONFigure is silent, the labeled ':READ?' goes out in the
    //    same tick, not at the next poll
    {
      const J = Multimeter._valueJump.bind(Multimeter);
      check('jump sniff: key-press-sized jumps only',
        J(null, 5) === false && J(4700, 0.0003) === true && J(0, 0.0003) === true &&
        J(0, 0) === false && J(5, Infinity) === true && J(Infinity, 5) === true &&
        J(Infinity, Infinity) === false && J(0.0012, 0.0003) === false &&
        J(1, 1000) === true && J(1, 999) === false && J(-3.3, 3.3) === false);
      class MockJumpUSB extends MockUSBMeter {
        constructor() { super(); this.fn = 'res'; this.confAt = []; this.readAt = []; }
        _enqueue(cmd) {
          if (cmd === '*IDN?') this.reply('OWON,HDS242,26190843,V11.0.0');
          else if (cmd === ':SCPI:DISP?') this.reply('scpiON');
          else if (cmd === ':DMM:MEAS?') this.reply({ res: '4700', cont: '0', dcv: '0.0003' }[this.fn]);
          else if (cmd === ':READ?') {
            this.readAt.push(Date.now());
            setTimeout(() => this.reply({ cont: 'BEEP 0.000000Ω', dcv: 'DCV 3.0000E-04V' }[this.fn]), 120);
          } else if (cmd === ':DMM:CONFigure?') {
            this.confAt.push(Date.now());
            const echo = { res: 'RESistance', cont: 'CONTinuity' }[this.fn];
            if (echo) setTimeout(() => this.reply(echo), 30);
          }
        }
      }
      const dev = new MockJumpUSB();
      installUSB(dev);
      const m = new Multimeter();
      m._handshakeFirstMs = 200;      // production cadence and timeouts otherwise
      m._handshakeNextMs = 100;
      m._confProvenMs = 2000;         // slower than the jump path, to tell them apart
      m._confQueryTimeoutMs = 300;
      m.setPollInterval(600);         // long enough that "at the next tick" would show
      const rs = [];
      m.on('reading', r => rs.push({ ...r, at: Date.now() }));
      await m.connect();
      await sleep(1500);              // RESISTANCE on the fast lane
      check('fast lane in RESISTANCE', rs[rs.length - 1].mode === 'OHM', rs.slice(-3).map(r => r.mode).join(','));
      const press = async (label) => {
        dev.fn = 'dcv';
        const t0 = Date.now();
        const n0 = rs.length;
        await sleep(1600);
        const seen = rs.slice(n0);
        const hit = seen.find(r => r.mode === 'DCV');
        check(`${label} → DCV follows the value quickly`,
          !!hit && hit.at - t0 < 1400, hit ? `${hit.at - t0}ms` : seen.map(r => r.mode).join(','));
        check('…value and label change together: no DC reading leaves the driver tagged with the old function',
          !seen.some(r => r.mode !== 'DCV' && Math.abs(r.value - 0.0003) < 1e-12),
          seen.map(r => `${r.mode}=${r.value}`).join(','));
        const conf = dev.confAt.find(t => t >= t0);
        check('…CONFigure asked right after the key press (not at the cadence)',
          !!conf && conf - t0 < 700, conf ? `${conf - t0}ms` : 'never');
        const read = dev.readAt.find(t => t >= t0);
        check('…and the labeled :READ? follows the silent CONFigure in the same tick',
          !!conf && !!read && read - conf < 450, conf && read ? `${read - conf}ms` : `conf=${conf} read=${read}`);
      };
      await press('DC key from RESISTANCE');
      dev.fn = 'cont';                // CONFigure names CONT again → back on the fast lane
      await sleep(1800);
      check('CONT named again after the labeled lane', rs[rs.length - 1].mode === 'CONT',
        rs.slice(-4).map(r => r.mode).join(','));
      await press('DC key from CONT');
      await m.disconnect();
    }

    // N) the previous session's last ':READ?' answer is still on the wire
    //    when BoardScope reconnects (that query blocks until the meter's next
    //    conversion — disconnect before it comes and it lands in the new
    //    session). It names the function the meter had THEN: it must neither
    //    be shown nor pass for a confirmation of anything.
    {
      const dev = new MockV11USB({ fn: 'acv', readDelay: 120 });
      installUSB(dev);
      const m = new Multimeter();
      tuneV11(m);
      const rs = [];
      m.on('reading', r => rs.push(r));
      await m.connect();
      await sleep(1500);
      check('connected on AC first', rs.length > 0 && rs[rs.length - 1].mode === 'ACV',
        rs.map(r => `${r.mode} ${r.display}`).join(','));
      await m.disconnect();
      dev.fn = 'dcv';                 // the meter's key changed while BoardScope was closed
      dev.reply('ACV 1.2000E-03V');   // the old session's late ':READ?' answer, still on the wire
      rs.length = 0;
      await m.connect();
      await sleep(2400);
      check('stale :READ? answer of the previous session is discarded',
        !rs.some(r => Math.abs(r.value - 0.0012) < 1e-12), rs.map(r => `${r.mode} ${r.display}`).join(','));
      check('…it did not pass for a confirmation: the first reading is the meter\'s current function',
        rs[0] && rs[0].mode === 'DCV' && rs[0].modeAt > 0 && !rs.some(r => r.mode !== 'DCV'),
        rs.map(r => `${r.mode}@${r.modeAt}`).join(' '));
      check('…and the LOG says so', m.getDebugLog().some(l => /stale reply discarded/.test(l)),
        m.getDebugLog().filter(l => /stale/.test(l)).join(' | '));
      await m.disconnect();
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
