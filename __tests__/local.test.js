// RF Tools (this computer): the RF Tools' engine as a worker child process
// (driver/rftool-worker.js, docs/native-runtimes.md). Two layers:
//   - the worker logic against a scripted fake rftool (driver/fake-rftool-bin.mjs):
//     fast, nothing native, every misbehaviour on demand
//   - the real bundled rftool (scripts/build-runtime.sh) in mock mode, end to
//     end and from a read-only copy; skipped LOUDLY when it hasn't been built

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPlugin, SoundBasePlugin } from '@soundbase/plugin-shell';
import { LOCAL_ID, createSpectrumAnalyzerAdapter, discoverDevices, timing } from '../adapter.js';
import { resolveRuntime, usbPresent } from '../driver/rftool-worker.js';

timing.pollMs = 30;
timing.failAfterMs = 600;
const FAKE = fileURLToPath(new URL('../driver/fake-rftool-bin.mjs', import.meta.url));
const BUNDLED = fileURLToPath(new URL(`../runtime/${process.platform}-${process.arch}/bin/rftool`, import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'rftool-local-test-'));
process.env.SB_RFTOOL_DATA = tmp;
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (what, f, ms = 5_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const withEnv = async (vars, f) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await f();
  } finally {
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};

test('which rftool: the setting, else the bundled one, else PATH; a broken setting is none', () => {
  assert.equal(resolveRuntime({ rftoolPath: FAKE }).source, 'setting');
  assert.equal(resolveRuntime({ rftoolPath: '/nonexistent/rftool' }), null);
  const r = resolveRuntime({}, { PATH: '/nonexistent' });
  if (existsSync(BUNDLED)) assert.equal(r.source, 'bundled');
  else assert.ok(r === null || r.source === 'system');
});

test('discovery offers RF Tools (this computer) only when there is an rftool, devices (or simulated ones), and it is on', async () => {
  const on = await discoverDevices({ addresses: '', rftoolPath: FAKE, simulate: true });
  assert.deepEqual(on.map((d) => d.id), [LOCAL_ID]);
  assert.deepEqual(await discoverDevices({ addresses: '', rftoolPath: FAKE, simulate: true, local: false }), []);
  assert.deepEqual(await discoverDevices({ addresses: '', rftoolPath: '/nonexistent/rftool', simulate: true }), []);
  const withUsb = await discoverDevices({ addresses: '', rftoolPath: FAKE });
  assert.equal(withUsb.length, usbPresent() ? 1 : 0, 'without simulate: only with an RTL-SDR or tinySA on USB');
});

