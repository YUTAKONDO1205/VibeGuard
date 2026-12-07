//===- History.h - per-unit state histories and the log they produce ------===//
//
// Part of the property observer plugin. Licence: Apache-2.0 WITH
// LLVM-exception (see compiler/LICENSE).
//
//===----------------------------------------------------------------------===//
//
// Three things here are deliberate and are the reason this is not just a
// counter.
//
// 1. Attribution is a pair, (pass, IR unit), never a pass alone. LLVM's
//    pipeline nests module inside call-graph inside function inside loop, and a
//    function pass's callback fires once per function. "The seventh pass" is
//    not a position anyone can point at; "DSEPass on handle_request" is.
//
// 2. The history runs to the end of the pipeline. A property can be removed in
//    one form and rebuilt in another -- a call replaced by inline stores that a
//    later pass turns back into a call -- and a checker that stops at the first
//    PRESENT -> LOST transition reports a loss that a later pass undid. Section
//    3 of compiler/schema/interfaces.md requires the whole sequence, and the
//    first loss and the final state are recorded as separate facts.
//
// 3. A unit can disappear. When a function is deleted its function-pass
//    callbacks simply stop arriving; nothing announces it. Left alone, the last
//    recorded state stays PRESENT for ever and the loss is never reported. So
//    the observer keeps its own census of the tracked units and records a
//    disappearance as a disappearance -- not as a loss of the property, because
//    those are different claims and merging them is how a checker starts lying.
//
// The log is line-oriented TSV. Field one is the record type:
//
//   HANDSHAKE schema moduleId target control effectSymbols mode reqLiveBranch
//             (effectSymbols is `-` when OBS_EFFECT_SYMBOLS is empty, which
//              only a configuration using OBS_EFFECT_POINTERS / OBS_EFFECT_ASM
//              can be)
//   SUBJECTRES seq moduleId role name resolution          (resolved|
//                                                          declaration-only|
//                                                          not-in-module|
//                                                          not-scanned)
//             role is subject|control, plus effect-pointer|effect-asm when the
//             opt-in effect forms are configured (note 4b)
//   PASS      seq phase passID passUnitKind passUnitName  (trace/forensic)
//   EV        seq phase passID passUnitKind unit lineage role count state
//             changed
//   UNIT      seq passID lineage unit event               (BORN|CLONE_BORN|
//                                                          REAPPEARED|
//                                                          BODY_REMOVED|ERASED)
//
// `passUnitKind` is the kind of IR unit the *pass* ran on (module, cgscc,
// function, loop); `unit` is always the function the count was taken in, since
// that is the only unit the oracle is defined over.
//   SNAP      seq passID unit count path                    (forensic)
//   SKIP      seq phase passID                              (unsupported unit kind)
//   SUMMARY   unit lineage role clone firstLossSeq firstLossPass
//             firstLossPrevPass firstLossPrevAfterPass firstLossFnIdx
//             finalState everPresent everLost everReintroduced lossEpisodes
//             fate fateSeq fatePass histLen
//   HIST      unit idx seq phase passID count state
//   STATS     passesSeen evRecords unitsTracked lineages skipped mode
//
// SUMMARY and HIST are also written, on their own, to `<OBS_OUT>.summary.tsv`
// after every change, so that a run whose process does not unwind still leaves
// a current attribution behind.
//
// 3a. `OBS_OUT` is a stem, not a filename, because a process can hold more than
//    one tracker. Under `-flto=thin` lld builds one `PassBuilder` per backend
//    module, on its own thread, and the plugin's registration callback runs once
//    per `PassBuilder`. Every one of those trackers used to open `OBS_OUT`
//    itself, with no append flag, and then write to it concurrently: the file
//    that survived was not the last backend's history but whatever the
//    interleaving left -- lines spliced mid-field, several modules' HANDSHAKE
//    records in one file, and a `.summary.tsv` beside it that looked perfectly
//    well-formed. A reader had no way to tell any of that from a healthy run.
//
//    So the log is opened lazily, at the first module boundary, which is the
//    earliest point at which a tracker knows which module it is the tracker for.
//    The first tracker in the process to get there keeps the unsuffixed name --
//    a plain compile and a full-LTO link make exactly one tracker, so both write
//    the same FILE NAMES they wrote before -- and every later one writes
//    `<OBS_OUT>.<sanitised module id>.tsv` with its `.summary.tsv` alongside.
//
//    "Byte for byte" is true of the compile path and is NOT true of full LTO,
//    and this comment claimed it of both until 2026-09-15. Compile: the object,
//    the main log, the side file and stderr are all identical to the previous
//    plugin's, measured. Full LTO: the file names are unchanged and the main
//    log is not, because the tracker now dies with the callbacks lld destroys,
//    so `finish()` runs where it never used to and writes `SUMMARY`, `HIST` and
//    `STATS` into it. The `SUMMARY` rows match the side file's; the `STATS`
//    counters do not, because the side file's were written at the last state
//    change and the main log's at the end.
//
//    Which tracker gets the unsuffixed name under ThinLTO is a race, and it is
//    deliberately not worth resolving: `<OBS_OUT>.modules` names every tracker.
//    One tab-separated line each, `<raw module id>\t<the log path that tracker
//    opened>`, appended under a mutex. The path is in there rather than left to
//    be re-derived so that a reader never has to know this naming convention,
//    and never has to guess which backend ended up with the unsuffixed file. A
//    reader that counts N lines in the manifest and finds fewer than N logs
//    knows a backend's history was lost -- which is the fact that used to be
//    silent.
//
// 3b. The stem form above is per PROCESS. A whole-project build runs one
//    compiler process per translation unit, every one of them is "the first
//    tracker in the process", and every one of them truncates the same
//    `OBS_OUT` -- the last compile's log is all that survives. So OBS_OUT may
//    also be a TEMPLATE, opt-in by containing `%m` (the sanitised module id) or
//    `%p` (the process id) in its file name. Each tracker expands it, opens the
//    result create-new -- on "file exists" it takes `<name>.<K>.tsv` instead,
//    so nothing on disk is ever truncated -- and appends one line to
//    `<OBS_OUT as written>.modules`, which is shared by every process using the
//    template and never truncated. A value with neither token is the stem form,
//    byte for byte.
//
// 4. A name that resolves to nothing is not an absence of the property.
//    `OBS_TARGET_FN` is a string, and a misspelt string produces a log in which
//    the control is PRESENT and the subject simply never appears -- the same
//    shape a genuine "the subject was erased before the first boundary" would
//    have, and one the co-resident control cannot distinguish, because the
//    control is fine. Whether the name resolves cannot be decided when the
//    plugin is loaded: `llvmGetPassPluginInfo` registers callbacks and there is
//    no module yet. It can only be decided the first time a module is walked,
//    which is where SUBJECTRES is written.
//
//    SUBJECTRES is a *fact about one module*, never a verdict about the run. In
//    a whole-project build the plugin is loaded for every translation unit, and
//    a subject that lives in one file is legitimately absent from all the
//    others; module-level evidence cannot tell that apart from a typo. The
//    verdict -- "no module in this run resolved the subject" -- belongs to
//    whatever reads the logs of the whole run, and lives in
//    lib/subject-resolution.mjs.
//
// 4b. The opt-in effect forms (OBS_EFFECT_POINTERS, OBS_EFFECT_ASM) are names
//    too, and a misspelt one fails the same way: a count of zero, so subject
//    and control both read ABSENT, which looks like a broken control or a
//    missing effect and is neither. Each configured pointer and the asm pattern
//    therefore gets its own SUBJECTRES row per module, under role
//    `effect-pointer` / `effect-asm`, and a loud line on stderr when it does
//    not resolve. Same record, same six fields, same four words; only the role
//    column has two more values, and readers that filter on `subject` /
//    `control` skip them.
//
//===----------------------------------------------------------------------===//

