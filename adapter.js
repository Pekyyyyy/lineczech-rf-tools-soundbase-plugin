// The lineczech RF Tools as a live-scan analyzer in SoundBase. The RF Tools
// (an RTL-SDR and a tinySA Ultra merged into one calibrated trace) runs in
// the PDA app on a Mac or headless on a Pi; this plugin finds it by address,
// sets its range and devices, starts and stops its scan, and hands each
// finished pass to SoundBase. The wire protocol is in driver/.
//
// With no PDA app, the plugin runs the RF Tools' engine itself: the device
// "RF Tools (this computer)" is `rftool serve` as a worker child process
// (driver/rftool-worker.js, docs/native-runtimes.md), talked to like any
// other RF Tools.

import { DEFAULT_PORT, RfToolClient, parseAddress, readStatus } from './driver/rftool-client.js';
import { RfToolWorker, resolveRuntime, usbPresent } from './driver/rftool-worker.js';

export const PRODUCT = 'plugin:lineczech-rftool/rftool';

/** How often the RF Tools is asked for news, and how long it may be silent before the device fails. Tests shorten these. */
export const timing = { pollMs: 1_000, failAfterMs: 15_000 };

// What the RF Tools' range takes (its RTL-SDR's tuning range; /api/range
// refuses anything else) and the narrowest range it scans
const MIN_HZ = 24_000_000;
const MAX_HZ = 1_766_000_000;
const MIN_SPAN_HZ = 2_000_000;
const NO_DATA = -9999; // in the RF Tools' traces (0.1 dB integers)
const EMPTY_DBM = -120; // a trace with no data at all

const SOURCES = [
  { id: 'both', label: 'RTL-SDR + tinySA (merged)' },
  { id: 'sdr', label: 'RTL-SDR only' },
  { id: 'tinysa', label: 'tinySA only' },
];
const CONTROLS = (cur) => [
  {
    id: 'source', type: 'dropdown', label: 'Scan with', default: cur.source, choices: SOURCES,
    help: 'Which of the RF Tools\'s devices sweep. **Merged** is the RTL-SDR\'s 25 kHz trace calibrated against the tinySA, which also checks suspected ghosts and fills in clipped hops. One device alone is faster.',
  },
  {
    id: 'scanControl', type: 'dropdown', label: 'Start and stop', default: 'soundbase',
    choices: [
      { id: 'soundbase', label: 'From SoundBase' },
      { id: 'rftool', label: 'On the RF Tools only' },
    ],
    help: '**From SoundBase**: starting the sweep here starts the RF Tools\'s continuous log, stopping it stops the log (only one SoundBase started). **On the RF Tools only**: SoundBase just shows the passes the RF Tools makes.',
  },
  {
    id: 'rangeFrom', type: 'dropdown', label: 'Range', default: 'soundbase',
    choices: [
      { id: 'soundbase', label: 'Set from SoundBase' },
      { id: 'rftool', label: 'The RF Tools\'s own' },
    ],
    help: '**Set from SoundBase**: the start and stop here become the RF Tools\'s scan range (snapped to its 25 kHz grid). Changing the range on the RF Tools afterwards still wins until it is set here again. **The RF Tools\'s own**: SoundBase follows whatever the RF Tools scans.',
  },
  {
    id: 'resolution', type: 'dropdown', label: 'Points', default: 'native',
    choices: [
      { id: 'native', label: 'Every 25 kHz bin' },
      { id: 'soundbase', label: 'SoundBase\'s point count (peak per point)' },
    ],
    help: 'The RF Tools always measures every 25 kHz. **Every bin** sends all of them (8960 for 470-694 MHz); the other choice sends the point count set here, each point the strongest bin it covers.',
  },
  {
    id: 'ghostCheck', type: 'checkbox', label: 'Ghost check', default: cur.ghostCheck,
    help: 'A second RTL-SDR pass at lower gain: intermodulation products the dongle makes itself drop more than the gain step and are flagged (and checked with the tinySA). Doubles the SDR\'s pass time.',
  },
  {
    id: 'tvSkip', type: 'checkbox', label: 'Skip TV channels', default: cur.tvSkip,
    help: 'The RTL-SDR skips 8 MHz channels the tinySA finds occupied by TV (the tinySA\'s level fills them in); a full sweep still runs now and then.',
  },
  {
    id: 'sdrGain', type: 'number', label: 'RTL-SDR gain', unit: 'dB', default: cur.sdrGain, min: 0, max: 50, step: 1,
    help: 'The RTL-SDR\'s tuner gain. A calibration belongs to one gain: run Calibrate on the RF Tools after changing it.',
  },
];
// controls that are the RF Tools' own settings: their state is the RF Tools'
const DEVICE_CONTROLS = {
  source: { key: 'scan.source', of: (s) => s.source ?? 'both' },
  ghostCheck: { key: 'sdr.two_gain', of: (s) => !!s.opts?.twoGain },
  tvSkip: { key: 'tv.skip', of: (s) => !!s.opts?.tvSkip },
  sdrGain: { key: 'sdr.gain_db', of: (s) => Number(s.opts?.gain ?? 30) },
};

