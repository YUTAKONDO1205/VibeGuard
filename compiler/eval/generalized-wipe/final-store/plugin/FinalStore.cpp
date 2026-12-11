// FinalStore -- the read-only pass plugin of the final-store lane
// (compiler/eval/generalized-wipe/prereg.json, experiments.idea2-final-store).
//
// It reads the IR at the pipeline-start extension point, before SROA, mem2reg,
// InstCombine or DSE have run, and writes one JSON record of FACTS about the
// target function: for every aggregate stack object (an alloca of an array or
// struct type, or an array allocation -- the line WipePin.cpp draws in
// isAggregateBuffer: before mem2reg every scalar is an alloca too), every
// instruction that may read or write the object's contents, and for each such
// access the set of the object's accesses that can run after it before the
// object's lifetime ends (llvm.lifetime.end / .start of the object, ret,
// resume, unreachable). The decision "which writes are final" is taken from
// those facts by ../lib/rule.mjs, a pure function with unit tests.
//
// It is an observer: it changes no instruction, attribute or metadata and
// returns PreservedAnalyses::all().
//
// No name table and no zero test. Nothing here compares a callee's NAME to
// anything. A memory intrinsic is recognised by its IR class (MemIntrinsic,
// MemTransferInst); a call by CallBase; an asm statement by InlineAsm. A call's
// effect on the object comes from, in this order: the IR class (intrinsics), the
// call's own attributes (readnone / readonly / writeonly / byval / sret, and the
// call's memory effects), and -- arm 2b -- for a callee whose body is in this
// translation unit, a structural summary of what the body does through each
// pointer parameter (read / write / capture / return), computed recursively over
// the TU's bodies. Anything else that receives the pointer is "unknown" (class
// C): it may read and it may write.
//
// The value a write stores is reported as valueConst: whether it is computed
// from constants only. That is a constant test, not a zero test: a non-zero fill
// is as constant as a zero fill.
//
// Configuration (environment):
//   FS_OUT   where to write the record (required; a stale file there is removed
//            when the plugin loads, so "no record" means "the pass did not run")
//   FS_FN    the target function's name ('' or unset: every function with a body)
//
// Registration is the pipeline-start extension point, as WipePin and
// WipeWitness use. clang 18 invokes it at -O0 too (buildO0DefaultPipeline calls
// invokePipelineStartEPCallbacks); the record carries the optimisation level the
// callback was given, so a run shows it. isRequired() is true, so the pass also
// runs on optnone functions (every function at -O0).

#include "llvm/ADT/APInt.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/Analysis/ValueTracking.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Config/llvm-config.h"
#include "llvm/IR/CFG.h"
#include "llvm/IR/Constants.h"
#include "llvm/IR/DataLayout.h"
#include "llvm/IR/DebugLoc.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/GlobalVariable.h"
#include "llvm/IR/InlineAsm.h"
#include "llvm/IR/InstIterator.h"
#include "llvm/IR/InstrTypes.h"
#include "llvm/IR/Instructions.h"
#include "llvm/IR/IntrinsicInst.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/PassManager.h"
#include "llvm/Passes/OptimizationLevel.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/Passes/PassPlugin.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/raw_ostream.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

using namespace llvm;

namespace finalstore {

static const char *const SCHEMA = "final-store-facts-v1";

// ---------------------------------------------------------------- roots ----
// A pointer value may point into one of: an alloca of the function, a pointer
// parameter of the function, or something else (a global, heap memory, memory
// loaded from somewhere this analysis does not follow). OTHER is that last one.
static const int OtherTag = 0;
static const void *const OTHER = &OtherTag;
using RootSet = std::set<const void *>;

bool isAggregateAlloca(const AllocaInst &AI) {
  return AI.isArrayAllocation() || AI.getAllocatedType()->isAggregateType();
}

// A scalar alloca whose address is used only to load from it and to store into
// it (and by lifetime / debug intrinsics). A pointer kept in such a slot is
// followed through its loads; a scalar kept in one is followed by the value
// provenance below. This is the pre-mem2reg shape of every local and every
// parameter's spill slot.
//
// One more use is allowed: passing the slot's address to a callee whose body is
// in this TU and which, through that parameter, only reads the slot and never
// dereferences, returns or stores the value it reads (a C++ iterator taken by
// const reference to compute its category is this shape). Such a call neither
// changes what the slot holds nor reaches what it points to.
struct SummaryCache;
bool calleeOnlyPeeks(const CallBase &CB, unsigned ArgNo, SummaryCache &SC);

bool isSlot(const AllocaInst &AI, SummaryCache *SC) {
  if (isAggregateAlloca(AI)) return false;
  for (const User *U : AI.users()) {
    if (const auto *L = dyn_cast<LoadInst>(U)) {
      if (L->getPointerOperand() == &AI) continue;
      return false;
    }
    if (const auto *S = dyn_cast<StoreInst>(U)) {
      if (S->getPointerOperand() == &AI && S->getValueOperand() != &AI) continue;
      return false;
    }
    if (const auto *II = dyn_cast<IntrinsicInst>(U))
      if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) continue;
    if (const auto *CB = dyn_cast<CallBase>(U)) {
      if (!SC || CB->isInlineAsm()) return false;
      bool Ok = true;
      for (unsigned K = 0; K < CB->arg_size(); K++)
        if (CB->getArgOperand(K) == &AI && !calleeOnlyPeeks(*CB, K, *SC)) Ok = false;
      if (CB->getCalledOperand() == &AI) Ok = false;
      if (Ok) continue;
    }
    return false;
  }
  return true;
}

// The roots every pointer value of one function may point into. Computed to a
// fixpoint over the function's instructions.
class Origins {
public:
  Origins(Function &F, SummaryCache &SC);
  RootSet of(const Value *V) const {
    auto It = M.find(V);
    if (It != M.end()) return It->second;
    return RootSet{OTHER};
  }
  bool slot(const AllocaInst *A) const { return Slots.count(A) != 0; }

private:
  std::map<const Value *, RootSet> M;
  std::set<const AllocaInst *> Slots;
  bool add(const Value *V, const RootSet &S) {
    RootSet &D = M[V];
    size_t N = D.size();
    D.insert(S.begin(), S.end());
    return D.size() != N;
  }
};

// ------------------------------------------------------------- atoms -------
// Provenance of a scalar value: built from constants only, from a parameter's
// value, from a load through a pointer parameter, or from anything else.
enum AtomKind { AConst = 0, AParam = 1, ALoadVia = 2, AOther = 3 };
using Atom = std::pair<int, int>;
using AtomSet = std::set<Atom>;
static const Atom CONST_ATOM{AConst, 0};
static const Atom OTHER_ATOM{AOther, 0};

bool onlyConst(const AtomSet &S) {
  return !S.empty() && S.size() == 1 && *S.begin() == CONST_ATOM;
}

