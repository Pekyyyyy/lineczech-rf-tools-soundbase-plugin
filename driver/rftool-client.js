// The lineczech RF Tools on the wire. Knows nothing about SoundBase.
//
// The RF Tools (the PDA app on a Mac, or the headless `rftool --web log` on a
// Pi) serves its own HTTP API beside its web page, port 53340 by default
// (src/apps/rftool/svc/web_server.h in the lineczech PDA repository):
//   GET  /api/status   {"t":"status","app":"rftool", state, traceSeq, rangeStart/Stop/Step,
//                       source, opts{gain,dwell,twoGain,tinysa,tvSkip}, sdr, ref, offer, ...}
//   GET  /api/live     {"status":{...}, "traces":{grid{start,step,bins}, merged[], max[], avg[],
//                       src, exclude, flags[], tv[]}}: levels in 0.1 dB integers, -9999 = no data
//   POST /api/range?start=<Hz>&stop=<Hz>     the scan range (next pass)
//   POST /api/set?key=<k>&value=<v>          scan.source, sdr.gain_db, sdr.two_gain, tv.skip, ...
//   POST /api/cmd?do=<scan|log|stop|...>     log: scan continuously (queued behind a scan in progress)
// It also speaks the RF Venue Spectrum Recorder API, which SoundBase reads
// natively; this plugin uses the RF Tools' own API instead because RF Venue's
// has no way to start or stop the scan or to choose the devices.

export const DEFAULT_PORT = 53340;
const TIMEOUT_MS = 3_000;
const LIVE_TIMEOUT_MS = 10_000;

/** "host", "host:port", "[v6]:port" -> { host, port } */
export function parseAddress(text, defaultPort = DEFAULT_PORT) {
  const s = String(text ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!s) return null;
  let m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (m) return { host: m[1], port: m[2] ? Number(m[2]) : defaultPort };
  m = /^([^:]+)(?::(\d+))?$/.exec(s);
  if (m) return { host: m[1], port: m[2] ? Number(m[2]) : defaultPort };
  return { host: s, port: defaultPort }; // a bare IPv6 address
}

export class RfToolClient {
  constructor({ host, port = DEFAULT_PORT }) {
    this.host = host;
    this.port = port;
    const h = host.includes(':') ? `[${host}]` : host;
    this.base = `http://${h}:${port}`;
  }

  async #request(method, path, timeoutMs = TIMEOUT_MS) {
    let res;
    try {
      res = await fetch(`${this.base}${path}`, { method, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const why = err?.name === 'TimeoutError' ? `no answer within ${Math.round(timeoutMs / 1000)} s` : err?.cause?.code || err?.message || String(err);
      throw new Error(`RF Tools at ${this.host}:${this.port}: ${why}`);
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`RF Tools at ${this.host}:${this.port} refused ${method} ${path.split('?')[0]}: ${text || res.status}`);
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : null;
  }

  /** The status message (cheap: no traces; an RF Tools instance older than /api/status sends it with them). */
  async status() {
    if (!this.legacy) {
      try {
        return await this.#request('GET', '/api/status');
      } catch (err) {
        if (err.status !== 404) throw err;
        this.legacy = true;
      }
    }
    return (await this.live()).status;
  }

  /** Status and the newest traces. */
  live() {
    return this.#request('GET', '/api/live', LIVE_TIMEOUT_MS);
  }

  setRange(startHz, stopHz) {
    return this.#request('POST', `/api/range?start=${Math.round(startHz)}&stop=${Math.round(stopHz)}`);
  }

  set(key, value) {
    return this.#request('POST', `/api/set?key=${encodeURIComponent(key)}&value=${encodeURIComponent(String(value))}`);
  }

  command(what) {
    return this.#request('POST', `/api/cmd?do=${encodeURIComponent(what)}`);
  }
}

/**
 * The RF Tools' status, or null if what answers isn't an RF Tools instance. Used by
 * discovery: quick, silent, never throws.
 */
export async function readStatus(host, port = DEFAULT_PORT) {
  try {
    const s = await new RfToolClient({ host, port }).status();
    return s?.t === 'status' && 'traceSeq' in s && 'rangeStart' in s ? s : null;
  } catch {
    return null;
  }
}