/**
 * RF Tools at the addresses in the plugin settings (localhost by default).
 * Asks each one's status, which changes nothing, so it is safe every second.
 */
export async function discoverDevices(pluginConfig = {}) {
  const addrs = String(pluginConfig.addresses ?? 'localhost').split(',').map((a) => parseAddress(a)).filter(Boolean);
  // this computer's RF Tools engine, when there is one to run and an RTL-SDR
  // or tinySA on USB (or simulated ones); not opened here: the worker starts
  // when SoundBase opens the device
  const simulated = pluginConfig.simulate === true || process.env.SB_RFTOOL_MOCK === '1';
  const local = pluginConfig.local !== false && resolveRuntime(pluginConfig) && (simulated || usbPresent())
    ? [{ id: LOCAL_ID, name: 'RF Tools (this computer)', product: PRODUCT, transport: { kind: 'usb', path: 'RTL-SDR + tinySA' } }]
    : [];
  const found = await Promise.all(addrs.map(async ({ host, port }) => {
    const s = await readStatus(host, port);
    if (!s) return null;
    const where = whereOf(host, port);
    return {
      id: `net:${where}`, // stable: the address and nothing else
      name: `RF Tools (${where})`,
      product: PRODUCT,
      transport: { kind: 'network', host, port },
    };
  }));
  const seen = new Set();
  return [...local, ...found.filter((d) => d && !seen.has(d.id) && seen.add(d.id))];
}

export const LOCAL_ID = 'local:rftool';

export function createSpectrumAnalyzerAdapter(device, pluginConfig = {}) {
  return device.id === LOCAL_ID ? new LocalRfToolAdapter(device, pluginConfig) : new RfToolAdapter(device);
}

class RfToolAdapter {
  constructor(device) {
    this.address = device.id === LOCAL_ID ? null : addressOf(device);
    this.client = this.address ? new RfToolClient(this.address) : null;
    this.controls = null;
    this.effective = null;
    this.gridKey = '';
    this.requestedPoints = null;
    this.requestedStep = null;
    this.status = null;
    this.flags = [];
    this.sweeping = false;
    this.startedLog = false;
    this.loop = null;
    this.onFatal = null; // assigned by the shell
    this.onWarnings = null; // assigned by the shell (core 1.1)
    this.onEffectiveConfig = null; // assigned by the shell (SpectrumAnalyzer 1.1)
  }

  get where() {
    return whereOf(this.address.host, this.address.port);
  }

  identity() {
    return { manufacturer: 'lineczech', model: `RF Tools at ${this.where}`, firmware: '' };
  }

