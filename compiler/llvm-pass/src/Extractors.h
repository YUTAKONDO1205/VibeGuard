// Targeted extractors: one per property class, each answering a question that
// was written down before the code was.
//
// There is no generic graph normaliser here on purpose. A normaliser has to
// decide what "the same thing" means for every property at once, and the
// decision it makes for a wipe is not the decision a fail-closed branch needs.
// Each extractor below carries its own notion of "the effect" and its own
// notion of "the thing the effect acts on", and says so in the record.
//
// Every one of them obeys compiler/schema/interfaces.md section 4:
//   * effects are counted by walking CallBase and resolving the callee, never
//     by asking the module whether a symbol exists;
//   * counting happens inside one IR unit;
//   * a control unit is counted alongside the subject at every checkpoint.

#ifndef IRCK_EXTRACTORS_H
#define IRCK_EXTRACTORS_H

#include "Record.h"

#include "llvm/ADT/SmallBitVector.h"
#include "llvm/IR/ValueHandle.h"

#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace llvm {
class Function;
class Module;
} // namespace llvm

namespace irck {

enum class Extractor {
  /// Secure erasure. Effect = call sites to a wipe symbol, plus inline stores
  /// of zero -- because above -O0 the compiler is entitled to render a wipe
  /// either way, and an extractor that only knows the call form reports the
  /// control as lost. The count alone decides nothing while the object is still
  /// there: what does is whether something put into it can reach its end
  /// without passing a wipe, compared with the first checkpoint (WipeScope).
  WipeEffect,
  /// Fail-closed branch / authorisation. Same call-site count, but it only
  /// counts while some conditional branch in the unit still tests a value, or a
  /// switch on a value decides whether the call is made. A branch on a constant
  /// decides nothing, so the call it guards is waiting to be swept up rather than
  /// protecting anything. A switch need not be in the source: above -O0 clang 18
  /// makes one out of `if (r != 3 && r != 17)`.
  GuardedCall,
  /// Forbidden call. Same walk, opposite polarity: a non-zero count is the
  /// finding.
  ForbiddenCallee,
  /// A call that must still be made from this unit -- an audit record. Call
  /// sites only. There is no zero-store half, because a zero store is not an
  /// audit record, and NO memory-object discriminator, because the property
  /// has no buffer: an audit call that takes the address of a stack event
  /// struct would otherwise read NOT_APPLICABLE when the call is deleted and
  /// the struct is promoted with it, which is a wrong answer rather than a
  /// missing one. The only NOT_APPLICABLE left is the unit itself going.
  RequiredCallee,
  /// A validator call that must DOMINATE the use of the value it validates.
  /// Presence is not the question: a validator still in the unit but moved
  /// onto one branch is reported as lost. "The use" is every reachable call
  /// site to a configured use symbol; "the validated value" is that call's
  /// argument at a configured index. A validator call counts for a use only
  /// when its own argument at its configured index is the same value and the
  /// call dominates the use instruction.
  DominatingCall,
};

const char *extractorName(Extractor E);
bool parseExtractor(const std::string &S, Extractor &Out);

enum class TargetKind { Alloca, Argument, Global, Other };
const char *targetKindName(TargetKind K);

/// What the effect acted on, at the point the effect was still there.
struct EffectTarget {
  TargetKind Kind = TargetKind::Other;
  /// Statically known size of the object in bytes; -1 when not an alloca or
  /// not statically known.
  int64_t SizeBytes = -1;
  /// true when the effect was a call site, false when it was an inline store.
  bool ViaCallSite = false;
  /// The object's IR name, when it has one. Size alone does not identify an
  /// object: two 16-byte allocas in one function are indistinguishable by size,
  /// and a checker that matched on size reported a promoted buffer as a deleted
  /// wipe whenever an unrelated object of the same size happened to survive.
  /// Empty when the name was discarded, which is a fact the verdict records
  /// rather than papers over.
  std::string Name;
};

/// An object the wipe extractor has to recognise again after passes have run.
/// It follows the object through replaceAllUsesWith -- InstCombine re-creates a
/// constant-size VLA as an array alloca, DeadArgumentElimination moves a
/// parameter to a new Function, and a pointer loaded from a struct field
/// resolves to the object once SROA promotes the field -- and becomes null when
/// the object is deleted. It does not follow a replacement by a plain constant
/// (poison, null): that is a deletion, and constants outlive the module.
///
/// A handle is a registration in the LLVMContext's side table. It adds nothing
/// to the IR and nothing reads it back but this plugin.
class ObjectHandle final : public llvm::CallbackVH {
  void deleted() override { setValPtr(nullptr); }
  void allUsesReplacedWith(llvm::Value *New) override;

public:
  ObjectHandle() = default;
  explicit ObjectHandle(const llvm::Value *V) : CallbackVH(V) {}
  ObjectHandle(const ObjectHandle &) = default;
  ObjectHandle &operator=(const ObjectHandle &) = default;
  const llvm::Value *get() const { return getValPtr(); }
};

/// What the functions of a module do that a unit calls. ir.wipe-effect reads their
/// bodies, and in a large file that is most of its work, so it is kept from one
/// checkpoint to the next. It holds addresses of functions and of globals: when a
/// function in it changes, or any may have been deleted, it has to be cleared.
class Callees {
public:
  Callees();
  ~Callees();
  bool has(const llvm::Function &F) const;
  void clear();
  struct Bodies;
  const std::unique_ptr<Bodies> Read;
};

/// The stack objects of a function that it puts something in, with those of what it
/// calls, by their size.
struct SameSize {
  bool Wiped = false; ///< one is always clear at the return, by a wipe that may go
  int64_t Others = 0; ///< how many may not be clear then
};
using LocalsBySize = std::map<int64_t, SameSize>;

/// What `ir.wipe-effect` asks of one unit, fixed at the pre-optimisation
/// checkpoint and put again at every later one. Subject and control each have
/// their own.
///
/// The question is about contents, for every object a wipe acts on: can
/// something that was put into the object still reach the end of it without
/// passing a wipe? Counting zero writes cannot answer that. Until 2026-12-22 an
/// unrelated `int flag = 0;` vouched for a wipe DSE had deleted, and so did the
/// buffer's own `= {0}`, which is a call to the same llvm.memset the wipe is.
///
///   put in    A call that is given the object's address and may write to it; a
///             store or a copy of anything but zeros; once the address may have
///             been kept by somebody, any call that writes memory it was not
///             given; and whatever the object held before this unit had it.
///   wipe      A zero write, for the bytes it writes. One that clears piece by
///             piece in a loop, or only if its own length is not zero, has done
///             its work where that loop or test is entered.
///   the end   A return, the end of the object's lifetime, the call that frees
///             it, a call that never comes back, and unwinding out of the unit.
///
/// Reading an object matters to none of the three. A zero write that nothing
/// put in can reach is an initialiser: it is not a wipe and names no object.
struct WipeScope {
  enum class Basis {
    /// No effect call site at the first checkpoint, or only initialisers: the
    /// wipe, if there is one, is written as stores and nothing names its object.
    /// Every zero store into a stack object or a pointer parameter counts,
    /// except initialisers and scalars that are only ever loaded and stored.
    EveryZeroStore,
    /// The objects the effect call sites act on.
    WipedObjects,
  };
  /// The bytes [Lo, Hi) of an object.
  struct Span {
    int64_t Lo, Hi;
    bool covers(const Span &O) const { return Lo <= O.Lo && O.Hi <= Hi; }
    bool meets(const Span &O) const { return Lo < O.Hi && O.Lo < Hi; }
  };
  /// A zero write seen at the first checkpoint.
  struct Write {
    llvm::WeakVH Inst;
    /// The same instruction in WipeScope::Points.
    size_t Point = 0;
    /// It is one of the unit's wipes.
    bool Wipe = false;
    /// A call of a helper that is in the module and in which, or in one that it
    /// calls, nothing could be read as a zero write.
    bool Blind = false;
    /// One pointer that may address several objects.
    bool Ambiguous = false;
    /// No compiler may leave it out: it is volatile, or a call into another module of
    /// a function that this one knows nothing about.
    bool Pinned = false;
  };
  /// What one wipe covered of one object. Exact is false when the offset or the
  /// length is not a constant, and Bytes is then an upper bound.
  struct Cover {
    size_t Write;
    Span Bytes;
    bool Exact;
  };
  /// Bytes every wipe covers whole or not at all. Exact when all that cover it
  /// are.
  struct Piece {
    Span Bytes;
    bool Exact;
  };
  /// An instruction of the first checkpoint that acts on some object or can write
  /// memory, and, for a direct call, what it calls.
  struct Point {
    llvm::WeakVH Inst, Callee;
    unsigned Opcode;
    /// The callee's body is in the module, so the call can be inlined.
    bool HasBody;
    /// What that body calls, and what those call in turn; and whether any of
    /// them calls something through a pointer, or writes something but zeros to
    /// memory that is not its own.
    std::vector<llvm::WeakVH> Calls;
    bool Indirect = false, Writes = false;
  };
  /// One of those, as one object sees it. Bit p + n, for n pieces, is about the
  /// second kind of end: a call that never comes back, or unwinding. The two are
  /// kept apart so that an assert() between the secret and its wipe, or a call
  /// that may throw there, does not hide what happens on the way to the return.
  struct Ahead {
    size_t Point;
    /// Something can come through here, or be put in here, and reach an end of
    /// the object with no wipe on the way. Loose is the same with no regard for
    /// the flags that rule a way out.
    llvm::SmallBitVector Open, Loose;
    /// What may be in there before it, what it puts something in, and what is
    /// cleared somewhere on from here.
    llvm::SmallBitVector Found, Fills, Cleared;
    /// ... by a pointer it is given, and not one that somebody kept.
    bool Direct;
    /// The object ends here.
    bool Ends;
  };
  /// One side of a conditional branch: the program goes on here if `On` is (or
  /// is not) `Want`. It is known again as long as the comparison is.
  struct Turn {
    ObjectHandle On;
    const llvm::Constant *Want;
    bool Is;
  };
  /// One of those, as one object sees it, at so many branches; bits as in Ahead.
  /// Refilled: something is put in further on, and reaches an end with no wipe on
  /// the way.
  struct Taken {
    size_t Turn;
    unsigned Branches;
    llvm::SmallBitVector Open, Loose, Found, Refilled, RefilledLoose;
  };
  /// The bits a zero write clears, wipe or not, those in which it found
  /// something, those of them in which that is what another wipe may have left, because
  /// nobody knows how far it went, and the innermost turn that is taken on every way to it: an
  /// index into Object::Turns.
  struct Clear {
    size_t Write;
    llvm::SmallBitVector Bits, Reached, Left;
    std::optional<size_t> Behind;
  };
  /// Bytes that a helper, called at a point, clears on some ways only.
  struct Partial {
    size_t Point;
    Span Bytes;
    bool Exact;
  };
  struct Object {
    ObjectHandle Base;
    /// The object is not Base but what the pointer kept at Base + At addresses.
    bool Pointee = false;
    int64_t At = 0;
    /// The other pointers that addressed it, if it is the second kind, and how far
    /// into it. The slot goes when SROA dissolves the structure it is in, and the
    /// pointer that was kept there takes the place of what was loaded from it.
    std::vector<std::pair<ObjectHandle, int64_t>> Names;
    /// The one before this once more, read without the wipes that may be of
    /// another object. `memset(p, 0, n)` with `p` one of two buffers would vouch
    /// for the wipe of each of them otherwise.
    bool Sure = false;
    std::vector<Piece> Pieces;
    std::vector<Cover> Wipes;
    std::vector<Clear> Clears;
    std::vector<Ahead> Points;
    std::vector<Taken> Turns;
    /// The same from the object's start, for what it held before the unit had it.
    llvm::SmallBitVector OpenFromStart, LooseFromStart, ClearedFromStart;
    /// What something put in could already bring to an end.
    llvm::SmallBitVector Open, Loose;
    /// How often each piece is cleared with something in it.
    std::vector<int64_t> Passes;
    /// The calls of functions of the module that clear it on some ways only.
    std::vector<Partial> Sometimes;
  };
  /// A call of a function of the module that wipes stack objects of its own, or
  /// calls one that does: the sizes of all that it puts something in, and of those.
  struct Callee {
    size_t Point;
    LocalsBySize Locals;
  };

