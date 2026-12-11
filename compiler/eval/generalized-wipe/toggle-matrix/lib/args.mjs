/**
 * Argument parsing of run-toggle-matrix.mjs. Pure: argv in, options out; a bad
 * argument throws an Error with exitCode 4.
 */
import { SPLITS } from './rows.mjs';

export const PHASES = Object.freeze(['spikes', 'l5', 'b']);
export const FAULTS = Object.freeze(['one-sided']);

export const USAGE = `usage: run-toggle-matrix.mjs --phase spikes|l5|b [options]
       run-toggle-matrix.mjs --check [--rows <toggle rows .jsonl>] [--n 10]
  --phase spikes     the three second-vendor spikes (gate; run first)
  --phase l5         the 30 L5 injected plants
  --phase b          idea 1's NULLIFIED statements under every toggle
  --split dev|heldout  phase b only (default dev). heldout takes id/path/fn of the
                     held-out rows of corpus-manifest.json and nothing else
  --nullified <file> phase b input (default LAB/gw-knockout/nullified-O2.json; with
                     --split heldout LAB/gw-knockout/heldout/nullified-O2.json)
  --sensor <file>    the buffer-sensor toggle.json (default LAB/gw-buffer-sensor/toggle.json, if present)
  --no-sensor        leave the sensor arm out even when its toggle.json exists
  --conc <n>         compile concurrency, passed to pool() (default 2)
  --limit <n>        phase b: only the first n input entries (a smoke run)
  --out <dir>        output directory (default LAB/gw-toggle-matrix/<phase>[-<split>])
  --no-data          do not write the tracked dev summary under data/
  --fault one-sided  adversarial arm: compile the knockout side WITHOUT the toggle
                     while recording it as toggled; the run must detect it (exit 3)
  --check            recompute sampled toggle rows without the cache (exit 1 on mismatch)`;

function fail(msg) { const e = new Error(`${msg}\n${USAGE}`); e.exitCode = 4; throw e; }

export function parseArgs(argv) {
  const o = { phase: null, split: 'dev', conc: 2, nullified: null, sensor: null, noSensor: false, limit: null, out: null, data: true, fault: null, check: false, rows: null, n: 10, help: false };
  const need = (i, flag) => { if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) fail(`${flag} needs a value`); return argv[i + 1]; };
  const posInt = (v, flag) => { if (!/^\d+$/.test(String(v)) || Number(v) < 1) fail(`${flag} needs a positive integer, got ${v}`); return Number(v); };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (seen.has(a) && a.startsWith('--')) fail(`${a} given twice`);
    seen.add(a);
    switch (a) {
      case '--phase': o.phase = need(i, a); i++; if (!PHASES.includes(o.phase)) fail(`unknown phase ${o.phase}`); break;
      case '--split': o.split = need(i, a); i++; if (!SPLITS.includes(o.split)) fail(`unknown split ${o.split}`); break;
      case '--conc': o.conc = posInt(need(i, a), a); i++; break;
      case '--limit': o.limit = posInt(need(i, a), a); i++; break;
      case '--n': o.n = posInt(need(i, a), a); i++; break;
      case '--nullified': o.nullified = need(i, a); i++; break;
      case '--sensor': o.sensor = need(i, a); i++; break;
      case '--no-sensor': o.noSensor = true; break;
      case '--out': o.out = need(i, a); i++; break;
      case '--rows': o.rows = need(i, a); i++; break;
      case '--fault': o.fault = need(i, a); i++; if (!FAULTS.includes(o.fault)) fail(`unknown fault ${o.fault}`); break;
      case '--no-data': o.data = false; break;
      case '--check': o.check = true; break;
      case '--help': case '-h': o.help = true; break;
      default: fail(`unknown argument ${a}`);
    }
  }
  if (o.help) return o;
  if (o.check) {
    if (o.phase || o.fault) fail('--check takes no --phase or --fault');
    return o;
  }
  if (!o.phase) fail('--phase is required');
  if (o.phase !== 'b') {
    if (seen.has('--split')) fail('--split applies to --phase b only');
    if (o.nullified) fail('--nullified applies to --phase b only');
    if (o.limit) fail('--limit applies to --phase b only');
  }
  if (o.rows) fail('--rows applies to --check only');
  if (o.sensor && o.noSensor) fail('--sensor and --no-sensor contradict each other');
  if (o.fault) o.data = false; // a fault run never writes tracked data
  if (o.split === 'heldout') o.data = false; // held-out results stay in the lab
  return o;
}

/** The default output directory name under LAB/gw-toggle-matrix/. */
export function outName(o) {
  let n = o.phase === 'b' ? `b-${o.split}` : o.phase;
  if (o.fault) n += `-fault-${o.fault}`;
  if (o.limit) n += `-limit${o.limit}`;
  return n;
}
