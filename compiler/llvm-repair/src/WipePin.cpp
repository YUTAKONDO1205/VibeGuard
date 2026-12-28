// WipePin -- the deliberately invasive repair plugin.
//
// This pass changes the object file on purpose. Everything else under
// compiler/ that loads into clang is an observer and is measured to leave the
// output byte-identical; this one exists to make the output different, in one
// narrow way: a zero-fill llvm.memset in a selected function is marked
// volatile, so no later pass may delete it as a dead store.
//
// It is the "repair" in find -> repair -> confirm. It is never the "confirm":
// the record written here says what this pass did to the IR, and whether the
// wipe then survived to the assembly is decided by the same stock observation
// that found it missing, re-run with this plugin loaded. A repair tool that
// grades its own repair has only measured its own intentions.
//
// Two properties are load-bearing, as in MarkerPass next door:
//
//   1. It registers on the pipeline-start extension point, so -fpass-plugin=
//      alone makes it run, and it runs before SROA, InstCombine and DSE ever
//      see the memset. A pass that ran after them would find nothing left to
//      pin in exactly the cases it exists for.
//   2. isRequired() is true, so an optnone function (every function at -O0) is
//      not skipped. A pin that silently did not happen at -O0 would be a record
//      saying one thing and an object saying another.
//
// Configuration and its refusals are in PinSelector.h.
//
// A pin is not a repair. A zero-fill memset is also what `= {0}` lowers to, and
// what a model writes to clear a buffer BEFORE it fills it; pinning that one
// leaves the real wipe -- often a loop of stores, which the pin cannot see --
// exactly as removable as it was. So every recorded site carries
// `followedByUse`: whether some other instruction touching the same stack
// object can run after it. A pinned site with a later use is initialiser-like,
// and stderr says so (the "partial" line), because a record that only counts
// pins would read that compile as repaired. wipe-pin-v2 changes only how that
// question is answered: an edge of clang's cleanup dispatch that the path being
// followed cannot take no longer counts (CleanupDispatch, below).
//
// Loaded into a pipeline that never runs pipeline start -- an LTO link's, full
// or thin, at any level -- the pass is never added, so it never runs, never
// writes a record, and pins nothing; but the load-time callback has already
// removed whatever was at WPIN_OUT, which in a build that exports WPIN_* to
// every step is the record its compile step wrote. That used to happen with rc
// 0 and nothing on stderr. Now the first pass such a pipeline runs makes the
// plugin say so, once per process (sayIfNoPipelineStart, below). It is a pass
// instrumentation callback, not a pass: it reads three flags and prints; it
// never sees or touches the IR, and it writes no record.
//
// wipe-pin-v3 (../schema/wipe-pin.md section 14) adds three things, all off by
// default, and a check that is always on:
//
//   - WPIN_BARRIER_CALLS=1: a zero-fill memset or bzero that reaches pipeline
//     start as a call (the -D_FORTIFY_SOURCE wrapper memset.inline,
//     __memset_chk, a libcall memset, bzero) gets an empty asm barrier that
//     reads its destination, right after the call (BarrierSite, below). So does
//     a memset, call or intrinsic, whose fill is not a constant: it may be a
//     zero fill, and nothing at pipeline start can say (FillValue, below);
//   - WPIN_ZERO_COPY=1: a copy of zeros is repaired, in every form copyArgsOf
//     reads (below). From an all-zero constant global: llvm.memcpy and
//     llvm.memmove are replaced by a volatile llvm.memset (llvm.memcpy.inline
//     by a volatile llvm.memset.inline), and a call is given the same barrier.
//     A copy of zeros no constant names, which is what `k = (struct T){0}` and
//     `m = k = zeros` are, gets one of the two as well (ZeroAssign, below);
//   - WPIN_BUFFER_BARRIER=1: a stack buffer that some zero fill writes -- a
//     memset, a loop of zero stores, a copy from an all-zero constant -- and
//     that is not only initialised gets an empty asm barrier that reads it
//     directly before each of its llvm.lifetime.end calls, or, when it has
//     none, before each reachable `ret` the buffer dominates (before the
//     musttail call, when the `ret` follows one) (BufferSite, below);
//   - the version handshake: before it reads anything else, the pass compares
//     the module's producer, the module's intrinsic numbering and the host's
//     own intrinsic table with the LLVM this plugin was built against, and
//     refuses on a difference (checkHost, below).
//
// With the three variables unset, the code emitted is meant to be exactly what
// the v2 plugin emitted; the record says so with three blocks that read
// enabled: false. The fixture loop compares the -S output with the v2 build's.

#include "PinSelector.h"
#include "Record.h"

// For libWipeKnockout.so, the build of this file that vgpin-confirm compares the
// repaired object with (Knockout.h). In libWipePin.so it is nothing.
#ifdef WPIN_KNOCKOUT_BUILD
#define WPIN_KNOCKOUT(...) __VA_ARGS__
#else
#define WPIN_KNOCKOUT(...)
#endif

#include "llvm/ADT/Any.h"
#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/SmallPtrSet.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Analysis/CFG.h"
#include "llvm/Analysis/LoopInfo.h"
#include "llvm/Analysis/ValueTracking.h"
#include "llvm/Config/llvm-config.h"
#include "llvm/IR/Argument.h"
#include "llvm/IR/CFG.h"
#include "llvm/IR/Constants.h"
#include "llvm/IR/DebugInfo.h"
#include "llvm/IR/DebugInfoMetadata.h"
#include "llvm/IR/DebugLoc.h"
#include "llvm/IR/Dominators.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/GlobalValue.h"
#include "llvm/IR/IRBuilder.h"
#include "llvm/IR/InlineAsm.h"
#include "llvm/IR/InstIterator.h"
#include "llvm/IR/InstrTypes.h"
#include "llvm/IR/Instructions.h"
#include "llvm/IR/IntrinsicInst.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/PassInstrumentation.h"
#include "llvm/IR/PassManager.h"
#include "llvm/Passes/OptimizationLevel.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/Passes/PassPlugin.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/raw_ostream.h"
#ifdef WPIN_KNOCKOUT_BUILD
#include "llvm/Transforms/Utils/BasicBlockUtils.h"
#endif

#include <atomic>
#include <cstdint>
#include <cstdlib>
#include <ctime>
#include <limits>
#include <iterator>
#include <memory>
#include <set>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

using namespace llvm;

namespace wpin {

using irck::Json;

namespace {

/// The pointer parameter a load reads back, if the load is from the stack slot
/// the front end spilled that parameter to and the slot is used for nothing
/// else.
///
/// This pass runs at pipeline start, before SROA, so a wipe through a pointer
/// parameter does not address the Argument: it addresses whatever was loaded
/// from `%p.addr`. Without this, every such wipe would be classified "other"
/// and "argument" would be a word the record could never contain. It sees
/// through exactly that one front-end shape and nothing more general.
const Argument *spilledArgument(const LoadInst &LI) {
  const auto *Slot =
      dyn_cast<AllocaInst>(LI.getPointerOperand()->stripPointerCasts());
  if (!Slot) return nullptr;
  const Argument *Found = nullptr;
  for (const User *U : Slot->users()) {
    if (const auto *SI = dyn_cast<StoreInst>(U)) {
      if (SI->getPointerOperand() != Slot) return nullptr; // the slot escapes
      const auto *A = dyn_cast<Argument>(SI->getValueOperand());
      if (!A || (Found && Found != A)) return nullptr;
      Found = A;
      continue;
    }
    if (isa<LoadInst>(U)) continue;
    if (const auto *II = dyn_cast<IntrinsicInst>(U))
      if (II->isLifetimeStartOrEnd()) continue;
    return nullptr;
  }
  return Found;
}

/// The same four words, with the same meaning, as classifyTarget in
/// compiler/llvm-pass/src/Extractors.cpp, so a pinned site and an observed
/// effect target can be read side by side -- with the one difference that this
/// reads pre-SROA IR, hence spilledArgument above.
const char *destKindOf(const Value *Dest) {
  const Value *UO = getUnderlyingObject(Dest);
  if (isa<AllocaInst>(UO)) return "alloca";
  if (isa<Argument>(UO)) return "argument";
  if (isa<GlobalValue>(UO)) return "global";
  if (const auto *LI = dyn_cast<LoadInst>(UO))
    if (spilledArgument(*LI)) return "argument";
  return "other";
}

bool isZeroFill(const MemSetInst &MS) {
  const auto *CI = dyn_cast<ConstantInt>(MS.getValue());
  return CI && CI->isZero();
}

/// What the fill argument of a memset says, at pipeline start, about the bytes
/// written.
///
/// Only the low byte counts: the argument of a call is an int, and memset
/// converts it to unsigned char, so `memset(p, 256, n)` is a zero fill. Reading
/// the whole int as "not zero" would file a wipe under "not a wipe".
///
/// Variable is anything that is not a ConstantInt: an argument, a load, a
/// constant expression. It may be zero -- a helper `fill(p, c, n)` called with
/// 0 is one, and so is a local `int c = 0` before SROA -- so it is neither a
/// wipe nor known not to be one.
/// Undef is undef or poison: the optimiser may drop a memset of undef even when
/// something reads the buffer afterwards, so a barrier would promise what it
/// cannot keep. (A variable that is never initialised is a load here, and
/// becomes undef only later: its memset gets a barrier and may still lose its
/// write.)
enum class FillValue { Zero, NonZero, Variable, Undef };

FillValue fillValueOf(const Value *V) {
  if (const auto *CI = dyn_cast<ConstantInt>(V))
    return CI->getValue().zextOrTrunc(8).isZero() ? FillValue::Zero
                                                  : FillValue::NonZero;
  return isa<UndefValue>(V) ? FillValue::Undef : FillValue::Variable;
}

/// `S` begins with `P`. Spelled out so that one source builds against LLVM 15
/// to 20: StringRef::starts_with first appears in 16, and the older startswith
/// is gone from 19.
bool hasPrefix(StringRef S, StringRef P) {
  return S.size() >= P.size() && S.substr(0, P.size()) == P;
}

/// `followedByUse`, as a tri-state: the record's true / false / null.
enum class LaterUse { Yes, No, NotAlloca };

/// clang's cleanup dispatch, modelled just far enough to follow the edge a path
/// actually takes through it. New in wipe-pin-v2.
///
/// At -O1 and above clang emits lifetime markers, so a scope that declares a
/// local has a cleanup, and every jump out of that scope -- a `return` inside a
/// loop body, a `break`, a `continue`, falling off the end of the body -- is
/// routed through ONE shared cleanup block. Which way the jump was going is kept
/// in an i32 stack slot (named `cleanup.dest.slot` in a build that keeps value
/// names; unnamed in the release clang measured here): each jump stores its own
/// constant into the slot, the shared block loads it back, and a `switch` on
/// that load sends control on. Measured on fable_N_token_r3.c at -O1, front-end
/// IR: `store i32 1, ptr %7` before `br label %28` on the `return -1` path,
/// `store i32 0, ptr %7` on the fall-through path, and in %28
/// `switch i32 (load %7), label %33 [i32 0, label %30]`, where %30 goes back to
/// the loop header and %33 is the function's exit. The CFG therefore has a path
/// from the error-path memset back into the loop, although no execution takes
/// it: on that path the slot holds 1, and 1 selects %33.
///
/// A slot is modelled only when every one of its users is a non-volatile store
/// INTO it of a ConstantInt of its own type, or a non-volatile load FROM it of
/// its own type: nothing else can write it, nothing can take its address, and
/// its value at any point on a path is the constant last stored on that path.
/// A slot with any other user (a lifetime marker, a GEP, a call, its address
/// stored somewhere) is not modelled, and every switch on it keeps all of its
/// edges. The test is the shape, not clang's slot name (which a release clang
/// discards anyway): a source variable of the same shape switched on directly
/// is modelled too, and for the same reason just as soundly. That is the whole
/// model; anything it does not describe is plain reachability, as in v1.
class CleanupDispatch {
public:
  explicit CleanupDispatch(const Function &F) {
    for (const Instruction &I : F.getEntryBlock()) {
      const auto *AI = dyn_cast<AllocaInst>(&I);
      if (!AI || AI->isArrayAllocation() || !AI->getAllocatedType()->isIntegerTy())
        continue;
      if (onlyConstantStoresAndLoads(*AI)) {
        SlotIndex[AI] = static_cast<unsigned>(Slots.size());
        Slots.push_back(AI);
      }
    }
  }

  /// Whether some instruction in `Uses` can run after `From`, following every
  /// CFG edge except those a modelled switch cannot take on the current path.
  ///
  /// A depth-first search over (block, the last constant stored into each
  /// modelled slot on this path). The state at `From` is "unknown" for every
  /// slot -- the search does not look backwards -- and an unknown slot, or a
  /// switch whose load was not read on the current walk of its own block (the
  /// load sits in another block, or before `From` in `From`'s block), keeps all
  /// successors. `From`'s block is walked from just after `From`, and again in
  /// full if a path comes back to it. Past `MaxStates` (block, state) pairs it
  /// gives up and answers "yes", the direction isPotentiallyReachable gives up
  /// in.
  bool someUseReachable(const Instruction &From,
                        const SmallPtrSetImpl<const Instruction *> &Uses) const {
    using State = std::vector<const ConstantInt *>; // nullptr = unknown
    std::set<std::pair<const BasicBlock *, State>> Visited;
    SmallVector<std::pair<const BasicBlock *, State>, 16> Work;

    // Walks [It, end) of BB under S; true on reaching a use, otherwise pushes
    // the successors this path can take.
    auto Walk = [&](const BasicBlock &BB, BasicBlock::const_iterator It,
                    State S) -> bool {
      DenseMap<const LoadInst *, const ConstantInt *> ReadHere;
      for (; It != BB.end(); ++It) {
        const Instruction &I = *It;
        if (Uses.count(&I)) return true;
        if (const auto *SI = dyn_cast<StoreInst>(&I)) {
          if (const auto *Slot = dyn_cast<AllocaInst>(SI->getPointerOperand())) {
            auto F = SlotIndex.find(Slot);
            if (F != SlotIndex.end())
              S[F->second] = cast<ConstantInt>(SI->getValueOperand());
          }
        } else if (const auto *L = dyn_cast<LoadInst>(&I)) {
          if (const auto *Slot = dyn_cast<AllocaInst>(L->getPointerOperand())) {
            auto F = SlotIndex.find(Slot);
            if (F != SlotIndex.end()) ReadHere[L] = S[F->second];
          }
        }
      }
      const Instruction *T = BB.getTerminator();
      if (const auto *SW = dyn_cast_or_null<SwitchInst>(T)) {
        if (const auto *L = dyn_cast<LoadInst>(SW->getCondition())) {
          auto F = ReadHere.find(L);
          if (F != ReadHere.end() && F->second) {
            // The one edge this path takes. findCaseValue falls back to the
            // default destination when no case matches, as the switch does.
            const BasicBlock *Next =
                SW->findCaseValue(F->second)->getCaseSuccessor();
            Work.emplace_back(Next, S);
            return false;
          }
        }
      }
      for (const BasicBlock *Succ : successors(&BB)) Work.emplace_back(Succ, S);
      return false;
    };

    if (Walk(*From.getParent(), std::next(From.getIterator()),
             State(Slots.size(), nullptr)))
      return true;
    while (!Work.empty()) {
      auto Item = Work.pop_back_val();
      if (!Visited.insert(Item).second) continue;
      if (Visited.size() > MaxStates) return true;
      if (Walk(*Item.first, Item.first->begin(), Item.second)) return true;
    }
    return false;
  }

private:
  static bool onlyConstantStoresAndLoads(const AllocaInst &AI) {
    Type *Ty = AI.getAllocatedType();
    for (const User *U : AI.users()) {
      if (const auto *SI = dyn_cast<StoreInst>(U)) {
        if (SI->getPointerOperand() != &AI || SI->isVolatile() ||
            !isa<ConstantInt>(SI->getValueOperand()) ||
            SI->getValueOperand()->getType() != Ty)
          return false;
        continue;
      }
      if (const auto *LI = dyn_cast<LoadInst>(U)) {
        if (LI->isVolatile() || LI->getType() != Ty) return false;
        continue;
      }
      return false;
    }
    return true;
  }