  async open() {
    let s;
    try {
      s = await this.client.status();
    } catch (err) {
      throw new Error(`No RF Tools answers at ${this.where}. Open the RF Tools (its web page must be on: cog menu, General) or run \`rftool --web log\`, and check the address. (${err.message})`);
    }
    if (s?.app && s.app !== 'rftool') throw new Error(`${this.where} is not an RF Tools instance`);
    this.status = s;
    this.controls = { scanControl: 'soundbase', rangeFrom: 'soundbase', resolution: 'native' };
    for (const [id, d] of Object.entries(DEVICE_CONTROLS)) this.controls[id] = d.of(s);
    this.#warn();
    return {
      capabilities: {
        minFrequencyHz: MIN_HZ,
        maxFrequencyHz: MAX_HZ,
        minStepHz: stepOf(s),
        controls: CONTROLS(this.controls),
      },
      identity: this.identity(),
    };
  }

  /** Range, devices and scan options onto the RF Tools, then what it settled on. */
  async applyConfig(cfg = {}) {
    const asked = cfg.controls ?? {};
    const next = { ...this.controls };
    for (const f of CONTROLS(this.controls)) {
      if (!(f.id in asked)) continue;
      // null is a value, "auto" (spec: SweepConfiguration.controls): the
      // plugin's own controls go back to their default; the RF Tools' own
      // settings stay as the RF Tools has them
      if (asked[f.id] === null) {
        if (!(f.id in DEVICE_CONTROLS)) next[f.id] = f.default;
        continue;
      }
      const v = asked[f.id];
      if (f.type === 'dropdown') {
        if (f.choices.some((c) => c.id === v)) next[f.id] = v;
      } else if (f.type === 'checkbox') {
        next[f.id] = v === true || v === 'true';
      } else if (f.type === 'number' && Number.isFinite(Number(v))) {
        next[f.id] = Math.min(f.max, Math.max(f.min, Math.round(Number(v))));
      }
    }
    let s = await this.client.status();
    // the RF Tools' own settings: only what was asked for is sent
    let changed = false;
    for (const [id, d] of Object.entries(DEVICE_CONTROLS)) {
      if (!(id in asked) || asked[id] === null || next[id] === d.of(s)) continue;
      await this.client.set(d.key, next[id]);
      changed = true;
    }
    if (next.rangeFrom === 'soundbase' && (isNum(cfg.startHz) || isNum(cfg.stopHz))) {
      const step = stepOf(s);
      let lo = clamp(isNum(cfg.startHz) ? cfg.startHz : this.effective?.startHz ?? s.rangeStart, MIN_HZ, MAX_HZ);
      // SoundBase's stop is a point, the RF Tools' the edge after its last
      // bin: 470-694 MHz asked is the RF Tools' 470-694 (last bin 693.975),
      // and that last bin echoed back here is the same range again
      const echoed = this.effective && cfg.stopHz === this.effective.stopHz;
      let hi = clamp(isNum(cfg.stopHz) && !echoed ? cfg.stopHz : s.rangeStop, MIN_HZ, MAX_HZ);
      if (hi - lo < MIN_SPAN_HZ) {
        hi = Math.min(MAX_HZ, lo + MIN_SPAN_HZ);
        lo = hi - MIN_SPAN_HZ;
      }
      const loQ = Math.floor(lo / step) * step;
      const hiQ = Math.max(Math.ceil(hi / step) * step, loQ + MIN_SPAN_HZ);
      if (loQ !== s.rangeStart || hiQ !== s.rangeStop) {
        await this.client.setRange(lo, hi);
        changed = true;
      }
    }
    if (changed) s = await this.client.status();
    this.status = s;
    // device-backed controls show what the RF Tools has now
    for (const [id, d] of Object.entries(DEVICE_CONTROLS)) next[id] = d.of(s);
    this.controls = next;
    if (isNum(cfg.pointCount)) {
      this.requestedPoints = cfg.pointCount;
      this.requestedStep = null;
    } else if (isNum(cfg.stepHz) && cfg.stepHz > 0) {
      this.requestedPoints = null;
      this.requestedStep = cfg.stepHz;
    }
    this.#warn();
    return this.#settle(gridOfStatus(s));
  }

