#!/usr/bin/env node
// forbidden-bytes — the command line of elf.forbidden-bytes (./lib/byte-scan.mjs).
//
//   node forbidden-bytes.mjs --artifact <file.o | image> \
//        --forbid <needle> [--forbid ...] [--forbid-file <list>] \
//        --expect <control> [--expect-debug <control>] [--expect-nondebug <control>] \
//        [--checkpoint object|linked] [--encodings utf8,utf16le,utf32le] \
//        [--no-fragments] [--json <out>]
//
// A needle is text (looked for in each encoding) or `hex:<digits>` (raw bytes).
// `--forbid-file` reads one needle per line, blank lines and lines starting
// with `#` ignored -- the shape a withdrawn-credentials list takes.
//
// AT LEAST ONE CONTROL IS REQUIRED. Without one the scan is BROKEN and exits 3:
// a scan that cannot show it finds anything does not get to report zero.
//
// COUNTING CONTRACT: prints `checkpoint=… verdict=… controls=F/N hits=N
// fragments=N unread=N decompressed=N bytes=N`.
//
// Exit codes (interfaces.md section 7, via ../driver/lib/exit.mjs):
//   0 CLEAN       controls found, nothing forbidden, every section read
//   2 HITS        a forbidden sequence was found whole
//   3 BROKEN | INCOMPLETE | FRAGMENTS | the file is not ELF64 LSB
//   4 the invocation is malformed, or --checkpoint disagrees with the file's
//     own e_type

import { readFileSync, writeFileSync } from 'node:fs';

import { readElf } from './lib/elf.mjs';
import { scanForbiddenBytes, VERDICT, ENCODINGS } from './lib/byte-scan.mjs';
import { EXIT_OK, EXIT_FINDINGS, EXIT_INCOMPLETE, EXIT_INTEGRITY } from '../driver/lib/exit.mjs';

const USAGE = `usage: node forbidden-bytes.mjs --artifact <path> --forbid <needle> --expect <control> [options]

  --artifact <path>        a relocatable object (object checkpoint) or a linked
                           image (linked checkpoint), ELF64 LSB
  --forbid <needle>        must not be present (repeatable); text, or hex:<digits>
  --forbid-file <path>     one needle per line; # comments and blank lines ignored
  --expect <control>       MUST be present, in any section (repeatable)
  --expect-debug <c>       MUST be present inside a .debug_* / .zdebug_* section,
                           after decompression (repeatable)
  --expect-nondebug <c>    MUST be present outside the debug sections (repeatable)
  --checkpoint <cp>        object | linked: refuse (exit 4) if the file is not that
  --encodings <a,b>        text encodings for forbidden needles (default ${ENCODINGS.join(',')})
  --no-fragments           do not look for piece covers (FRAGMENTS is then unreachable)
  --json <path>            write the full record here
`;

function readList(path) {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
}

function main(argv) {
  let artifact = null;
  let checkpoint = null;
  let jsonOut = null;
  let encodings = ENCODINGS;
  let fragments = true;
  const forbid = [];
  const expect = [];

  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      const next = () => {
        const v = argv[++i];
        if (v === undefined) throw new TypeError(`${a} needs a value`);
        return v;
      };
      if (a === '--artifact') artifact = next();
      else if (a === '--forbid') forbid.push(next());
      else if (a === '--forbid-file') forbid.push(...readList(next()));
      else if (a === '--expect') expect.push(next());
      else if (a === '--expect-debug') expect.push({ needle: next(), within: 'debug' });
      else if (a === '--expect-nondebug') expect.push({ needle: next(), within: 'nondebug' });
      else if (a === '--checkpoint') checkpoint = next();
      else if (a === '--encodings') encodings = next().split(',').map((s) => s.trim()).filter(Boolean);
      else if (a === '--no-fragments') fragments = false;
      else if (a === '--json') jsonOut = next();
      else if (a === '-h' || a === '--help') {
        process.stdout.write(USAGE);
        return EXIT_OK;
      } else throw new TypeError(`unknown option ${a}`);
    }
    if (!artifact) throw new TypeError('--artifact is required');
    if (checkpoint !== null && checkpoint !== 'object' && checkpoint !== 'linked') {
      throw new TypeError(`--checkpoint must be object or linked, got ${JSON.stringify(checkpoint)}`);
    }
    if (forbid.length === 0) throw new TypeError('nothing to look for: give --forbid or --forbid-file');
  } catch (e) {
    process.stderr.write(`forbidden-bytes: ${e.message}\n${USAGE}`);
    return EXIT_INTEGRITY;
  }

  let elf;
  try {
    elf = readElf(artifact);
  } catch (e) {
    process.stdout.write(`artifact=${artifact}\nunreadable: ${e.message}\n`);
    return EXIT_INCOMPLETE;
  }
  if (!elf.supported) {
    process.stdout.write(`artifact=${artifact}\nunreadable: ${elf.reason}\n`);
    process.stderr.write('forbidden-bytes: not an ELF64 LSB file. That is "could not look", not "nothing found".\n');
    return EXIT_INCOMPLETE;
  }

  let result;
  try {
    result = scanForbiddenBytes(elf, { forbid, expect, encodings, fragments });
  } catch (e) {
    process.stderr.write(`forbidden-bytes: ${e.message}\n`);
    return EXIT_INTEGRITY;
  }
  if (result.checkpoint === null) {
    process.stdout.write(`artifact=${artifact}\ne_type=${elf.ehdr.e_type} is neither ET_REL nor ET_EXEC/ET_DYN\n`);
    return EXIT_INCOMPLETE;
  }
  if (checkpoint !== null && checkpoint !== result.checkpoint) {
    process.stderr.write(`forbidden-bytes: --checkpoint ${checkpoint} was asked for and ${artifact} is a ` +
      `${result.checkpoint === 'object' ? 'relocatable object (ET_REL)' : 'linked image'}.\n`);
    return EXIT_INTEGRITY;
  }

  const found = result.controls.filter((c) => c.found).length;
  process.stdout.write(`artifact=${artifact}\n`);
  process.stdout.write(`checkpoint=${result.checkpoint} verdict=${result.verdict} controls=${found}/${result.controls.length} ` +
    `hits=${result.hits.length} fragments=${result.fragments.length} unread=${result.unread.length} ` +
    `decompressed=${result.decompressed.length} unverified=${result.unverifiedHits} bytes=${result.bytesScanned}\n`);
  for (const h of result.hits) {
    process.stdout.write(`  HIT        ${JSON.stringify(h.needle)} ${h.encoding} in ${h.section ?? '(outside any section)'}` +
      (h.decompressed ? ` (decompressed ${h.compression}, offset 0x${h.sectionOffset.toString(16)})` : ` at file offset 0x${h.fileOffset.toString(16)}`) + '\n');
  }
  for (const f of result.fragments) {
    process.stdout.write(`  FRAGMENTS  ${JSON.stringify(f.needle)} covered by ${f.pieces.length} pieces: ` +
      f.pieces.map((p) => `[${p.start},+${p.length}) in ${p.where?.section ?? '?'}`).join(' ') + '\n');
  }
  for (const u of result.unread) process.stdout.write(`  UNREAD     ${u.section}: ${u.reason}\n`);
  for (const r of result.brokenReasons) process.stdout.write(`  BROKEN     ${r}\n`);

  if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);

  if (result.verdict === VERDICT.HITS) return EXIT_FINDINGS;
  if (result.verdict === VERDICT.CLEAN) return EXIT_OK;
  return EXIT_INCOMPLETE;
}

process.exitCode = main(process.argv.slice(2));
