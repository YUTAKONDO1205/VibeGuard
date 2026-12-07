//===- Config.h - how the observer is told what to watch ------------------===//
//
// Part of the property observer plugin. Licence: Apache-2.0 WITH
// LLVM-exception (see compiler/LICENSE).
//
//===----------------------------------------------------------------------===//
//
// Everything the observer needs arrives through the environment, because the
// plugin is loaded by a compiler driver whose command line belongs to the build
// system rather than to us. Adding a flag would mean changing that command
// line, and a changed command line is a changed compilation -- the one thing
// this component exists to avoid.
//
//===----------------------------------------------------------------------===//

#ifndef PROPERTY_OBSERVER_CONFIG_H
#define PROPERTY_OBSERVER_CONFIG_H

#include <string>
#include <vector>

namespace propobs {

/// How much the observer records.
///
/// The distinction is only in what is written out. All three modes run the same
/// state machine over the same observations, so a Standard run and a Trace run
/// of the same compilation agree on the attribution; Trace simply also shows
/// the passes where nothing changed.
enum class Mode {
  /// Boundaries only: state changes, unit births and deaths, the summary.
  Standard,
  /// Every pass, every observation of a tracked unit, whether or not anything
  /// changed. This is what the ground-truth harness reads.
  Trace,
  /// Trace, plus the IR of the tracked unit written out at every boundary where
  /// its count changed, so that a driver can re-apply its own predicate to
  /// exactly the IR this plugin counted instead of trusting the count.
  Forensic,
};

struct Config {
  std::string TargetFn;
  std::string ControlFn;
  std::vector<std::string> EffectSymbols;

  /// OBS_EFFECT_POINTERS, opt-in. Global variables that hold a function
  /// pointer: a call whose callee operand is a `load` of one of them counts as
  /// the effect. Empty when the variable is unset, and then nothing that was
  /// counted before is counted differently -- an indirect call is still
  /// skipped exactly as it always was.
  ///
  /// This exists because a wipe routed through `void (*volatile p)(...)` is a
  /// deliberate idiom (it is what stops the compiler from proving the call
  /// dead), and `getCalledFunction()` is null for every such call, so
  /// OBS_EFFECT_SYMBOLS cannot name it at all.
  std::vector<std::string> EffectPointers;

  /// OBS_EFFECT_ASM, opt-in. One substring of an inline-asm template: an
  /// inline-asm call whose asm text contains it counts as the effect. One
  /// pattern and not a list on purpose -- asm text contains commas, so the
  /// separator every other list here uses would split it.
  std::string EffectAsm;
  bool HaveEffectAsm = false;

  std::string OutPath;

  /// OBS_OUT contains `%m` or `%p`, so it is a template expanded per tracker
  /// rather than a stem. See History.h note 3b.
  bool OutTemplate = false;

  std::string SnapshotDir;

  /// For properties whose protection is a branch: the reporting call only
  /// counts while the branch that guards it still depends on a value. Without
  /// this the plugin counts an already-neutralised check as present, and then
  /// disagrees with the other observation channels -- which is the failure this
  /// flag exists to prevent, since all of them must be asking the same question
  /// for their agreement to mean anything.
  bool RequireLiveBranch = false;

  Mode ObsMode = Mode::Standard;

  bool Valid = false;
  /// Why the configuration was rejected. Empty when Valid.
  std::string Rejected;
};

/// Read the configuration from OBS_* environment variables.
Config loadConfig();

const char *modeName(Mode M);

std::vector<std::string> splitCommas(const std::string &S);

/// Does this OBS_OUT value ask for per-tracker expansion? True when it holds
/// `%m` or `%p` (a `%%` before either is a literal percent sign, not a token).
bool isOutTemplate(const std::string &Out);

/// Why a template OBS_OUT cannot be used, or empty when it can. Tokens are
/// expanded only in the last path component -- a token in a directory would
/// name a directory nobody created, and the open would fail one compile at a
/// time -- and the only tokens are `%m`, `%p` and `%%`.
std::string checkOutTemplate(const std::string &Out);

/// Expand a template OBS_OUT. `%m` becomes `ModuleToken`, `%p` the process id,
/// `%%` a percent sign.
std::string expandOutTemplate(const std::string &Out,
                              const std::string &ModuleToken,
                              unsigned long long Pid);

} // namespace propobs

#endif // PROPERTY_OBSERVER_CONFIG_H