  /// A bound on the search, not a tuning knob: it keeps a pathological function
  /// from stalling the compile, and reaching it answers "yes". How close any
  /// search in the corpus came to it was not measured.
  static constexpr size_t MaxStates = 1u << 16;

  std::vector<const AllocaInst *> Slots;
  DenseMap<const AllocaInst *, unsigned> SlotIndex;
};

/// Whether some instruction other than `MS` that uses the stack object `MS`
/// writes can run after `MS`.
///
/// The object is getUnderlyingObject(dest). When that is not an AllocaInst --
/// a parameter, a global, a pointer loaded from memory -- the question has no
/// answer here (the buffer outlives the function, or its other uses are not in
/// this function) and the result is NotAlloca, recorded as null.
///
/// Uses are followed from the alloca through GEP, bitcast and addrspacecast,
/// and also through phi and select, which carry the same pointer on. Stores
/// into stack slots are followed too: when the address is stored into a slot
/// (`unsigned char *p = key;`), every load from that slot is treated as the
/// address again -- and so on, for whatever those loads are stored into -- so
/// `memset(key, ...); use(p);` is seen. That is all: an address stored anywhere
/// else, or into a slot reached through a GEP, is not followed, and a use made
/// through it is missed. (A slot that is later given another pointer makes its
/// loads count all the same: that errs towards "yes".) llvm.lifetime.* and
/// debug intrinsics are not uses, and neither is `MS` itself. Another memset
/// into the same buffer is a use: it is an instruction touching the object, and
/// the question is whether this site is the buffer's last word.
///
/// Reachability is asked twice, and the second question can only take a "yes"
/// back, never add one:
///
///   1. llvm::isPotentiallyReachable, instruction to instruction, exactly as in
///      wipe-pin-v1. It answers "yes" when it cannot tell (it gives up after a
///      bounded number of blocks). A "no" here is final.
///   2. Only when (1) said "yes": the same question through CleanupDispatch,
///      which follows every edge except the ones clang's cleanup dispatch
///      cannot take on the path being followed. A "no" here means every CFG
///      path from `MS` to every use goes through a modelled switch edge that is
///      infeasible on it; that, and only that, turns v1's "yes" into "no".
///
/// A "yes" that is really "don't know" makes the partial line appear where it
/// may not be needed; it can never hide one. A wrong "no" would hide one, which
/// is why (2) models one front-end shape exactly and nothing near it.
///
/// Computed at pipeline start, on the IR as the front end wrote it, before this
/// pass mutates anything.
///
/// laterUseFrom is the walk, from any instruction `Site` that writes the stack
/// object `AIRef`: the buffer barrier (below) asks the same question of a zero
/// store in a loop and of a zero copy, not only of a memset. laterUseOf is the
/// memset's form of it, and what pinned[].followedByUse records.
///
/// collectUses is the use collection the walk starts from, shared with the
/// buffer barrier's second question (useWithinLifetime, below).
void collectUses(const AllocaInst &AI, const Instruction &MS,
                 SmallPtrSetImpl<const Instruction *> &Uses) {
  SmallVector<const Value *, 16> Work;
  SmallPtrSet<const Value *, 16> Seen;
  Work.push_back(&AI);
  Seen.insert(&AI);
  while (!Work.empty()) {
    const Value *V = Work.pop_back_val();
    for (const User *U : V->users()) {
      const auto *I = dyn_cast<Instruction>(U);
      if (!I || I == &MS) continue;
      if (isa<GetElementPtrInst>(I) || isa<BitCastInst>(I) ||
          isa<AddrSpaceCastInst>(I) || isa<PHINode>(I) || isa<SelectInst>(I)) {
        if (Seen.insert(I).second) Work.push_back(I);
        continue;
      }
      if (const auto *II = dyn_cast<IntrinsicInst>(I))
        if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) continue;
      if (const auto *SI = dyn_cast<StoreInst>(I)) {
        if (SI->getValueOperand() == V) {
          if (const auto *Slot = dyn_cast<AllocaInst>(
                  SI->getPointerOperand()->stripPointerCasts())) {
            for (const User *SU : Slot->users())
              if (const auto *Reload = dyn_cast<LoadInst>(SU))
                if (Seen.insert(Reload).second) Work.push_back(Reload);
          }
        }
        // The store itself is still a use, and is checked below like any
        // other: storing the address after the memset hands the buffer on.
      }
      Uses.insert(I);
    }
  }
}

LaterUse laterUseFrom(const Instruction &Site, const AllocaInst &AIRef,
                      const DominatorTree &DT, const LoopInfo &LI,
                      const CleanupDispatch &CD) {
  const AllocaInst *AI = &AIRef;
  const Instruction &MS = Site;

  // Every use, collected in full (v1 stopped at the first reachable one; the
  // second question needs them all). The same walk, the same uses.
  SmallPtrSet<const Instruction *, 16> Uses;
  collectUses(*AI, MS, Uses);

  bool Reachable = false;
  for (const Instruction *I : Uses)
    if (isPotentiallyReachable(&MS, I, nullptr, &DT, &LI)) {
      Reachable = true;
      break;
    }
  if (!Reachable) return LaterUse::No;
  return CD.someUseReachable(MS, Uses) ? LaterUse::Yes : LaterUse::No;
}

LaterUse laterUseOf(const MemSetInst &MS, const DominatorTree &DT,
                    const LoopInfo &LI, const CleanupDispatch &CD) {
  const auto *AI = dyn_cast<AllocaInst>(getUnderlyingObject(MS.getDest()));
  if (!AI) return LaterUse::NotAlloca;
  return laterUseFrom(MS, *AI, DT, LI, CD);
}

/// Whether `I` ends or restarts the lifetime of the stack object `AI`: an
/// llvm.lifetime.end or llvm.lifetime.start of it, or the alloca itself, which
/// makes a new object each time it runs (a variable-length array declared in a
/// loop body; a static alloca sits in the entry block, which no path re-enters).
bool endsLifetimeOf(const Instruction &I, const AllocaInst &AI) {
  if (&I == &AI) return true;
  if (const auto *II = dyn_cast<IntrinsicInst>(&I))
    if (II->isLifetimeStartOrEnd() &&
        getUnderlyingObject(II->getArgOperand(II->arg_size() - 1)) == &AI)
      return true;
  return false;
}

/// The buffer barrier's second question, new with the barrier: whether some
/// instruction in `Uses` can run after `Site` on a CFG path that does not end
/// or restart the object's lifetime first (endsLifetimeOf). A use reached only
/// across the end of the lifetime is a use of another lifetime of the same
/// alloca -- the next iteration's buffer, for one declared in a loop body and
/// wiped at the end of each iteration, which laterUseFrom alone reads as a
/// later use of the same buffer and so as an initialiser. Every CFG edge is
/// taken, as by isPotentiallyReachable; nothing else is pruned. clang emits no
/// lifetime markers at -O0, so there this answers as plain reachability does.
bool useWithinLifetime(const Instruction &Site, const AllocaInst &AI,
                       const SmallPtrSetImpl<const Instruction *> &Uses) {
  // 1 = reached a use, 0 = the lifetime ended first, -1 = reached the end.
  auto Walk = [&](BasicBlock::const_iterator It,
                  BasicBlock::const_iterator End) -> int {
    for (; It != End; ++It) {
      if (Uses.count(&*It)) return 1;
      if (endsLifetimeOf(*It, AI)) return 0;
    }
    return -1;
  };
  SmallPtrSet<const BasicBlock *, 32> Visited;
  SmallVector<const BasicBlock *, 32> Work;
  const BasicBlock *First = Site.getParent();
  // Site's block is walked from just after Site, and again in full if a path
  // comes back to it.
  const int R = Walk(std::next(Site.getIterator()), First->end());
  if (R == 1) return true;
  if (R == -1)
    for (const BasicBlock *S : successors(First)) Work.push_back(S);
  while (!Work.empty()) {
    const BasicBlock *BB = Work.pop_back_val();
    if (!Visited.insert(BB).second) continue;
    const int W = Walk(BB->begin(), BB->end());
    if (W == 1) return true;
    if (W == 0) continue;
    for (const BasicBlock *S : successors(BB)) Work.push_back(S);
  }
  return false;
}

/// The question the other way round: whether some instruction in `Uses` can run
/// before `Site` in the same lifetime of the object. The blocks are walked
/// backwards; the start of the lifetime ends a path, as its end does above.
bool usedEarlierInLifetime(const Instruction &Site, const AllocaInst &AI,
                           const SmallPtrSetImpl<const Instruction *> &Uses) {
  SmallPtrSet<const BasicBlock *, 32> Visited;
  SmallVector<const Instruction *, 32> Work{&Site}; // walk back from before these
  while (!Work.empty()) {
    const Instruction *From = Work.pop_back_val();
    const Instruction *I = From->getPrevNode();
    for (; I && !endsLifetimeOf(*I, AI); I = I->getPrevNode())
      if (Uses.count(I)) return true;
    if (I) continue;
    for (const BasicBlock *P : predecessors(From->getParent()))
      if (Visited.insert(P).second) {
        if (Uses.count(P->getTerminator())) return true;
        if (!endsLifetimeOf(*P->getTerminator(), AI)) Work.push_back(P->getTerminator());
      }
  }
  return false;
}

/// "Is this zero fill followed by a later use of the buffer?", as the buffer
/// barrier asks it: yes only when laterUseFrom says yes AND useWithinLifetime
/// does. Both over-approximate the paths (each follows CFG paths no execution
/// may take), so on the paths their conjunction errs towards "yes", i.e.
/// towards calling a wipe an initialiser and placing no barrier -- the
/// direction that leaves the program as stock compiles it, and that stderr then
/// counts. On the uses they do not: an address stored into memory other than a
/// pointer slot (a field of a local struct, say) is not followed (collectUses),
/// so an initialiser used afterwards only through such a copy reads as a wipe
/// and gets a barrier.
LaterUse bufferLaterUse(const Instruction &Site, const AllocaInst &AI,
                        const DominatorTree &DT, const LoopInfo &LI,
                        const CleanupDispatch &CD) {
  const LaterUse Walked = laterUseFrom(Site, AI, DT, LI, CD);
  if (Walked != LaterUse::Yes) return Walked;
  SmallPtrSet<const Instruction *, 16> Uses;
  collectUses(AI, Site, Uses);
  // A store that only advances a pointer held in a stack slot -- the slot's
  // own value, reloaded, offset and written back, as `*p++ = 0` does -- moves
  // the pointer and touches no byte of the buffer, so it is not a use here.
  // laterUseFrom counts it (the address handed on), which is why a wipe
  // written through `p++` read as an initialiser before this.
  // A comparison of the buffer's address -- the bound of a loop that walks a
  // pointer up to the buffer's end, `for (p = key; p < key + n; p++) *p = 0`
  // -- reads no byte of the buffer either, so it is not a use here.
  SmallVector<const Instruction *, 8> Advances;
  for (const Instruction *I : Uses) {
    if (isa<ICmpInst>(I)) {
      Advances.push_back(I);
      continue;
    }
    if (const auto *SI = dyn_cast<StoreInst>(I))
      if (const auto *Slot =
              dyn_cast<AllocaInst>(SI->getPointerOperand()->stripPointerCasts()))
        if (const auto *Back =
                dyn_cast<LoadInst>(getUnderlyingObject(SI->getValueOperand())))
          if (Back->getPointerOperand()->stripPointerCasts() == Slot)
            Advances.push_back(I);
  }
  for (const Instruction *I : Advances) Uses.erase(I);
  return useWithinLifetime(Site, AI, Uses) ? LaterUse::Yes : LaterUse::No;
}

/// LLVM's own spelling of a linkage, as it appears in textual IR. Hand-written
/// because the table AsmWriter keeps is not exported.
const char *linkageName(GlobalValue::LinkageTypes L) {
  switch (L) {
  case GlobalValue::ExternalLinkage: return "external";
  case GlobalValue::AvailableExternallyLinkage: return "available_externally";
  case GlobalValue::LinkOnceAnyLinkage: return "linkonce";
  case GlobalValue::LinkOnceODRLinkage: return "linkonce_odr";
  case GlobalValue::WeakAnyLinkage: return "weak";
  case GlobalValue::WeakODRLinkage: return "weak_odr";
  case GlobalValue::AppendingLinkage: return "appending";
  case GlobalValue::InternalLinkage: return "internal";
  case GlobalValue::PrivateLinkage: return "private";
  case GlobalValue::ExternalWeakLinkage: return "extern_weak";
  case GlobalValue::CommonLinkage: return "common";
  }
  return "unknown";
}

/// interfaces.md section 5 requires every record to carry, outside `context`,
/// `toolchain: {digest, clang, packages}`. This is the block
/// IrCheckpoints::toolchainJson (compiler/llvm-pass/src/IrCheckpoints.cpp)
/// writes, built the same way from the same source: LLVM_VERSION_STRING of the
/// headers the plugin was compiled against, a one-entry package list naming
/// llvm, and a digest that is the SHA-256 of the canonical serialisation of
/// {clang, packages}. Rewritten rather than shared because that one is a private
/// member of a class in a file this component does not compile; the shape and
/// the recipe are the same, and the fixture-loop checker re-derives the digest.
Json toolchainJson() {
  Json Pkgs = Json::array();
  Pkgs.push(Json::object()
                .set("name", Json::str("llvm"))
                .set("version", Json::str(LLVM_VERSION_STRING)));
  Json T = Json::object();
  T.set("clang", Json::str(LLVM_VERSION_STRING));
  T.set("packages", std::move(Pkgs));
  Json ForDigest = Json::object();
  ForDigest.set("clang", Json::str(LLVM_VERSION_STRING));
  ForDigest.set("packages",
                Json::array().push(Json::object()
                                       .set("name", Json::str("llvm"))
                                       .set("version", Json::str(LLVM_VERSION_STRING))));
  T.set("digest", Json::str(irck::sha256Hex(ForDigest.serialise())));
  return T;
}

struct Site {
  std::string Function;
  int64_t Index = 0;
  bool HaveLength = false;
  int64_t LengthBytes = 0;
  std::string DestKind;
  bool AlreadyVolatile = false;
  bool HaveLine = false;
  int64_t Line = 0;
  LaterUse FollowedByUse = LaterUse::NotAlloca;
};

struct Unhandled {
  /// A call or invoke of `memset` by name, and an llvm.memset that would become
  /// one inside the module's own memset (the census).
  int64_t LibcallMemset = 0;
  int64_t MemsetChk = 0;
  /// Not a wipe: a memset, as the intrinsic or as any of the three call forms,
  /// whose fill is a constant that is not zero, and a call whose length is the
  /// constant 0 (it writes nothing, whatever its fill). And an llvm.memset whose
  /// fill is not a constant and that got no barrier: that one may be a wipe, so
  /// VariableFill::LeftAlone counts it as well. Any other call whose fill is not
  /// a constant stays in its form's counter.
  int64_t NonZeroFill = 0;
  int64_t AtomicMemset = 0;
  /// A call to `memset.inline` (or any `memset.<suffix>` that is not the
  /// intrinsic). Measured: under -D_FORTIFY_SOURCE=2 with glibc's headers,
  /// clang renames the header's gnu_inline memset wrapper to `memset.inline`,
  /// and at pipeline start the target function calls THAT -- the llvm.memset
  /// or __memset_chk is inside the wrapper, out of scope. Without this counter
  /// the fortified wipe was pinned by nobody and counted by nobody.
  int64_t InlineWrapperMemset = 0;
  /// A call or invoke of `bzero`, and of `bzero.<suffix>` -- the name clang
  /// would give a gnu_inline bzero wrapper, as it gives memset's
  /// `memset.inline`. Left alone (and counted) unless WPIN_BARRIER_CALLS
  /// repairs it.
  int64_t BzeroCall = 0;
  int64_t InlineWrapperBzero = 0;
  /// A copy from an all-zero constant global, left alone because
  /// WPIN_ZERO_COPY is off: as a non-volatile llvm.memcpy or llvm.memmove, and
  /// as a call or invoke of one of the names copyArgsOf knows (an invoke stays
  /// here with the switch on: only a plain call gets the barrier). A copy whose
  /// length is the constant 0 -- the assignment of an empty struct -- writes
  /// nothing and is not counted.
  int64_t ZeroGlobalCopy = 0;
  int64_t ZeroGlobalCopyCall = 0;
};

/// A zero-fill memset that reaches pipeline start as a call, not the intrinsic,
/// and that WPIN_BARRIER_CALLS repairs. Measured shape (clang 18.1.3, glibc,
/// -D_FORTIFY_SOURCE=2 and =3; the fixture loop's v3-fort2 and v3-fort3
/// cells): `call ptr @memset.inline(ptr %buf, i32 0, i64 N)`. The wrapper is
/// inlined later, its __memset_chk is folded to llvm.memset once the object
/// size is known, and DSE then deletes it -- all after this pass has run, so
/// there is no intrinsic here to make volatile.
///
/// The repair is the one gcc-repair applies to every wipe: right after the
/// call, an empty `asm volatile` that takes the destination pointer as an input
/// and clobbers memory (the Linux kernel's barrier_data). The optimiser must
/// assume the asm reads the buffer, so the stores before it are not dead. The
/// call itself is left as it is, so the fortify check in the wrapper stays.
///
/// A memset whose fill is not a constant (FillValue::Variable) gets the same
/// barrier, as a call or as the intrinsic (Callee "llvm.memset"): the write
/// stays if the value turns out to be zero, and if it turns out to be another
/// one (not if it turns out to be undef, FillValue). A site therefore says
/// where a barrier was put, not that the fill is zero, and VariableFill says
/// how many of them are of this kind.
///
/// The barrier reads all memory reachable from the pointer, so the object the
/// memset writes into must be in memory there, all of it. When the memset
/// covers only a part -- the padding of a struct whose other fields are a key
/// -- a build that kept those fields in registers now stores them on the stack,
/// and nothing clears them (README, "What it does"; measured, the fixture
/// loop's v3-varfill-part cell). True of the zero fills above as well.
struct BarrierSite {
  std::string Function;
  std::string Callee;
  bool HaveLength = false;
  int64_t LengthBytes = 0;
  bool HaveLine = false;
  int64_t Line = 0;
};

BarrierSite barrierSite(const Function &F, StringRef Callee, const Value *Len,
                        const DebugLoc &DL) {
  BarrierSite B;
  B.Function = F.getName().str();
  B.Callee = Callee.str();
  if (const auto *L = dyn_cast<ConstantInt>(Len)) {
    if (L->getValue().getActiveBits() <= 63) {
      B.HaveLength = true;
      B.LengthBytes = static_cast<int64_t>(L->getZExtValue());
    }
  }
  if (DL) {
    B.HaveLine = true;
    B.Line = static_cast<int64_t>(DL.getLine());
  }
  return B;
}

/// The memsets in scope whose fill is not a constant number, in the record's
/// barrierCalls.variableFill (section 14.4): how many of BarrierSites are after
/// one, and how many got no barrier. The record counts the first apart because
/// a barrier after `memset(out, c, n)` is no evidence that a wipe was repaired,
/// and the second because one of the counters they are in, nonZeroFill, is
/// otherwise about memsets that are not wipes, and another, memsetChk, is one
/// callers ignore.
struct VariableFill {
  int64_t InSites = 0;
  int64_t LeftAlone = 0;
};

/// Whether a call of `Callee` comes back into `F`. Direct calls are followed
/// through the functions this module defines; an indirect call is not.
bool leadsBackTo(const Function &F, const Function *Callee) {
  SmallVector<const Function *, 8> Work{Callee};
  SmallPtrSet<const Function *, 8> Seen;
  while (!Work.empty()) {
    const Function *G = Work.pop_back_val();
    if (!G || !Seen.insert(G).second) continue;
    if (G == &F) return true;
    for (const Instruction &I : instructions(*G))
      if (const auto *CB = dyn_cast<CallBase>(&I))
        Work.push_back(CB->getCalledFunction());
  }
  return false;
}

/// Whether a call in `F` comes back into `F`, as leadsBackTo reads it.
bool callsItself(const Function &F) {
  for (const Instruction &I : instructions(F))
    if (const auto *CB = dyn_cast<CallBase>(&I))
      if (leadsBackTo(F, CB->getCalledFunction())) return true;
  return false;
}

/// Whether a barrier may be put directly after `Call`, which writes memory for
/// the function it is in. With one there, the call is no longer the last thing
/// its function does, and two kinds of program need it to be:
///
///   - a `musttail` call: nothing may stand between it and its ret (invalid IR,
///     and the backend stops with a fatal error), and dropping the marker
///     instead gives up the guarantee the source asked for;
///   - a call that comes back into its own function: a unit that defines memset
///     or bzero itself and writes it as a recursion. Stock turns that tail call
///     into a jump or a loop; as a real call it needs a frame per step
///     (measured: a memset of 64 MiB that way ran out of stack).
///
/// An llvm.memset is lowered to a call of memset, so there it is the module's
/// own memset that is followed, if it has one; llvm.memcpy and llvm.memmove
/// likewise.
bool barrierMayFollow(const CallInst &Call) {
  if (Call.isMustTailCall()) return false;
  const Function *F = Call.getFunction();
  const Function *Callee = Call.getCalledFunction();
  if (Callee->isIntrinsic())
    Callee = F->getParent()->getFunction(isa<MemMoveInst>(Call)  ? "memmove"
                                         : isa<MemCpyInst>(Call) ? "memcpy"
                                                                 : "memset");
  return !leadsBackTo(*F, Callee);
}

/// The parameter a value is at pipeline start: the argument itself or the load
/// of the slot the front end spilled it to, through one cast (`(char)c`).
const Argument *parameterBehind(const Value *V) {
  if (const auto *Cast = dyn_cast<CastInst>(V)) V = Cast->getOperand(0);
  if (const auto *A = dyn_cast<Argument>(V)) return A;
  const auto *LI = dyn_cast<LoadInst>(V);
  return LI ? spilledArgument(*LI) : nullptr;
}

/// Whether `F` is the C library header's memset wrapper as clang leaves it under
/// -fno-builtin-memset or -fno-builtin, where it keeps the plain name: an
/// always_inline copy that is never emitted, and whose one call is the checked
/// memset. A unit's own memset is neither, and a fill in it is one to look at.
bool isPlainlyNamedWrapper(const Function &F) {
  if (F.getName() != "memset" || !F.hasAvailableExternallyLinkage() ||
      !F.hasFnAttribute(Attribute::AlwaysInline))
    return false;
  unsigned Calls = 0;
  for (const Instruction &I : instructions(F)) {
    const auto *CB = dyn_cast<CallBase>(&I);
    if (!CB || isa<IntrinsicInst>(CB)) continue;
    const Function *Callee = CB->getCalledFunction();
    if (!Callee || Callee->getName() != "__memset_chk") return false;
    Calls++;
  }
  return Calls == 1;
}

/// Whether `CB`, a memset in some form, is the one inside a memset wrapper: the
/// C library header's, which clang names memset.inline (or leaves its name,
/// isPlainlyNamedWrapper). In a function `memset.<suffix>`, its destination and
/// its fill are the function's own first two parameters. Every call of such a
/// function is judged where it is made, by its name, and a barrier in here would
/// follow every memset of the unit once the wrapper is inlined, the non-zero ones
/// included. So it is counted by its form and is not a fill nobody has looked at.
/// The name alone is not enough: an asm label can give it to a function that
/// wipes a buffer of its own.
bool isWrappersOwn(const CallBase &CB) {
  const Function &F = *CB.getFunction();
  if (!hasPrefix(F.getName(), "memset.") && !isPlainlyNamedWrapper(F)) return false;
  const Argument *Dest = parameterBehind(CB.getArgOperand(0));
  const Argument *Fill = parameterBehind(CB.getArgOperand(1));
  return Dest && Fill && Dest->getArgNo() == 0 && Fill->getArgNo() == 1;
}

/// On each llvm.memset this pass makes volatile, for KeepWholePass. An attribute
/// of the call, which a pass that merges or clones the call keeps; metadata it
/// may drop.
constexpr const char PinMark[] = "wpin-pin";

void insertBarrierAfter(CallInst &Call, unsigned DestArg = 0) {
  Value *Dest = Call.getArgOperand(DestArg);
  LLVMContext &Ctx = Call.getContext();
  FunctionType *FT =
      FunctionType::get(Type::getVoidTy(Ctx), {Dest->getType()}, false);
  InlineAsm *IA = InlineAsm::get(FT, "", "r,~{memory}", /*hasSideEffects=*/true);
  IRBuilder<> B(Call.getNextNode());
  CallInst *Bar = B.CreateCall(FT, IA, {Dest});
  Bar->setDebugLoc(Call.getDebugLoc());
}

/// LLVM infers that a function whose only effect is a memset or a copy through its
/// argument does nothing else, and does not count a volatile flag against it. DSE
/// then deletes a call of that function on a buffer nothing reads afterwards, or
/// that is freed next, and the wipe goes with the call: a helper that is not
/// inlined, because it is large or `noinline`, pinned or not (measured, clang
/// 18.1.3; the fixture loop's v3-run-call cells). This asm makes no code and only
/// claims memory the program cannot name, so the function is no longer described
/// that way, and nothing around it is compiled for a memory clobber.
void keepCallsWith(MemIntrinsic &MI) {
  LLVMContext &Ctx = MI.getContext();
  FunctionType *FT = FunctionType::get(Type::getVoidTy(Ctx), false);
  IRBuilder<> B(MI.getNextNode());
  CallInst *Asm = B.CreateCall(FT, InlineAsm::get(FT, "", "", /*hasSideEffects=*/true));
  Asm->setOnlyAccessesInaccessibleMemory();
  Asm->setDoesNotThrow();
  Asm->addFnAttr(Attribute::WillReturn);
  Asm->setDebugLoc(MI.getDebugLoc());
}

/// Whether `I` may write memory. LLVM says so of a lifetime marker as well.
bool writesMemory(const Instruction &I) {
  const auto *II = dyn_cast<IntrinsicInst>(&I);
  return I.mayWriteToMemory() && !(II && II->isLifetimeStartOrEnd());
}

/// Whether a stack slot is only ever stored into and loaded from, so that what
/// it holds is what those stores put there.
bool isPlainSlot(const AllocaInst &Slot) {
  for (const User *U : Slot.users()) {
    if (isa<LoadInst>(U)) continue;
    const auto *SI = dyn_cast<StoreInst>(U);
    if (SI && SI->getValueOperand() != &Slot &&
        SI->getPointerOperand()->stripPointerCasts() == &Slot)
      continue;
    const auto *II = dyn_cast<IntrinsicInst>(U);
    if (II && (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II))) continue;
    return false;
  }
  return true;
}