#ifndef PROPERTY_OBSERVER_HISTORY_H
#define PROPERTY_OBSERVER_HISTORY_H

#include "Config.h"

#include "llvm/ADT/StringRef.h"
#include "llvm/Support/raw_ostream.h"

#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace llvm {
class Function;
class Module;
} // namespace llvm

namespace propobs {

/// The states of compiler/schema/interfaces.md section 3.
///
/// NotApplicable is declared because the contract declares it, and is never
/// emitted by this component: deciding that a question lost its referent is a
/// judgement about the property, and an observer that made it would be deciding
/// the answer it is supposed to be measuring. A driver that can make that
/// judgement makes it from the Forensic snapshots.
enum class State {
  NotObserved,
  Present,
  Absent,
  Lost,
  Reintroduced,
  NotApplicable,
};

const char *stateName(State S);

/// What happened to the IR unit itself, which is a different question from what
/// happened to the property inside it.
enum class Fate {
  Live,
  /// Still in the module, but the body is gone -- it is a declaration now.
  BodyRemoved,
  /// No longer in the module at all.
  Erased,
};

const char *fateName(Fate F);

struct HistEntry {
  uint64_t Seq = 0;
  std::string Phase;
  std::string Pass;
  unsigned Count = 0;
  State St = State::NotObserved;
};

/// One concrete IR unit: a function, under the name it has in the module.
///
/// Clones get their own record. That is what stops the false reintroduction:
/// `handle_request.llvm.1041` starting its own history at PRESENT is a birth,
/// not the return of something lost.
struct UnitRecord {
  std::string Name;
  std::string Lineage;
  std::string Role; // "subject" or "control"
  bool Clone = false;