// ------------------------------------------------------------- summaries ---
// Arm 2b: what a function whose body is in this TU does through each pointer
// parameter. `prov` is the provenance of the values it writes there, in terms of
// its own parameters.
struct ParamEffect {
  bool read = false, write = false, capture = false, unknown = false, returned = false;
  // A pointer loaded through this parameter is used as an address (dereferenced,
  // passed on, returned or stored). False means the callee at most looks at the
  // pointer value it loads (compares it, does arithmetic with it).
  bool derefsLoaded = false;
  AtomSet prov;
};
struct Summary {
  bool done = false, inProgress = false;
  std::vector<ParamEffect> params;
};

struct SummaryCache {
  std::map<const Function *, Summary> S;
  const Summary *get(const Function *F);
  static Summary top(const Function *F) {
    Summary T;
    T.done = true;
    for (unsigned I = 0; I < F->arg_size(); I++) {
      ParamEffect E;
      E.read = E.write = E.capture = E.unknown = E.returned = E.derefsLoaded = true;
      E.prov.insert(OTHER_ATOM);
      T.params.push_back(E);
    }
    return T;
  }
};

// --------------------------------------------------------------- accesses --
struct Access {
  const Instruction *I = nullptr;
  bool mayRead = false, mayWrite = false, unknown = false;
  std::string op;    // load | store | fill-intrinsic | transfer-intrinsic | call | asm | intrinsic | escaped-call | escaped-load
  std::string kind;  // store-set | mem-intrinsic | call | ""  (reads have no kind)
  bool haveRange = false;
  int64_t lo = 0, hi = 0;
  int valueConst = -1;  // 1, 0, -1 = not a write
  AtomSet prov;         // provenance of the written value (meaningful when mayWrite)
  int calleeDefinedInTU = -1;  // 1 / 0 for calls, -1 otherwise
  std::string summary;         // calls: write-first-arg-only | write-only | read | read-write | unknown
  bool isVolatile = false;
  bool mayAlias = false;       // the pointer may also point into another root
  int resultUsed = -1;         // calls: 1 when the call has a result that something uses
  std::vector<unsigned> argPositions;
};

struct RootFacts {
  std::vector<Access> acc;
  bool escaped = false;
  std::string escapeWhy;
  bool returned = false;
};

bool constOffset(const Value *P, const Value *Root, const DataLayout &DL, int64_t &Off) {
  APInt O(DL.getIndexTypeSizeInBits(P->getType()), 0);
  const Value *B = P->stripAndAccumulateConstantOffsets(DL, O, /*AllowNonInbounds=*/true);
  if (B != Root) return false;
  Off = O.getSExtValue();
  return true;
}

// Value provenance within one function.
class Prov {
public:
  Prov(Function &F, const Origins &O) : O(O) {
    for (Instruction &I : instructions(F))
      if (auto *A = dyn_cast<AllocaInst>(&I))
        if (O.slot(A)) SlotIds.insert(A);
    // Least fixpoint over the slots' stored values.
    bool Changed = true;
    int Guard = 0;
    while (Changed && Guard++ < 64) {
      Changed = false;
      for (const AllocaInst *A : SlotIds) {
        AtomSet New;
        for (const User *U : A->users())
          if (const auto *S = dyn_cast<StoreInst>(U))
            if (S->getPointerOperand() == A) {
              std::set<const Value *> Seen;
              AtomSet V = expr(S->getValueOperand(), Seen);
              New.insert(V.begin(), V.end());
            }
        AtomSet &Cur = SlotProv[A];
        size_t N = Cur.size();
        Cur.insert(New.begin(), New.end());
        if (Cur.size() != N) Changed = true;
      }
    }
  }
  AtomSet of(const Value *V) const {
    std::set<const Value *> Seen;
    return expr(V, Seen);
  }

private:
  const Origins &O;
  std::set<const AllocaInst *> SlotIds;
  std::map<const AllocaInst *, AtomSet> SlotProv;

  AtomSet joinOps(const User *U, std::set<const Value *> &Seen) const {
    AtomSet R;
    for (const Use &Op : U->operands()) {
      AtomSet X = expr(Op.get(), Seen);
      R.insert(X.begin(), X.end());
    }
    return R;
  }

  AtomSet expr(const Value *V, std::set<const Value *> &Seen) const {
    if (isa<Constant>(V)) return {CONST_ATOM};
    if (const auto *A = dyn_cast<Argument>(V)) return {Atom{AParam, (int)A->getArgNo()}};
    if (const auto *L = dyn_cast<LoadInst>(V)) {
      const Value *P = L->getPointerOperand();
      if (const auto *S = dyn_cast<AllocaInst>(P))
        if (SlotIds.count(S)) {
          auto It = SlotProv.find(S);
          return It == SlotProv.end() ? AtomSet{} : It->second;
        }
      RootSet R = O.of(P);
      if (R.size() == 1)
        if (const auto *Arg = dyn_cast<Argument>(static_cast<const Value *>(*R.begin())))
          return {Atom{ALoadVia, (int)Arg->getArgNo()}};
      return {OTHER_ATOM};
    }
    if (isa<CastInst>(V) || isa<BinaryOperator>(V) || isa<UnaryOperator>(V) || isa<CmpInst>(V) ||
        isa<FreezeInst>(V)) {
      if (Seen.count(V)) return {};
      Seen.insert(V);
      return joinOps(cast<User>(V), Seen);
    }
    if (const auto *S = dyn_cast<SelectInst>(V)) {
      if (Seen.count(V)) return {};
      Seen.insert(V);
      AtomSet R = expr(S->getTrueValue(), Seen), F = expr(S->getFalseValue(), Seen);
      R.insert(F.begin(), F.end());
      return R;
    }
    if (const auto *P = dyn_cast<PHINode>(V)) {
      if (Seen.count(V)) return {};
      Seen.insert(V);
      AtomSet R;
      for (const Value *In : P->incoming_values()) {
        AtomSet X = expr(In, Seen);
        R.insert(X.begin(), X.end());
      }
      return R;
    }
    if (const auto *II = dyn_cast<IntrinsicInst>(V))
      if (II->doesNotAccessMemory()) {
        if (Seen.count(V)) return {};
        Seen.insert(V);
        AtomSet R;
        for (const Value *Arg : II->args()) {
          AtomSet X = expr(Arg, Seen);
          R.insert(X.begin(), X.end());
        }
        return R;
      }
    return {OTHER_ATOM};
  }
};

// The classifier: every access of one root (an alloca, or a pointer parameter)
// in one function.
class Classifier {
public:
  Classifier(Function &F, const Origins &O, const Prov &P, SummaryCache &SC)
      : F(F), O(O), P(P), SC(SC), DL(F.getParent()->getDataLayout()) {}

  RootFacts run(const Value *Root) {
    RootFacts RF;
    for (BasicBlock &BB : F)
      for (Instruction &I : BB) visit(I, Root, RF);
    if (RF.escaped && isa<AllocaInst>(Root)) addEscapedAccesses(Root, RF);
    return RF;
  }

