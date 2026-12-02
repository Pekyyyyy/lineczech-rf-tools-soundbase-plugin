#!/usr/bin/env node
// A stand-in for the `rftool` program (driver/rftool-worker.js runs it as
// `rftool --conf f --db f --set web.port=N ... serve`): the fake RF Tools
// (fake-rftool.js) on web.port. FAKE_RFTOOL picks a misbehaviour:
//   crash   exits 3 with a message before it ever answers
//   exit    answers, then exits 4 after 300 ms
//   wedge   answers FAKE_RFTOOL_WEDGE_AFTER (5) requests, then accepts and never answers (a USB call that hung)
// It writes its pid and its arguments to FAKE_RFTOOL_LOG when set.
import { appendFileSync } from 'node:fs';
import { startFakeRfTool } from './fake-rftool.js';

const args = process.argv.slice(2);
const port = Number(args.find((a) => a.startsWith('web.port='))?.slice(9));
const mode = process.env.FAKE_RFTOOL || '';
if (process.env.FAKE_RFTOOL_LOG) appendFileSync(process.env.FAKE_RFTOOL_LOG, `${process.pid} ${args.join(' ')}\n`);
if (mode === 'crash') {
  process.stderr.write('rftool: tinySA: /dev/cu.usbmodem4001: Resource busy\n');
  process.exit(3);
}
if (!args.includes('serve') || !port) {
  process.stderr.write('fake rftool: expected --set web.port=N ... serve\n');
  process.exit(2);
}
const rf = await startFakeRfTool({ port, wedgeAfter: mode === 'wedge' ? Number(process.env.FAKE_RFTOOL_WEDGE_AFTER || 5) : Infinity });
if (mode === 'exit') setTimeout(() => process.exit(4), 300);
process.on('SIGTERM', async () => {
  await rf.close();
  process.exit(0);
});