  Basis By = Basis::EveryZeroStore;
  /// An effect call that is given no object is one of the wipes.
  bool Unplaced = false;
  std::vector<Object> Objects;
  std::vector<Write> Writes;
  std::vector<Point> Points;
  std::vector<Turn> Turns;
  /// The second kind of end, as of the first checkpoint. One that a pass has
  /// found out about since, or brought in with a helper, was always there and
  /// could not be seen.
  std::vector<llvm::WeakVH> Stops;
  std::vector<Callee> Inner;
  std::shared_ptr<Callees> Known = std::make_shared<Callees>();
  /// The stack objects of the first checkpoint.
  std::vector<llvm::WeakVH> Locals;
};

/// One extractor's reading of one IR unit at one checkpoint.
struct UnitFacts {
  bool UnitPresent = false;

  int64_t EffectCallSites = 0;
  int64_t ZeroStores = 0;
  int64_t ForbiddenCallSites = 0;
  /// Conditional branches on a value. For ir.guarded-call, and only in a unit that
  /// has none: switches on a value that decide whether an effect call is made.
  int64_t LiveCondBranches = 0;

  int64_t AllocaCount = 0;
  std::vector<int64_t> AllocaSizes; // statically known only, ascending
  /// (name, size) for every alloca in the unit, in program order and never
  /// sorted -- the pairing is the point, and sorting one half would break it.
  std::vector<std::pair<std::string, int64_t>> AllocaObjects;
  int64_t AllocasEscapingToOpaqueCall = 0;