  // Content provenance of the memory a pointer argument designates, at this
  // point of the analysis: what has been written into it. Used for the source of
  // a transfer intrinsic and for a callee that loads through a parameter.
  AtomSet contentProv(const Value *Ptr, int Depth = 0) {
    const Value *U = getUnderlyingObject(Ptr);
    if (const auto *GV = dyn_cast<GlobalVariable>(U))
      return (GV->isConstant() && GV->hasDefinitiveInitializer()) ? AtomSet{CONST_ATOM}
                                                                   : AtomSet{OTHER_ATOM};
    RootSet R = O.of(Ptr);
    if (R.size() != 1 || *R.begin() == OTHER) return {OTHER_ATOM};
    const Value *Root = static_cast<const Value *>(*R.begin());
    if (const auto *Arg = dyn_cast<Argument>(Root)) return {Atom{ALoadVia, (int)Arg->getArgNo()}};
    if (Depth > 4) return {OTHER_ATOM};
    if (InContent.count(Root)) return {};
    InContent.insert(Root);
    RootFacts RF = runNoContent(Root, Depth + 1);
    InContent.erase(Root);
    if (RF.escaped) return {OTHER_ATOM};
    AtomSet Out;
    bool AnyWrite = false;
    for (const Access &A : RF.acc) {
      if (!A.mayWrite) continue;
      AnyWrite = true;
      if (A.unknown) return {OTHER_ATOM};
      Out.insert(A.prov.begin(), A.prov.end());
    }
    if (!AnyWrite) return {OTHER_ATOM};
    return Out;
  }

private:
  Function &F;
  const Origins &O;
  const Prov &P;
  SummaryCache &SC;
  const DataLayout &DL;
  std::set<const Value *> InContent;
  int ContentDepth = 0;

  RootFacts runNoContent(const Value *Root, int Depth) {
    int Saved = ContentDepth;
    ContentDepth = Depth;
    RootFacts RF = run(Root);
    ContentDepth = Saved;
    return RF;
  }

  bool has(const RootSet &S, const Value *Root) const { return S.count(Root) != 0; }

  void setRange(Access &A, const Value *Ptr, const Value *Root, std::optional<uint64_t> Size) {
    int64_t Off;
    if (!Size || !constOffset(Ptr, Root, DL, Off)) return;
    A.haveRange = true;
    A.lo = Off;
    A.hi = Off + (int64_t)*Size;
  }

  void escape(RootFacts &RF, const char *Why) {
    if (!RF.escaped) RF.escapeWhy = Why;
    RF.escaped = true;
  }

  AtomSet mapCalleeProv(const AtomSet &CalleeProv, const CallBase &CB) {
    AtomSet Out;
    for (const Atom &At : CalleeProv) {
      if (At.first == AConst) Out.insert(CONST_ATOM);
      else if (At.first == AOther) Out.insert(OTHER_ATOM);
      else if ((unsigned)At.second >= CB.arg_size()) Out.insert(OTHER_ATOM);
      else if (At.first == AParam) {
        AtomSet X = P.of(CB.getArgOperand(At.second));
        Out.insert(X.begin(), X.end());
      } else {  // ALoadVia
        AtomSet X = contentProv(CB.getArgOperand(At.second), ContentDepth);
        Out.insert(X.begin(), X.end());
      }
    }
    return Out;
  }

  // The provenance of everything a call receives besides the root: when it is
  // constants only, the call can only write constants, its own state, or the
  // object's own bytes. That is what valueConst means for a call whose body is
  // not summarised.
  AtomSet otherArgsProv(const CallBase &CB, const Value *Root) {
    AtomSet Out{CONST_ATOM};
    for (unsigned I = 0; I < CB.arg_size(); I++) {
      const Value *A = CB.getArgOperand(I);
      if (A->getType()->isPointerTy()) {
        if (has(O.of(A), Root)) continue;
        if (isa<ConstantPointerNull>(A)) continue;
        AtomSet X = contentProv(A, ContentDepth);
        Out.insert(X.begin(), X.end());
      } else {
        AtomSet X = P.of(A);
        Out.insert(X.begin(), X.end());
      }
    }
    return Out;
  }

