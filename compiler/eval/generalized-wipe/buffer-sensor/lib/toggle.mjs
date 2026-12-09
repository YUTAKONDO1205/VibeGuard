/**
 * The command-line arguments that load the buffer-sensor plugin into clang-18,
 * as one toggle string for compileCell (../../base/lib/cells.mjs). Pure.
 *
 * clang parses -mllvm before it runs a pass, and a module given only with
 * -fpass-plugin is loaded later than that, so its options would be "unknown
 * command line argument". `-Xclang -load -Xclang <so>` loads the module first
 * (its options register), and `-fpass-plugin=<so>` installs the pass. Both
 * name the same file.
 *
 * The plugin's path must carry its sha256 (run-build-plugin.mjs copies the
 * build to libGwBufferSensor-<sha12>.so): the cache key holds the toggle
 * string, not the module's bytes, so a module rebuilt in place under the same
 * path would be served stale cache entries.
 *
 * A toggle string holds a lab path: it must never be written to a tracked file.
 */

export const FN_PLACEHOLDER = '@FN@';
export const MODES = Object.freeze(['tag', 'sensor']);

const NO_SPACE = /^\S+$/;

/**
 * @param {string} pluginPath  absolute path of the plugin module (no spaces)
 * @param {string} fn          the target function, or FN_PLACEHOLDER
 * @param {object} [o]
 * @param {'tag'|'sensor'} [o.mode]   default 'sensor'
 * @param {number[]} [o.objs]         census indices that get a barrier (two-pass repair)
 * @param {boolean} [o.names]         keep IR value names (-fno-discard-value-names)
 * @param {boolean} [o.ir]            emit LLVM IR (-emit-llvm) instead of assembly
 */
export function sensorToggle(pluginPath, fn, o = {}) {
  const mode = o.mode ?? 'sensor';
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`);
  if (typeof pluginPath !== 'string' || !NO_SPACE.test(pluginPath)) throw new Error('plugin path must be a string without whitespace');
  if (typeof fn !== 'string' || !/^[A-Za-z_@][A-Za-z0-9_@]*$/.test(fn)) throw new Error(`not a function name: ${fn}`);
  const parts = ['-Xclang', '-load', '-Xclang', pluginPath, `-fpass-plugin=${pluginPath}`, '-mllvm', `-gwbs-fn=${fn}`];
  if (mode !== 'sensor') parts.push('-mllvm', `-gwbs-mode=${mode}`);
  if (o.objs !== undefined) {
    if (!Array.isArray(o.objs) || o.objs.length === 0 || !o.objs.every((x) => Number.isInteger(x) && x >= 0)) {
      throw new Error('objs must be a non-empty list of census indices');
    }
    parts.push('-mllvm', `-gwbs-objs=${[...new Set(o.objs)].sort((a, b) => a - b).join(',')}`);
  }
  if (o.names) parts.push('-fno-discard-value-names');
  if (o.ir) parts.push('-emit-llvm');
  return parts.join(' ');
}

/** The sensor toggle with the target function left as FN_PLACEHOLDER. */
export const toggleTemplate = (pluginPath) => sensorToggle(pluginPath, FN_PLACEHOLDER);

/** Fill FN_PLACEHOLDER in a template. */
export function toggleFor(template, fn) {
  if (typeof template !== 'string' || !template.includes(FN_PLACEHOLDER)) throw new Error('template has no function placeholder');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(fn)) throw new Error(`not a function name: ${fn}`);
  return template.split(FN_PLACEHOLDER).join(fn);
}