/// Whether two values are the same: one value, or one variable read twice in a
/// block with nothing in between that may write it. `Fill` is known not to.
bool sameValue(const Value *X, const Value *Y, const Instruction *Fill) {
  if (X == Y) return true;
  const auto *A = dyn_cast<LoadInst>(X);
  const auto *B = dyn_cast<LoadInst>(Y);
  if (!A || !B || A->isVolatile() || B->isVolatile() ||
      A->getType() != B->getType() || A->getParent() != B->getParent() ||
      A->getPointerOperand() != B->getPointerOperand())
    return false;
  if (B->comesBefore(A)) std::swap(A, B);
  const auto *Slot =
      dyn_cast<AllocaInst>(A->getPointerOperand()->stripPointerCasts());
  const bool Plain = Slot && isPlainSlot(*Slot);
  for (const Instruction *I = A; I != B; I = I->getNextNode()) {
    const auto *SI = dyn_cast<StoreInst>(I);
    if (Plain ? SI && SI->getPointerOperand()->stripPointerCasts() == Slot
              : I != Fill && writesMemory(*I))
      return false;
  }
  return true;
}

/// The next instruction that is more than the evaluation of an operand.
const Instruction *nextEffect(const Instruction &I) {
  const Instruction *N = I.getNextNode();
  while (N && (isa<LoadInst>(N) || isa<CastInst>(N) || isa<DbgInfoIntrinsic>(N)))
    N = N->getNextNode();
  return N;
}

/// Whether the source itself keeps what `Call` writes at `Dest`: the next thing
/// it does is the barrier insertBarrierAfter would add (glibc's explicit_memset
/// in one line: `memset(p, c, n); __asm__ volatile ("" : : "r" (p) :
/// "memory");`). The asm must take the address: the clobber alone does not make
/// a local's bytes observable.
bool keptBySource(const CallBase &Call, const Value *Dest) {
  const auto *Asm = dyn_cast_or_null<CallInst>(nextEffect(Call));
  const auto *IA = Asm ? dyn_cast<InlineAsm>(Asm->getCalledOperand()) : nullptr;
  if (!IA || !IA->hasSideEffects() ||
      StringRef(IA->getConstraintString()).find("~{memory}") == StringRef::npos)
    return false;
  for (const Value *Arg : Asm->args())
    if (sameValue(Arg->stripPointerCasts(), Dest->stripPointerCasts(), &Call))
      return true;
  return false;
}

/// The object a pointer points into: the underlying object of `P`, or -- for a
/// pointer reloaded from a stack slot, the pre-SROA shape of `unsigned char *p
/// = buf; ... p[i] = 0;` -- the one object every pointer stored into that slot
/// points into. A store into the slot of the slot's own value, reloaded and
/// advanced (`*p++ = 0`: the reload, a GEP of it, stored back), keeps the slot
/// pointing into the same object and is allowed. Any other user of the slot
/// (its address taken, a store of something else) and the answer is "none".
const Value *objectBehind(const Value *P) {
  const Value *UO = getUnderlyingObject(P);
  const auto *Reload = dyn_cast<LoadInst>(UO);
  if (!Reload) return UO;
  const auto *Slot =
      dyn_cast<AllocaInst>(Reload->getPointerOperand()->stripPointerCasts());
  if (!Slot || !isPlainSlot(*Slot)) return nullptr;
  const Value *Found = nullptr;
  for (const User *U : Slot->users()) {
    const auto *SI = dyn_cast<StoreInst>(U);
    if (!SI) continue;
    const Value *Stored = getUnderlyingObject(SI->getValueOperand());
    if (const auto *Back = dyn_cast<LoadInst>(Stored))
      if (Back->getPointerOperand()->stripPointerCasts() == Slot) continue;
    if (Stored == Slot || (Found && Found != Stored)) return nullptr;
    Found = Stored;
  }
  return Found;
}

/// The stack buffer of this function a pointer points into, or none.
const AllocaInst *bufferAllocaOf(const Value *P) {
  return dyn_cast_or_null<AllocaInst>(objectBehind(P));
}

bool isZeroConstant(const Value *V) {
  const auto *K = dyn_cast<Constant>(V);
  return K && K->isNullValue();
}

/// WPIN_ZERO_COPY. A wipe written as a copy from an all-zero constant:
/// memcpy(p, vg_zeros, n) with `static const unsigned char vg_zeros[65536];`,
/// a rewrite of the corpus wipes that neither the pin nor the barrier on
/// memset-shaped calls repaired. At pipeline start clang has
/// `llvm.memcpy(p, @vg_zeros, n)`, or under -D_FORTIFY_SOURCE
/// `call @memcpy.inline(p, @vg_zeros, n)` (measured, clang 18.1.3; the fixture
/// loop's v3-zcopy and v3-zcopy-fort2 cells). Later passes turn a copy from a
/// constant zero into a memset and DSE deletes it: the loss of a memset wipe,
/// reached one step later, and with no memset at pipeline start for the pin to
/// mark.
///
/// The source counts only when the object it points into (objectBehind) is a
/// GlobalVariable that is constant, whose initializer is definitive (not
/// replaceable at link time) and is the null value. A writable global that
/// happens to hold zeros, or a constant that is not all zero, is not this shape
/// and is not touched.
const GlobalVariable *zeroConstantSource(const Value *Src) {
  const auto *GV = dyn_cast_or_null<GlobalVariable>(objectBehind(Src));
  if (!GV || !GV->isConstant() || !GV->hasDefinitiveInitializer()) return nullptr;
  return GV->getInitializer()->isNullValue() ? GV : nullptr;
}