  /** The effective configuration for a grid of the RF Tools' ({start, step, bins}). */
  #settle(g) {
    let pointCount = g.bins;
    if (this.controls.resolution === 'soundbase') {
      const want = this.requestedPoints ?? (this.requestedStep ? Math.floor(((g.bins - 1) * g.step) / this.requestedStep) + 1 : g.bins);
      pointCount = Math.min(g.bins, Math.max(2, Math.round(want)));
    }
    const span = (g.bins - 1) * g.step;
    this.gridKey = gridKey(g);
    this.effective = {
      startHz: g.start,
      stopHz: g.start + span,
      pointCount,
      controls: { ...this.controls },
      resolved: {
        rbwHz: pointCount === g.bins ? g.step : Math.round(span / (pointCount - 1)),
        sweepTimeMs: this.#passMs(),
      },
    };
    return this.effective;
  }

  // a pass's length: the last one's if known, else an estimate; a new range
  // shows up after the pass in progress and the next one
  #passMs() {
    const s = this.status ?? {};
    let sec = Number(s.lastPassSec) || 0;
    if (!sec) sec = s.source === 'tinysa' ? 8 : (s.opts?.twoGain ? 30 : 15);
    return Math.round(sec * 1_000 * 1.5 + timing.pollMs + 2_000);
  }

  async startSweep(onTrace) {
    if (this.sweeping) return;
    this.sweeping = true;
    this.onTrace = onTrace;
    const s = await this.client.status();
    this.status = s;
    // a pass in progress or just made is fresh: show it; an idle RF Tools' last
    // trace may be hours old: wait for a new one
    const busy = s.state === 'logging' || s.state === 'scanning';
    this.lastSeq = busy ? -1 : s.traceSeq;
    if (this.controls.scanControl === 'soundbase' && s.state !== 'logging' && s.queued !== 'log') {
      await this.client.command('log');
      this.startedLog = true;
    }
    this.#warn();
    this.loop = this.#run();
  }

  async #run() {
    let lastOk = Date.now();
    while (this.sweeping) {
      try {
        const s = await this.client.status();
        lastOk = Date.now();
        this.status = s;
        this.#followControls(s);
        if (s.traceSeq !== this.lastSeq) {
          const live = await this.client.live();
          if (!this.sweeping) return;
          this.status = live.status ?? s;
          this.lastSeq = live.traces?.traceSeq ?? this.status.traceSeq;
          this.#emit(live.traces);
        }
        this.#warn();
      } catch (err) {
        if (!this.sweeping) return;
        if (Date.now() - lastOk > timing.failAfterMs) {
          this.sweeping = false;
          this.onFatal?.(err);
          return;
        }
      }
      await sleep(timing.pollMs);
    }
  }

  // an RF Tools instance setting a control stands for changed on the RF Tools: show it
  #followControls(s) {
    if (!this.effective) return;
    let changed = false;
    for (const [id, d] of Object.entries(DEVICE_CONTROLS)) {
      if (this.controls[id] !== d.of(s)) {
        this.controls[id] = d.of(s);
        changed = true;
      }
    }
    if (!changed) return;
    this.effective = { ...this.effective, controls: { ...this.controls } };
    this.onEffectiveConfig?.(this.effective);
  }

  #emit(t) {
    if (!t?.grid || !Array.isArray(t.merged) || t.merged.length !== t.grid.bins) return;
    const g = { start: t.grid.start, step: t.grid.step, bins: t.grid.bins };
    this.flags = Array.isArray(t.flags) ? t.flags : [];
    if (gridKey(g) !== this.gridKey) {
      // a pass of another range: the RF Tools' range changed on the RF Tools
      // (or it follows its own): take it. One of the range before a change
      // from SoundBase that hasn't been scanned yet: skip it.
      if (gridKey(g) !== gridKey(gridOfStatus(this.status))) return;
      this.onEffectiveConfig?.(this.#settle(g));
    }
    this.onTrace?.(toDbm(t, this.effective.pointCount));
  }

  async stopSweep() {
    this.sweeping = false;
    const loop = this.loop;
    this.loop = null;
    if (this.startedLog) {
      this.startedLog = false;
      // only a log this plugin started, and only if it is still the one running
      const s = await this.client.status().catch(() => null);
      if (s && (s.state === 'logging' || s.queued === 'log')) await this.client.command('stop').catch(() => {});
    }
    await loop?.catch(() => {});
  }

  async close() {
    await this.stopSweep();
  }

  /** Everything worth a person's attention, as one complete set. */
  #warn() {
    const s = this.status;
    if (!s) return;
    const w = [];
    const source = s.source ?? 'both';
    const usesSdr = source !== 'tinysa';
    const usesRef = source !== 'sdr';
    if (s.state === 'error') {
      w.push({ id: 'rftool-error', severity: 'critical', message: `The RF Tools stopped with an error: ${s.message || 'unknown'}. Check its devices, then stop and start the sweep.` });
    }
    if (s.offer) {
      const alone = s.offer === 'sdr' ? 'RTL-SDR only' : 'tinySA only';
      w.push({ id: 'fallback-offer', severity: 'warning', message: `${s.offerText || 'A device disappeared.'} Answer on the RF Tools, or choose "${alone}" under Scan with.` });
    }
    const err = (txt) => /^not open: .+/.test(txt ?? '') ? txt.slice(10) : '';
    if (usesSdr && err(s.sdr) && !s.offer) {
      w.push({ id: 'sdr-missing', severity: 'warning', message: `The RF Tools' RTL-SDR is not working (${err(s.sdr)}). Check its USB cable, or choose "tinySA only" under Scan with.` });
    }
    if (usesRef && err(s.ref) && !s.offer) {
      w.push({ id: 'tinysa-missing', severity: source === 'tinysa' ? 'warning' : 'info', message: `The RF Tools' tinySA is not working (${err(s.ref)}).${source === 'both' ? ' Levels can\'t be calibrated or ghosts checked without it.' : ' Check its USB cable.'}` });
    }
    if (usesSdr && !s.calibrated && s.passes > 0) {
      w.push({ id: 'uncalibrated', severity: 'warning', message: 'The RF Tools has no calibration for this site and RTL-SDR gain, so levels are the dongle\'s dBFS, not dBm. Run Calibrate on the RF Tools (it needs the tinySA).' });
    }
    if (this.flags.some((f) => f.kind === 'overload' && !f.cleared)) {
      const f = this.flags.find((x) => x.kind === 'overload' && !x.cleared);
      const mhz = this.effective ? ` around ${((this.effective.startHz + f.first * stepOf(this.status)) / 1e6).toFixed(1)} MHz` : '';
      w.push({ id: 'overload', severity: 'warning', message: `The RTL-SDR clipped${mhz}; the tinySA's levels stand in there. Lower its gain if it persists.` });
    }
    if (this.sweeping && s.state === 'idle' && s.queued !== 'log') {
      w.push(this.controls?.scanControl === 'rftool'
        ? { id: 'idle', severity: 'info', message: 'The RF Tools isn\'t scanning. Start Log on it, or set Start and stop to "From SoundBase".' }
        : { id: 'idle', severity: 'warning', message: 'The RF Tools\'s scan was stopped on the RF Tools. Stop and start the sweep here to start it again.' });
    }
    this.onWarnings?.(w);
  }
}