  std::vector<EffectTarget> Targets;

  /// ir.wipe-effect only, and written only into its records.
  ///
  ///   Basis                  the rule the unit was read by; null when no scope
  ///                          was taken (the unit was not a definition at the
  ///                          first checkpoint)
  ///   CountedWrites          the zero writes that count as the effect:
  ///                          EffectCallSites + WipeHelperCalls + ZeroStores
  ///                          - UncountedWrites
  ///   WipeHelperCalls        calls of a function of the module that the policy
  ///                          does not name and that clears what it is given: a
  ///                          destructor, a clean-up helper
  ///   UncountedWrites        effect call sites and in-scope zero writes that do
  ///                          not: an initialiser, a call on some other object,
  ///                          a field set to zero beside the bytes a wipe covers
  ///   ZeroStoresOutOfScope   zero stores into anything else
  ///   WipedObjectsLeft       objects into which something now reaches the end
  ///                          uncleared that did not before. Any makes the unit
  ///                          LOST.
  ///   WipedObjectsUndecided  objects for which that cannot be told. Any makes
  ///                          the unit NOT_OBSERVED, unless it is LOST.
  ///
  /// Three more are not in the record; the verdict's reason says it.
  ///
  ///   WipedObjectsGone       every object the wipes acted on has been deleted
  ///   WipedObjectsHeld       some are there, and in none of them can anything
  ///                          reach the end that could not before
  ///   ZeroedElsewhere        a store of zero into some other object of the unit
  ///                          that was not there at the first checkpoint
  const char *Basis = nullptr;
  int64_t CountedWrites = 0;
  int64_t WipeHelperCalls = 0;
  int64_t UncountedWrites = 0;
  int64_t ZeroStoresOutOfScope = 0;
  int64_t WipedObjectsLeft = 0;
  int64_t WipedObjectsUndecided = 0;
  bool WipedObjectsGone = false;
  bool WipedObjectsHeld = false;
  bool ZeroedElsewhere = false;