/// The arguments of a copy, in any form one reaches pipeline start in: the
/// intrinsics llvm.memcpy (a struct assignment and mempcpy arrive as it) and
/// llvm.memmove (memmove, bcopy), or a call by name of memcpy, memmove, mempcpy
/// or bcopy, of a __*_chk form, or of a -D_FORTIFY_SOURCE wrapper (memmove.inline).
struct CopyArgs {
  const char *Form = nullptr; // the record's `form`; nullptr: not a copy
  StringRef Callee;           // the record's `callee`
  unsigned DestArg = 0;       // 1 for bcopy(src, dest, n)
  const Value *Dest = nullptr;
  const Value *Src = nullptr;
  const Value *Len = nullptr;
};

CopyArgs copyArgsOf(const Instruction &I) {
  CopyArgs A;
  const auto *CB = dyn_cast<CallBase>(&I);
  const Function *Callee = CB ? CB->getCalledFunction() : nullptr;
  if (!Callee || CB->arg_size() < 3) return A;
  if (isa<MemTransferInst>(CB)) {
    A.Form = "intrinsic";
    A.Callee = isa<MemMoveInst>(CB) ? "llvm.memmove" : "llvm.memcpy";
  } else if (!Callee->isIntrinsic()) {
    const StringRef Name = Callee->getName();
    if (Name == "bcopy" || hasPrefix(Name, "bcopy.")) {
      A.Form = "call";
      A.DestArg = 1;
    }
    for (const std::string B : {"memcpy", "memmove", "mempcpy"})
      if (Name == B || Name == "__" + B + "_chk" || hasPrefix(Name, B + "."))
        A.Form = "call";
    A.Callee = Name;
  }
  A.Dest = CB->getArgOperand(A.DestArg);
  A.Src = CB->getArgOperand(1 - A.DestArg);
  A.Len = CB->getArgOperand(2);
  // A function of the program that only shares the name.
  if (!A.Dest->getType()->isPointerTy() || !A.Src->getType()->isPointerTy() ||
      !A.Len->getType()->isIntegerTy() || CB->isByValArgument(0) ||
      CB->isByValArgument(1))
    A.Form = nullptr;
  return A;
}

/// Whether `I` fills memory with zeros as an llvm.memset or as a call by name of
/// memset, bzero or a wrapper of theirs, and what it fills.
bool zeroFillOf(const Instruction &I, const Value *&Dest, const Value *&Len) {
  if (const auto *MS = dyn_cast<MemSetInst>(&I)) {
    Dest = MS->getDest();
    Len = MS->getLength();
    return isZeroFill(*MS);
  }
  const auto *Call = dyn_cast<CallInst>(&I);
  const Function *Callee = Call ? Call->getCalledFunction() : nullptr;
  if (!Callee || Callee->isIntrinsic()) return false;
  const StringRef Name = Callee->getName();
  const bool IsBzero = Name == "bzero" || hasPrefix(Name, "bzero.");
  if (!IsBzero && Name != "memset" && Name != "__memset_chk" &&
      !hasPrefix(Name, "memset."))
    return false;
  const unsigned LenArg = IsBzero ? 1 : 2;
  if (Call->arg_size() <= LenArg) return false;
  Dest = Call->getArgOperand(0);
  Len = Call->getArgOperand(LenArg);
  return Dest->getType()->isPointerTy() && !isZeroConstant(Len) &&
         (IsBzero || fillValueOf(Call->getArgOperand(1)) == FillValue::Zero);
}

struct ZeroCopySite {
  std::string Function;
  std::string Form;   // "intrinsic" or "call" (CopyArgs)
  std::string Callee; // "llvm.memcpy", "llvm.memmove" or the called function's name
  std::string Source; // the constant global copied from; "" when none (ZeroAssign)
  std::string DestKind;
  bool HaveLength = false;
  int64_t LengthBytes = 0;
  bool HaveLine = false;
  int64_t Line = 0;
};

ZeroCopySite zeroCopySite(const Function &F, const CopyArgs &A,
                          const GlobalVariable *GV, const DebugLoc &DL) {
  ZeroCopySite S;
  S.Function = F.getName().str();
  S.Form = A.Form;
  S.Callee = A.Callee.str();
  if (GV) S.Source = GV->getName().str();
  S.DestKind = destKindOf(A.Dest);
  if (const auto *L = dyn_cast<ConstantInt>(A.Len)) {
    if (L->getValue().getActiveBits() <= 63) {
      S.HaveLength = true;
      S.LengthBytes = static_cast<int64_t>(L->getZExtValue());
    }
  }
  if (DL) {
    S.HaveLine = true;
    S.Line = static_cast<int64_t>(DL.getLine());
  }
  return S;
}

/// The intrinsic form: the copy becomes a volatile llvm.memset of the same
/// destination, length and destination alignment. For a length within the
/// global the bytes written are the same; a longer one would have read past
/// the global, which the program could not do either. Volatile, so that no
/// later pass may delete it -- the pin WipePin puts on a memset wipe.
///
/// llvm.memcpy.inline (`__builtin_memcpy_inline`) promises that no library
/// call is emitted for it, which code built -ffreestanding may rely on, so it
/// becomes llvm.memset.inline, which promises the same; the plain form could
/// be lowered to a call of memset. Its length is a constant, as memset.inline
/// requires. The record's callee stays "llvm.memcpy" (section 14.9 C7).
void replaceWithVolatileMemset(MemTransferInst &MC) {
  IRBuilder<> B(&MC);
  CallInst *MS =
      isa<MemCpyInlineInst>(&MC)
          ? B.CreateMemSetInline(MC.getRawDest(), MC.getDestAlign(), B.getInt8(0),
                                 MC.getLength(), /*IsVolatile=*/true)
          : B.CreateMemSet(MC.getRawDest(), B.getInt8(0), MC.getLength(),
                           MC.getDestAlign(), /*isVolatile=*/true);
  MS->setDebugLoc(MC.getDebugLoc());
  MS->addFnAttr(Attribute::get(MC.getContext(), PinMark));
  MC.eraseFromParent();
}

// --- a copy of zeros that no constant names ---------------------------------
//
// `k = (struct T){0};`, and `k = T{};` in C++, is no memset of k at pipeline
// start: clang fills a temporary with zeros and copies it to k. The pin keeps
// the temporary's memset, if there is one, and the copy, the wipe itself, is
// dead. Whether it was lost depended on luck: MemCpyOpt makes the copy a memset
// of k, and where that took over the pinned one k was wiped; of a struct of at
// most 16 bytes, in a loop or through a helper it was not (measured, clang
// 18.1.3; the fixture loop's v3-lit cells). `m = k = zeros;` is a copy of the
// same kind, of the k just written.
//
// Two readings find them: holdsOnlyZeros and justZeroed. An assignment of zeros
// can also be the first thing done to an object, so these copies are counted
// apart from those of a constant.

/// The record's zeroCopy.zeroAssign (section 14.5).
struct ZeroAssign {
  int64_t InSites = 0;
  int64_t LeftAlone = 0;     // isLastWord: read as a wipe the optimiser may delete
  int64_t MayInitialise = 0; // left alone as well, and not read as a wipe
};

/// Whether `Src` points into a local that holds zeros or nothing: every
/// instruction that uses its address is known, one at least writes to it, and
/// all that do write zeros. `Exact` is left true when no call was believed by
/// its name for that; the local is then as good as an all-zero constant, a byte
/// never written included (of a union, `{0}` writes the first member only), and
/// the copy may be replaced as one from a constant is.
bool holdsOnlyZeros(const Value *Src, bool &Exact) {
  const auto *AI = dyn_cast<AllocaInst>(getUnderlyingObject(Src));
  if (!AI) return false;
  bool Written = false;
  SmallVector<const Value *, 8> Work;
  SmallPtrSet<const Value *, 8> Seen;
  Work.push_back(AI);
  while (!Work.empty()) {
    for (const Use &U : Work.pop_back_val()->uses()) {
      const auto *I = dyn_cast<Instruction>(U.getUser());
      if (!I) return false;
      if (isa<GetElementPtrInst>(I) || isa<BitCastInst>(I) ||
          isa<AddrSpaceCastInst>(I) || isa<PHINode>(I) || isa<SelectInst>(I)) {
        if (Seen.insert(I).second) Work.push_back(I);
        continue;
      }
      if (isa<LoadInst>(I) || isa<ICmpInst>(I)) continue;
      if (const auto *II = dyn_cast<IntrinsicInst>(I))
        if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) continue;
      const Value *Dest = nullptr;
      const Value *Len = nullptr;
      const CopyArgs A = copyArgsOf(*I);
      if (A.Form && U.getOperandNo() == 1 - A.DestArg) {
        // Read here, and only read.
      } else if (const auto *SI = dyn_cast<StoreInst>(I)) {
        if (!isZeroConstant(SI->getValueOperand())) return false;
        Written = true;
      } else if (A.Form ? zeroConstantSource(A.Src) != nullptr
                        : zeroFillOf(*I, Dest, Len)) {
        Written = true;
      } else {
        return false;
      }
      if (isa<CallBase>(I) && !isa<MemIntrinsic>(I)) Exact = false;
    }
  }
  return Written;
}

/// Whether what the copy `At` reads was filled with zeros earlier in its block and
/// nothing but zeros was written since: every write to memory from the fill to the
/// copy is a memset or bzero of zeros or one of `ZeroCopies`, and one of them
/// covers what the copy reads. Two addresses are compared by their base and
/// constant offset (`d.b = zeros; d.a = d.b;`); one with a variable index in it,
/// computed twice, is two bases. Such a copy gets the barrier and never a memset
/// in its place: a barrier changes no byte the program writes, so nothing rests
/// on a call being what its name says.
bool justZeroed(const CopyArgs &A, const Instruction &At,
                const SmallPtrSetImpl<const Instruction *> &ZeroCopies) {
  const DataLayout &DL = At.getModule()->getDataLayout();
  int64_t From = 0;
  const Value *Src = GetPointerBaseWithConstantOffset(A.Src, From, DL);
  const auto *Read = dyn_cast<ConstantInt>(A.Len);
  // The bound keeps a long run of such copies from being read once per copy.
  unsigned Fills = 0;
  for (const Instruction *W = At.getPrevNode(); W && Fills < 64;
       W = W->getPrevNode()) {
    if (!writesMemory(*W)) continue;
    Fills++;
    const Value *Dest = nullptr;
    const Value *Len = nullptr;
    if (ZeroCopies.count(W)) {
      const CopyArgs B = copyArgsOf(*W);
      Dest = B.Dest;
      Len = B.Len;
    } else if (!zeroFillOf(*W, Dest, Len)) {
      return false;
    }
    int64_t Start = 0;
    const Value *Base = GetPointerBaseWithConstantOffset(Dest, Start, DL);
    if (From < Start || !sameValue(Base, Src, W)) continue;
    const auto *Filled = dyn_cast<ConstantInt>(Len);
    if (Filled && Read
            ? static_cast<uint64_t>(From - Start) + Read->getLimitedValue(INT64_MAX) <=
                  Filled->getLimitedValue(INT64_MAX)
            : From == Start && sameValue(Len, A.Len, W))
      return true;
  }
  return false;
}

/// Whether an assignment of zeros reads as the last thing done to its object: the
/// object is a local, some path to the assignment uses it for more than writing
/// zeros, and none from there uses it, in the same lifetime. It does not when the
/// object's address was put anywhere but a plain slot, the one place collectUses
/// follows it from (a field, the heap, a global, an integer): the object can be
/// read from there. A called function may keep or return an address it was given,
/// and the object may be read through that. Whether the optimiser sees such a
/// read is not known here, so this still says "last", as followedByUse does: a
/// strict build stops on it, and with WPIN_ZERO_COPY=1 it gets its barrier.
bool isLastWord(const Instruction &Copy, const Value *Dest,
                const SmallPtrSetImpl<const Instruction *> &ZeroCopies,
                const DominatorTree &DT, const LoopInfo &LI, const CleanupDispatch &CD) {
  const AllocaInst *AI = bufferAllocaOf(Dest);
  if (!AI || bufferLaterUse(Copy, *AI, DT, LI, CD) != LaterUse::No) return false;
  const Value *Len = nullptr;
  SmallPtrSet<const Instruction *, 16> Uses;
  collectUses(*AI, Copy, Uses);
  for (const Instruction *I : Uses) {
    if (isa<PtrToIntInst>(I)) return false;
    // A store of a pointer into the object itself is a use like any other.
    const auto *SI = dyn_cast<StoreInst>(I);
    if (!SI || !SI->getValueOperand()->getType()->isPointerTy() ||
        isa<Constant>(SI->getValueOperand()) ||
        getUnderlyingObject(SI->getPointerOperand()) == AI)
      continue;
    const auto *Slot =
        dyn_cast<AllocaInst>(SI->getPointerOperand()->stripPointerCasts());
    if (!Slot || !isPlainSlot(*Slot)) return false;
  }
  // Zeros written before leave nothing to wipe.
  SmallVector<const Instruction *, 8> Zeros;
  for (const Instruction *I : Uses)
    if (ZeroCopies.count(I) || zeroFillOf(*I, Dest, Len)) Zeros.push_back(I);
  for (const Instruction *I : Zeros) Uses.erase(I);
  return usedEarlierInLifetime(Copy, *AI, Uses);
}

// --- the buffer barrier (WPIN_BUFFER_BARRIER, ../schema/wipe-pin.md 14.6) ---
//
// Every repair above acts at the wipe: it marks the memset, or puts a barrier
// right after a call or a copy. A wipe written as a loop of stores (`for (...)
// p[i] = 0;`) has neither at pipeline start -- loop idiom recognition makes it
// a memset only later, and DSE deletes that -- so no repair above reaches it
// (../eval/repair-loop/pin-families.json, wipe-written-as-stores).
//
// The buffer barrier acts at the other end: the end of the buffer's lifetime.
// Directly before each llvm.lifetime.end of a stack buffer that some zero fill
// writes, it puts `call void asm sideeffect "", "r,~{memory}"(ptr %buf)`: the
// same opaque read insertBarrierAfter uses, but of the whole buffer, at the
// last moment it exists. Whatever the last stores into the buffer were -- a
// memset, a loop of stores, a copy -- the optimiser must assume this asm reads
// them, so they are not dead.
//
// The places are the points where a wipe's path leaves the buffer's lifetime:
// a reachable lifetime.end, or a reachable `ret` -- the only kind there is for
// a buffer with no lifetime.end (every buffer at -O0, and a variable-length
// array at every level), and the kind a scope that ends in a musttail call
// needs at every level. When the `ret` follows a musttail call, the barrier
// goes before the call: nothing may stand between the two. A buffer whose wipe
// reaches a `ret` its alloca does not dominate (an alloca inside a branch or a
// loop; a read of it there would be invalid IR), or a block that ends in
// `unreachable`, gets no barrier at all, and stderr counts it (the census in
// runOnModule says why). So does a buffer whose every zero fill is followed by a later use of it
// in the same lifetime (bufferLaterUse): its last stores are the initialised
// secret, not a wipe, and a barrier would only keep them in memory.
//
// The asm writes nothing, but placing it is not free of effects: the buffer
// must stay in memory (SROA cannot split it), which can change inlining,
// register allocation and the frame, and a buffer that stock kept in registers
// is then written to the stack. Measured, not assumed: README.md, "The buffer
// barrier".
//
// It also stands between the stores and the lifetime.end in the selection
// DAG, where (estimated, not read in LLVM's source: DAGCombiner's
// visitLIFETIME_END) a store directly followed by the end of its object's
// lifetime is dropped.

