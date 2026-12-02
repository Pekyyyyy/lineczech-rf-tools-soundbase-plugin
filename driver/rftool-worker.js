// The RF Tools engine as a worker child process (docs/native-runtimes.md).
//
// `rftool` is the RF Tools' headless C++ engine (src/apps/rftool/cli in the
// lineczech PDA repository): it owns the RTL-SDR (through `rtl_tcp`, a second child of its
// own) and the tinySA's serial port. A USB call can hang when a cable comes
// out, so none of that runs in the plugin's process: the worker is
// `rftool serve`, and the plugin talks to it over loopback HTTP with the same
// client it uses for an RF Tools instance on the network. When it stops answering it is
// SIGKILLed and the device fails cleanly; SoundBase's other devices are not
// touched.
//
// Which `rftool`, in this order (a broken bundle degrades to the system's):
//   1. the plugin setting "rftool program" (or SB_RFTOOL_PATH)
//   2. runtime/<platform>-<arch>/bin/rftool, made by scripts/build-runtime.sh,
//      with runtime/<platform>-<arch>/Helpers/rtl_tcp beside it
//   3. rftool on PATH or in Homebrew's bin
//
// Data: its own settings file in SoundBase's data folder for this plugin
// (SB_PLUGIN_DATA_DIR), started from the PDA app's RF Tools settings the
// first time (site, devices, options), and the PDA app's RF Tools database, so
// calibrations made in either are used by both. SB_RFTOOL_DATA puts both in
// one folder of its own instead (the tests).

import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RfToolClient } from './rftool-client.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const LOCAL_PORT = 53341; // the worker's web page, when free
const READY_MS = 10_000;

const runnable = (p) => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The rftool to run and where it came from, or null. */
export function resolveRuntime(pluginConfig = {}, env = process.env) {
  const explicit = String(pluginConfig.rftoolPath || env.SB_RFTOOL_PATH || '').trim();
  if (explicit) return runnable(explicit) ? { rftool: explicit, rtlTcp: null, source: 'setting' } : null;
  const dir = join(ROOT, 'runtime', `${process.platform}-${process.arch}`);
  const bundled = join(dir, 'bin', 'rftool');
  if (runnable(bundled)) {
    const rtl = join(dir, 'Helpers', 'rtl_tcp');
    return { rftool: bundled, rtlTcp: runnable(rtl) ? rtl : null, source: 'bundled' };
  }
  const paths = [...String(env.PATH || '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const p of paths) {
    if (p && runnable(join(p, 'rftool'))) return { rftool: join(p, 'rftool'), rtlTcp: null, source: 'system' };
  }
  return null;
}

// the RF Tools' devices by USB id: RTL2832U dongles, the tinySA's STM32 serial port
const USB_IDS = new Set(['0bda:2838', '0bda:2832', '0483:5740']);
let usbCache = { at: 0, present: false };

/**
 * Is an RTL-SDR or a tinySA on USB? Discovery asks every second while
 * SoundBase enumerates, so the answer is kept for 2 s. Looks only (ioreg,
 * sysfs): opening the devices is the worker's job.
 */
export function usbPresent() {
  if (Date.now() - usbCache.at < 2_000) return usbCache.present;
  const ids = [];
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('/usr/sbin/ioreg', ['-p', 'IOUSB', '-l', '-w0'], { encoding: 'utf8', timeout: 2_000, maxBuffer: 16 << 20 });
      let vid = null;
      for (const line of out.split('\n')) {
        const v = /"idVendor" = (\d+)/.exec(line);
        if (v) vid = Number(v[1]);
        const p = /"idProduct" = (\d+)/.exec(line);
        if (p && vid !== null) ids.push(`${hex(vid)}:${hex(Number(p[1]))}`);
      }
    } else if (process.platform === 'linux') {
      for (const d of readdirSync('/sys/bus/usb/devices')) {
        try {
          const r = (f) => readFileSync(`/sys/bus/usb/devices/${d}/${f}`, 'utf8').trim();
          ids.push(`${r('idVendor')}:${r('idProduct')}`);
        } catch {
          // an interface, not a device
        }
      }
    }
  } catch {
    // can't tell: say yes, opening will tell
    ids.push('0bda:2838');
  }
  usbCache = { at: Date.now(), present: ids.some((id) => USB_IDS.has(id)) };
  return usbCache.present;
}
const hex = (n) => n.toString(16).padStart(4, '0');

/** The PDA app's RF Tools folder (rftool's own default). */
function pdaDataDir(env) {
  if (env.PDA_SDCARD) return join(env.PDA_SDCARD, 'pda/apps/rftool');
  const base = env.PDA_DATA ||
    (process.platform === 'darwin' ? join(homedir(), 'Library/Application Support/lineczech-pda') : join(homedir(), '.local/share/lineczech-pda'));
  return join(base, 'sdcard/pda/apps/rftool');
}