/**
 * The RF Tools' engine on this computer: `rftool serve` as a worker on
 * loopback. Started at open(), stopped at close(); if it exits or stops
 * answering, it is killed and the device fails (SoundBase opens it again,
 * which starts a new one).
 */
class LocalRfToolAdapter extends RfToolAdapter {
  constructor(device, pluginConfig) {
    super(device);
    this.pluginConfig = pluginConfig;
    this.worker = null;
  }

  get where() {
    return 'this computer';
  }

  identity() {
    const r = this.worker?.runtime;
    return {
      manufacturer: 'lineczech',
      model: `RF Tools on this computer (its page: http://localhost:${this.worker?.port})`,
      firmware: r ? `rftool ${r.source === 'bundled' ? '(bundled)' : r.rftool}` : '',
    };
  }

  async open() {
    const runtime = resolveRuntime(this.pluginConfig);
    if (!runtime) {
      throw new Error(this.pluginConfig.rftoolPath
        ? `The rftool program set in the plugin settings (${this.pluginConfig.rftoolPath}) can't be run.`
        : 'No rftool to run: this plugin build has no bundled RF Tools engine and none is installed. Use an RF Tools instance on the network instead, or set the rftool program in the plugin settings.');
    }
    const mock = this.pluginConfig.simulate === true || process.env.SB_RFTOOL_MOCK === '1';
    this.worker = new RfToolWorker(runtime, { mock });
    this.worker.onExit = (code, line) => this.onFatal?.(new Error(`the RF Tools engine stopped (${code})${line ? `: ${line}` : ''}`));
    this.client = await this.worker.start();
    try {
      return await super.open();
    } catch (err) {
      this.worker.kill();
      throw err;
    }
  }