/// A buffer a zero store in a loop may be the wipe of: an array or struct, or
/// a variable-length alloca. A scalar local zeroed in a loop is a loop counter
/// or a flag far more often than a secret, and a barrier on it would keep it
/// out of a register for nothing.
bool isAggregateBuffer(const AllocaInst &AI) {
  return AI.isArrayAllocation() || AI.getAllocatedType()->isAggregateType();
}

enum class FillReason { Memset, LoopStore, ZeroCopy };

const char *fillReasonName(FillReason R) {
  switch (R) {
  case FillReason::Memset: return "memset";
  case FillReason::LoopStore: return "loop-store";
  case FillReason::ZeroCopy: return "zero-copy";
  }
  return "memset";
}

/// One entry of the record's bufferBarriers.sites (wipe-pin.md section 14.6).
struct BufferSite {
  std::string Function;
  bool HaveBuffer = false;
  std::string Buffer;      // bufferNameOf; the record says null when absent
  bool HaveBytes = false;
  int64_t Bytes = 0;
  FillReason Reason = FillReason::Memset;
  std::string Anchor;      // "lifetime-end" or "ret"
};

/// The `buffer` of section 14.6: the variable a debug declaration names for the
/// alloca, else the alloca's IR name. False when there is neither -- the usual
/// case without -g, since a release clang discards IR value names unless
/// -fno-discard-value-names is given.
bool bufferNameOf(AllocaInst &AI, std::string &Out) {
#if LLVM_VERSION_MAJOR >= 18
  for (DbgDeclareInst *D : findDbgDeclares(&AI))
#else
  for (DbgDeclareInst *D : FindDbgDeclareUses(&AI))
#endif
    if (const DILocalVariable *V = D->getVariable())
      if (!V->getName().empty()) {
        Out = V->getName().str();
        return true;
      }
#if LLVM_VERSION_MAJOR >= 19
  // The debug-record form of the same declaration (on by default from 19).
  for (DbgVariableRecord *R : findDVRDeclares(&AI))
    if (const DILocalVariable *V = R->getVariable())
      if (!V->getName().empty()) {
        Out = V->getName().str();
        return true;
      }
#endif
#if LLVM_VERSION_MAJOR >= 16
  // With assignment tracking (clang's default at -O1 and above from 17) the
  // alloca has no declaration; the variable is on the dbg.assign markers
  // linked to it by its DIAssignID.
  for (DbgAssignIntrinsic *D : at::getAssignmentMarkers(&AI))
    if (const DILocalVariable *V = D->getVariable())
      if (!V->getName().empty()) {
        Out = V->getName().str();
        return true;
      }
#endif
#if LLVM_VERSION_MAJOR >= 19
  for (DbgVariableRecord *R : at::getDVRAssignmentMarkers(&AI))
    if (const DILocalVariable *V = R->getVariable())
      if (!V->getName().empty()) {
        Out = V->getName().str();
        return true;
      }
#endif
  if (AI.hasName()) {
    Out = AI.getName().str();
    return true;
  }
  return false;
}

/// The barrier, directly before `At`, reading `Buf`.
void insertBufferBarrierBefore(Instruction &At, Value &Buf) {
  LLVMContext &Ctx = At.getContext();
  FunctionType *FT =
      FunctionType::get(Type::getVoidTy(Ctx), {Buf.getType()}, false);
  InlineAsm *IA = InlineAsm::get(FT, "", "r,~{memory}", /*hasSideEffects=*/true);
  IRBuilder<> B(&At);
  CallInst *Bar = B.CreateCall(FT, IA, {&Buf});
  Bar->setDebugLoc(At.getDebugLoc());
}

// --- the version handshake (../schema/wipe-pin.md section 14.7) ------------
//
// A plugin built against one major version of LLVM and loaded into another
// clang can install, run, find nothing and write a record that looks like any
// other. Measured in the lab with a probe plugin that does what this pass
// does first (reads the module, walks its llvm.* declarations): built against
// LLVM 18.1.3 and loaded into clang 19.1.1, its pass ran and read the module's
// llvm.ident correctly ("Ubuntu clang version 19.1.1 (1ubuntu1~24.04.2)"), and
// the host had numbered llvm.memset's declaration 236 where the probe's own
// headers number memset 222 -- so not one MemSetInst matched, the shape of
// this plugin's "nothing to pin" in that host. So the pass checks, before it
// reads or changes anything else:
//
//   1. the producer: every operand of !llvm.ident, the major version after
//      "clang version ", against LLVM_VERSION_MAJOR of the headers this plugin
//      was compiled against;
//   2. the numbering: every llvm.* declaration whose name IntrinsicTable knows,
//      the id the host gave it against the id this build's headers give that
//      name. Not Intrinsic::getBaseName(), which is libLLVM's and so resolves
//      to the host's copy, answering from the host's table (measured: in clang
//      19 the LLVM-18 probe got "llvm.memset" back for 236).
//   3. the host's own table, asked by name: for every entry of IntrinsicTable,
//      the id the host's lookupIntrinsicID gives "llvm.<base>" (libLLVM's, so
//      the host answers) against this build's id. Check 2 only sees what the
//      module declares; IR that declares none of the table's intrinsics (front-
//      end IR under -D_FORTIFY_SOURCE, whose wipe is a call of memset.inline,
//      read back with -x ir) passed checks 1 and 2 in a clang of another
//      version, and the pass then ran there and missed the wipe. This one does
//      not depend on the module.
//
// Any difference is a refusal: no record, nothing changed. A module with no
// llvm.ident, or one that names no clang version, is not refused (the record
// says checked: false and stderr says so); checks 2 and 3 run anyway.
// host.intrinsicsCompared counts check 2's comparisons only.
//
// What this cannot cover: a plugin that fails to load, or crashes or hangs
// before its pass runs, never reaches this code (README, The silent failures).
// And llvm.ident names the compiler that PRODUCED the module, which under
// `-x ir` need not be the host: clang 18 reading IR written by clang 19 is
// refused although the numbering agrees (measured with the probe), the loud
// direction.

struct IntrinsicEntry {
  const char *Base; // the name without "llvm." and without type suffixes
  unsigned Id;      // this build's number for it
};

/// The intrinsics this pass's own matching depends on: MemSetInst (memset,
/// memset.inline), AtomicMemSetInst, MemTransferInst (memcpy, memcpy.inline,
/// memmove), isLifetimeStartOrEnd, DbgInfoIntrinsic. Each exists in LLVM 15 to
/// 20.
///
/// A name is matched to the longest entry it extends (tableEntryFor), so every
/// intrinsic whose name is an entry's name plus "." plus more than type
/// suffixes must be an entry itself, or it would be read as the shorter one and
/// refused: in LLVM 15 to 20 those are memset.inline,
/// memset.element.unordered.atomic, memcpy.inline,
/// memcpy.element.unordered.atomic and memmove.element.unordered.atomic. The
/// last two are here for that reason only.
const IntrinsicEntry IntrinsicTable[] = {
    {"memset", Intrinsic::memset},
    {"memset.inline", Intrinsic::memset_inline},
    {"memset.element.unordered.atomic", Intrinsic::memset_element_unordered_atomic},
    {"memcpy", Intrinsic::memcpy},
    {"memcpy.inline", Intrinsic::memcpy_inline},
    {"memcpy.element.unordered.atomic", Intrinsic::memcpy_element_unordered_atomic},
    {"memmove", Intrinsic::memmove},
    {"memmove.element.unordered.atomic", Intrinsic::memmove_element_unordered_atomic},
    {"lifetime.start", Intrinsic::lifetime_start},
    {"lifetime.end", Intrinsic::lifetime_end},
    {"dbg.declare", Intrinsic::dbg_declare},
    {"dbg.value", Intrinsic::dbg_value},
    {"dbg.label", Intrinsic::dbg_label},
};

/// The table entry for an llvm.* name: the longest base B such that the name
/// is "llvm.B" or begins with "llvm.B." (so llvm.memset.inline.p0.i64 is
/// memset.inline, not memset). nullptr when no entry fits.
const IntrinsicEntry *tableEntryFor(StringRef Name) {
  const IntrinsicEntry *Best = nullptr;
  size_t BestLen = 0;
  for (const IntrinsicEntry &E : IntrinsicTable) {
    const std::string P = std::string("llvm.") + E.Base;
    const bool Fits = Name == P || (Name.size() > P.size() && hasPrefix(Name, P) &&
                                    Name[P.size()] == '.');
    if (Fits && P.size() > BestLen) {
      Best = &E;
      BestLen = P.size();
    }
  }
  return Best;
}

bool isIdentSpace(char C) {
  return C == ' ' || C == '\t' || C == '\n' || C == '\r' || C == '\f' || C == '\v';
}

/// section 14.7's `ident`: every parenthesised group (nested ones included)
/// and the whitespace directly before it removed, an unmatched ')' removed,
/// surrounding whitespace trimmed. The groups hold build ids, repository URLs
/// and, for a clang built from a local checkout, an absolute path.
std::string stripIdent(StringRef Raw) {
  std::string Out;
  unsigned Depth = 0;
  for (char C : Raw) {
    if (C == '(') {
      if (Depth == 0)
        while (!Out.empty() && isIdentSpace(Out.back())) Out.pop_back();
      ++Depth;
      continue;
    }
    if (C == ')') {
      if (Depth > 0) --Depth;
      continue;
    }
    if (Depth == 0) Out.push_back(C);
  }
  size_t B = 0, E = Out.size();
  while (B < E && isIdentSpace(Out[B])) ++B;
  while (E > B && isIdentSpace(Out[E - 1])) --E;
  return Out.substr(B, E - B);
}

/// The decimal integer directly after "clang version " in `Ident`: the first
/// occurrence that has a digit there, which is what the readers' re-derivation
/// (/clang version ([0-9]+)/) finds. false when there is none.
bool clangMajorOf(const std::string &Ident, int64_t &Major) {
  static const std::string Key = "clang version ";
  for (size_t At = Ident.find(Key); At != std::string::npos;
       At = Ident.find(Key, At + 1)) {
    size_t I = At + Key.size();
    if (I >= Ident.size() || Ident[I] < '0' || Ident[I] > '9') continue;
    int64_t V = 0;
    for (; I < Ident.size() && Ident[I] >= '0' && Ident[I] <= '9'; ++I)
      V = V < 100000000 ? V * 10 + (Ident[I] - '0') : V; // saturates; refused
    Major = V;
    return true;
  }
  return false;
}

/// The record's `host` block, and whether to refuse.
struct HostInfo {
  bool HaveIdent = false;
  std::string Ident;
  bool HaveMajor = false;
  int64_t IdentMajor = 0;
  int64_t IntrinsicsCompared = 0;
  bool Refused = false;
  /// The tail of "WipePin: refusing to install: " when Refused.
  std::string Why;
};

const int64_t BuiltMajor = LLVM_VERSION_MAJOR;

/// The tail of the refusal line for a numbering difference (checks 2 and 3).
std::string tableMismatch(const std::string &HostName, unsigned HostId,
                          const IntrinsicEntry &E) {
  return "intrinsic table mismatch: the host numbers " + HostName + " " +
         std::to_string(HostId) + " and this plugin, built against LLVM " +
         std::to_string(BuiltMajor) + ", numbers llvm." + E.Base + " " +
         std::to_string(E.Id);
}

/// The host's id for an intrinsic name. lookupIntrinsicID is defined in
/// libLLVM, so the copy that runs is the host's and the answer comes from the
/// host's name table. It is a static member of Function up to LLVM 19 and a
/// function in namespace Intrinsic from 20.
unsigned hostIntrinsicId(StringRef Name) {
#if LLVM_VERSION_MAJOR >= 20
  return Intrinsic::lookupIntrinsicID(Name);
#else
  return Function::lookupIntrinsicID(Name);
#endif
}

HostInfo checkHost(const Module &M) {
  HostInfo H;
  if (const NamedMDNode *N = M.getNamedMetadata("llvm.ident")) {
    for (unsigned I = 0, E = N->getNumOperands(); I != E; ++I) {
      const MDNode *Op = N->getOperand(I);
      bool Have = false;
      std::string S;
      if (Op && Op->getNumOperands() > 0)
        if (const auto *MS = dyn_cast_or_null<MDString>(Op->getOperand(0))) {
          S = stripIdent(MS->getString());
          Have = true;
        }
      int64_t Major = 0;
      const bool HaveMajor = Have && clangMajorOf(S, Major);
      if (I == 0) {
        H.HaveIdent = Have;
        H.Ident = S;
        H.HaveMajor = HaveMajor;
        H.IdentMajor = Major;
      }
      // Every operand is compared (a module linked from several units can
      // carry several); the record keeps the first.
      if (HaveMajor && Major != BuiltMajor) {
        H.Refused = true;
        H.Why = "the module was produced by clang " + std::to_string(Major) +
                " (llvm.ident \"" + S + "\") and this plugin was built against LLVM " +
                std::to_string(BuiltMajor);
        return H;
      }
    }
  }
  for (const Function &F : M) {
    if (!F.isDeclaration()) continue;
    const StringRef Name = F.getName();
    if (!hasPrefix(Name, "llvm.")) continue;
    const IntrinsicEntry *E = tableEntryFor(Name);
    if (!E) continue;
    ++H.IntrinsicsCompared;
    const unsigned HostId = F.getIntrinsicID();
    if (HostId != E->Id) {
      H.Refused = true;
      H.Why = tableMismatch(Name.str(), HostId, *E);
      return H;
    }
  }
  for (const IntrinsicEntry &E : IntrinsicTable) {
    const std::string Name = std::string("llvm.") + E.Base;
    const unsigned HostId = hostIntrinsicId(Name);
    if (HostId != E.Id) {
      H.Refused = true;
      H.Why = tableMismatch(Name, HostId, E);
      return H;
    }
  }
  return H;
}

/// Modules this process has handed to the pass. One compiler process should
/// hand it exactly one; if a host ever hands it two, the second record
/// overwrites the first, and that is said out loud rather than prevented.
///
/// This does NOT catch two source files on one clang driver line. Measured on
/// clang 18.1.3 with `-c a.c b.c`: this warning did not appear, rc was 0, and
/// the one record left named b.c only -- each file reached a fresh copy of this
/// counter, so whichever finished last owns WPIN_OUT. scripts/pin.sh counts
/// source operands and warns about that case instead.
unsigned ModulesSeen = 0;

int64_t countZeroFillIn(const Function &F) {
  int64_t N = 0;
  for (const BasicBlock &BB : F)
    for (const Instruction &I : BB)
      if (const auto *MS = dyn_cast<MemSetInst>(&I))
        if (isZeroFill(*MS)) N++;
  return N;
}

// --- the pipeline without pipeline start -------------------------------------
//
// The plugin cannot tell, when it loads, whether it was loaded into a compile or
// into an LTO link: both call the same registration callback, and both carry the
// same WPIN_* environment in a build that exports it. What differs is the
// pipeline each then builds. A compile builds one with a pipeline-start
// extension point, at every level, -flto and -flto=thin compiles included; an
// LTO link's pipeline (lld 18: full LTO and ThinLTO, -O0 to -O3, one backend
// job or several) never has one. Measured with a lab probe plugin at -O0 and
// -O2: in every compile the pipeline-start callback had been invoked before the
// first pass ran, and in every link the first pass (VerifierPass) ran with it
// never invoked; and with this plugin at -O0, -O1, -O2, -O3 and -Os (README).
// clang builds its whole pipeline before it runs any of it, and so does the LTO
// backend.
//
// So: PipelineStartBuilt is set when the pipeline-start callback is invoked --
// at pipeline BUILD time, before any pass runs -- and the first pass this
// process runs with it still unset is the moment to speak. That is a pass
// instrumentation callback rather than a pass on a link-time extension point
// because a ThinLTO link at -O0 invokes no extension point at all (measured:
// none of the six module-level ones), and a pass there could not run.
//
// The same test also speaks in a compile under `-Xclang -disable-llvm-passes`
// that writes IR (`-emit-llvm`): clang builds no optimisation pipeline there,
// but still runs the bitcode writer or IR printer as a pass, and WipePin did not
// run in that process either. That includes the bitcode step of `-save-temps`,
// which clang runs with -disable-llvm-passes; its next step builds the whole
// pipeline from the .bc, and WipePin runs and writes the record there
// (measured). Not covered: a process that runs no pass through the
// instrumentation at all (`-disable-llvm-passes` with `-c` or `-S`, where code
// generation is not a new-pass-manager pipeline), and a host whose PassBuilder
// has no instrumentation callbacks (clang 18 and lld 18 both have them).