  /// ir.dominating-call only. Zero for every other extractor, and not written
  /// into their records, so a record from the other four is unchanged.
  ///
  ///   UseCallSites     reachable call sites to a use symbol
  ///   DominatedUses    ...whose validated value a bound validator call dominates
  ///   UndominatedUses  ...that no bound validator call dominates (includes unbound)
  ///   UnboundUses      ...whose validated value no validator call takes at all
  ///   UnreachableUses  use call sites in blocks unreachable from the entry.
  ///                    Excluded from the four above, because LLVM's dominance
  ///                    query answers "dominated" for any unreachable use, and
  ///                    a use counted that way would vouch for itself.
  int64_t UseCallSites = 0;
  int64_t DominatedUses = 0;
  int64_t UndominatedUses = 0;
  int64_t UnboundUses = 0;
  int64_t UnreachableUses = 0;

  /// The number the oracle compares. Which counters feed it is the extractor's
  /// business and is recorded, so two channels cannot "agree" while asking
  /// different questions.
  int64_t effect(Extractor E) const;

  Json toJson(Extractor E) const;
};

struct ExtractorConfig {
  std::vector<std::string> EffectSymbols;
  std::vector<std::string> ForbiddenSymbols;

  /// ir.guarded-call only: look for a switch where no branch tests a value.
  bool Guard = false;