function dataPaths(env) {
  if (env.SB_RFTOOL_DATA) {
    mkdirSync(env.SB_RFTOOL_DATA, { recursive: true });
    return { conf: join(env.SB_RFTOOL_DATA, 'rftool.conf'), db: join(env.SB_RFTOOL_DATA, 'rftool.db') };
  }
  const own = env.SB_PLUGIN_DATA_DIR || join(tmpdir(), 'soundbase-plugin-lineczech-rftool');
  const pda = pdaDataDir(env);
  mkdirSync(own, { recursive: true });
  mkdirSync(pda, { recursive: true });
  const conf = join(own, 'rftool.conf');
  if (!existsSync(conf) && existsSync(join(pda, 'rftool.conf'))) copyFileSync(join(pda, 'rftool.conf'), conf);
  return { conf, db: join(pda, 'rftool.db') };
}

const portFree = (port) => new Promise((resolve) => {
  const s = createServer();
  s.once('error', () => resolve(false));
  s.listen(port, () => s.close(() => resolve(true)));
});
const anyPort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

export class RfToolWorker {
  constructor(runtime, { mock = false, env = process.env } = {}) {
    this.runtime = runtime;
    this.mock = mock;
    this.env = env;
    this.child = null;
    this.port = 0;
    this.stderr = '';
    /** set by the adapter: the worker exited on its own (code, the end of its stderr) */
    this.onExit = null;
  }

  /** Spawn it and wait until it answers; resolves to a client for it. */
  async start() {
    const { conf, db } = dataPaths(this.env);
    this.port = (await portFree(LOCAL_PORT)) ? LOCAL_PORT : await anyPort();
    const args = ['--conf', conf, '--db', db, '--set', `web.port=${this.port}`, '--set', 'web.enabled=true', '--set', 'rfvenue.enabled=false'];
    if (this.runtime.rtlTcp) args.push('--set', `sdr.rtl_tcp_program=${this.runtime.rtlTcp}`);
    if (this.mock) args.push('--mock');
    args.push('serve');
    // stdin a pipe of its own: SoundBase's lifeline is ours; same process
    // group (not detached), so the shell's group kill takes it too
    const child = spawn(this.runtime.rftool, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...this.env } });
    this.child = child;
    child.stdout.on('data', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s) => {
      this.stderr = (this.stderr + s).slice(-2_000);
    });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.once('error', (err) => {
      this.stderr += `\n${err.message}`;
    });
    exited.then(({ code, signal }) => {
      if (this.child !== child) return; // killed on purpose
      this.child = null;
      this.onExit?.(code ?? signal, this.lastLine());
    });
    const client = new RfToolClient({ host: '127.0.0.1', port: this.port });
    const end = Date.now() + READY_MS;
    for (;;) {
      if (this.child !== child) {
        const { code, signal } = await exited;
        throw new Error(`rftool exited (${code ?? signal}) before it answered: ${this.lastLine() || 'no output'}`);
      }
      try {
        const s = await client.status();
        if (s?.app === 'rftool' || 'traceSeq' in (s ?? {})) return client;
      } catch {
        // not listening yet
      }
      if (Date.now() > end) {
        this.kill();
        throw new Error(`rftool did not answer within ${READY_MS / 1000} s: ${this.lastLine() || 'no output'}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  lastLine() {
    return this.stderr.trim().split('\n').filter(Boolean).at(-1) ?? '';
  }

  /**
   * SIGKILL: a worker wedged in a USB call answers nothing else. Its own
   * children (rtl_tcp, holding the dongle) go first: they share our process
   * group, so only the shell's group kill would reach them otherwise.
   */
  kill() {
    const c = this.child;
    this.child = null;
    if (!c || c.exitCode !== null) return;
    for (const pid of childPids(c.pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone already
      }
    }
    c.kill('SIGKILL');
  }

  /** The polite way: SIGTERM (rftool closes its devices), SIGKILL after graceMs. */
  async stop(graceMs = 3_000) {
    const c = this.child;
    if (!c || c.exitCode !== null) {
      this.child = null;
      return;
    }
    const gone = new Promise((r) => c.once('exit', r));
    this.child = null;
    c.kill('SIGTERM');
    const t = setTimeout(() => {
      this.child = c;
      this.kill();
    }, graceMs);
    await gone;
    clearTimeout(t);
  }
}

function childPids(pid) {
  if (process.platform === 'win32') return [];
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8', timeout: 2_000 })
      .split('\n').map(Number).filter((n) => n > 0);
  } catch {
    return []; // none (pgrep exits 1)
  }
}