test('through the shell: open starts the worker, sweeps arrive, close stops it', async () => {
  const log = join(tmp, 'fake.log');
  await withEnv({ FAKE_RFTOOL_LOG: log }, async () => {
    class Plugin extends SoundBasePlugin {
      async discoverDevices() { return discoverDevices(this.config); }
      createSpectrumAnalyzerAdapter(device) { return createSpectrumAnalyzerAdapter(device, this.config); }
    }
    const handle = await runPlugin(Plugin, { manifestPath: new URL('../soundbase-plugin.json', import.meta.url), handleSignals: false });
    const req = async (method, path, body) => {
      const res = await fetch(`${handle.url}${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    try {
      await req('PUT', '/config', { values: { addresses: '', rftoolPath: FAKE, simulate: true } });
      const D = `/devices/${encodeURIComponent(LOCAL_ID)}`;
      await until('the local device', async () => (await req('GET', '/devices')).body.devices.some((d) => d.id === LOCAL_ID));
      const applied = await req('POST', `${D}/configuration`, { startHz: 470e6, stopHz: 694e6 });
      assert.equal(applied.status, 200, JSON.stringify(applied.body));
      assert.equal(applied.body.pointCount, 8960);
      const [pid, ...args] = readFileSync(log, 'utf8').trim().split('\n')[0].split(' ');
      assert.ok(alive(Number(pid)), 'the worker runs');
      assert.ok(args.includes('serve') && args.some((a) => a.startsWith('web.port=')) && args.includes('rfvenue.enabled=false'), args.join(' '));
      await req('POST', `${D}/sweep/start`);
      const t = await until('a trace', async () => {
        const r = await req('GET', `${D}/trace`);
        return r.status === 200 ? r.body : null;
      });
      assert.equal(t.amplitudesDbm.length, 8960);
      await req('POST', `${D}/sweep/stop`);
      await req('DELETE', '/devices').catch(() => {});
      await handle.close();
      await until('the worker gone', () => !alive(Number(pid)));
    } finally {
      await handle.close().catch(() => {});
    }
  });
});

test('a worker that exits fails the device with what it said', async () => {
  await withEnv({ FAKE_RFTOOL: 'exit' }, async () => {
    const a = createSpectrumAnalyzerAdapter({ id: LOCAL_ID }, { rftoolPath: FAKE });
    let fatal = null;
    a.onFatal = (err) => { fatal = err; };
    await a.open();
    await until('onFatal', () => fatal);
    assert.match(fatal.message, /RF Tools engine stopped \(4\)/);
    await a.close();
  });
});

test('a worker that fails to start: open throws its last words', async () => {
  await withEnv({ FAKE_RFTOOL: 'crash' }, async () => {
    const a = createSpectrumAnalyzerAdapter({ id: LOCAL_ID }, { rftoolPath: FAKE });
    await assert.rejects(a.open(), /exited \(3\).*Resource busy/);
  });
});

test('a wedged worker: the device fails, close SIGKILLs it', async () => {
  const log = join(tmp, 'wedge.log');
  await withEnv({ FAKE_RFTOOL: 'wedge', FAKE_RFTOOL_LOG: log }, async () => {
    const a = createSpectrumAnalyzerAdapter({ id: LOCAL_ID }, { rftoolPath: FAKE });
    let fatal = null;
    a.onFatal = (err) => { fatal = err; };
    await a.open();
    const pid = Number(readFileSync(log, 'utf8').trim().split('\n').at(-1).split(' ')[0]);
    await a.startSweep(() => {});
    await until('onFatal', () => fatal, 8_000);
    const t0 = Date.now();
    await a.close();
    assert.ok(!alive(pid), 'killed');
    assert.ok(Date.now() - t0 < 10_000);
  });
});

const real = existsSync(BUNDLED);
if (!real) {
  process.stderr.write(`\n*** SKIPPING the real rftool tests: ${BUNDLED} is not built. Run scripts/build-runtime.sh. ***\n\n`);
}

test('the bundled rftool in mock mode: a whole pass, end to end, from a read-only copy', { skip: real ? false : 'runtime not built (scripts/build-runtime.sh)', timeout: 90_000 }, async () => {
  const ro = join(tmp, 'runtime-ro');
  cpSync(join(BUNDLED, '..', '..'), ro, { recursive: true });
  chmodSync(join(ro, 'bin'), 0o555);
  chmodSync(ro, 0o555);
  try {
    const a = createSpectrumAnalyzerAdapter({ id: LOCAL_ID }, { rftoolPath: join(ro, 'bin', 'rftool'), simulate: true });
    let fatal = null;
    a.onFatal = (err) => { fatal = err; };
    const opened = await a.open();
    assert.match(opened.identity.model, /this computer/);
    await a.applyConfig({ startHz: 470e6, stopHz: 500e6, controls: { source: 'tinysa' } });
    let trace = null;
    await a.startSweep((v) => { trace = v; });
    await until('a pass from the mock devices', () => trace || fatal, 80_000);
    assert.equal(fatal, null, fatal?.message);
    assert.equal(trace.length, 1200);
    assert.ok(trace.every(Number.isFinite));
    await a.close();
  } finally {
    chmodSync(ro, 0o755);
    chmodSync(join(ro, 'bin'), 0o755);
  }
});