/// Set when the pipeline-start callback is invoked, i.e. when a pipeline that
/// will run WipePinPass is built.
std::atomic<bool> PipelineStartBuilt{false};
/// Set when the load-time callback removed a file at WPIN_OUT, in any of this
/// process's loads (a multi-module ThinLTO link registers once per backend).
std::atomic<bool> RemovedAtLoad{false};
/// The line is printed once per process, however many modules or backend
/// threads reach the callback.
std::atomic<bool> NoPipelineStartSaid{false};

/// The line, exactly. check-fixture-loop.py and the LTO probe
/// (compiler/eval/repair-loop/tools/lib/lto.mjs) match it character for character.
std::string noPipelineStartLine(bool Removed) {
  return std::string("WipePin: loaded into a pipeline built without the "
                     "pipeline-start extension point (an LTO link, or a compile "
                     "under -disable-llvm-passes), where this pass does not "
                     "run; nothing was pinned in this process, and ") +
         (Removed ? "the file at WPIN_OUT was removed when the plugin loaded"
                  : "there was no file at WPIN_OUT when the plugin loaded") +
         "\n";
}

void sayIfNoPipelineStart() {
  if (PipelineStartBuilt.load()) return;
  if (NoPipelineStartSaid.exchange(true)) return;
  // One write of the whole line: ThinLTO backends run on several threads.
  errs() << noPipelineStartLine(RemovedAtLoad.load());
}

#ifdef WPIN_KNOCKOUT_BUILD
#include "Knockout.h"
#endif

} // namespace

class WipePinPass : public PassInfoMixin<WipePinPass> {
public:
  WipePinPass(std::shared_ptr<const Config> C, OptimizationLevel L)
      : Cfg(std::move(C)), Level(L) {}

  // Named explicitly so -fdebug-pass-manager prints "WipePinPass" rather than
  // a namespace-qualified template spelling that differs between compilers.
  static StringRef name() { return "WipePinPass"; }

  // Run even when the function is optnone. See the header comment.
  static bool isRequired() { return true; }

  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    const Config &C = *Cfg;

    // --- the version handshake, before anything else is read ----------------
    const HostInfo H = checkHost(M);
    if (H.Refused) {
      // WPIN_OUT was cleared when the plugin loaded, so "no record" is the
      // truth about this compile; pin.sh turns it into exit 3.
      errs() << "WipePin: refusing to install: " << H.Why << "\n";
      return PreservedAnalyses::all();
    }
    if (!H.HaveMajor)
      errs() << "WipePin: the module's llvm.ident names no clang version ("
             << (H.HaveIdent ? "\"" + H.Ident + "\"" : std::string("absent"))
             << "); the host compiler was not checked against LLVM " << BuiltMajor
             << "\n";

    const std::string ModuleName =
        sys::path::filename(M.getModuleIdentifier()).str();

    if (++ModulesSeen > 1)
      errs() << "WipePin: a second module (" << ModuleName
             << ") reached this pass in one process; the record at WPIN_OUT is "
                "overwritten and describes this module only\n";

    // --- which functions are in scope, and did the names exist -------------
    std::vector<Function *> InScope;
    Json ResolutionJ = Json::array();
    Json RequestedJ = Json::array();
    if (C.S == Scope::Functions) {
      for (const std::string &N : C.Requested) {
        RequestedJ.push(Json::str(N));
        const Resolution R = resolve(M, N);
        Json Entry = Json::object()
                         .set("name", Json::str(N))
                         .set("resolution", Json::str(resolutionName(R)));
        if (R == Resolution::Resolved) {
          Function *F = M.getFunction(N);
          // A definition that is not exact -- linkonce_odr (a C++ inline or
          // template function), weak, available_externally (a C99 inline
          // definition, emitted only when optimising) -- is one the linker or
          // the optimiser may replace with another translation unit's copy, or
          // drop. The pin is applied to this copy all the same; whether this
          // copy is the one that runs is not something this unit can know.
          const bool Exact = F->isDefinitionExact();
          const char *Linkage = linkageName(F->getLinkage());
          Entry.set("exact", Json::boolean(Exact));
          Entry.set("linkage", Json::str(Linkage));
          if (!Exact)
            errs() << "WipePin: target " << N << " is not an exact definition ("
                   << Linkage << "); the copy that runs may come from another "
                                 "translation unit\n";
          InScope.push_back(F);
        } else {
          Entry.set("exact", Json::null());
          Entry.set("linkage", Json::null());
          // The misspelt-name failure. A record is still written and is well
          // formed; nothing in it is a pin. Said on stderr as well as in the
          // record because a caller that reads neither must at least see it in
          // a build log.
          errs() << "WipePin: target " << N << " " << resolutionName(R) << "\n";
        }
        ResolutionJ.push(std::move(Entry));
      }
    } else {
      for (Function &F : M)
        if (!F.isDeclaration()) InScope.push_back(&F);
    }

    // --- the module-wide census, for the record only -------------------------
    int64_t ZeroFillInModule = 0;
    for (const Function &F : M)
      if (!F.isDeclaration()) ZeroFillInModule += countZeroFillIn(F);

    // --- the census: every site, read before anything is changed -------------
    std::vector<Site> Sites;
    std::vector<MemSetInst *> ToPin;
    std::vector<BarrierSite> BarrierSites;
    std::vector<CallInst *> ToBarrier;
    VariableFill Var;
    std::vector<ZeroCopySite> ZeroCopySites;
    std::vector<MemTransferInst *> ToZeroCopyMemset;  // -> volatile memset
    std::vector<std::pair<CallInst *, unsigned>> ToZeroCopyBarrier;  // after; DestArg
    SmallPtrSet<const Instruction *, 16> ZeroCopies;  // those, and all left alone
    SmallPtrSet<const Instruction *, 4> ComeBack;     // left alone: InOwnMemset
    ZeroAssign Assign;
    Unhandled U;
    int64_t ZeroFillInScope = 0;
    int64_t WouldPin = 0;
    int64_t Pinned = 0;
    LLVMContext &Ctx = M.getContext();

    for (Function *F : InScope) {
      int64_t Ordinal = 0;
      // Built on the unmodified function. Setting a volatile flag changes no
      // block and no use, but nothing is changed until every site of every
      // function in scope has been read, so that no answer depends on that.
      const DominatorTree DT(*F);
      const LoopInfo LI(DT);
      const CleanupDispatch CD(*F);
      // Whether the module's own memset, if it has one, calls F. A wipe that
      // stock deletes there and a repair keeps, as a memset or as a copy that
      // clang makes one, is then a call that comes back here without end. So
      // both are left alone and counted, but for a memset of at most 64 bytes,
      // which the backend writes out in stores, and the .inline forms.
      const bool InOwnMemset = leadsBackTo(*F, M.getFunction("memset"));
      DenseMap<const Value *, std::pair<bool, bool>> OnlyZeros;
      for (BasicBlock &BB : *F) {
        for (Instruction &I : BB) {
          // The atomic element-wise memset is a different intrinsic with a
          // different volatility story (it has no volatile operand at all), so
          // it is counted and left alone.
          if (isa<AtomicMemSetInst>(&I)) {
            U.AtomicMemset++;
            continue;
          }
          if (auto *MS = dyn_cast<MemSetInst>(&I)) {
            if (!isZeroFill(*MS)) {
              const FillValue Fill = fillValueOf(MS->getValue());
              // A volatile one is kept already, as is one the source keeps.
              if (Fill != FillValue::NonZero && !MS->isVolatile() &&
                  !isWrappersOwn(*MS) && !keptBySource(*MS, MS->getDest())) {
                if (C.BarrierCalls && Fill == FillValue::Variable &&
                    barrierMayFollow(*MS)) {
                  BarrierSites.push_back(barrierSite(*F, "llvm.memset",
                                                     MS->getLength(),
                                                     MS->getDebugLoc()));
                  ToBarrier.push_back(MS);
                  WPIN_KNOCKOUT(Knock.note("barrierCalls", *F, {MS});)
                  Var.InSites++;
                  continue;
                }
                Var.LeftAlone++;
              }
              U.NonZeroFill++;
              continue;
            }
            const auto *Len = dyn_cast<ConstantInt>(MS->getLength());
            if (InOwnMemset && !MS->isVolatile() && !isa<MemSetInlineInst>(MS) &&
                !(Len && Len->getValue().ule(64))) {
              U.LibcallMemset++;
              ComeBack.insert(MS);
              continue;
            }
            ZeroFillInScope++;
            Site S;
            S.Function = F->getName().str();
            S.Index = Ordinal++;
            if (Len) {
              if (Len->getValue().getActiveBits() <= 63) {
                S.HaveLength = true;
                S.LengthBytes = static_cast<int64_t>(Len->getZExtValue());
              }
            }
            S.DestKind = destKindOf(MS->getDest());
            S.FollowedByUse = laterUseOf(*MS, DT, LI, CD);
            if (const DebugLoc &DL = MS->getDebugLoc()) {
              S.HaveLine = true;
              S.Line = static_cast<int64_t>(DL.getLine());
            }
            if (MS->isVolatile()) {
              S.AlreadyVolatile = true;
            } else {
              WouldPin++;
              ToPin.push_back(MS);
            }
            Sites.push_back(std::move(S));
            WPIN_KNOCKOUT(Knock.note("pinned", *F, {MS});)
            continue;
          }
          // A copy of zeros: from an all-zero constant global, or from memory
          // that holds zeros where it is read. Repaired with WPIN_ZERO_COPY=1, counted
          // otherwise. Neither when there is nothing to repair: a volatile copy
          // is kept already, and one of length 0 writes nothing.
          //
          // A call stays (and with it the fortify check); the barrier after it
          // keeps the bytes it wrote. A call or an invoke counts; only a plain
          // call is repaired (one a barrier may follow), and an invoke stays
          // counted with the switch on (section 14.3).
          if (const CopyArgs A = copyArgsOf(I); A.Form) {
            const GlobalVariable *GV = zeroConstantSource(A.Src);
            bool Exact = true;
            bool Local = false;
            if (!GV) {
              // Read once per local: a function may copy one many times.
              const auto Known = OnlyZeros.try_emplace(getUnderlyingObject(A.Src));
              if (Known.second) {
                Local = holdsOnlyZeros(A.Src, Exact);
                Known.first->second = {Local, Exact};
              }
              std::tie(Local, Exact) = Known.first->second;
            }
            if (isZeroConstant(A.Len) ||
                !(GV || Local || justZeroed(A, I, ZeroCopies)))
              continue;
            ZeroCopies.insert(&I);
            auto *MT = dyn_cast<MemTransferInst>(&I);
            if (MT && MT->isVolatile()) continue;
            const bool Replace = MT && (GV || (Local && Exact));
            auto *Call = dyn_cast<CallInst>(&I);
            const bool Last = !GV && isLastWord(I, A.Dest, ZeroCopies, DT, LI, CD);
            // A barrier hands the object's address to an asm, and a function
            // with such a local has no tail call: clang no longer turns its
            // recursion into a loop. A first value is not worth that.
            const auto Keeps = [&] {
              return Replace || (barrierMayFollow(*Call) &&
                                 (GV || Last || !callsItself(*F)));
            };
            const bool Back = InOwnMemset && MT && !isa<MemCpyInlineInst>(MT);
            if (Back) ComeBack.insert(&I);
            if (C.ZeroCopy && Call && !Back && Keeps()) {
              ZeroCopySites.push_back(zeroCopySite(*F, A, GV, I.getDebugLoc()));
              WPIN_KNOCKOUT(Knock.note("zeroCopy", *F, {&I});)
              if (Replace)
                ToZeroCopyMemset.push_back(MT);
              else
                ToZeroCopyBarrier.emplace_back(Call, A.DestArg);
              if (!GV) Assign.InSites++;
            } else if (GV) {
              (MT ? U.ZeroGlobalCopy : U.ZeroGlobalCopyCall)++;
            } else {
              (Last ? Assign.LeftAlone : Assign.MayInitialise)++;
            }
            continue;
          }
          // Wipes this pass does not touch, counted so that "nothing was
          // pinned" can be told apart from "there was nothing to pin".
          if (auto *CB = dyn_cast<CallBase>(&I)) {
            const Function *Callee = CB->getCalledFunction();
            if (!Callee || Callee->isIntrinsic()) continue;
            const StringRef Name = Callee->getName();
            const bool IsLib = Name == "memset";
            const bool IsChk = Name == "__memset_chk";
            const bool IsWrap = hasPrefix(Name, "memset.");
            const bool IsBz = Name == "bzero";
            const bool IsBzWrap = hasPrefix(Name, "bzero.");
            if (!IsLib && !IsChk && !IsWrap && !IsBz && !IsBzWrap) continue;
            // bzero(dest, len) has no fill argument (it is always zero), and
            // its length is argument 1.
            const bool IsBzAny = IsBz || IsBzWrap;
            const unsigned LenArg = IsBzAny ? 1 : 2;
            // A call with fewer arguments says nothing about its fill, and is
            // counted by its form below.
            if (CB->arg_size() > LenArg) {
              // A function of the program that only shares the name.
              if (!CB->getArgOperand(0)->getType()->isPointerTy() ||
                  !CB->getArgOperand(LenArg)->getType()->isIntegerTy() ||
                  CB->isByValArgument(0))
                continue;
              const FillValue Fill = IsBzAny ? FillValue::Zero
                                             : fillValueOf(CB->getArgOperand(1));
              const Value *Len = CB->getArgOperand(LenArg);
              // Not a wipe: a constant fill that is not zero, in a call as in
              // the intrinsic, or a length of 0. Counted with the calls below
              // it would stop a strict build that has nothing left to repair,
              // and a barrier after a call that writes nothing would be
              // counted as a repair.
              if (Fill == FillValue::NonZero || isZeroConstant(Len)) {
                U.NonZeroFill++;
                continue;
              }
              // Kept by the source itself: a zero fill is neither counted nor
              // listed, as a volatile copy of zeros is; one that may be a zero
              // fill is counted with the intrinsics that are.
              if ((Fill == FillValue::Zero || Fill == FillValue::Variable) &&
                  keptBySource(*CB, CB->getArgOperand(0))) {
                if (Fill == FillValue::Variable) U.NonZeroFill++;
                continue;
              }
              if (IsBzAny || !isWrappersOwn(*CB)) {
                // WPIN_BARRIER_CALLS: a plain call (not an invoke) whose fill
                // is zero, or may be, gets the barrier where one may stand, and
                // so is no longer "left alone"; anything else is counted by its
                // form.
                auto *Call = dyn_cast<CallInst>(CB);
                const bool Repairable =
                    Fill == FillValue::Zero || Fill == FillValue::Variable;
                if (C.BarrierCalls && Call && Repairable && barrierMayFollow(*Call)) {
                  BarrierSites.push_back(barrierSite(*F, Name, Len, Call->getDebugLoc()));
                  ToBarrier.push_back(Call);
                  WPIN_KNOCKOUT(Knock.note("barrierCalls", *F, {Call});)
                  if (Fill == FillValue::Variable) Var.InSites++;
                  continue;
                }
                if (Fill != FillValue::Zero) Var.LeftAlone++;
              }
            }
            if (IsLib) U.LibcallMemset++;
            else if (IsChk) U.MemsetChk++;
            else if (IsWrap) U.InlineWrapperMemset++;
            else if (IsBz) U.BzeroCall++;
            else U.InlineWrapperBzero++;
          }
        }
      }
    }

