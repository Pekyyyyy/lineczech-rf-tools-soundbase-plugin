// A fake RF Tools for the tests: its HTTP API (driver/rftool-client.js), a
// carrier a third of the way up the range, a bin with no data, an excluded
// ghost, and a pass every `passMs` while it logs.

import http from 'node:http';

export async function startFakeRfTool({ passMs = 60, port = 0, wedgeAfter = Infinity } = {}) {
  const state = {
    rangeStart: 470_000_000, rangeStop: 694_000_000, rangeStep: 25_000,
    source: 'both', opts: { gain: 30, dwell: 60, twoGain: true, tinysa: true, tvSkip: false },
    state: 'idle', queued: '', traceSeq: 3, passes: 3, calibrated: true,
    sdr: 'Realtek RTL2838 (R820T)', ref: 'tinySA4 v1.4', offer: '', offerText: '',
    commands: [], sets: [], ranges: [], legacy: false,
    trace: null,
  };
  const makeTrace = () => {
    const bins = Math.round((state.rangeStop - state.rangeStart) / state.rangeStep);
    const merged = new Array(bins).fill(-1050);
    merged[Math.round(bins / 3)] = -300;
    merged[5] = -9999;
    merged[10] = -400; // a ghost
    const exclude = Array.from({ length: bins }, (_, i) => (i === 10 ? '1' : '0')).join('');
    state.trace = {
      t: 'traces', traceSeq: state.traceSeq, passes: state.passes, calibrated: state.calibrated,
      grid: { start: state.rangeStart, step: state.rangeStep, bins }, merged, max: merged, avg: merged,
      src: '', exclude, flags: [], tv: [], lastSeenAgo: [],
    };
  };
  makeTrace();
  const status = () => ({
    t: 'status', app: 'rftool', seq: state.traceSeq, traceSeq: state.traceSeq, progress: 0, passes: state.passes,
    calibrated: state.calibrated, lastPassSec: 0, rangeStart: state.rangeStart, rangeStop: state.rangeStop,
    rangeStep: state.rangeStep, scanHz: 0, state: state.state, message: '', queued: state.queued, source: state.source,
    offer: state.offer, offerText: state.offerText, opts: state.opts, sdr: state.sdr, ref: state.ref,
  });
  let timer = null;
  const pass = () => {
    state.traceSeq++;
    state.passes++;
    makeTrace();
  };
  let served = 0;
  const server = http.createServer((req, res) => {
    if (++served > wedgeAfter) return; // a worker stuck in a USB call: accepts, never answers
    const u = new URL(req.url, 'http://x');
    const q = (k) => u.searchParams.get(k);
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const bad = (t) => { res.writeHead(400, { 'content-type': 'text/plain' }); res.end(t); };
    if (req.method === 'GET' && u.pathname === '/api/status' && !state.legacy) return json(status());
    if (req.method === 'GET' && u.pathname === '/api/live') return json({ status: status(), traces: state.trace });
    if (req.method === 'POST' && u.pathname === '/api/range') {
      const a = Number(q('start')), b = Number(q('stop'));
      if (!(b > a) || a < 24e6 || b > 1766e6) return bad('range');
      const step = state.rangeStep;
      state.rangeStart = Math.floor(a / step) * step;
      state.rangeStop = Math.max(Math.ceil(b / step) * step, state.rangeStart + 2e6);
      state.ranges.push([a, b]);
      return json({ ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/set') {
      const k = q('key'), v = q('value');
      state.sets.push([k, v]);
      if (k === 'scan.source') state.source = v;
      else if (k === 'sdr.two_gain') state.opts.twoGain = v === 'true';
      else if (k === 'tv.skip') state.opts.tvSkip = v === 'true';
      else if (k === 'sdr.gain_db') state.opts.gain = Number(v);
      else return bad('key');
      return json({ ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/cmd') {
      const d = q('do');
      state.commands.push(d);
      if (d === 'log') {
        state.state = 'logging';
        clearInterval(timer);
        timer = setInterval(pass, passMs);
      } else if (d === 'stop') {
        state.state = 'idle';
        clearInterval(timer);
      }
      return json({ ok: true });
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    state,
    port: server.address().port,
    pass,
    async close() {
      clearInterval(timer);
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}