  void visit(Instruction &I, const Value *Root, RootFacts &RF) {
    if (auto *L = dyn_cast<LoadInst>(&I)) {
      RootSet R = O.of(L->getPointerOperand());
      if (!has(R, Root)) return;
      Access A;
      A.I = &I;
      A.op = "load";
      A.mayRead = true;
      A.isVolatile = L->isVolatile();
      A.mayAlias = R.size() > 1;
      if (R.size() == 1) setRange(A, L->getPointerOperand(), Root, DL.getTypeStoreSize(L->getType()).getFixedValue());
      RF.acc.push_back(A);
      return;
    }
    if (auto *S = dyn_cast<StoreInst>(&I)) {
      const Value *V = S->getValueOperand();
      if (V->getType()->isPointerTy() && has(O.of(V), Root)) {
        const auto *Slot = dyn_cast<AllocaInst>(S->getPointerOperand());
        if (!(Slot && O.slot(Slot))) escape(RF, "address stored to memory");
      }
      RootSet R = O.of(S->getPointerOperand());
      if (!has(R, Root)) return;
      Access A;
      A.I = &I;
      A.op = "store";
      A.kind = "store-set";
      A.mayWrite = true;
      A.isVolatile = S->isVolatile();
      A.mayAlias = R.size() > 1;
      A.prov = P.of(V);
      A.valueConst = onlyConst(A.prov) ? 1 : 0;
      if (R.size() == 1) setRange(A, S->getPointerOperand(), Root, DL.getTypeStoreSize(V->getType()).getFixedValue());
      RF.acc.push_back(A);
      return;
    }
    if (auto *MI = dyn_cast<MemIntrinsic>(&I)) {
      RootSet RD = O.of(MI->getRawDest());
      bool Dest = has(RD, Root);
      bool Src = false;
      const auto *MT = dyn_cast<MemTransferInst>(MI);
      if (MT) Src = has(O.of(MT->getRawSource()), Root);
      if (!Dest && !Src) return;
      Access A;
      A.I = &I;
      A.op = MT ? "transfer-intrinsic" : "fill-intrinsic";
      A.isVolatile = MI->isVolatile();
      std::optional<uint64_t> Len;
      if (const auto *CL = dyn_cast<ConstantInt>(MI->getLength())) Len = CL->getZExtValue();
      if (Dest) {
        A.kind = "mem-intrinsic";
        A.mayWrite = true;
        A.mayAlias = RD.size() > 1;
        if (const auto *MS = dyn_cast<MemSetInst>(MI)) A.prov = P.of(MS->getValue());
        else A.prov = contentProv(MT->getRawSource(), ContentDepth);
        A.valueConst = onlyConst(A.prov) ? 1 : 0;
        if (RD.size() == 1) setRange(A, MI->getRawDest(), Root, Len);
      }
      if (Src) A.mayRead = true;
      if (Src && !Dest) {
        A.haveRange = false;
        RootSet RS = O.of(MT->getRawSource());
        if (RS.size() == 1) setRange(A, MT->getRawSource(), Root, Len);
      }
      RF.acc.push_back(A);
      return;
    }
    if (auto *II = dyn_cast<IntrinsicInst>(&I)) {
      if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) return;
      bool Any = false;
      for (const Value *Arg : II->args())
        if (Arg->getType()->isPointerTy() && has(O.of(Arg), Root)) Any = true;
      if (!Any) return;
      if (II->doesNotAccessMemory()) return;
      Access A;
      A.I = &I;
      A.op = "intrinsic";
      A.calleeDefinedInTU = 0;
      if (II->onlyReadsMemory()) {
        A.mayRead = true;
        A.summary = "read";
      } else if (II->onlyWritesMemory()) {
        A.mayWrite = true;
        A.kind = "call";
        A.summary = "write-only";
        A.prov = otherArgsProv(*II, Root);
        A.valueConst = onlyConst(A.prov) ? 1 : 0;
      } else {
        A.mayRead = A.mayWrite = A.unknown = true;
        A.kind = "call";
        A.summary = "unknown";
        A.prov = otherArgsProv(*II, Root);
        A.valueConst = onlyConst(A.prov) ? 1 : 0;
      }
      RF.acc.push_back(A);
      return;
    }
    if (auto *CB = dyn_cast<CallBase>(&I)) {
      std::vector<unsigned> Pos;
      for (unsigned K = 0; K < CB->arg_size(); K++) {
        const Value *Arg = CB->getArgOperand(K);
        if (Arg->getType()->isPointerTy() && has(O.of(Arg), Root)) Pos.push_back(K);
      }
      if (Pos.empty()) return;
      Access A;
      A.I = &I;
      A.argPositions = Pos;
      A.kind = "call";
      A.resultUsed = CB->use_empty() ? 0 : 1;
      if (CB->isInlineAsm()) {
        A.op = "asm";
        A.calleeDefinedInTU = 0;
        A.mayRead = A.mayWrite = A.unknown = true;
        A.summary = "unknown";
        A.prov = otherArgsProv(*CB, Root);
        A.valueConst = onlyConst(A.prov) ? 1 : 0;
        RF.acc.push_back(A);
        return;
      }
      A.op = "call";
      bool Read = false, Write = false, Unknown = false, Capture = false;
      std::vector<unsigned> Touched;  // positions whose summarised parameter is dereferenced
      AtomSet WriteProv;
      const Function *Callee = CB->getCalledFunction();
      const Summary *S = (Callee && !Callee->isDeclaration()) ? SC.get(Callee) : nullptr;
      A.calleeDefinedInTU = S ? 1 : 0;
      for (unsigned K : Pos) {
        if (CB->paramHasAttr(K, Attribute::ByVal)) { Read = true; continue; }
        if (CB->paramHasAttr(K, Attribute::StructRet)) { Write = true; WriteProv.insert(OTHER_ATOM); continue; }
        if (S) {
          if (K >= S->params.size()) { Unknown = true; continue; }
          const ParamEffect &E = S->params[K];
          Read |= E.read;
          Unknown |= E.unknown;
          Capture |= E.capture;
          if (E.read || E.write || E.unknown || E.capture) Touched.push_back(K);
          if (E.write) {
            Write = true;
            AtomSet M = mapCalleeProv(E.prov, *CB);
            WriteProv.insert(M.begin(), M.end());
          }
          continue;
        }
        if (CB->paramHasAttr(K, Attribute::ReadNone)) continue;
        if (CB->paramHasAttr(K, Attribute::ReadOnly)) { Read = true; continue; }
        if (CB->paramHasAttr(K, Attribute::WriteOnly)) {
          Write = true;
          AtomSet M = otherArgsProv(*CB, Root);
          WriteProv.insert(M.begin(), M.end());
          continue;
        }
        if (CB->doesNotAccessMemory()) continue;
        if (CB->onlyReadsMemory()) { Read = true; continue; }
        if (CB->onlyWritesMemory()) {
          Write = true;
          AtomSet M = otherArgsProv(*CB, Root);
          WriteProv.insert(M.begin(), M.end());
          continue;
        }
        Unknown = true;
      }
      if (Capture) {
        escape(RF, "captured by a callee in this TU");
        Unknown = true;
      }
      if (Unknown) {
        A.mayRead = A.mayWrite = A.unknown = true;
        A.summary = "unknown";
        A.prov = otherArgsProv(*CB, Root);
      } else if (Read && Write) {
        A.mayRead = A.mayWrite = true;
        A.summary = "read-write";
        A.prov = WriteProv;
      } else if (Write) {
        A.mayWrite = true;
        A.summary = (S && Touched.size() == 1 && Touched[0] == 0) ? "write-first-arg-only" : "write-only";
        A.prov = WriteProv;
      } else if (Read) {
        A.mayRead = true;
        A.summary = "read";
        A.kind = "";
      } else {
        return;  // passes the pointer to a parameter that is never dereferenced
      }
      if (A.mayWrite) A.valueConst = onlyConst(A.prov) ? 1 : 0;
      RF.acc.push_back(A);
      return;
    }
    if (auto *R = dyn_cast<ReturnInst>(&I)) {
      if (const Value *V = R->getReturnValue())
        if (V->getType()->isPointerTy() && has(O.of(V), Root)) RF.returned = true;
      return;
    }
    // Propagation (GEP, casts, phi, select) and address comparisons are not
    // accesses. ptrtoint is not followed: an address turned into an integer is
    // used for arithmetic (a length); an inttoptr gives an OTHER pointer.
    if (isa<GetElementPtrInst>(I) || isa<CastInst>(I) || isa<PHINode>(I) || isa<SelectInst>(I) ||
        isa<CmpInst>(I))
      return;
    for (const Use &Op : I.operands())
      if (Op.get()->getType()->isPointerTy() && has(O.of(Op.get()), Root)) {
        escape(RF, "address used by an instruction that is not followed");
        return;
      }
  }

  // An object whose address escaped: every call that does not already receive
  // it may reach it through the escaped copy, and so may every load through an
  // OTHER pointer.
  void addEscapedAccesses(const Value *Root, RootFacts &RF) {
    std::set<const Instruction *> Have;
    for (const Access &A : RF.acc) Have.insert(A.I);
    std::vector<Access> Extra;
    for (Instruction &I : instructions(F)) {
      if (Have.count(&I)) continue;
      if (auto *CB = dyn_cast<CallBase>(&I)) {
        if (const auto *II = dyn_cast<IntrinsicInst>(CB))
          if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II) || II->doesNotAccessMemory()) continue;
        Access A;
        A.I = &I;
        A.op = "escaped-call";
        A.kind = "call";
        A.mayRead = A.mayWrite = A.unknown = true;
        A.summary = "unknown";
        A.calleeDefinedInTU = -1;
        A.prov = {OTHER_ATOM};
        A.valueConst = 0;
        Extra.push_back(A);
      } else if (auto *L = dyn_cast<LoadInst>(&I)) {
        RootSet R = O.of(L->getPointerOperand());
        if (!R.count(OTHER)) continue;
        Access A;
        A.I = &I;
        A.op = "escaped-load";
        A.mayRead = true;
        Extra.push_back(A);
      }
    }
    (void)Root;
    // Keep instruction order: rebuild by walking the function once.
    std::map<const Instruction *, Access> ByI;
    for (Access &A : RF.acc) ByI[A.I] = A;
    for (Access &A : Extra) ByI[A.I] = A;
    RF.acc.clear();
    for (Instruction &I : instructions(F)) {
      auto It = ByI.find(&I);
      if (It != ByI.end()) RF.acc.push_back(It->second);
    }
  }
};

