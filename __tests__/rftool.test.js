// The plugin under the real shell, against a fake RF Tools
// (driver/fake-rftool.js): discovery, range and controls onto the RF Tools,
// start and stop, traces with their geometry, a range changed on the RF Tools,
// and an RF Tools instance that goes away.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runPlugin, SoundBasePlugin } from '@soundbase/plugin-shell';
import { startFakeRfTool } from '../driver/fake-rftool.js';
import { readFileSync } from 'node:fs';
import { PRODUCT, createSpectrumAnalyzerAdapter, discoverDevices, timing, toDbm } from '../adapter.js';

timing.pollMs = 30;
timing.failAfterMs = 600;
const rf = await startFakeRfTool();
const ADDR = `127.0.0.1:${rf.port}`;
const DEVICE_ID = `net:${ADDR}`;
const DEVICE = `/devices/${encodeURIComponent(DEVICE_ID)}`;

class Plugin extends SoundBasePlugin {
  async discoverDevices() { return discoverDevices(this.config); }
  createSpectrumAnalyzerAdapter(device) { return createSpectrumAnalyzerAdapter(device, this.config); }
}
const handle = await runPlugin(Plugin, {
  manifestPath: new URL('../soundbase-plugin.json', import.meta.url),
  handleSignals: false,
});
const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const until = async (what, f, ms = 3_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const trace = () => request('GET', `${DEVICE}/trace`).then((r) => (r.status === 200 ? r.body : null));
await request('PUT', '/config', { values: { addresses: `${ADDR}, 127.0.0.1:1`, local: false } });

test.after(async () => { await handle.close(); await rf.close(); });

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));

// the template's contract checks, kept
test('every product the adapter announces is declared in the manifest', () => {
  assert.ok(manifest.products.some((p) => p.deviceTypeId === PRODUCT), `${PRODUCT} is not in the manifest`);
});

test('open() reports capabilities the host can constrain its UI to', async () => {
  const { body } = await request('GET', '/devices');
  await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 694e6 });
  const d = (await request('GET', '/devices')).body.devices.find((x) => x.id === DEVICE_ID);
  assert.ok(d, JSON.stringify(body));
  const caps = d.capabilities;
  assert.ok(caps.minFrequencyHz < caps.maxFrequencyHz);
  assert.deepEqual(caps.controls.map((c) => c.id), ['source', 'scanControl', 'rangeFrom', 'resolution', 'ghostCheck', 'tvSkip', 'sdrGain']);
});

test('successive polls see successive sweeps, and max-hold holds', async (t) => {
  await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 694e6, traceMode: 'max-hold' });
  await request('POST', `${DEVICE}/sweep/start`);
  t.after(async () => {
    await request('POST', `${DEVICE}/sweep/stop`);
    await request('POST', `${DEVICE}/configuration`, { traceMode: 'clear-write' });
  });
  const first = await until('a trace', trace);
  const second = (await request('GET', `${DEVICE}/trace`)).body;
  assert.ok(second.sweepId > first.sweepId);
  assert.equal(Math.max(...second.amplitudesDbm), -30);
});

test('discovery finds the RF Tools from its status', async () => {
  const { body } = await request('GET', '/devices');
  const d = body.devices.find((x) => x.id === DEVICE_ID);
  assert.ok(d, JSON.stringify(body.devices));
  assert.equal(d.product, PRODUCT);
  assert.equal(d.name, `RF Tools (${ADDR})`);
  assert.equal(body.devices.length, 1, 'nothing at the other address');
});

test('the range goes to the RF Tools on its 25 kHz grid, every bin by default', async () => {
  const { status, body } = await request('POST', `${DEVICE}/configuration`, { startHz: 470_010_000, stopHz: 608_000_000, pointCount: 401 });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(rf.state.rangeStart, 470_000_000);
  assert.equal(rf.state.rangeStop, 608_000_000);
  assert.equal(body.startHz, 470_000_000);
  assert.equal(body.stopHz, 607_975_000, 'the last bin centre');
  assert.equal(body.pointCount, 5520);
  // echoing it back changes nothing on the RF Tools
  const n = rf.state.ranges.length;
  await request('POST', `${DEVICE}/configuration`, { startHz: body.startHz, stopHz: body.stopHz });
  assert.equal(rf.state.ranges.length, n);
});

test('out-of-range and too-narrow ranges are clamped, not refused', async () => {
  const { status, body } = await request('POST', `${DEVICE}/configuration`, { startHz: 1e6, stopHz: 1.5e6 });
  assert.equal(status, 200);
  assert.equal(body.startHz, 24_000_000);
  assert.equal(body.stopHz, 25_975_000);
  await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 694e6 });
});

test('controls: source, ghost check, TV skip and gain go to the RF Tools, clamped and echoed', async () => {
  const { body } = await request('POST', `${DEVICE}/configuration`, {
    controls: { source: 'sdr', ghostCheck: false, tvSkip: true, sdrGain: 99, resolution: 'bogus' },
  });
  assert.equal(rf.state.source, 'sdr');
  assert.equal(rf.state.opts.twoGain, false);
  assert.equal(rf.state.opts.tvSkip, true);
  assert.equal(rf.state.opts.gain, 50);
  assert.equal(body.controls.sdrGain, 50);
  assert.equal(body.controls.resolution, 'native', 'an unknown choice leaves it as it was');
  // a request with one control leaves the others alone
  const sets = rf.state.sets.length;
  const r2 = await request('POST', `${DEVICE}/configuration`, { controls: { tvSkip: false } });
  assert.deepEqual(rf.state.sets.slice(sets), [['tv.skip', 'false']]);
  assert.equal(r2.body.controls.source, 'sdr');
  // a source chosen on the RF Tools shows through while it sweeps
  await request('POST', `${DEVICE}/configuration`, { controls: { scanControl: 'rftool' } });
  await request('POST', `${DEVICE}/sweep/start`);
  rf.state.source = 'tinysa';
  await until('the RF Tools\'s source', async () => (await request('GET', `${DEVICE}/configuration`)).body.controls?.source === 'tinysa');
  await request('POST', `${DEVICE}/sweep/stop`);
  await request('POST', `${DEVICE}/configuration`, { controls: { source: 'both', scanControl: 'soundbase' } });
});