  /// ir.dominating-call only. The validator is spelled by EffectSymbols.
  bool Dominance = false;
  std::vector<std::string> UseSymbols;
  unsigned UseArg = 0;
  unsigned ValidatorArg = 0;
  /// Positive control only: decide dominance by basic block instead of by
  /// instruction. A validator called after the use in the same block is then
  /// reported as dominating it, which is the error the negative control
  /// exists to catch.
  bool DominanceByBlock = false;
};

/// Decide what a wipe is in this unit. Called once per unit, on a definition,
/// at the pre-optimisation checkpoint.
WipeScope takeWipeScope(const llvm::Function &F, const ExtractorConfig &C);

/// Read one IR unit. `F` may be a declaration; UnitPresent reports that.
/// `Scope` is ir.wipe-effect's and null for every other extractor.
UnitFacts collectFacts(const llvm::Function &F, const ExtractorConfig &C,
                       const WipeScope *Scope = nullptr);

/// The naive oracle, kept and recorded precisely so the record can show what it
/// would have said. It asks the module whether a symbol exists -- the C++
/// spelling of a grep -- and a deleted call leaves the declaration behind, so
/// above -O0 it keeps answering "present" after the effect is gone.
bool naiveModuleSymbolPresent(const llvm::Module &M,
                              const std::vector<std::string> &Symbols);

/// Call sites to the effect symbols across the whole module. Recorded next to
/// the per-unit count so that interfaces.md section 4's second rule -- count
/// inside one IR unit -- is a number in the record rather than a promise: after
/// inlining these two diverge, and the module-wide one is the number that keeps
/// reporting an effect from a function nobody calls.
int64_t moduleWideCallSites(const llvm::Module &M,
                            const std::vector<std::string> &Symbols);

/// Effect symbols that the module still declares and nothing calls. This is the
/// residue a deleted call leaves behind, and it is the reason a name lookup is
/// not an oracle: it goes on answering "present" until an unrelated pass sweeps
/// the declaration away, which then gets the blame.
std::vector<std::string>
declaredButUncalledSymbols(const llvm::Module &M,
                           const std::vector<std::string> &Symbols);

} // namespace irck

#endif