Origins::Origins(Function &F, SummaryCache &SC) {
  for (Argument &A : F.args())
    if (A.getType()->isPointerTy()) M[&A] = RootSet{&A};
  for (Instruction &I : instructions(F))
    if (auto *A = dyn_cast<AllocaInst>(&I)) {
      M[A] = RootSet{A};
      if (isSlot(*A, &SC)) Slots.insert(A);
    }
  auto rootsOf = [&](const Value *V) -> RootSet {
    auto It = M.find(V);
    if (It != M.end()) return It->second;
    if (isa<ConstantPointerNull>(V)) return RootSet{};
    return RootSet{OTHER};
  };
  bool Changed = true;
  int Guard = 0;
  while (Changed && Guard++ < 64) {
    Changed = false;
    // Slot contents first: the union of the roots of every pointer stored there.
    std::map<const AllocaInst *, RootSet> Content;
    for (const AllocaInst *S : Slots) {
      RootSet C;
      for (const User *U : S->users())
        if (const auto *St = dyn_cast<StoreInst>(U))
          if (St->getPointerOperand() == S && St->getValueOperand()->getType()->isPointerTy()) {
            RootSet R = rootsOf(St->getValueOperand());
            C.insert(R.begin(), R.end());
          }
      Content[S] = C;
    }
    for (Instruction &I : instructions(F)) {
      if (!I.getType()->isPointerTy() || isa<AllocaInst>(I)) continue;
      RootSet R;
      if (isa<GetElementPtrInst>(I) || isa<BitCastInst>(I) || isa<AddrSpaceCastInst>(I)) {
        R = rootsOf(I.getOperand(0));
      } else if (auto *P = dyn_cast<PHINode>(&I)) {
        for (const Value *In : P->incoming_values()) {
          RootSet X = rootsOf(In);
          R.insert(X.begin(), X.end());
        }
      } else if (auto *S = dyn_cast<SelectInst>(&I)) {
        RootSet X = rootsOf(S->getTrueValue()), Y = rootsOf(S->getFalseValue());
        R.insert(X.begin(), X.end());
        R.insert(Y.begin(), Y.end());
      } else if (auto *L = dyn_cast<LoadInst>(&I)) {
        const auto *S = dyn_cast<AllocaInst>(L->getPointerOperand());
        if (S && Slots.count(S)) R = Content[S];
        else R.insert(OTHER);
      } else if (auto *CB = dyn_cast<CallBase>(&I)) {
        const Function *Callee = CB->getCalledFunction();
        const Summary *Sm = (Callee && !Callee->isDeclaration() && !CB->isInlineAsm()) ? SC.get(Callee) : nullptr;
        if (Sm) {
          for (unsigned K = 0; K < CB->arg_size() && K < Sm->params.size(); K++)
            if (Sm->params[K].returned && CB->getArgOperand(K)->getType()->isPointerTy()) {
              RootSet X = rootsOf(CB->getArgOperand(K));
              R.insert(X.begin(), X.end());
            }
          R.insert(OTHER);  // it may also return something else
        } else {
          // An external call that returns a pointer may return one of its own
          // pointer arguments.
          for (unsigned K = 0; K < CB->arg_size(); K++)
            if (CB->getArgOperand(K)->getType()->isPointerTy()) {
              RootSet X = rootsOf(CB->getArgOperand(K));
              R.insert(X.begin(), X.end());
            }
          R.insert(OTHER);
        }
      } else {
        R.insert(OTHER);
      }
      if (add(&I, R)) Changed = true;
    }
  }
}