test('start logs on the RF Tools, traces arrive in dBm with gaps filled, stop stops the log', async () => {
  const applied = (await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 694e6 })).body;
  assert.equal(applied.pointCount, 8960);
  await request('POST', `${DEVICE}/sweep/start`);
  assert.equal(rf.state.state, 'logging');
  const t = await until('a trace', trace);
  assert.equal(t.amplitudesDbm.length, 8960);
  assert.equal(t.startHz, 470e6);
  assert.equal(t.amplitudesDbm[Math.round(8960 / 3)], -30);
  assert.equal(t.amplitudesDbm[5], -105, 'no-data bin interpolated');
  assert.equal(t.amplitudesDbm[10], -105, 'unconfirmed ghost left out');
  await request('POST', `${DEVICE}/sweep/stop`);
  assert.equal(rf.state.state, 'idle');
  assert.equal(rf.state.commands.at(-1), 'stop');
});

test('a log started on the RF Tools is not stopped from SoundBase', async () => {
  rf.state.state = 'logging';
  const n = rf.state.commands.length;
  await request('POST', `${DEVICE}/sweep/start`);
  await request('POST', `${DEVICE}/sweep/stop`);
  assert.equal(rf.state.commands.length, n, 'no log, no stop');
  rf.state.state = 'idle';
});

test('a null control is "auto": the plugin\'s back to its default, the RF Tools\'s left as they are', async () => {
  await request('POST', `${DEVICE}/configuration`, { controls: { resolution: 'soundbase' } });
  const gain = rf.state.opts.gain;
  const { body } = await request('POST', `${DEVICE}/configuration`, { controls: { resolution: null, sdrGain: null } });
  assert.equal(body.controls.resolution, 'native');
  assert.equal(body.controls.sdrGain, gain);
  assert.equal(rf.state.opts.gain, gain);
});

test('listen-only: SoundBase never starts the RF Tools', async () => {
  await request('POST', `${DEVICE}/configuration`, { controls: { scanControl: 'rftool' } });
  const n = rf.state.commands.length;
  await request('POST', `${DEVICE}/sweep/start`);
  await request('POST', `${DEVICE}/sweep/stop`);
  assert.equal(rf.state.commands.length, n);
  await request('POST', `${DEVICE}/configuration`, { controls: { scanControl: 'soundbase' } });
});

test('SoundBase\'s point count: each point the strongest bin it covers', async () => {
  const { body } = await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 694e6, pointCount: 401, controls: { resolution: 'soundbase' } });
  assert.equal(body.pointCount, 401);
  assert.equal(body.stopHz, 693_975_000);
  await request('POST', `${DEVICE}/sweep/start`);
  const t = await until('a trace', trace);
  assert.equal(t.amplitudesDbm.length, 401);
  assert.equal(Math.max(...t.amplitudesDbm), -30);
  await request('POST', `${DEVICE}/sweep/stop`);
  await request('POST', `${DEVICE}/configuration`, { controls: { resolution: 'native' } });
});

test('a range changed on the RF Tools is followed', async () => {
  await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 694e6 });
  await request('POST', `${DEVICE}/sweep/start`);
  rf.state.rangeStart = 500e6;
  rf.state.rangeStop = 520e6;
  const t = await until('a trace of the new range', async () => {
    const x = await trace();
    return x?.startHz === 500e6 ? x : null;
  });
  assert.equal(t.amplitudesDbm.length, 800);
  const cfg = (await request('GET', `${DEVICE}/configuration`)).body;
  assert.equal(cfg.startHz, 500e6);
  await request('POST', `${DEVICE}/sweep/stop`);
});

test('toDbm: an empty trace is a flat floor, not NaN', () => {
  const v = toDbm({ grid: { bins: 4 }, merged: [-9999, -9999, -9999, -9999], exclude: '0000' });
  assert.deepEqual(v, [-120, -120, -120, -120]);
});

test('an older RF Tools without /api/status still works', async () => {
  rf.state.legacy = true;
  const d = await discoverDevices({ addresses: ADDR, local: false });
  assert.equal(d.length, 1);
  rf.state.legacy = false;
});

test('an RF Tools instance that goes away fails the device', async () => {
  const gone = await startFakeRfTool();
  const a = createSpectrumAnalyzerAdapter({ id: `net:127.0.0.1:${gone.port}` });
  let fatal = null;
  a.onFatal = (err) => { fatal = err; };
  await a.open();
  await a.applyConfig({ startHz: 470e6, stopHz: 694e6 });
  await a.startSweep(() => {});
  await gone.close();
  await until('onFatal', () => fatal, 5_000);
  assert.match(fatal.message, /RF Tools at 127\.0\.0\.1/);
  await a.close();
});
