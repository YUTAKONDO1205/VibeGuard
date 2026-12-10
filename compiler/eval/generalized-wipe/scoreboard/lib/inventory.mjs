/**
 * The independence inventory of prereg combinations.betterThanSingle (2), as
 * data. Facts are taken from the lanes' code and READMEs (which module each
 * stage imports from ../base/lib, which oracle decides). Pure.
 *
 * Oracle families: O1 body diff, O2 IR count, O3 disassembly, O4 runtime memory,
 * lexical (identifier / AST structure, no build).
 * "Two instruments" only if the deciding readers are of different families;
 * C1 is one instrument by the prereg ("same final oracle (O1)").
 */

export const FAMILIES = Object.freeze(['O1', 'O2', 'O3', 'O4', 'lexical']);
export const SHARED_PARTS = Object.freeze(['statementEnumerator', 'knockout', 'compileLauncher', 'flags', 'bodyExtraction', 'labelSource']);

/** Deciding reader per method (the oracle that turns its evidence into the answer). */
export const METHOD_FAMILY = Object.freeze({
  idea1: { family: 'O1', reader: 'knockout: function body sha with vs without the statement (base cells compileCell + bodyOf)' },
  idea2: { family: 'O2', reader: 'final-store: LLVM pass at pipeline start, writes with no later read per alloca' },
  idea3: { family: 'O4', reader: 'noninterference: secret-dependent bytes in the dead stack after return (runtime memory)' },
  'idea4-A2': { family: 'lexical', reader: 'secret-rank A2: AST structure (types, extern in/out flows), no identifiers' },
  'idea8a-A1': { family: 'lexical', reader: 'secret-rank A1: identifier tokens, types, callee names, comments' },
  idea5: { family: 'O2', reader: 'buffer-sensor: post-optimisation IR, stock vs sensor write counts' },
  idea7: { family: 'O2', reader: 'fate-ledger: join of idea 2 and idea 5 IR readings (no build of its own)' },
  idea8b: { family: 'O3', reader: 'secret-rank 8b: instruction-class counts of the as-written listing' },
});

const part = (shared, why) => ({ shared, why });

/**
 * One entry per measured combination. `labelSource.shared` true means the score's
 * label and a member are built from the same source: the prereg's "never scored
 * on a label a member produced" then blocks the claim.
 */
export const INVENTORY = Object.freeze([
  {
    combination: 'C1', task: 'T1', label: 'L1a',
    members: [{ method: 'idea2', role: 'proposes statements' }, { method: 'idea1', role: 'decides (knockout of the proposed statements)' }],
    oneInstrumentByPrereg: true,
    parts: {
      statementEnumerator: part(true, 'final-store maps rows to base stmt-v1 statements (enumerateStmts); knockout ablates the same stmt-v1 statements'),
      knockout: part(false, 'only idea 1 knocks out'),
      compileLauncher: part(false, 'final-store compiles through its own plugin runner; knockout through base cells compileCell'),
      flags: part(true, 'both take FLAGS from base/lib/cells.mjs'),
      bodyExtraction: part(false, 'final-store reads IR; knockout reads the asm body (bodyOf)'),
      labelSource: part(false, 'L1a is a frozen hand label produced by neither member'),
    },
  },
  {
    combination: 'C5', task: 'T3', label: 'L3',
    members: [{ method: 'idea2', role: "'no final overwrite' of the object (variant a; variant b: idea 7 'left')" }, { method: 'idea4-A2', role: 'top-1 object (primary arm A2)' }],
    oneInstrumentByPrereg: false,
    parts: {
      statementEnumerator: part(true, 'final-store and secret-rank both read the base stmt-v1 enumeration (statements / candidate objects)'),
      knockout: part(false, 'neither member knocks out'),
      compileLauncher: part(false, 'A2 does not compile (one clang AST dump per file)'),
      flags: part(false, 'A2 builds nothing'),
      bodyExtraction: part(false, 'A2 reads the AST; final-store reads IR'),
      labelSource: part(false, 'L3 plants delete frozen L1a erasers mechanically; neither member produced them'),
    },
  },
  {
    combination: 'C6', task: 'T2', label: "L2'",
    members: [{ method: 'idea1', role: 'cell reading from the knockout row (changed)' }, { method: 'idea3', role: 'cell reading from the residue class' }],
    oneInstrumentByPrereg: false,
    parts: {
      statementEnumerator: part(false, "idea 3's cell reading needs no statement (its knockout is used for T1/L1b only)"),
      knockout: part(false, "idea 3's T2 reading is the as-written cell, not a knockout"),
      compileLauncher: part(true, 'both compile through base cells compileCell'),
      flags: part(true, 'both take FLAGS from base/lib/cells.mjs'),
      bodyExtraction: part(false, 'idea 1 compares bodyOf shas; idea 3 runs the judged listing and reads memory'),
      labelSource: part(false, "L2' is a hand reading of the disassembly (O3), produced by neither member"),
    },
  },
  {
    combination: 'C2', task: 'T4', label: 'L4',
    members: [{ method: 'idea4-A2', role: 'ranks the objects (primary arm A2; A1 beside)' }, { method: 'idea3', role: 'confirms top-k objects (phenotype wipe statements and their filter-F objects)' }],
    oneInstrumentByPrereg: false,
    parts: {
      statementEnumerator: part(true, 'secret-rank candidates and the noninterference knockout statements both come from base stmt-v1'),
      knockout: part(false, 'only idea 3 knocks out (the object resolver W(S) is the knockout lane\'s filter-F record)'),
      compileLauncher: part(false, 'A2 does not compile'),
      flags: part(false, 'A2 builds nothing'),
      bodyExtraction: part(false, 'A2 reads the AST; idea 3 reads runtime memory'),
      labelSource: part(true, "L4 is built from secret-roles.json; idea 3's secret delivery is built from the same role table, and A2 shares the extern-contract construction (secret-rank README)"),
    },
  },
]);

export const NOT_BUILT = Object.freeze([{ combination: 'C7', why: 'optional in the prereg (idea 5 delta-positive repair -> idea 3 confirms); no lane built it' }]);

/** Families of the deciding readers of a combination's members. */
export function memberFamilies(entry) {
  return entry.members.map((m) => {
    const f = METHOD_FAMILY[m.method];
    if (!f) throw new Error(`no oracle family for ${m.method}`);
    return f.family;
  });
}

/** The inventory verdict of one entry. */
export function inventoryVerdict(entry) {
  const fams = memberFamilies(entry);
  const differ = new Set(fams).size > 1;
  const twoInstruments = differ && !entry.oneInstrumentByPrereg;
  const shared = SHARED_PARTS.filter((p) => entry.parts[p] && entry.parts[p].shared);
  return {
    combination: entry.combination, families: fams, twoInstruments,
    sharedParts: shared, labelShared: !!(entry.parts.labelSource && entry.parts.labelSource.shared),
    why: entry.oneInstrumentByPrereg ? 'one instrument by the prereg (same final oracle)' : differ ? `deciding readers ${fams.join(' vs ')}` : `same family ${fams[0]}`,
  };
}

export const inventoryTable = () => INVENTORY.map((e) => ({ ...e, verdict: inventoryVerdict(e) }));