  async close() {
    const w = this.worker;
    this.worker = null;
    if (w) w.onExit = null;
    await super.close().catch(() => {});
    await w?.stop();
  }
}

/**
 * The merged trace in dBm, pointCount long: bins with no data (a hop that
 * failed, a TV channel the SDR skipped with no tinySA level) and ghosts the
 * tinySA did not confirm (left out of the RF Tools' exports too) are
 * interpolated from their neighbours; fewer points than bins take the
 * strongest bin each point covers.
 */
export function toDbm(t, pointCount = t.grid.bins) {
  const n = t.grid.bins;
  const ex = typeof t.exclude === 'string' ? t.exclude : '';
  const v = new Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    const raw = t.merged[i];
    const ok = typeof raw === 'number' && raw !== NO_DATA && ex[i] !== '1';
    v[i] = ok ? raw / 10 : NaN;
    any ||= ok;
  }
  if (!any) return new Array(pointCount).fill(EMPTY_DBM);
  for (let i = 0; i < n;) {
    if (!Number.isNaN(v[i])) { i++; continue; }
    let j = i;
    while (j < n && Number.isNaN(v[j])) j++;
    const a = i > 0 ? v[i - 1] : v[j];
    const b = j < n ? v[j] : v[i - 1];
    for (let k = i; k < j; k++) v[k] = a + ((b - a) * (k - i + 1)) / (j - i + 1);
    i = j;
  }
  if (pointCount >= n) return v;
  const out = new Array(pointCount);
  const per = (n - 1) / (pointCount - 1);
  for (let k = 0; k < pointCount; k++) {
    const c = k * per;
    const lo = Math.max(0, Math.ceil(c - per / 2));
    const hi = Math.min(n - 1, Math.max(lo, Math.floor(c + per / 2)));
    let m = -Infinity;
    for (let i = lo; i <= hi; i++) if (v[i] > m) m = v[i];
    out[k] = m;
  }
  return out;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stepOf = (s) => Number(s?.rangeStep) || 25_000;
const gridKey = (g) => `${g.start}-${g.step}-${g.bins}`;
function gridOfStatus(s) {
  const step = stepOf(s);
  return { start: s.rangeStart, step, bins: Math.max(2, Math.round((s.rangeStop - s.rangeStart) / step)) };
}
const whereOf = (host, port) => (port === DEFAULT_PORT ? host : `${host.includes(':') ? `[${host}]` : host}:${port}`);

function addressOf(device) {
  const a = parseAddress(device.config?.host) ?? parseAddress(/^net:(.+)$/.exec(device.id ?? '')?.[1]);
  if (!a) throw new Error(`device ${device.id} has no address: set the RF Tools' address in its settings`);
  return a;
}