  uint64_t BornSeq = 0;
  std::string BornPass;
  bool HadBody = false;

  Fate UnitFate = Fate::Live;
  uint64_t FateSeq = 0;
  std::string FatePass;

  State Cur = State::NotObserved;
  bool EverPresent = false;
  bool EverLost = false;
  bool EverReintroduced = false;

  bool HaveFirstLoss = false;
  uint64_t FirstLossSeq = 0;
  std::string FirstLossPass;
  /// The pass of the last observation at which the effect was still counted.
  /// Usually the losing pass itself, seen at its `before` boundary.
  std::string FirstLossPrevPass;
  /// The pass of the previous `after` observation of this unit -- that is, the
  /// pass that ran immediately before the one blamed. This is the field that
  /// shows an attribution moved when the cause moved: it is read off the
  /// pipeline, not off the property, so a hard-coded answer cannot produce it.
  std::string FirstLossPrevAfterPass;
  /// Position of the loss in this unit's stream of (phase=after,
  /// unitKind=function) observations, zero-based; -1 when the loss was seen at
  /// a module, call-graph or loop boundary instead.
  long FirstLossFnIdx = -1;

  unsigned LossEpisodes = 0;
  unsigned FnAfterObs = 0;
  std::string LastPresentPass;
  std::string LastAfterPass;

  bool HaveLastCount = false;
  unsigned LastCount = 0;

  std::vector<HistEntry> Hist;
};

/// Owns the log, the census and every unit's history.
///
/// Holds no `Function *` and no `Module *`. A pointer to IR is valid only for
/// the duration of the callback that handed it over; anything kept between
/// callbacks is kept by name.
class Tracker {
public:
  explicit Tracker(Config Cfg);
  ~Tracker();

  /// Whether this tracker can still write. Not "the file is open": the file is
  /// not opened until the first module boundary (note 3a), and a tracker that
  /// has not reached one yet is perfectly healthy -- it is buffering. Only a
  /// path that could not be opened when the time came makes this false, and it
  /// stays false from then on.
  bool ok() const { return LogSt != LogState::Failed; }

  /// The file this tracker opened, or empty before the first module boundary.
  const std::string &logPath() const { return LogPath; }

  uint64_t nextSeq() { return ++Seq; }

  void handshake(const llvm::Module &M);

  /// Write, once per module, whether `OBS_TARGET_FN` and `OBS_CONTROL_FN`
  /// resolve to a defined function in it.
  ///
  /// Called from the full census, which is the earliest point at which the
  /// question has an answer at all. Records a fact and refuses to draw the
  /// conclusion from it -- see note 4 at the top of this file.
  void resolution(uint64_t S, const llvm::Module &M);

  /// Record that a pass ran, whatever unit it ran on. Written in Trace and
  /// Forensic modes only.
  void passRecord(uint64_t S, llvm::StringRef Phase, llvm::StringRef PassID,
                  llvm::StringRef UnitKind, llvm::StringRef UnitName);