// Is a pointer loaded through parameter `Arg` used as an address anywhere?
bool derefsLoaded(const Origins &O, const Argument *Arg, Function &G) {
  std::vector<const Value *> W;
  std::set<const Value *> Seen;
  for (Instruction &I : instructions(G))
    if (auto *L = dyn_cast<LoadInst>(&I))
      if (L->getType()->isPointerTy() && O.of(L->getPointerOperand()).count(Arg)) W.push_back(L);
  while (!W.empty()) {
    const Value *V = W.back();
    W.pop_back();
    if (!Seen.insert(V).second) continue;
    for (const User *U : V->users()) {
      if (isa<GetElementPtrInst>(U) || isa<BitCastInst>(U) || isa<AddrSpaceCastInst>(U) || isa<PHINode>(U) ||
          isa<SelectInst>(U)) {
        W.push_back(U);
        continue;
      }
      if (isa<CmpInst>(U) || isa<PtrToIntInst>(U)) continue;
      if (const auto *II = dyn_cast<IntrinsicInst>(U))
        if (isa<DbgInfoIntrinsic>(II)) continue;
      if (const auto *S = dyn_cast<StoreInst>(U)) {
        const auto *Slot = dyn_cast<AllocaInst>(S->getPointerOperand());
        if (S->getValueOperand() == V && Slot && O.slot(Slot)) {
          for (const User *SU : Slot->users())
            if (const auto *SL = dyn_cast<LoadInst>(SU)) W.push_back(SL);
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

const Summary *SummaryCache::get(const Function *Fc) {
  Summary &Sm = S[Fc];
  if (Sm.done) return &Sm;
  if (Sm.inProgress) {
    static std::map<const Function *, Summary> Tops;
    Tops[Fc] = top(Fc);
    return &Tops[Fc];
  }
  Sm.inProgress = true;
  Function &F = const_cast<Function &>(*Fc);
  Origins O(F, *this);
  Prov P(F, O);
  Classifier C(F, O, P, *this);
  std::vector<ParamEffect> Params(F.arg_size());
  for (Argument &A : F.args()) {
    if (!A.getType()->isPointerTy()) continue;
    RootFacts RF = C.run(&A);
    ParamEffect &E = Params[A.getArgNo()];
    for (const Access &X : RF.acc) {
      E.read |= X.mayRead;
      E.unknown |= X.unknown;
      if (X.mayWrite) {
        E.write = true;
        E.prov.insert(X.prov.begin(), X.prov.end());
      }
    }
    E.capture = RF.escaped;
    E.returned = RF.returned;
    E.derefsLoaded = derefsLoaded(O, &A, F);
  }
  Summary &Done = S[Fc];  // the map may have grown; look it up again
  Done.params = std::move(Params);
  Done.inProgress = false;
  Done.done = true;
  return &Done;
}

bool calleeOnlyPeeks(const CallBase &CB, unsigned ArgNo, SummaryCache &SC) {
  const Function *Callee = CB.getCalledFunction();
  if (!Callee || Callee->isDeclaration()) return false;
  const Summary *S = SC.get(Callee);
  if (!S || ArgNo >= S->params.size()) return false;
  const ParamEffect &E = S->params[ArgNo];
  return !E.write && !E.capture && !E.unknown && !E.returned && !E.derefsLoaded;
}

// ------------------------------------------------------------ reachability --
//
// Paths are followed over a graph of (block, dispatch state) nodes rather than
// over bare blocks. A dispatch slot is a scalar integer alloca into which only
// constants are ever stored and whose value is loaded to choose a branch (a
// switch, or a conditional branch on an equality test against a constant). That
// is the shape of clang's cleanup dispatch: each exit of a scope stores its own
// constant before jumping to the shared cleanup block, which switches on it. A
// path that stored 1 cannot take the edge for 0. Without this, a wipe followed
// by `return` inside a loop whose body declares a variable reaches the loop's
// next iteration through the dispatch, which no execution does.

bool isEndFor(const Instruction &I, const Value *Root) {
  if (isa<ReturnInst>(I) || isa<ResumeInst>(I) || isa<UnreachableInst>(I)) return true;
  if (const auto *II = dyn_cast<IntrinsicInst>(&I))
    if (II->isLifetimeStartOrEnd())
      return getUnderlyingObject(II->getArgOperand(1)) == Root;
  return false;
}

std::vector<const AllocaInst *> dispatchSlots(Function &F) {
  std::vector<const AllocaInst *> Out;
  for (Instruction &I : instructions(F)) {
    const auto *A = dyn_cast<AllocaInst>(&I);
    if (!A || isAggregateAlloca(*A) || !A->getAllocatedType()->isIntegerTy()) continue;
    bool Ok = true, Chooses = false;
    for (const User *U : A->users()) {
      if (const auto *S = dyn_cast<StoreInst>(U)) {
        if (S->getPointerOperand() != A || !isa<ConstantInt>(S->getValueOperand())) Ok = false;
        continue;
      }
      if (const auto *L = dyn_cast<LoadInst>(U)) {
        if (L->getPointerOperand() != A) { Ok = false; continue; }
        for (const User *LU : L->users()) {
          if (isa<SwitchInst>(LU)) Chooses = true;
          if (const auto *C = dyn_cast<ICmpInst>(LU))
            if (C->isEquality())
              for (const User *CU : C->users())
                if (isa<BranchInst>(CU)) Chooses = true;
        }
        continue;
      }
      if (const auto *II = dyn_cast<IntrinsicInst>(U))
        if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) continue;
      Ok = false;
    }
    if (Ok && Chooses) Out.push_back(A);
  }
  return Out;
}

static const int64_t UNKNOWN_STATE = INT64_MIN;

struct NodeGraph {
  std::vector<const BasicBlock *> Block;
  std::vector<std::vector<unsigned>> Succ;
  std::map<const BasicBlock *, std::vector<unsigned>> NodesOf;
  bool Degraded = false;  // too many states: built with every dispatch state unknown
  unsigned Slots = 0;
};

NodeGraph buildGraph(Function &F) {
  std::vector<const AllocaInst *> DS = dispatchSlots(F);
  for (int Attempt = 0; Attempt < 2; Attempt++) {
    NodeGraph G;
    G.Degraded = Attempt == 1;
    if (G.Degraded) DS.clear();
    G.Slots = DS.size();
    std::map<const AllocaInst *, unsigned> SlotIdx;
    for (unsigned K = 0; K < DS.size(); K++) SlotIdx[DS[K]] = K;
    using State = std::vector<int64_t>;
    std::map<std::pair<const BasicBlock *, State>, unsigned> Id;
    std::vector<State> NodeState;
    std::vector<std::pair<const BasicBlock *, State>> Work;
    auto node = [&](const BasicBlock *B, const State &S) -> unsigned {
      auto Key = std::make_pair(B, S);
      auto It = Id.find(Key);
      if (It != Id.end()) return It->second;
      unsigned N = G.Block.size();
      Id[Key] = N;
      G.Block.push_back(B);
      G.Succ.emplace_back();
      NodeState.push_back(S);
      G.NodesOf[B].push_back(N);
      Work.push_back(Key);
      return N;
    };
    node(&F.getEntryBlock(), State(DS.size(), UNKNOWN_STATE));
    bool TooBig = false;
    for (size_t W = 0; W < Work.size(); W++) {
      if (G.Block.size() > 20000) { TooBig = true; break; }
      const BasicBlock *B = Work[W].first;
      State S = Work[W].second;
      unsigned Me = Id[Work[W]];
      for (const Instruction &I : *B)
        if (const auto *St = dyn_cast<StoreInst>(&I))
          if (const auto *A = dyn_cast<AllocaInst>(St->getPointerOperand())) {
            auto It = SlotIdx.find(A);
            if (It != SlotIdx.end()) S[It->second] = cast<ConstantInt>(St->getValueOperand())->getSExtValue();
          }
      auto known = [&](const Value *V, int64_t &Out) {
        const auto *L = dyn_cast<LoadInst>(V);
        if (!L) return false;
        const auto *A = dyn_cast<AllocaInst>(L->getPointerOperand());
        if (!A) return false;
        auto It = SlotIdx.find(A);
        if (It == SlotIdx.end() || S[It->second] == UNKNOWN_STATE) return false;
        Out = S[It->second];
        return true;
      };
      std::vector<const BasicBlock *> Next;
      const Instruction *T = B->getTerminator();
      int64_t V;
      if (const auto *SI = dyn_cast<SwitchInst>(T); SI && known(SI->getCondition(), V)) {
        const BasicBlock *D = SI->getDefaultDest();
        for (auto C : SI->cases())
          if (C.getCaseValue()->getSExtValue() == V) D = C.getCaseSuccessor();
        Next.push_back(D);
      } else if (const auto *BI = dyn_cast<BranchInst>(T); BI && BI->isConditional()) {
        const auto *C = dyn_cast<ICmpInst>(BI->getCondition());
        const ConstantInt *K = C ? dyn_cast<ConstantInt>(C->getOperand(1)) : nullptr;
        if (C && C->isEquality() && K && known(C->getOperand(0), V)) {
          bool Eq = V == K->getSExtValue();
          bool Taken = C->getPredicate() == ICmpInst::ICMP_EQ ? Eq : !Eq;
          Next.push_back(BI->getSuccessor(Taken ? 0 : 1));
        } else {
          for (const BasicBlock *X : successors(B)) Next.push_back(X);
        }
      } else {
        for (const BasicBlock *X : successors(B)) Next.push_back(X);
      }
      for (const BasicBlock *X : Next) {
        unsigned N = node(X, S);
        G.Succ[Me].push_back(N);
      }
    }
    if (!TooBig) return G;
  }
  return NodeGraph();
}

// For one object: per access, `after` (the accesses reachable on some path before
// an end point), `must` (those on every such path), and whether it is reachable
// from the entry at all.
void reachFacts(Function &F, const NodeGraph &G, const Value *Root, const std::vector<Access> &Acc,
                std::vector<bool> &Reach, std::vector<std::vector<unsigned>> &After,
                std::vector<std::vector<unsigned>> &Must) {
  std::map<const Instruction *, int> Idx;
  for (unsigned K = 0; K < Acc.size(); K++) Idx[Acc[K].I] = (int)K;
  std::map<const BasicBlock *, std::vector<int>> Ev;
  for (BasicBlock &BB : F) {
    std::vector<int> &E = Ev[&BB];
    for (Instruction &I : BB) {
      auto It = Idx.find(&I);
      if (It != Idx.end()) E.push_back(It->second);
      if (isEndFor(I, Root)) E.push_back(-1);
    }
  }
  auto local = [&](const BasicBlock *B, size_t From, bool &Ended) {
    std::set<unsigned> S;
    Ended = false;
    const std::vector<int> &E = Ev[B];
    for (size_t Q = From; Q < E.size(); Q++) {
      if (E[Q] < 0) { Ended = true; break; }
      S.insert((unsigned)E[Q]);
    }
    return S;
  };
  const unsigned N = G.Block.size();
  // Greatest fixpoint of Entry(n) over the nodes.
  std::set<unsigned> All;
  for (unsigned K = 0; K < Acc.size(); K++) All.insert(K);
  std::vector<std::set<unsigned>> Entry(N, All);
  auto meet = [&](unsigned Nd) {
    std::set<unsigned> M;
    bool First = true;
    for (unsigned S : G.Succ[Nd]) {
      if (First) { M = Entry[S]; First = false; continue; }
      std::set<unsigned> Y;
      for (unsigned V : M)
        if (Entry[S].count(V)) Y.insert(V);
      M.swap(Y);
    }
    return M;
  };
  bool Changed = true;
  int Guard = 0;
  while (Changed && Guard++ < 1000) {
    Changed = false;
    for (unsigned Nd = 0; Nd < N; Nd++) {
      bool Ended;
      std::set<unsigned> S = local(G.Block[Nd], 0, Ended);
      if (!Ended) {
        std::set<unsigned> M = meet(Nd);
        S.insert(M.begin(), M.end());
      }
      if (S != Entry[Nd]) { Entry[Nd] = S; Changed = true; }
    }
  }
  Reach.assign(Acc.size(), false);
  After.assign(Acc.size(), {});
  Must.assign(Acc.size(), {});
  for (unsigned K = 0; K < Acc.size(); K++) {
    const BasicBlock *B = Acc[K].I->getParent();
    auto NI = G.NodesOf.find(B);
    if (NI == G.NodesOf.end() || NI->second.empty()) continue;
    Reach[K] = true;
    const std::vector<int> &E = Ev[B];
    size_t Pos = 0;
    while (Pos < E.size() && E[Pos] != (int)K) Pos++;
    bool Ended;
    std::set<unsigned> Tail = local(B, Pos + 1, Ended);
    std::set<unsigned> AfterK = Tail;
    std::set<unsigned> MustK;
    bool FirstNode = true;
    for (unsigned Nd : NI->second) {
      std::set<unsigned> A = Tail, M = Tail;
      if (!Ended) {
        std::set<unsigned> Seen;
        std::vector<unsigned> W(G.Succ[Nd].begin(), G.Succ[Nd].end());
        while (!W.empty()) {
          unsigned C = W.back();
          W.pop_back();
          if (!Seen.insert(C).second) continue;
          bool End;
          std::set<unsigned> L = local(G.Block[C], 0, End);
          A.insert(L.begin(), L.end());
          if (!End)
            for (unsigned S : G.Succ[C]) W.push_back(S);
        }
        std::set<unsigned> Mt = meet(Nd);
        M.insert(Mt.begin(), Mt.end());
      }
      std::set<unsigned> MA;
      for (unsigned V : M)
        if (A.count(V)) MA.insert(V);
      AfterK.insert(A.begin(), A.end());
      if (FirstNode) { MustK = MA; FirstNode = false; }
      else {
        std::set<unsigned> Y;
        for (unsigned V : MustK)
          if (MA.count(V)) Y.insert(V);
        MustK.swap(Y);
      }
    }
    After[K].assign(AfterK.begin(), AfterK.end());
    Must[K].assign(MustK.begin(), MustK.end());
  }
}

// ------------------------------------------------------------------ JSON ----
void putStr(std::string &O, StringRef S) {
  O.push_back('"');
  for (char C : S) {
    switch (C) {
    case '"': O += "\\\""; break;
    case '\\': O += "\\\\"; break;
    case '\n': O += "\\n"; break;
    case '\t': O += "\\t"; break;
    default:
      if ((unsigned char)C < 0x20) {
        char B[8];
        snprintf(B, sizeof B, "\\u%04x", (unsigned)(unsigned char)C);
        O += B;
      } else O.push_back(C);
    }
  }
  O.push_back('"');
}

std::string atomsJson(const AtomSet &S) {
  std::string O = "[";
  bool First = true;
  for (const Atom &A : S) {
    if (!First) O += ",";
    First = false;
    switch (A.first) {
    case AConst: O += "\"const\""; break;
    case AParam: O += "\"param" + std::to_string(A.second) + "\""; break;
    case ALoadVia: O += "\"load-via-param" + std::to_string(A.second) + "\""; break;
    default: O += "\"other\""; break;
    }
  }
  return O + "]";
}

std::string functionJson(Function &F, SummaryCache &SC) {
  const DataLayout &DL = F.getParent()->getDataLayout();
  Origins O(F, SC);
  Prov P(F, O);
  Classifier C(F, O, P, SC);
  NodeGraph G = buildGraph(F);
  std::string J = "{\"name\":";
  putStr(J, F.getName());
  J += ",\"dispatchSlots\":" + std::to_string(G.Slots);
  J += ",\"graphNodes\":" + std::to_string(G.Block.size());
  J += std::string(",\"graphDegraded\":") + (G.Degraded ? "true" : "false");
  J += ",\"objects\":[";
  int ObjIdx = 0;
  for (Instruction &I : instructions(F)) {
    auto *AI = dyn_cast<AllocaInst>(&I);
    if (!AI || !isAggregateAlloca(*AI)) continue;
    RootFacts RF = C.run(AI);
    std::vector<bool> Reach;
    std::vector<std::vector<unsigned>> After, Must;
    reachFacts(F, G, AI, RF.acc, Reach, After, Must);
    if (ObjIdx) J += ",";
    J += "{\"idx\":" + std::to_string(ObjIdx++);
    J += ",\"name\":";
    if (AI->hasName()) putStr(J, AI->getName());
    else J += "null";
    J += ",\"bytes\":";
    if (std::optional<TypeSize> Sz = AI->getAllocationSize(DL); Sz && !Sz->isScalable())
      J += std::to_string(Sz->getFixedValue());
    else J += "null";
    J += std::string(",\"escaped\":") + (RF.escaped ? "true" : "false");
    J += ",\"escapeWhy\":";
    if (RF.escaped) putStr(J, RF.escapeWhy);
    else J += "null";
    J += ",\"accesses\":[";
    for (unsigned K = 0; K < RF.acc.size(); K++) {
      const Access &A = RF.acc[K];
      if (K) J += ",";
      J += "{\"i\":" + std::to_string(K);
      J += ",\"op\":";
      putStr(J, A.op);
      J += ",\"kind\":";
      if (A.kind.empty()) J += "null";
      else putStr(J, A.kind);
      J += std::string(",\"read\":") + (A.mayRead ? "true" : "false");
      J += std::string(",\"write\":") + (A.mayWrite ? "true" : "false");
      J += std::string(",\"unknown\":") + (A.unknown ? "true" : "false");
      J += ",\"line\":";
      if (const DebugLoc &DLc = A.I->getDebugLoc()) J += std::to_string(DLc.getLine());
      else J += "null";
      J += ",\"col\":";
      if (const DebugLoc &DLc = A.I->getDebugLoc()) J += std::to_string(DLc.getCol());
      else J += "null";
      J += ",\"lo\":" + (A.haveRange ? std::to_string(A.lo) : std::string("null"));
      J += ",\"hi\":" + (A.haveRange ? std::to_string(A.hi) : std::string("null"));
      J += ",\"valueConst\":";
      J += A.valueConst < 0 ? "null" : (A.valueConst ? "true" : "false");
      J += ",\"prov\":" + (A.mayWrite ? atomsJson(A.prov) : std::string("null"));
      J += ",\"calleeDefinedInTU\":";
      J += A.calleeDefinedInTU < 0 ? "null" : (A.calleeDefinedInTU ? "true" : "false");
      J += ",\"summary\":";
      if (A.summary.empty()) J += "null";
      else putStr(J, A.summary);
      J += std::string(",\"volatile\":") + (A.isVolatile ? "true" : "false");
      J += std::string(",\"mayAlias\":") + (A.mayAlias ? "true" : "false");
      J += ",\"resultUsed\":";
      J += A.resultUsed < 0 ? "null" : (A.resultUsed ? "true" : "false");
      J += std::string(",\"reachable\":") + (Reach[K] ? "true" : "false");
      J += ",\"args\":[";
      for (unsigned Q = 0; Q < A.argPositions.size(); Q++) {
        if (Q) J += ",";
        J += std::to_string(A.argPositions[Q]);
      }
      J += "],\"after\":[";
      for (unsigned Q = 0; Q < After[K].size(); Q++) {
        if (Q) J += ",";
        J += std::to_string(After[K][Q]);
      }
      J += "],\"must\":[";
      for (unsigned Q = 0; Q < Must[K].size(); Q++) {
        if (Q) J += ",";
        J += std::to_string(Must[K][Q]);
      }
      J += "]}";
    }
    J += "]}";
  }
  J += "]}";
  return J;
}

// ------------------------------------------------------------------ pass ----
struct Config {
  std::string Out, Fn;
};

class FinalStorePass : public PassInfoMixin<FinalStorePass> {
public:
  FinalStorePass(std::shared_ptr<const Config> C, OptimizationLevel L) : Cfg(std::move(C)), Level(L) {}
  static StringRef name() { return "FinalStorePass"; }
  static bool isRequired() { return true; }

  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    SummaryCache SC;
    std::string J = "{\"schema\":";
    putStr(J, SCHEMA);
    J += ",\"llvm\":";
    putStr(J, LLVM_VERSION_STRING);
    J += ",\"module\":";
    putStr(J, sys::path::filename(M.getModuleIdentifier()));
    J += ",\"speedupLevel\":" + std::to_string(Level.getSpeedupLevel());
    J += ",\"sizeLevel\":" + std::to_string(Level.getSizeLevel());
    J += ",\"target\":";
    if (Cfg->Fn.empty()) J += "null";
    else putStr(J, Cfg->Fn);
    J += ",\"functions\":[";
    bool First = true;
    for (Function &F : M) {
      if (F.isDeclaration()) continue;
      if (!Cfg->Fn.empty() && F.getName() != Cfg->Fn) continue;
      if (!First) J += ",";
      First = false;
      J += functionJson(F, SC);
    }
    J += "]}\n";
    std::error_code EC;
    raw_fd_ostream Out(Cfg->Out, EC, sys::fs::OF_Text);
    if (EC) {
      errs() << "FinalStore: cannot write the record (" << EC.message() << ")\n";
      return PreservedAnalyses::all();
    }
    Out << J;
    return PreservedAnalyses::all();
  }

private:
  std::shared_ptr<const Config> Cfg;
  OptimizationLevel Level;
};

void registerCallbacks(PassBuilder &PB) {
  const char *Out = std::getenv("FS_OUT");
  if (!Out || !*Out) {
    errs() << "FinalStore: FS_OUT is not set; the plugin is loaded and does nothing\n";
    return;
  }
  auto C = std::make_shared<Config>();
  C->Out = Out;
  if (const char *Fn = std::getenv("FS_FN")) C->Fn = Fn;
  if (std::error_code EC = sys::fs::remove(C->Out, /*IgnoreNonExisting=*/true)) {
    errs() << "FinalStore: refusing to install: cannot remove the file at FS_OUT (" << EC.message() << ")\n";
    return;
  }
  std::shared_ptr<const Config> Shared = C;
  PB.registerPipelineStartEPCallback([Shared](ModulePassManager &MPM, OptimizationLevel L) {
    MPM.addPass(FinalStorePass(Shared, L));
  });
}

}  // namespace finalstore

extern "C" LLVM_ATTRIBUTE_WEAK ::llvm::PassPluginLibraryInfo llvmGetPassPluginInfo() {
  return {LLVM_PLUGIN_API_VERSION, "FinalStore", LLVM_VERSION_STRING, finalstore::registerCallbacks};
}
