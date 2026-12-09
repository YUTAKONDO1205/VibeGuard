/**
 * sensor-v1 rows (one per object) and sensor-file-v1 records (one per file x
 * compiler x level), built from compareBuilds (./ir-read.mjs) and the cell
 * digests. Pure.
 *
 * The cells of one (file, compiler, level), all through compileCell:
 *   plain       no plugin (the base lane's `w` cell)
 *   tagAsm      plugin in tag mode + -fno-discard-value-names, assembly
 *   sensorAsm   plugin in sensor mode, assembly (the toggle another lane uses)
 *   sensorNamesAsm  sensor mode + -fno-discard-value-names, assembly
 *   tagIr       tag mode + names, LLVM IR (the stock side of the reading)
 *   sensorIr    sensor mode + names, LLVM IR (the sensor side)
 * A cell digest is {exit, body, ctl, controlOk}: exit 0 when it compiled,
 * body = sha256 of bodyOf(asm, fn), ctl = sha256 of bodyOf(asm, control fn),
 * controlOk = controlPresent(asm).ok.
 *
 * Checks carried on the file record:
 *   tagInert     tag mode + names changes neither the target's nor the
 *                control's assembly (so the tag-mode IR stands for stock)
 *   namesInert   -fno-discard-value-names changes neither body under the
 *                sensor (so the named sensor IR stands for the sensor build)
 *   controlHeld  the co-resident control is present in the stock listing and
 *                its body is byte-identical in the sensor listing
 */

export const ROW_SCHEMA = 'sensor-v1';
export const FILE_SCHEMA = 'sensor-file-v1';
export const CELL_NAMES = Object.freeze(['plain', 'tagAsm', 'sensorAsm', 'sensorNamesAsm', 'tagIr', 'sensorIr']);

const ok = (c) => c && c.exit === 0;

/** -> {file, rows}. `cmp` may be null when an IR cell did not compile. */
export function buildRecords({ id, compiler, level, fn, cells, cmp }) {
  const exits = Object.fromEntries(CELL_NAMES.map((k) => [k, cells[k] ? cells[k].exit : null]));
  const compiled = CELL_NAMES.every((k) => ok(cells[k]));
  const { plain, tagAsm, sensorAsm, sensorNamesAsm } = cells;
  const tagInert = ok(plain) && ok(tagAsm) && plain.body !== null && tagAsm.body === plain.body && tagAsm.ctl === plain.ctl;
  const namesInert = ok(sensorAsm) && ok(sensorNamesAsm) && sensorAsm.body !== null && sensorNamesAsm.body === sensorAsm.body && sensorNamesAsm.ctl === sensorAsm.ctl;
  const controlHeld = ok(plain) && ok(sensorAsm) && plain.controlOk === true && plain.ctl !== null && sensorAsm.ctl === plain.ctl;
  const asmBodyChanged = ok(plain) && ok(sensorAsm) && plain.body !== null && sensorAsm.body !== null ? sensorAsm.body !== plain.body : null;
  const objs = cmp ? cmp.objects : [];
  const rows = objs.map((o) => ({
    schema: ROW_SCHEMA,
    id, compiler, level,
    object: o.object,
    bytes: o.bytes,
    name: o.name,
    state: o.state,
    refused: o.refused,
    barriersPlaced: o.barriersPlaced,
    barriersSeen: o.barriersSeen,
    stockPresent: o.stockPresent,
    sensorPresent: o.sensorPresent,
    stockWrites: o.stockWrites,
    sensorWrites: o.sensorWrites,
    delta: o.delta,
    onlyStock: o.onlyStock,
    sensorOnly: o.sensorOnly,
    controlHeld,
  }));
  const file = {
    schema: FILE_SCHEMA,
    id, compiler, level, fn,
    compiled,
    exits,
    fnInStock: cmp ? cmp.stockPresent : null,
    fnInSensor: cmp ? cmp.sensorPresent : null,
    censusAgrees: cmp ? cmp.censusAgrees : null,
    objects: objs.length,
    sensed: objs.filter((o) => o.state === 'sensor').length,
    refused: objs.filter((o) => o.state === 'refused').length,
    deltaObjects: objs.filter((o) => o.delta > 0).length,
    deltaWrites: objs.reduce((s, o) => s + o.delta, 0),
    onlyStockWrites: objs.reduce((s, o) => s + o.onlyStock, 0),
    tagInert,
    namesInert,
    controlHeld,
    asmBodyChanged,
    stockUntaggedAllocas: cmp ? cmp.stockUntaggedAllocas : null,
    sensorUntaggedAllocas: cmp ? cmp.sensorUntaggedAllocas : null,
    stockUnknownWrites: cmp ? cmp.stockUnknownWrites : null,
    sensorUnknownWrites: cmp ? cmp.sensorUnknownWrites : null,
    stockStrayBarriers: cmp ? cmp.stockStrayBarriers : null,
    cellKeys: Object.fromEntries(CELL_NAMES.map((k) => [k, cells[k] ? cells[k].key ?? null : null])),
  };
  return { file, rows };
}

/** The census indices of the delta-positive objects of one file's rows (the two-pass selection). */
export function deltaPositive(rows) {
  return [...new Set(rows.filter((r) => r.delta > 0).map((r) => r.object))].sort((a, b) => a - b);
}

/** What --check compares: the whole record (cell keys included) and its rows in object order. */
export function comparable(file, rows) {
  return JSON.stringify({ file, rows: [...rows].sort((a, b) => a.object - b.object) });
}