    // --- the buffer census (WPIN_BUFFER_BARRIER) -----------------------------
    // Read on the same unmodified IR as the census above: nothing is changed
    // until every site of every function in scope has been read. With the
    // switch off nothing here runs, and the record says enabled: false.
    std::vector<BufferSite> BufSites;
    std::vector<std::pair<Instruction *, AllocaInst *>> ToBufferBarrier;
    int64_t BufNotStack = 0;
    // Buffers left without a barrier, counted on stderr (section 14.6 fixes
    // the record's keys): every zero fill followed by a later use in the same
    // lifetime, or no lifetime end and no return the buffer dominates.
    int64_t BufInitialiserOnly = 0;
    int64_t BufNoPlace = 0;
    if (C.BufferBarrier) {
      const DataLayout &DLay = M.getDataLayout();
      for (Function *F : InScope) {
        const DominatorTree DT(*F);
        const LoopInfo LI(DT);
        const CleanupDispatch CD(*F);
        // Every zero fill of a stack buffer, in instruction order.
        struct Fill {
          const Instruction *I;
          FillReason R;
        };
        std::vector<AllocaInst *> Order;
        DenseMap<const AllocaInst *, std::vector<Fill>> Fills;
        auto Note = [&](const Value *Dest, const Instruction &I, FillReason R,
                        bool AggregateOnly) {
          const AllocaInst *AI = bufferAllocaOf(Dest);
          if (!AI) {
            BufNotStack++;
            return;
          }
          if (AggregateOnly && !isAggregateBuffer(*AI)) return;
          std::vector<Fill> &V = Fills[AI];
          if (V.empty()) Order.push_back(const_cast<AllocaInst *>(AI));
          V.push_back({&I, R});
        };
        for (BasicBlock &BB : *F) {
          for (Instruction &I : BB) {
            const Value *Dest = nullptr;
            const Value *Len = nullptr;
            if (zeroFillOf(I, Dest, Len)) {
              Note(Dest, I, FillReason::Memset, false);
              continue;
            }
            if (const CopyArgs A = copyArgsOf(I); A.Form) {
              if (isa<CallInst>(I) && ZeroCopies.count(&I))
                Note(A.Dest, I, FillReason::ZeroCopy, false);
              continue;
            }
            if (auto *SI = dyn_cast<StoreInst>(&I)) {
              // A volatile store is kept already and needs no reader.
              if (!SI->isVolatile() && isZeroConstant(SI->getValueOperand()) &&
                  LI.getLoopFor(&BB))
                Note(SI->getPointerOperand(), I, FillReason::LoopStore, true);
            }
          }
        }
        for (AllocaInst *AI : Order) {
          const std::vector<Fill> &V = Fills[AI];
          // The fill `reason` names: the first one no later use follows in
          // the same lifetime (a wipe). When every fill has a later use (an
          // initialiser only), the buffer gets no barrier: its last stores are
          // the secret itself, and a barrier would keep them in memory to the
          // end of the lifetime with no wipe to protect. Sites, in order:
          // buffers by their first zero fill, then each buffer's anchors in
          // instruction order (section 14.6).
          const Fill *Rep = nullptr;
          std::vector<const Instruction *> Wipes;
          for (const Fill &Fl : V)
            if (bufferLaterUse(*Fl.I, *AI, DT, LI, CD) != LaterUse::Yes) {
              if (!Rep) Rep = &Fl;
              Wipes.push_back(Fl.I);
            }
          if (!Rep) {
            BufInitialiserOnly++;
            continue;
          }
          // A barrier would keep a fill that must not be kept, and that the
          // first census has counted.
          if (any_of(V, [&](const Fill &Fl) { return ComeBack.count(Fl.I) > 0; }))
            continue;
          // The places, in instruction order: every point where a wipe's path
          // leaves the buffer's lifetime, found by walking from each wipe
          // (useWithinLifetime). Such a point is a reachable lifetime end of
          // the buffer, or a reachable `ret` -- before the musttail call it
          // follows, which must stay directly before its `ret`. Nothing else is
          // a place: not a lifetime end only paths without a wipe reach, where
          // a barrier protects no wipe and keeps the buffer's last stores, the
          // secret, in memory; and not a lifetime end in a block no path
          // reaches -- clang puts the scope's lifetime end after a musttail
          // call and its `ret`, where a barrier would be deleted with the dead
          // block while the record still counted it. If a wipe reaches a `ret`
          // the alloca does not dominate, or a block that ends in `unreachable`
          // (after a call that does not return, such as exit or abort), that
          // path cannot be covered, and the buffer gets no barrier at all:
          // barriers on the other paths only would let the record and pin.sh
          // say "repaired" for a wipe this path still loses. stderr counts it.
          auto Reaches = [&](const Instruction *At) {
            SmallPtrSet<const Instruction *, 2> Target;
            Target.insert(At);
            for (const Instruction *Wi : Wipes)
              if (useWithinLifetime(*Wi, *AI, Target)) return true;
            return false;
          };
          SmallPtrSet<const Instruction *, 8> ReachedExits;
          bool Uncovered = false;
          for (BasicBlock &BB : *F) {
            if (!DT.isReachableFromEntry(&BB)) continue;
            Instruction *Term = BB.getTerminator();
            if (isa_and_nonnull<UnreachableInst>(Term)) {
              if (Reaches(Term)) {
                Uncovered = true;
                break;
              }
              continue;
            }
            auto *Ret = dyn_cast_or_null<ReturnInst>(Term);
            if (!Ret) continue;
            Instruction *At = Ret;
            if (CallInst *MustTail = BB.getTerminatingMustTailCall()) At = MustTail;
            if (!Reaches(At)) continue;
            if (!DT.dominates(AI, At)) {
              Uncovered = true;
              break;
            }
            ReachedExits.insert(At);
          }
          std::vector<std::pair<Instruction *, const char *>> Places;
          if (!Uncovered)
            for (Instruction &I : instructions(*F)) {
              if (ReachedExits.count(&I)) {
                Places.emplace_back(&I, "ret");
                continue;
              }
              if (auto *II = dyn_cast<IntrinsicInst>(&I))
                if (II->getIntrinsicID() == Intrinsic::lifetime_end &&
                    getUnderlyingObject(II->getArgOperand(II->arg_size() - 1)) == AI &&
                    DT.isReachableFromEntry(I.getParent()) && Reaches(&I))
                  Places.emplace_back(&I, "lifetime-end");
            }
          if (Places.empty()) {
            BufNoPlace++;
            continue;
          }
          BufferSite S;
          S.Function = F->getName().str();
          S.HaveBuffer = bufferNameOf(*AI, S.Buffer);
          // In bits: AllocaInst::getAllocationSize first appears in LLVM 16.
          auto Bits = AI->getAllocationSizeInBits(DLay);
          if (Bits && !Bits->isScalable()) {
            S.HaveBytes = true;
            S.Bytes = static_cast<int64_t>(Bits->getFixedValue() / 8);
          }
          S.Reason = Rep->R;
          for (auto &Pl : Places) {
            S.Anchor = Pl.second;
            BufSites.push_back(S);
            WPIN_KNOCKOUT(Knock.note("bufferBarriers", *F, Wipes, S.HaveBytes ? S.Bytes : -1);)
            ToBufferBarrier.emplace_back(Pl.first, AI);
          }
        }
      }
    }

    // --- the pin -------------------------------------------------------------
    int64_t Barriered = 0;
    if (!C.DryRun) {
      for (MemSetInst *MS : ToPin) {
        MS->setVolatile(ConstantInt::getTrue(Ctx));
        MS->addFnAttr(Attribute::get(Ctx, PinMark));
        Pinned++;
      }
      for (CallInst *Call : ToBarrier) {
        insertBarrierAfter(*Call);
        Barriered++;
      }
    }
    int64_t ZeroCopied = 0;
    if (!C.DryRun) {
      for (MemTransferInst *MC : ToZeroCopyMemset) {
        WPIN_KNOCKOUT(const Instruction *Next = MC->getNextNode();)
        replaceWithVolatileMemset(*MC);
        WPIN_KNOCKOUT(Knock.replaced(MC, Next->getPrevNode());)
        ZeroCopied++;
      }
      for (const auto &P : ToZeroCopyBarrier) {
        insertBarrierAfter(*P.first, P.second);
        ZeroCopied++;
      }
    }
    int64_t BufBarriered = 0;
    if (!C.DryRun) {
      for (auto &P : ToBufferBarrier) {
        insertBufferBarrierBefore(*P.first, *P.second);
        BufBarriered++;
      }
    }
    // Of a volatile write of the source's own as well: it is lost the same way.
    // Not where the buffer is this function's: no caller's call is about it.
    bool CallsKept = false;
    if (!C.DryRun)
      for (Function *F : InScope) {
        SmallVector<MemIntrinsic *, 8> Through;
        for (Instruction &I : instructions(*F)) {
          auto *MI = dyn_cast<MemIntrinsic>(&I);
          if (MI && MI->isVolatile() && !bufferAllocaOf(MI->getDest()) &&
              !keptBySource(*MI, MI->getDest()))
            Through.push_back(MI);
        }
        for (MemIntrinsic *MI : Through) keepCallsWith(*MI);
        CallsKept |= !Through.empty();
      }
    WPIN_KNOCKOUT(if (!C.DryRun) Knock.run();)

    const std::string UnhandledText =
        "libcallMemset=" + std::to_string(U.LibcallMemset) +
        " memsetChk=" + std::to_string(U.MemsetChk) +
        " nonZeroFill=" + std::to_string(U.NonZeroFill) +
        " atomicMemset=" + std::to_string(U.AtomicMemset) +
        " inlineWrapperMemset=" + std::to_string(U.InlineWrapperMemset) +
        " bzeroCall=" + std::to_string(U.BzeroCall) +
        " inlineWrapperBzero=" + std::to_string(U.InlineWrapperBzero) +
        " zeroGlobalCopy=" + std::to_string(U.ZeroGlobalCopy) +
        " zeroGlobalCopyCall=" + std::to_string(U.ZeroGlobalCopyCall);
    const bool AnyUnhandled = U.LibcallMemset > 0 || U.MemsetChk > 0 ||
                              U.NonZeroFill > 0 || U.AtomicMemset > 0 ||
                              U.InlineWrapperMemset > 0 || U.BzeroCall > 0 ||
                              U.InlineWrapperBzero > 0 ||
                              U.ZeroGlobalCopy > 0 || U.ZeroGlobalCopyCall > 0;
    int64_t FollowedByUse = 0;
    for (const Site &S : Sites)
      if (S.FollowedByUse == LaterUse::Yes) FollowedByUse++;

    if (C.DryRun && WouldPin > 0)
      errs() << "WipePin: dry run: " << WouldPin
             << " zero-fill llvm.memset site(s) would be pinned; none was "
                "changed\n";
    const int64_t ZeroBarriers =
        static_cast<int64_t>(ToBarrier.size()) - Var.InSites;
    if (C.DryRun && ZeroBarriers > 0)
      errs() << "WipePin: dry run: " << ZeroBarriers
             << " zero-fill memset or bzero call(s) would get a barrier; none "
                "was changed\n";
    const int64_t ConstantCopies =
        static_cast<int64_t>(ZeroCopySites.size()) - Assign.InSites;
    if (C.DryRun && ConstantCopies > 0)
      errs() << "WipePin: dry run: " << ConstantCopies
             << " copy(ies) from an all-zero constant would be repaired; none "
                "was changed\n";
    if (C.DryRun && !BufSites.empty())
      errs() << "WipePin: dry run: " << BufSites.size()
             << " buffer barrier(s) would be placed; none was changed\n";
    // Fills whose value is not known here, with a barrier or without: the
    // record's barrierCalls.variableFill, for a reader of the build log.
    if (Var.InSites + Var.LeftAlone > 0)
      errs() << "WipePin: variable fill: " << (Var.InSites + Var.LeftAlone)
             << " memset(s) in scope have a fill that is not a constant, so each "
                "may be a zero fill: "
             << Var.InSites
             << (C.DryRun ? " would get a barrier (dry run), "
                          : " got a barrier, ")
             << Var.LeftAlone << " left alone and counted in unhandled\n";
    // Copies of zeros no constant names, the record's zeroCopy.zeroAssign.
    if (Assign.InSites + Assign.LeftAlone + Assign.MayInitialise > 0)
      errs() << "WipePin: zero assignment: "
             << (Assign.InSites + Assign.LeftAlone + Assign.MayInitialise)
             << " copy(ies) in scope of zeros that no constant names (x = (struct "
                "T){0}, y = x = zeros): "
             << Assign.InSites
             << (C.DryRun ? " would be repaired (dry run), " : " repaired, ")
             << Assign.LeftAlone
             << " left alone though nothing uses the object afterwards (a wipe the "
                "optimiser may delete), "
             << Assign.MayInitialise
             << " left alone that may be initialisers\n";
    // A zero fill the buffer barrier cannot cover: its destination is not a
    // stack buffer of the function, so there is no lifetime end here to stand
    // at. Counted on stderr; section 14.6 fixes the record's keys.
    if (C.BufferBarrier && BufNotStack > 0)
      errs() << "WipePin: buffer barrier: " << BufNotStack
             << " zero fill(s) in scope write memory that is not a stack "
                "buffer of the function (an argument, a global, the heap, or a "
                "pointer this pass does not follow); no barrier covers them\n";
    // Buffers the census left without a barrier. An initialiser-like buffer
    // is the buffer-barrier twin of the followedByUse count in the partial
    // line below. The later use is read on the IR before any optimisation, so
    // a wipe followed by code that touches the buffer -- even code the
    // optimiser then removes -- is counted here too, and the line does not
    // call it "not a wipe". A buffer with no place is one where a return its
    // wipe reaches is not dominated by the alloca (an alloca or
    // variable-length array inside a branch or a loop), or that has neither a
    // reachable lifetime end nor a return its wipe reaches (a function that
    // does not return).
    if (C.BufferBarrier && BufInitialiserOnly > 0)
      errs() << "WipePin: buffer barrier: " << BufInitialiserOnly
             << " buffer(s) not barriered: every zero fill is followed by a "
                "later use (read as an initialiser; a wipe that later code "
                "still touches, even code the optimiser removes, is counted "
                "here too)\n";
    if (C.BufferBarrier && BufNoPlace > 0)
      errs() << "WipePin: buffer barrier: " << BufNoPlace
             << " buffer(s) not barriered: the buffer does not dominate a "
                "return its wipe reaches, or there is no place (an alloca or "
                "variable-length array inside a branch or loop, or a function "
                "that does not return)\n";
    if (WouldPin == 0 && ZeroFillInScope == 0 && BarrierSites.empty() &&
        ZeroCopySites.empty() && BufSites.empty())
      errs() << "WipePin: nothing to pin in scope in " << ModuleName
             << " (zero-fill llvm.memset in scope: 0; unhandled in scope: "
             << UnhandledText << ")\n";
    // The partial repair. Either a recorded site is followed by a later use of
    // its buffer -- so it is an initialiser or a clear-before-fill, and pinning
    // it says nothing about the wipe -- or something was pinned while a
    // memset-shaped call in the same scope was left alone. In both cases the
    // record's pinnedCount is positive and the compile looks repaired; this
    // line is what keeps a build log from agreeing.
    if (FollowedByUse > 0 ||
        ((Pinned > 0 || Barriered > 0 || ZeroCopied > 0 || BufBarriered > 0) &&
         AnyUnhandled))
      errs() << "WipePin: partial: pinned " << Pinned << " site(s) in "
             << ModuleName << "; " << FollowedByUse
             << " followed by a later use of the same buffer (initialiser-like, "
                "not a wipe); unhandled in scope: "
             << UnhandledText << "\n";