  /// Take the census. `Full` walks the whole module and discovers units that
  /// did not exist before; the cheap form only asks whether the units already
  /// known are still there, which is a symbol-table lookup each.
  void syncModule(uint64_t S, llvm::StringRef PassID, const llvm::Module &M,
                  bool Full);

  /// Observe one function at one boundary.
  void observe(uint64_t S, llvm::StringRef Phase, llvm::StringRef PassID,
               llvm::StringRef UnitKind, const llvm::Function &F);

  /// An IR unit kind this component does not count.
  void skipRecord(uint64_t S, llvm::StringRef Phase, llvm::StringRef PassID);

  /// Write SUMMARY, HIST and STATS into the main log. Idempotent.
  void finish();

  const Config &config() const { return Cfg; }

private:
  UnitRecord *trackedUnit(llvm::StringRef Name, uint64_t S,
                          llvm::StringRef PassID);
  void setFate(UnitRecord &U, Fate F, uint64_t S, llvm::StringRef PassID);
  void writeSummaryFile();
  void emitSummaryInto(llvm::raw_ostream &OS) const;
  void snapshot(uint64_t S, llvm::StringRef PassID, const llvm::Function &F,
                unsigned Count);

  /// Choose this tracker's file names, claim its line in the manifest and open
  /// the log. Called once, from the first module boundary -- or, for a tracker
  /// that never reaches one, from `finish()` with an empty id.
  void openFor(llvm::StringRef ModuleId);

  /// The template form of `openFor` (note 3b). Called under the manifest lock.
  void openTemplated(llvm::StringRef ModuleId, unsigned Index);

  /// SUBJECTRES rows for OBS_EFFECT_POINTERS and OBS_EFFECT_ASM (note 4b).
  /// Writes nothing when neither is set.
  void effectResolution(uint64_t S, const llvm::Module &M);

  /// Where a record goes right now: the file once it is open, the pre-open
  /// buffer before that.
  llvm::raw_ostream &out();

  Config Cfg;

  /// Three states, not two, because "no file yet" and "no file ever" are
  /// different. A tracker before its first module boundary is Pending and its
  /// records are kept; a tracker whose path would not open is Failed and its
  /// records are dropped, loudly, once.
  enum class LogState { Pending, Open, Failed };
  LogState LogSt = LogState::Pending;

  std::unique_ptr<llvm::raw_fd_ostream> Out;

  /// Records emitted before the first module boundary. A function pass can fire
  /// before any module-level pass in a hand-written `opt` pipeline, and the old
  /// eager open meant those records landed in the file. Dropping them instead
  /// would have been a silent change to the compile path -- the one path this
  /// whole change is supposed to leave alone -- so they are held here and
  /// written out ahead of the HANDSHAKE that opens the file, in the order they
  /// were produced.
  ///
  /// Declared before the stream that writes into it: the stream holds a
  /// reference to it and must not outlive it.
  std::string PreOpen;
  std::unique_ptr<llvm::raw_string_ostream> PreOpenOS;

  /// Empty until the log is open. `LogPath` is what the manifest records;
  /// `SummaryPath` is set only on a successful open, so a tracker that could
  /// not open its log does not leave a side file with no log beside it.
  std::string LogPath;
  std::string SummaryPath;

  std::string LastModuleId;
  bool Announced = false;
  bool Finished = false;

  /// The module the last SUBJECTRES pair was written for, and whether any pair
  /// has been written at all. The second is what makes the "no module boundary
  /// was ever reached" case say so, instead of leaving the question unasked and
  /// unrecorded -- which is the failure this record exists to end.
  std::string ResolvedModuleId;
  bool ResolutionWritten = false;

  uint64_t Seq = 0;
  uint64_t PassesSeen = 0;
  uint64_t EvRecords = 0;
  uint64_t Skipped = 0;
  unsigned SnapSeq = 0;

  /// Concrete unit name -> its record. Insertion order is kept separately so
  /// that the summary is deterministic without depending on map ordering of
  /// names that a pass invented.
  std::map<std::string, UnitRecord> Units;
  std::vector<std::string> UnitOrder;
  std::vector<std::string> LineageOrder;
};

} // namespace propobs

#endif // PROPERTY_OBSERVER_HISTORY_H