    emit(ModuleName, RequestedJ, ResolutionJ, Sites, Pinned, WouldPin,
         ZeroFillInScope, ZeroFillInModule, U, BarrierSites, Barriered, Var,
         ZeroCopySites, ZeroCopied, Assign, BufSites, BufBarriered, H);

    return (Pinned > 0 || Barriered > 0 || ZeroCopied > 0 || BufBarriered > 0 || CallsKept)
               ? PreservedAnalyses::none()
               : PreservedAnalyses::all();
  }

private:
  void emit(const std::string &ModuleName, Json RequestedJ, Json ResolutionJ,
            const std::vector<Site> &Sites, int64_t Pinned, int64_t WouldPin,
            int64_t ZeroFillInScope, int64_t ZeroFillInModule,
            const Unhandled &U, const std::vector<BarrierSite> &BarrierSites,
            int64_t Barriered, const VariableFill &Var,
            const std::vector<ZeroCopySite> &ZeroCopySites,
            int64_t ZeroCopied, const ZeroAssign &Assign,
            const std::vector<BufferSite> &BufSites,
            int64_t BufBarriered, const HostInfo &H) const {
    const Config &C = *Cfg;
    Json R = Json::object();
    R.set("schemaVersion", Json::str("wipe-pin-v3"));
    R.set("component", Json::str("WipePin"));
    R.set("module", Json::str(ModuleName));
    R.set("toolchain", toolchainJson());
    R.set("optLevel",
          Json::object()
              .set("speedup", Json::integer(Level.getSpeedupLevel()))
              .set("size", Json::integer(Level.getSizeLevel())));
    R.set("scope", Json::str(C.S == Scope::Functions ? "functions" : "module"));
    R.set("requested", std::move(RequestedJ));
    R.set("resolution", std::move(ResolutionJ));
    R.set("dryRun", Json::boolean(C.DryRun));

    Json P = Json::array();
    for (const Site &S : Sites) {
      P.push(Json::object()
                 .set("function", Json::str(S.Function))
                 .set("index", Json::integer(S.Index))
                 .set("lengthBytes",
                      S.HaveLength ? Json::integer(S.LengthBytes) : Json::null())
                 .set("destKind", Json::str(S.DestKind))
                 .set("alreadyVolatile", Json::boolean(S.AlreadyVolatile))
                 .set("followedByUse",
                      S.FollowedByUse == LaterUse::NotAlloca
                          ? Json::null()
                          : Json::boolean(S.FollowedByUse == LaterUse::Yes))
                 .set("line", S.HaveLine ? Json::integer(S.Line) : Json::null()));
    }
    R.set("pinned", std::move(P));
    R.set("pinnedCount", Json::integer(Pinned));
    R.set("wouldPinCount", Json::integer(WouldPin));
    R.set("seen", Json::object()
                      .set("zeroFillMemsetInScope", Json::integer(ZeroFillInScope))
                      .set("zeroFillMemsetInModule", Json::integer(ZeroFillInModule)));
    R.set("unhandled", Json::object()
                           .set("libcallMemset", Json::integer(U.LibcallMemset))
                           .set("memsetChk", Json::integer(U.MemsetChk))
                           .set("nonZeroFill", Json::integer(U.NonZeroFill))
                           .set("atomicMemset", Json::integer(U.AtomicMemset))
                           .set("inlineWrapperMemset",
                                Json::integer(U.InlineWrapperMemset))
                           .set("bzeroCall", Json::integer(U.BzeroCall))
                           .set("inlineWrapperBzero", Json::integer(U.InlineWrapperBzero))
                           .set("zeroGlobalCopy", Json::integer(U.ZeroGlobalCopy))
                           .set("zeroGlobalCopyCall", Json::integer(U.ZeroGlobalCopyCall)));

    // wipe-pin-v3: the four blocks are written on every record, whatever the
    // configuration; a switch that is off reads enabled: false, no sites, and
    // every count 0 (../schema/wipe-pin.md section 14.4 to 14.7).
    Json BS = Json::array();
    for (const BarrierSite &S : BarrierSites)
      BS.push(Json::object()
                  .set("function", Json::str(S.Function))
                  .set("callee", Json::str(S.Callee))
                  .set("lengthBytes",
                       S.HaveLength ? Json::integer(S.LengthBytes) : Json::null())
                  .set("line", S.HaveLine ? Json::integer(S.Line) : Json::null()));
    Json BC = Json::object();
    BC.set("enabled", Json::boolean(C.BarrierCalls))
        .set("sites", std::move(BS))
        .set("barrierCount", Json::integer(Barriered))
        .set("wouldBarrierCount",
             Json::integer(static_cast<int64_t>(BarrierSites.size())));
    // Written only when there is one, so that every other record is the one an
    // earlier build wrote (section 14.4).
    if (Var.InSites + Var.LeftAlone > 0)
      BC.set("variableFill", Json::object()
                                 .set("inSites", Json::integer(Var.InSites))
                                 .set("leftAlone", Json::integer(Var.LeftAlone)));
    R.set("barrierCalls", std::move(BC));
    Json ZS = Json::array();
    for (const ZeroCopySite &S : ZeroCopySites)
      ZS.push(Json::object()
                  .set("function", Json::str(S.Function))
                  .set("form", Json::str(S.Form))
                  .set("callee", Json::str(S.Callee))
                  .set("source", Json::str(S.Source))
                  .set("destKind", Json::str(S.DestKind))
                  .set("lengthBytes",
                       S.HaveLength ? Json::integer(S.LengthBytes) : Json::null())
                  .set("line", S.HaveLine ? Json::integer(S.Line) : Json::null()));
    Json ZC = Json::object();
    ZC.set("enabled", Json::boolean(C.ZeroCopy))
        .set("sites", std::move(ZS))
        .set("repairedCount", Json::integer(ZeroCopied))
        .set("wouldRepairCount",
             Json::integer(static_cast<int64_t>(ZeroCopySites.size())));
    // Written only when there is one, as variableFill is.
    if (Assign.InSites + Assign.LeftAlone + Assign.MayInitialise > 0)
      ZC.set("zeroAssign",
             Json::object()
                 .set("inSites", Json::integer(Assign.InSites))
                 .set("leftAlone", Json::integer(Assign.LeftAlone))
                 .set("mayInitialise", Json::integer(Assign.MayInitialise)));
    R.set("zeroCopy", std::move(ZC));
    // Section 14.6. `count` is the barriers placed (0 in a dry run); `sites`
    // has one entry per barrier placed, or that would have been placed in a
    // dry run. With the switch off the census put nothing in BufSites, and the
    // block is {"enabled":false,"count":0,"sites":[]}.
    Json FS = Json::array();
    for (const BufferSite &S : BufSites)
      FS.push(Json::object()
                  .set("function", Json::str(S.Function))
                  .set("buffer", S.HaveBuffer ? Json::str(S.Buffer) : Json::null())
                  .set("bytes", S.HaveBytes ? Json::integer(S.Bytes) : Json::null())
                  .set("reason", Json::str(fillReasonName(S.Reason)))
                  .set("anchor", Json::str(S.Anchor)));
    R.set("bufferBarriers", Json::object()
                                .set("enabled", Json::boolean(C.BufferBarrier))
                                .set("count", Json::integer(BufBarriered))
                                .set("sites", std::move(FS)));
    R.set("host",
          Json::object()
              .set("ident", H.HaveIdent ? Json::str(H.Ident) : Json::null())
              .set("identMajor", H.HaveMajor ? Json::integer(H.IdentMajor) : Json::null())
              .set("builtMajor", Json::integer(BuiltMajor))
              .set("checked", Json::boolean(H.HaveMajor))
              .set("intrinsicsCompared", Json::integer(H.IntrinsicsCompared)));

    WPIN_KNOCKOUT(Knock.sign(R);)
    // interfaces.md section 5, as IrCheckpoints applies it: the digest covers
    // everything but `context`, and `context` holds the one thing a re-run
    // cannot reproduce.
    R.set("evidenceDigest", Json::str(Json::digestOf(R)));
    Json Ctx = Json::object();
    const char *SDE = std::getenv("SOURCE_DATE_EPOCH");
    const int64_t When = SDE ? static_cast<int64_t>(std::strtoll(SDE, nullptr, 10))
                             : static_cast<int64_t>(std::time(nullptr));
    Ctx.set("timeSource", Json::str(SDE ? "SOURCE_DATE_EPOCH" : "wall-clock"));
    Ctx.set("sourceDateEpoch", SDE ? Json::integer(When) : Json::null());
    Ctx.set("generatedAt", Json::integer(When));
    R.set("context", std::move(Ctx));

    std::error_code EC;
    raw_fd_ostream Out(C.OutPath, EC, sys::fs::OF_Text);
    if (EC) {
      // The IR has already been changed by the time this runs, so the object
      // file will carry the pin and there will be no record of it. Loud, and
      // pin.sh turns the missing record into exit 3.
      errs() << "WipePin: cannot write the record to WPIN_OUT (" << EC.message()
             << "); the IR was "
             << (Pinned + Barriered + ZeroCopied + BufBarriered > 0 ? "changed"
                                                                     : "not changed")
             << " and nothing records it\n";
      return;
    }
    Out << R.serialise() << "\n";
  }

  std::shared_ptr<const Config> Cfg;
  OptimizationLevel Level;
};

/// clang's MemCpyOpt shortens `memset(p, 0, n)` followed by `memcpy(p, q, m)` to
/// the bytes the copy does not write. It does not look at the volatile flag and
/// writes the shorter memset without it, and DSE then deletes that one (measured,
/// clang 18.1.3; the fixture loop's v3-keep cells). With a barrier directly after
/// the pinned memset there is nothing to shorten: the copy then follows the asm.
///
/// Placed here and not at pipeline start, where the helper that wipes is not yet
/// inlined into the function that copies, and only where that copy is, so that
/// every other pinned memset compiles as it did: the memset is one this pass
/// pinned (PinMark), and a copy to the same address is dominated by it. The
/// record is written before this runs and does not count these barriers.
///
/// At -O1 MemCpyOpt runs directly after the loop passes, and no plugin pass runs
/// between LoopIdiom making a copy of a loop and MemCpyOpt reading it. So there a
/// store in a loop, into the object the memset clears, counts as that copy.
class KeepWholePass : public PassInfoMixin<KeepWholePass> {
public:
  explicit KeepWholePass(bool Loops) : Loops(Loops) {}
  static StringRef name() { return "WipePinKeepWholePass"; }

  PreservedAnalyses run(Function &F, FunctionAnalysisManager &AM) {
    SmallVector<MemSetInst *, 8> Pinned;
    SmallVector<const MemTransferInst *, 8> Copies;
    SmallVector<const StoreInst *, 8> Stores;
    for (Instruction &I : instructions(F)) {
      auto *MS = dyn_cast<MemSetInst>(&I);
      if (MS && MS->isVolatile() && MS->hasFnAttr(PinMark)) Pinned.push_back(MS);
      const auto *MT = dyn_cast<MemTransferInst>(&I);
      if (MT && !MT->isVolatile()) Copies.push_back(MT);
      const auto *SI = Loops ? dyn_cast<StoreInst>(&I) : nullptr;
      if (SI && SI->isSimple()) Stores.push_back(SI);
    }
    if (Pinned.empty() || (Copies.empty() && Stores.empty()))
      return PreservedAnalyses::all();
    const DataLayout &DL = F.getParent()->getDataLayout();
    const DominatorTree &DT = AM.getResult<DominatorTreeAnalysis>(F);
    if (!Stores.empty()) {
      const LoopInfo &LI = AM.getResult<LoopAnalysis>(F);
      erase_if(Stores, [&](const StoreInst *SI) {
        return !LI.getLoopFor(SI->getParent());
      });
    }
    bool Changed = false;
    for (MemSetInst *MS : Pinned) {
      if (keptBySource(*MS, MS->getDest())) continue; // the barrier is there
      int64_t At = 0;
      const Value *Base = GetPointerBaseWithConstantOffset(MS->getDest(), At, DL);
      bool Whole = false;
      for (const MemTransferInst *MT : Copies) {
        int64_t To = 0;
        if (GetPointerBaseWithConstantOffset(MT->getDest(), To, DL) != Base ||
            To != At || !DT.dominates(MS, MT))
          continue;
        Whole = true;
        break;
      }
      for (const StoreInst *SI : Stores) {
        if (Whole) break;
        Whole = getUnderlyingObject(SI->getPointerOperand()) ==
                    getUnderlyingObject(MS->getDest()) &&
                DT.dominates(MS, SI);
      }
      if (!Whole) continue;
      insertBarrierAfter(*MS);
      Changed = true;
    }
    if (!Changed) return PreservedAnalyses::all();
    PreservedAnalyses PA;
    PA.preserveSet<CFGAnalyses>();
    return PA;
  }

private:
  bool Loops;
};

} // namespace wpin

extern "C" LLVM_ATTRIBUTE_WEAK ::llvm::PassPluginLibraryInfo
llvmGetPassPluginInfo() {
  return {LLVM_PLUGIN_API_VERSION, "WipePin", LLVM_VERSION_STRING,
          [](PassBuilder &PB) {
            // First, before any refusal: clear what an earlier compile left at
            // WPIN_OUT. This callback runs when clang loads the plugin, which
            // it does even under -Xclang -disable-llvm-passes, where the pass
            // itself never runs -- so in that compile, and in a refused one,
            // "no record" is the truth about this compile rather than an old
            // record standing in for it.
            //
            // It also runs when an LTO link loads the plugin, and there the
            // file it removes may be the record the compile step wrote. That
            // is kept, on purpose: whether this is a link is only known once a
            // pipeline has been built, and a compile that builds none
            // (-disable-llvm-passes) would then keep a stale record. Instead
            // the link says what happened (sayIfNoPipelineStart).
            std::string Why;
            bool Removed = false;
            if (!wpin::clearStaleRecord(Why, Removed)) {
              errs() << "WipePin: refusing to install: " << Why << "\n";
              return;
            }
            if (Removed) wpin::RemovedAtLoad.store(true);
            wpin::Config Cfg = wpin::loadConfig();
            if (!Cfg.Valid) {
              // Loud, and not an error: failing the compile would only get the
              // plugin removed from the build line, and the caller's wrapper
              // turns "no record" into exit 3 anyway.
              errs() << "WipePin: refusing to install: " << Cfg.Rejected << "\n";
              for (const std::string &N : Cfg.Notes) errs() << N << "\n";
              return;
            }
            for (const std::string &N : Cfg.Notes) errs() << N << "\n";
            WPIN_KNOCKOUT(if (!wpin::readKnockoutRequest(wpin::Knock.Request, Why)) {
              errs() << "WipeKnockout: refusing to install: " << Why << "\n";
              return;
            })

            // `auto &&...`: LLVM 20 gives the callback the LTO phase as well.
            WPIN_KNOCKOUT(if (wpin::Knock.Request.Where)
              PB.registerOptimizerLastEPCallback([](ModulePassManager &MPM, auto &&...) {
                MPM.addPass(wpin::WriteMarksPass());
              });)

            auto Shared = std::make_shared<const wpin::Config>(std::move(Cfg));
            PB.registerPipelineStartEPCallback(
                [Shared](ModulePassManager &MPM, OptimizationLevel L) {
                  wpin::PipelineStartBuilt.store(true);
                  MPM.addPass(wpin::WipePinPass(Shared, L));
                });
            // After each InstCombine, so before MemCpyOpt. Never at -O0, where
            // neither runs.
            if (!Shared->DryRun)
              PB.registerPeepholeEPCallback(
                  [](FunctionPassManager &FPM, OptimizationLevel L) {
                    FPM.addPass(wpin::KeepWholePass(L == OptimizationLevel::O1));
                  });
            // Read-only: the callback gets the pass's name and IR unit and
            // looks at neither.
            if (PassInstrumentationCallbacks *PIC =
                    PB.getPassInstrumentationCallbacks())
              PIC->registerBeforeNonSkippedPassCallback(
                  [](StringRef, Any) { wpin::sayIfNoPipelineStart(); });
          }};
}
