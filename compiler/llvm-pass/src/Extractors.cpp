#include "Extractors.h"

#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/DepthFirstIterator.h"
#include "llvm/ADT/MapVector.h"
#include "llvm/ADT/PostOrderIterator.h"
#include "llvm/ADT/STLExtras.h"
#include "llvm/ADT/SmallBitVector.h"
#include "llvm/ADT/SmallPtrSet.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Analysis/AssumptionCache.h"
#include "llvm/Analysis/CFG.h"
#include "llvm/Analysis/ConstantFolding.h"
#include "llvm/Analysis/LoopInfo.h"
#include "llvm/Analysis/MemoryBuiltins.h"
#include "llvm/Analysis/ScalarEvolution.h"
#include "llvm/Analysis/TargetLibraryInfo.h"
#include "llvm/Analysis/ValueTracking.h"
#include "llvm/IR/Argument.h"
#include "llvm/IR/BasicBlock.h"
#include "llvm/IR/CFG.h"
#include "llvm/IR/ConstantRange.h"
#include "llvm/IR/Constants.h"
#include "llvm/IR/DataLayout.h"
#include "llvm/IR/Dominators.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/GlobalValue.h"
#include "llvm/IR/GlobalVariable.h"
#include "llvm/IR/InlineAsm.h"
#include "llvm/IR/InstIterator.h"
#include "llvm/IR/InstrTypes.h"
#include "llvm/IR/Instructions.h"
#include "llvm/IR/IntrinsicInst.h"
#include "llvm/IR/Intrinsics.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/Operator.h"
#include "llvm/IR/PatternMatch.h"
#include "llvm/IR/Value.h"
#include "llvm/Support/ModRef.h"
#include "llvm/TargetParser/Triple.h"

#include <algorithm>
#include <deque>
#include <map>
#include <memory>
#include <optional>
#include <tuple>

using namespace llvm;

namespace irck {

const char *extractorName(Extractor E) {
  switch (E) {
  case Extractor::WipeEffect: return "ir.wipe-effect";
  case Extractor::GuardedCall: return "ir.guarded-call";
  case Extractor::ForbiddenCallee: return "ir.forbidden-callee";
  case Extractor::RequiredCallee: return "ir.required-callee";
  case Extractor::DominatingCall: return "ir.dominating-call";
  }
  return "ir.unknown";
}

bool parseExtractor(const std::string &S, Extractor &Out) {
  if (S == "ir.wipe-effect") { Out = Extractor::WipeEffect; return true; }
  if (S == "ir.guarded-call") { Out = Extractor::GuardedCall; return true; }
  if (S == "ir.forbidden-callee") { Out = Extractor::ForbiddenCallee; return true; }
  if (S == "ir.required-callee") { Out = Extractor::RequiredCallee; return true; }
  if (S == "ir.dominating-call") { Out = Extractor::DominatingCall; return true; }
  return false;
}

const char *targetKindName(TargetKind K) {
  switch (K) {
  case TargetKind::Alloca: return "alloca";
  case TargetKind::Argument: return "argument";
  case TargetKind::Global: return "global";
  case TargetKind::Other: return "other";
  }
  return "other";
}

int64_t UnitFacts::effect(Extractor E) const {
  switch (E) {
  case Extractor::WipeEffect:
    return CountedWrites;
  case Extractor::GuardedCall:
    // A guard whose branch has folded to a constant is not guarding anything,
    // so its call site stops counting even though the instruction is still
    // sitting in the block waiting for the next sweep.
    return LiveCondBranches > 0 ? EffectCallSites : 0;
  case Extractor::ForbiddenCallee:
    return ForbiddenCallSites;
  case Extractor::RequiredCallee:
    // Call sites and nothing else. Not EffectCallSites + ZeroStores: an
    // `int n = 0;` in the same function is not an audit record.
    return EffectCallSites;
  case Extractor::DominatingCall:
    // Every use has to be dominated, so one undominated use takes the whole
    // unit to zero. A partial reading -- two uses, one protected -- is the
    // property failing, and a count that went 2 -> 1 would hide that.
    return (UseCallSites > 0 && UndominatedUses == 0) ? DominatedUses : 0;
  }
  return 0;
}

Json UnitFacts::toJson(Extractor E) const {
  Json J = Json::object();
  J.set("unitPresent", Json::boolean(UnitPresent));
  J.set("effect", Json::integer(effect(E)));
  J.set("effectCallSites", Json::integer(EffectCallSites));
  J.set("zeroStores", Json::integer(ZeroStores));
  J.set("forbiddenCallSites", Json::integer(ForbiddenCallSites));
  J.set("liveConditionalBranches", Json::integer(LiveCondBranches));
  J.set("allocaCount", Json::integer(AllocaCount));
  J.set("allocaSizesBytes", intArray(AllocaSizes));
  J.set("allocasEscapingToOpaqueCall", Json::integer(AllocasEscapingToOpaqueCall));
  Json T = Json::array();
  for (const EffectTarget &Tg : Targets) {
    Json E1 = Json::object();
    E1.set("kind", Json::str(targetKindName(Tg.Kind)));
    E1.set("sizeBytes", Json::integer(Tg.SizeBytes));
    E1.set("viaCallSite", Json::boolean(Tg.ViaCallSite));
    T.push(std::move(E1));
  }
  J.set("effectTargets", std::move(T));
  if (E == Extractor::WipeEffect) {
    J.set("zeroWriteBasis", Basis ? Json::str(Basis) : Json::null());
    J.set("wipeHelperCalls", Json::integer(WipeHelperCalls));
    J.set("uncountedZeroWrites", Json::integer(UncountedWrites));
    J.set("zeroStoresOutOfScope", Json::integer(ZeroStoresOutOfScope));
    J.set("wipedObjectsLeft", Json::integer(WipedObjectsLeft));
    J.set("wipedObjectsUndecided", Json::integer(WipedObjectsUndecided));
  }
  // Written only for the extractor that computes them, so that a record from
  // any other extractor is byte for byte what it was before they existed.
  if (E == Extractor::DominatingCall) {
    J.set("useCallSites", Json::integer(UseCallSites));
    J.set("dominatedUses", Json::integer(DominatedUses));
    J.set("undominatedUses", Json::integer(UndominatedUses));
    J.set("unboundUses", Json::integer(UnboundUses));
    J.set("unreachableUses", Json::integer(UnreachableUses));
  }
  return J;
}

/// Exact match, or the intrinsic form: llvm.memset -> llvm.memset.p0.i64.
static bool matchesSymbol(StringRef Name, const std::vector<std::string> &Syms) {
  for (const std::string &S : Syms) {
    if (Name == S) return true;
    if (Name.starts_with(S) && Name.size() > S.size() && Name[S.size()] == '.')
      return true;
  }
  return false;
}

/// Intrinsics that do not stop SROA from promoting the object they address.
/// The list matters: `llvm.memset` on an alloca is *splittable*, so its
/// presence is not evidence that the buffer has to stay in memory, while a call
/// to an ordinary function is.
static bool intrinsicIsTransparentToPromotion(Intrinsic::ID ID) {
  switch (ID) {
  case Intrinsic::lifetime_start:
  case Intrinsic::lifetime_end:
  case Intrinsic::invariant_start:
  case Intrinsic::invariant_end:
  case Intrinsic::assume:
  case Intrinsic::memset:
  case Intrinsic::memset_inline:
  case Intrinsic::memcpy:
  case Intrinsic::memcpy_inline:
  case Intrinsic::memmove:
    return true;
  default:
    return ID == Intrinsic::not_intrinsic ? false : false;
  }
}

/// Does this alloca's address reach something that stops it being promoted out
/// of memory?
///
/// This is not a capture analysis and is not trying to be one. It answers the
/// narrower question the LOST/NOT_APPLICABLE decision actually needs: could a
/// promotion pass have removed this object. A `nocapture` pointer argument to
/// an out-of-line callee still pins the object in memory, so `nocapture` is
/// deliberately not consulted.
static bool allocaEscapesToOpaqueCall(const AllocaInst *AI) {
  SmallVector<const Value *, 16> Work;
  SmallPtrSet<const Value *, 16> Seen;
  Work.push_back(AI);
  Seen.insert(AI);

  while (!Work.empty()) {
    const Value *V = Work.pop_back_val();
    for (const User *U : V->users()) {
      if (const auto *CB = dyn_cast<CallBase>(U)) {
        // Only an operand position counts; being the callee of an indirect call
        // is handled by the same branch and is also an escape.
        const Function *Callee = CB->getCalledFunction();
        if (Callee && Callee->isIntrinsic() &&
            intrinsicIsTransparentToPromotion(Callee->getIntrinsicID()))
          continue;
        if (isa<DbgInfoIntrinsic>(CB)) continue;
        return true;
      }
      if (const auto *SI = dyn_cast<StoreInst>(U)) {
        // Storing *through* the pointer is fine; storing the pointer itself
        // hands the address to whoever reads that slot.
        if (SI->getValueOperand() == V) return true;
        continue;
      }
      if (isa<LoadInst>(U)) continue;
      if (isa<ReturnInst>(U)) return true;
      if (isa<PtrToIntInst>(U)) return true;
      if (isa<GetElementPtrInst>(U) || isa<BitCastInst>(U) ||
          isa<AddrSpaceCastInst>(U) || isa<PHINode>(U) || isa<SelectInst>(U)) {
        if (Seen.insert(U).second) Work.push_back(U);
        continue;
      }
      if (isa<ICmpInst>(U)) continue;
      // Anything unrecognised is treated as an escape: erring towards "the
      // object is still pinned" turns an unknown into LOST rather than into
      // NOT_APPLICABLE, and a false LOST is visible while a false
      // NOT_APPLICABLE is silence.
      return true;
    }
  }
  return false;
}

/// `UO` is the object itself, already resolved.
static EffectTarget classifyObject(const Value *UO, const DataLayout &DL,
                                   bool ViaCallSite) {
  EffectTarget T;
  T.ViaCallSite = ViaCallSite;
  if (const auto *AI = dyn_cast<AllocaInst>(UO)) {
    T.Kind = TargetKind::Alloca;
    T.Name = AI->getName().str();
    if (auto Sz = AI->getAllocationSize(DL))
      if (!Sz->isScalable()) T.SizeBytes = static_cast<int64_t>(Sz->getFixedValue());
    return T;
  }
  if (isa<Argument>(UO)) { T.Kind = TargetKind::Argument; return T; }
  if (isa<GlobalValue>(UO)) { T.Kind = TargetKind::Global; return T; }
  T.Kind = TargetKind::Other;
  return T;
}

static EffectTarget classifyTarget(const Value *Ptr, const DataLayout &DL,
                                   bool ViaCallSite) {
  return classifyObject(getUnderlyingObject(Ptr), DL, ViaCallSite);
}

/// What a call argument IS, for the question "does the validator look at the
/// same value the use consumes".
///
/// At -O2 both calls take the same SSA value and this returns it. At -O0 they
/// do not: clang spills every parameter to an alloca and reloads it before each
/// call, so the validator's argument and the use's argument are two different
/// loads of one slot. A load is therefore looked through to the value stored in
/// its slot -- but only when the slot is written exactly once and its address
/// goes nowhere but loads and lifetime markers. A slot written twice is not
/// looked through, so a value reassigned between the validator and the use is
/// NOT treated as the value that was validated. That errs towards an
/// undominated use, which is a visible LOST or ABSENT, rather than towards a
/// validation that checked something else.
static const Value *bindingRoot(const Value *V) {
  for (unsigned Depth = 0; Depth < 8; ++Depth) {
    V = V->stripPointerCasts();
    const auto *LI = dyn_cast<LoadInst>(V);
    if (!LI) return V;
    const auto *AI =
        dyn_cast<AllocaInst>(LI->getPointerOperand()->stripPointerCasts());
    if (!AI) return V;
    const StoreInst *Only = nullptr;
    for (const User *U : AI->users()) {
      if (const auto *SI = dyn_cast<StoreInst>(U)) {
        if (SI->getValueOperand() == AI) return V; // the address itself escapes
        if (Only) return V;                         // written more than once
        Only = SI;
        continue;
      }
      if (isa<LoadInst>(U)) continue;
      if (const auto *II = dyn_cast<IntrinsicInst>(U))
        if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) continue;
      return V; // any other use of the slot: not a single-assignment scalar
    }
    if (!Only) return V;
    V = Only->getValueOperand();
  }
  return V;
}

static bool isZero(const Value *V) {
  const auto *K = dyn_cast<Constant>(V);
  return K && K->isNullValue();
}

static const StoreInst *asZeroStore(const Instruction &I) {
  const auto *SI = dyn_cast<StoreInst>(&I);
  return SI && isZero(SI->getValueOperand()) ? SI : nullptr;
}

/// The dominance half of ir.dominating-call. Builds a DominatorTree over the
/// unit as it stands at this checkpoint; it reads the function and changes
/// nothing, which is why casting away const here is safe.
static void collectDominance(const Function &F, const ExtractorConfig &C,
                             UnitFacts &U) {
  std::vector<const CallBase *> Validators, Uses;
  for (const BasicBlock &BB : F)
    for (const Instruction &I : BB)
      if (const auto *CB = dyn_cast<CallBase>(&I))
        if (const Function *Callee = CB->getCalledFunction()) {
          if (matchesSymbol(Callee->getName(), C.EffectSymbols))
            Validators.push_back(CB);
          if (matchesSymbol(Callee->getName(), C.UseSymbols))
            Uses.push_back(CB);
        }

  DominatorTree DT(const_cast<Function &>(F));
  for (const CallBase *Use : Uses) {
    if (!DT.isReachableFromEntry(Use->getParent())) {
      U.UnreachableUses++;
      continue;
    }
    U.UseCallSites++;
    const Value *Want = C.UseArg < Use->arg_size()
                            ? bindingRoot(Use->getArgOperand(C.UseArg))
                            : nullptr;
    bool Bound = false, Dominated = false;
    for (const CallBase *Val : Validators) {
      if (!Want || C.ValidatorArg >= Val->arg_size()) continue;
      if (bindingRoot(Val->getArgOperand(C.ValidatorArg)) != Want) continue;
      Bound = true;
      const bool Dom = C.DominanceByBlock
                           ? DT.dominates(Val->getParent(), Use->getParent())
                           : DT.dominates(Val, Use);
      if (Dom) { Dominated = true; break; }
    }
    if (!Bound) U.UnboundUses++;
    if (Dominated) U.DominatedUses++;
    else U.UndominatedUses++;
  }
}

// ------------------------------------------------------------ the wipe's scope

void ObjectHandle::allUsesReplacedWith(Value *New) {
  const bool Plain = isa<Constant>(New) && !isa<GlobalVariable>(New);
  setValPtr(Plain ? nullptr : New);
}

static const char *basisName(WipeScope::Basis B) {
  return B == WipeScope::Basis::EveryZeroStore ? "every-zero-store" : "wiped-objects";
}

using Span = WipeScope::Span;

/// An offset nobody knows. Far from overflowing when a length is added to it.
static constexpr int64_t Far = int64_t(1) << 60;

namespace {

/// An object: `Base` itself, or (Pointee) what the pointer kept at `Base` + `At`
/// addresses. Two loads of ctx->key are the same object here, which is what the
/// source means by it.
struct ObjectRef {
  const Value *Base = nullptr;
  bool Pointee = false;
  int64_t At = 0;
  bool operator==(const ObjectRef &O) const {
    return Base == O.Base && Pointee == O.Pointee && At == O.At;
  }
};

struct Place {
  ObjectRef Object;
  std::optional<int64_t> Offset;
};
using Places = SmallVector<Place, 2>;

/// A place the unit writes zeros, or calls something the policy says does.
struct ZeroWrite {
  struct Target {
    ObjectRef Object;
    Span Bytes;
    /// Bytes is what is written, not an upper bound of it.
    bool Exact;
    const Value *Length;
  };
  const Instruction *Inst = nullptr;
  /// An effect call site.
  bool ViaCallSite = false;
  /// A copy of a temporary that an effect call site zeroed: `k = (struct s){0}`.
  bool FromCall = false;
  /// A call of a function of the module that the policy does not name and that
  /// does it: a destructor, a clean-up helper. ByHand: with stores, and no call the
  /// policy names.
  bool Within = false, ByHand = false;
  /// Neither: a memset the policy does not name.
  bool Unnamed = false;
  /// An effect call that is given no object at all. An audit call taking an int
  /// is one, when that is what the policy names.
  bool Unplaced = false;
  /// The effect call is of a helper whose body is in the module.
  bool HasBody = false;
  /// What a call of a function of the module clears on some ways only. Own: with
  /// something in it that the function put there itself.
  struct Partial : Target {
    bool Own;
  };
  SmallVector<Partial, 1> Sometimes;
  /// No compiler may leave it out: it is volatile, or a call of a function that is
  /// in another module and that this one knows nothing about.
  bool Pinned = false;
  bool Blind = false, Ambiguous = false; ///< as in WipeScope::Write
  SmallVector<Target, 1> Targets;
};

/// What one instruction can do to objects.
struct Fact {
  struct Use {
    ObjectRef Object;
    Span Bytes{-Far, Far};
    bool Sole = false; ///< the pointer is into no other object
    bool Fills = false;
    bool Whole = false; ///< every one of the bytes is written
    bool Keeps = false; ///< somebody may hold the address from here on
    bool Hands = false; ///< a call that is given the address
    bool Ends = false;  ///< of the object: freed, or out of its lifetime
  };
  const Instruction *I;
  const ZeroWrite *W = nullptr;
  SmallVector<Use, 1> Uses;
  bool Opaque = false; ///< may write memory it was not given
  bool Returns = false;
  bool Stops = false; ///< a call that never comes back, or unwinding out
};

/// A block of the unit, once for each way to come to it that makes a difference
/// later on (Flags).
struct Way {
  const BasicBlock *BB;
  /// The number of the successor, and the way that goes on there.
  SmallVector<std::pair<unsigned, unsigned>, 2> Next;
};

/// Something a function is given, or a global; or (Through) what the pointer kept
/// that far into it addresses.
struct Given {
  unsigned Arg = 0;
  const GlobalVariable *Global = nullptr;
  std::optional<int64_t> Through, Offset;
  /// `Step` bytes further for each that this parameter counts: `return p + n;`.
  std::optional<unsigned> Index;
  int64_t Step = 0;
  bool operator==(const Given &O) const {
    return std::tie(Arg, Global, Through, Offset, Index, Step) ==
           std::tie(O.Arg, O.Global, O.Through, O.Offset, O.Index, O.Step);
  }
};
/// What a helper with a body clears.
struct HelperWipe : Given {
  std::optional<int64_t> Length;
  std::optional<unsigned> LengthArg;
  bool Blind = false; ///< as in WipeScope::Write
  bool ByStores = false; ///< and not with a call
  bool Named = false;    ///< with a call that the policy names
  bool Pinned = false;   ///< as in ZeroWrite
  /// Whatever was in there is gone when the helper returns.
  bool Clean = false;
  bool Own = false; ///< as in ZeroWrite::Partial
  bool operator==(const HelperWipe &O) const {
    return Given::operator==(O) &&
           std::tie(Length, LengthArg, Blind, ByStores, Named, Pinned, Clean, Own) ==
               std::tie(O.Length, O.LengthArg, O.Blind, O.ByStores, O.Named, O.Pinned, O.Clean, O.Own);
  }
};
/// What a function of the module does, as far as its caller can be told.
struct Helper {
  std::vector<HelperWipe> Wipes;
  /// What it puts something in, whose address it keeps, and what it frees; each of
  /// them on some way at least.
  std::vector<Given> Fills, Keeps, Frees;
  /// The pointers it can return, if it can return no other: `return c->key;`.
  std::vector<Given> Returns;
  /// The sizes of its own stack objects, and of those of what it calls: all that it
  /// puts something in, and the ones among them that it always wipes.
  LocalsBySize Locals;
  /// It may write memory that is none of the above.
  bool Opaque = false;
  bool HaveReturns = false, HaveRest = false;
  bool Read = false; ///< false while it is being read: it calls itself
};
} // namespace

struct Callees::Bodies {
  /// The unit. A call it makes of itself is a call like any other: read, all of this
  /// would be out of date whenever a pass changed the unit.
  const Function *Unit = nullptr;
  std::map<const Function *, Helper> All;
  /// Whether a function was short enough to be read when it was first asked for. It is
  /// not asked again, or a wipe in one that has grown would seem to be gone.
  DenseMap<const Function *, bool> Short;
  std::unique_ptr<TargetLibraryInfoImpl> TLII;
  std::unique_ptr<TargetLibraryInfo> TLI;
};
Callees::Callees() : Read(std::make_unique<Bodies>()) {}
Callees::~Callees() = default;
bool Callees::has(const Function &F) const { return Read->All.count(&F); }
void Callees::clear() { Read->All.clear(); }

namespace {

/// The length, by the order every wipe function in use has: the last integer it
/// is given, or the one before it in the fortified forms, which append the size
/// of the object.
const Value *lengthOf(const CallBase &CB) {
  SmallVector<const Value *, 4> Ints;
  for (const Use &A : CB.args())
    if (A->getType()->isIntegerTy() && !A->getType()->isIntegerTy(1)) Ints.push_back(A);
  if (Ints.size() > 1 && CB.getCalledFunction()->getName().ends_with("_chk"))
    Ints.pop_back();
  return Ints.empty() ? nullptr : Ints.back();
}

/// ... of `V`, looking through a local that is written once: at -O0 a length is a
/// parameter of an inlined helper, and is kept in one.
std::optional<int64_t> constantLength(const Value *V) {
  const auto *N = dyn_cast_or_null<ConstantInt>(V ? bindingRoot(V) : nullptr);
  if (!N || N->isZero() || N->getValue().uge(Far)) return std::nullopt;
  return N->getSExtValue();
}

/// The longest function whose body is read, in instructions, and how many calls deep.
/// They are there for the time it takes: an interpreter's main loop is no wipe helper.
static constexpr unsigned Longest = 4000, MostDeep = 16;

/// Reads one function's pointers, zero writes and everything that can put
/// something into an object. It reads and changes nothing.
class Reader {
public:
  Reader(const Function &F, const ExtractorConfig &C, Callees::Bodies &Known,
         unsigned Depth = 0)
      : F(F), C(C), DL(F.getParent()->getDataLayout()), Depth(Depth), Helpers(Known) {
    if (Depth > 0 || Known.Unit == &F) return;
    Known.All.clear();
    Known.Unit = &F;
  }

  const Function &unit() const { return F; }

  /// The objects a pointer may address. At -O0, and at the first checkpoint of
  /// every other level, a parameter or a local pointer is a stack slot that is
  /// loaded before each use, and a buffer reached through a struct is a pointer
  /// kept in one, so both are looked through.
  const Places &places(const Value *Ptr) {
    if (!HaveStored) findStored();
    auto [It, New] = Known.try_emplace(Ptr);
    // Until it is worked out the answer is "none". Only a pointer that is found
    // by way of itself is asked for again before then.
    if (New) It->second = resolve(Ptr, {}, 0, nullptr);
    return It->second;
  }

  /// What the pointers kept `At` bytes into `From` address when the program is at
  /// `Here`, or (null) when the unit is entered.
  Places pointees(const Places &From, int64_t At, const Instruction *Here) {
    return resolve(nullptr, From, At, Here);
  }

  const std::vector<ZeroWrite> &writes() {
    if (!HaveWrites) {
      HaveWrites = true;
      for (const BasicBlock &BB : F)
        for (const Instruction &I : BB) readWrite(I);
      for (const ZeroWrite &W : Writes) WriteAt[W.Inst] = &W;
    }
    return Writes;
  }
  const ZeroWrite *writeAt(const Instruction *I) {
    writes();
    return WriteAt.lookup(I);
  }

  const std::vector<Fact> &facts() {
    if (!HaveFacts) {
      HaveFacts = true;
      for (const BasicBlock &BB : F)
        for (const Instruction &I : BB) readFact(I);
    }
    return Facts;
  }

  /// The whole of an object, as far as its size is known here.
  Span extent(const ObjectRef &O) const {
    std::optional<TypeSize> Size;
    if (O.Pointee) return {-Far, Far};
    if (const auto *AI = dyn_cast<AllocaInst>(O.Base)) Size = AI->getAllocationSize(DL);
    else if (const auto *GV = dyn_cast<GlobalVariable>(O.Base))
      Size = DL.getTypeAllocSize(GV->getValueType());
    else if (const auto *A = dyn_cast<Argument>(O.Base); A && A->hasByValAttr())
      Size = DL.getTypeAllocSize(A->getParamByValType());
    if (!Size || Size->isScalable() || Size->isZero()) return {-Far, Far};
    return {0, static_cast<int64_t>(Size->getFixedValue())};
  }

  /// A local that is only ever loaded and stored: a loop counter, a flag, the
  /// slot of a parameter.
  bool isPlainScalar(const Value *V) {
    const auto *AI = dyn_cast<AllocaInst>(V);
    return AI && kept(AI).Plain;
  }

  /// Memory from the allocator, which holds nothing of this program's yet.
  bool allocates(const Value *V) {
    const auto *CB = dyn_cast<CallBase>(V);
    if (!CB) return false;
    if (isMallocOrCallocLikeFn(CB, &tli())) return true;
    // It knows C's functions only by attributes that a pass adds later.
    switch (libFunc(*CB)) {
    case LibFunc_malloc:
    case LibFunc_calloc:
    case LibFunc_aligned_alloc:
    case LibFunc_memalign:
    case LibFunc_valloc: return true;
    default: return false;
    }
  }

  using Leaves = SmallPtrSet<const Value *, 4>;

  static bool computes(const Value *V) {
    return isa<CastInst>(V) || isa<BinaryOperator>(V) || isa<CmpInst>(V) ||
           isa<SelectInst>(V) || isa<FreezeInst>(V);
  }

  /// The values a length, or the conditions of a clearing loop, are made from.
  void leaves(const Value *V, Leaves &Out) {
    SmallVector<const Value *, 8> Work{V};
    SmallPtrSet<const Value *, 16> Seen;
    while (!Work.empty()) {
      const Value *N = Work.pop_back_val();
      if (isa<Constant>(N) || !Seen.insert(N).second) continue;
      if (computes(N) || isa<PHINode>(N))
        Work.append(cast<Instruction>(N)->value_op_begin(), cast<Instruction>(N)->value_op_end());
      else
        Out.insert(leaf(N));
    }
  }

  /// `V`, given what `Known` says of the values it is made from; or null.
  Constant *fold(const Value *V, function_ref<Constant *(const Value *)> Known,
                 unsigned Depth = 0) const {
    if (const auto *K = dyn_cast<Constant>(V)) return const_cast<Constant *>(K);
    if (Constant *K = Known(V)) return K;
    if (Depth == 8 || !computes(V)) return nullptr;
    const auto *I = cast<Instruction>(V);
    SmallVector<Constant *, 3> Ops;
    for (const Use &Op : I->operands()) {
      Constant *K = fold(Op, Known, Depth + 1);
      if (!K) return nullptr;
      Ops.push_back(K);
    }
    return ConstantFoldInstOperands(const_cast<Instruction *>(I), Ops, DL);
  }

  const std::vector<Way> &ways();

  /// Taking this branch means that there is nothing to clear: the object's
  /// address is null, or (given `Length`) everything the length is made from is
  /// zero.
  bool nothingThere(const Value *Cond, bool Taken, const ObjectRef &O, const Leaves *Length) {
    using namespace PatternMatch;
    const Value *A, *B;
    if (match(Cond, m_Not(m_Value(A)))) return nothingThere(A, !Taken, O, Length);
    if (const auto *Fr = dyn_cast<FreezeInst>(Cond))
      return nothingThere(Fr->getOperand(0), Taken, O, Length);
    if (Taken ? match(Cond, m_LogicalOr(m_Value(A), m_Value(B)))
              : match(Cond, m_LogicalAnd(m_Value(A), m_Value(B))))
      return nothingThere(A, Taken, O, Length) && nothingThere(B, Taken, O, Length);
    if (match(Cond, m_LogicalOp(m_Value(A), m_Value(B)))) // both are known then
      return nothingThere(A, Taken, O, Length) || nothingThere(B, Taken, O, Length);
    if (const auto *Cmp = dyn_cast<ICmpInst>(Cond); Cmp && Cmp->isEquality())
      if (isa<ConstantPointerNull>(Cmp->getOperand(1))) {
        const Places &P = places(Cmp->getOperand(0));
        if (P.size() == 1 && P[0].Object == O)
          return (Cmp->getPredicate() == ICmpInst::ICMP_EQ) == Taken;
      }
    if (!Length || isa<Constant>(Cond)) return false;
    const auto *Is = dyn_cast_or_null<ConstantInt>(fold(Cond, [&](const Value *V) {
      return Length->contains(leaf(V)) ? Constant::getNullValue(V->getType()) : nullptr;
    }));
    return Is && Is->isOne() == Taken;
  }

  DominatorTree &domTree() {
    if (!DT) DT = std::make_unique<DominatorTree>(const_cast<Function &>(F));
    return *DT;
  }
  LoopInfo &loops() {
    if (!LI) LI = std::make_unique<LoopInfo>(domTree());
    return *LI;
  }
  /// What the counter of a loop can be in any round.
  ConstantRange counts(const PHINode *P) {
    auto &In = const_cast<Function &>(F);
    if (!AC) AC = std::make_unique<AssumptionCache>(In);
    if (!SE) SE = std::make_unique<ScalarEvolution>(In, tli(), *AC, domTree(), loops());
    return SE->getUnsignedRange(SE->getSCEV(const_cast<PHINode *>(P)));
  }

  bool leaves(const ObjectRef &O);

  /// The body of the function that `I` calls, if it is the one that will run and
  /// it is worth reading. One that is not read is a call like any other, and what
  /// comes in with it when it is inlined is seen then.
  const Function *body(const Instruction &I) const {
    const auto *CB = dyn_cast<CallBase>(&I);
    const Function *G = CB ? CB->getCalledFunction() : nullptr;
    if (!G || G->isDeclaration() || G->isInterposable() || G == Helpers.Unit ||
        Depth >= MostDeep || G->arg_size() != CB->arg_size() || G->isVarArg())
      return nullptr;
    const auto [It, New] = Helpers.Short.try_emplace(G);
    if (New) It->second = G->getInstructionCount() <= Longest;
    return It->second ? G : nullptr;
  }

  /// What else a helper does with what it is given.
  const Helper &rest(const Function &G) {
    Helper &H = Helpers.All[&G];
    if (!H.HaveRest) {
      H.HaveRest = true; // and nothing, while it is being read: it calls itself
      Reader(G, C, Helpers, Depth + 1).summarise(H);
      H.Read = true;
    }
    return H;
  }

private:
  /// The stores of pointers into one object, and how far into it.
  using Pointers = SmallVector<std::pair<std::optional<int64_t>, const StoreInst *>, 2>;

  /// What is kept in one stack object.
  struct Kept {
    Reader::Pointers Pointers;
    /// Loaded and stored whole, and nothing else.
    bool Plain = true;
    /// Somebody else can get at what is kept there.
    bool Shared = false;
  };

  const Kept &kept(const AllocaInst *AI) {
    auto [It, New] = Slots.try_emplace(AI);
    Kept &K = It->second;
    if (!New) return K;
    SmallVector<std::pair<const Value *, std::optional<int64_t>>, 8> Work{{AI, 0}};
    SmallPtrSet<const Value *, 8> Seen{AI};
    while (!Work.empty()) {
      const auto [V, Off] = Work.pop_back_val();
      for (const User *U : V->users()) {
        if (isa<LoadInst>(U) || isa<ICmpInst>(U)) continue;
        if (const auto *II = dyn_cast<IntrinsicInst>(U))
          if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) continue;
        const auto *SI = dyn_cast<StoreInst>(U);
        if (SI && SI->getValueOperand() != V) {
          if (SI->getValueOperand()->getType()->isPointerTy())
            K.Pointers.push_back({Off, SI});
          continue;
        }
        K.Plain = false;
        std::optional<int64_t> Next;
        if (const auto *GEP = dyn_cast<GEPOperator>(U)) Next = shifted(*GEP, Off);
        else if (isa<CastInst>(U) && U->getType()->isPointerTy()) Next = Off;
        else if (!isa<PHINode>(U) && !isa<SelectInst>(U) && !isa<FreezeInst>(U)) {
          if (!isa<AnyMemSetInst>(U)) K.Shared = true;
          continue;
        }
        if (Seen.insert(U).second) Work.push_back({U, Next});
      }
    }
    return K;
  }

  /// What the unit itself stores in memory that is not one of its locals. After
  /// `c->buf = malloc(n)` the same block is c->buf and the pointer malloc returned,
  /// and a pass puts one in the place of the other.
  void findStored() {
    HaveStored = true;
    std::map<const Value *, Pointers> Found;
    for (const Instruction &I : instructions(F))
      if (const auto *SI = dyn_cast<StoreInst>(&I);
          SI && SI->getValueOperand()->getType()->isPointerTy())
        for (const Place &P : places(SI->getPointerOperand()))
          if (!P.Object.Pointee && !isa<AllocaInst>(P.Object.Base))
            Found[P.Object.Base].push_back({P.Offset, SI});
    Stored = std::move(Found);
    Known.clear(); // worked out without it
  }

  std::optional<int64_t> shifted(const GEPOperator &GEP, std::optional<int64_t> Off) const {
    APInt By(DL.getIndexTypeSizeInBits(GEP.getType()), 0);
    if (!Off || !GEP.accumulateConstantOffset(DL, By)) return std::nullopt;
    return *Off + By.getSExtValue();
  }

  /// The stores of `Kept` that a load at `Here` of what is `At` bytes in can find,
  /// and whether it always finds one of them. One that every way to `Here` passes
  /// hides those before it.
  SmallVector<const StoreInst *, 2> reaching(const Pointers &Kept, std::optional<int64_t> At,
                                             const Instruction *Here, bool &Always) {
    SmallVector<const StoreInst *, 2> Out;
    const StoreInst *Last = nullptr;
    for (const auto &[Where, SI] : Kept) {
      if (Where && At && *Where != *At) continue;
      Out.push_back(SI);
      if (Here && Where && At && Kept.size() <= 64 && domTree().dominates(SI, Here) &&
          (!Last || domTree().dominates(Last, SI)))
        Last = SI;
    }
    Always = Last;
    if (Here && Kept.size() <= 64)
      llvm::erase_if(Out, [&](const StoreInst *SI) {
        return SI != Last && ((Last && domTree().dominates(SI, Last)) ||
                              !isPotentiallyReachable(SI, Here, nullptr, &domTree(), &loops()));
      });
    return Out;
  }

  Places resolve(const Value *Ptr, const Places &Kept, int64_t At, const Instruction *Here) {
    Places Out;
    SmallVector<std::pair<const Value *, std::optional<int64_t>>, 8> Work;
    DenseMap<const Value *, std::optional<int64_t>> Seen;
    // A second offset for the same pointer is a loop stepping through the
    // object, or two fields of it: not known, either way.
    auto push = [&](const Value *V, std::optional<int64_t> Off) {
      auto [It, New] = Seen.try_emplace(V, Off);
      if (!New) {
        if (!It->second || It->second == Off) return;
        It->second = Off = std::nullopt;
      }
      Work.push_back({V, Off});
    };
    auto add = [&](const ObjectRef &O, std::optional<int64_t> Off) {
      for (Place &P : Out)
        if (P.Object == O) {
          if (P.Offset != Off) P.Offset = std::nullopt;
          return;
        }
      Out.push_back({O, Off});
    };
    // The pointer kept at `Slot`, moved by `Off`. False when there is no telling
    // which that is.
    auto load = [&](const Place &Slot, std::optional<int64_t> Off, const Instruction *Here) {
      if (Slot.Object.Pointee) return false;
      const auto *AI = dyn_cast<AllocaInst>(Slot.Object.Base);
      // A null that somebody else can write over is not what is found there later:
      // `u8 *key = NULL; if (key_new(&key)) return;`.
      const bool Shared = !AI || kept(AI).Shared;
      bool Always = false, Any = false;
      if (AI || Here)
        for (const StoreInst *SI : reaching(AI ? kept(AI).Pointers : Stored[Slot.Object.Base],
                                            Slot.Offset, Here, Always))
          if (!Shared || !isa<ConstantPointerNull>(SI->getValueOperand())) {
            push(SI->getValueOperand(), Off);
            Any = true;
          }
      // Memory that is not the unit's own held a pointer before.
      if (Any && (AI || Always)) return true;
      if (!Slot.Offset) return false;
      add({Slot.Object.Base, true, *Slot.Offset}, Off);
      return true;
    };

    if (Ptr) push(Ptr, 0);
    for (Place Slot : Kept) {
      if (Slot.Offset) *Slot.Offset += At;
      load(Slot, 0, Here);
    }
    while (!Work.empty()) {
      const auto [V, Off] = Work.pop_back_val();
      if (const auto *GEP = dyn_cast<GEPOperator>(V)) {
        push(GEP->getPointerOperand(), shifted(*GEP, Off));
      } else if (const auto *Op = dyn_cast<Operator>(V);
                 Op && (Op->getOpcode() == Instruction::BitCast ||
                        Op->getOpcode() == Instruction::AddrSpaceCast ||
                        Op->getOpcode() == Instruction::Freeze)) {
        push(Op->getOperand(0), Off);
      } else if (const auto *PN = dyn_cast<PHINode>(V)) {
        for (const Value *In : PN->incoming_values()) push(In, Off);
      } else if (const auto *Sel = dyn_cast<SelectInst>(V)) {
        push(Sel->getTrueValue(), Off);
        push(Sel->getFalseValue(), Off);
      } else if (const auto *LI = dyn_cast<LoadInst>(V)) {
        const Places &From = places(LI->getPointerOperand());
        if (From.size() != 1 || !load(From[0], Off, LI)) add({LI}, Off);
      } else if (const auto *CB = dyn_cast<CallBase>(V)) {
        const Value *Same = getArgumentAliasingToReturnedPointer(CB, false);
        if (!Same && CB->getIntrinsicID() == Intrinsic::ptr_annotation)
          Same = CB->getArgOperand(0);
        if (Same) push(Same, Off);
        else if (!returned(*CB, [&](const Place &P) {
                   add(P.Object, P.Offset && Off ? std::optional<int64_t>(*P.Offset + *Off)
                                                 : std::nullopt);
                 }))
          add({CB}, Off);
      } else if (isa<Constant>(V) && !isa<GlobalVariable>(V)) {
        continue; // null, poison, a function
      } else if (V->getType()->isPointerTy()) {
        add({V}, Off);
      }
    }
    return Out;
  }

  /// `Bytes` of zeros, `By` bytes into each of `At`.
  void aim(ZeroWrite &W, const Places &At, std::optional<int64_t> By, const Value *Length,
           std::optional<int64_t> Bytes, bool Guess = false) {
    if (At.size() > 1) W.Ambiguous = true;
    for (const Place &P : At) {
      const Span All = extent(P.Object);
      Span S = All;
      const bool Placed = P.Offset && By;
      if (Placed) S.Lo = *P.Offset + *By;
      if (Placed && Bytes) S.Hi = S.Lo + *Bytes;
      S = {std::max(S.Lo, All.Lo), std::min(S.Hi, All.Hi)};
      if (S.Lo < S.Hi) W.Targets.push_back({P.Object, S, Placed && Bytes && !Guess, Length});
    }
  }

  void readWrite(const Instruction &I) {
    ZeroWrite W;
    W.Inst = &I;
    W.Pinned = I.isVolatile();
    if (const auto *SI = asZeroStore(I)) {
      const TypeSize Size = DL.getTypeStoreSize(SI->getValueOperand()->getType());
      aim(W, places(SI->getPointerOperand()), 0, nullptr,
          Size.isScalable() ? std::nullopt : std::optional<int64_t>(Size.getFixedValue()));
    } else if (isEffectCall(I)) {
      W.ViaCallSite = true;
      aimCall(W, cast<CallBase>(I));
    } else if (const auto *MS = dyn_cast<AnyMemSetInst>(&I); MS && isZero(MS->getValue())) {
      W.Unnamed = true;
      aim(W, places(MS->getRawDest()), 0, MS->getLength(), constantLength(MS->getLength()));
    } else if (const auto *MT = dyn_cast<AnyMemTransferInst>(&I);
               MT && copiesZeros(*MT, W.FromCall)) {
      aim(W, places(MT->getRawDest()), 0, MT->getLength(), constantLength(MT->getLength()));
    } else if (const Function *G = body(I); G && !rest(*G).Wipes.empty()) {
      W.Within = true;
      aimWithin(W, cast<CallBase>(I), rest(*G));
      if (W.Targets.empty() && W.Sometimes.empty()) return;
    } else {
      return;
    }
    Writes.push_back(std::move(W));
  }

  /// The places of what a helper is given, as its caller knows them. A structure
  /// passed by value is a copy.
  Places given(const CallBase &CB, const Given &What) {
    Places At;
    if (What.Global) At.push_back({{What.Global}, 0});
    else if (What.Arg < CB.arg_size() && (What.Through || !CB.isByValArgument(What.Arg)))
      At = places(CB.getArgOperand(What.Arg));
    if (What.Through) At = pointees(At, *What.Through, &CB);
    return At;
  }

  const std::vector<Given> &returns(const Function &G) {
    Helper &H = Helpers.All[&G];
    if (H.HaveReturns) return H.Returns; // none while it is being read: it calls itself
    H.HaveReturns = true;
    Reader Body(G, C, Helpers, Depth + 1);
    std::vector<Given> All;
    for (const BasicBlock &BB : G)
      if (const auto *Ret = dyn_cast<ReturnInst>(BB.getTerminator())) {
        const Value *V = Ret->getReturnValue();
        const auto Index = Body.index(V);
        for (const Place &P : Body.places(Index ? cast<GEPOperator>(V)->getPointerOperand() : V)) {
          auto What = Body.asGiven(P);
          if (!What) return H.Returns;
          if (Index) std::tie(What->Index, What->Step) = *Index;
          if (!llvm::is_contained(All, *What)) All.push_back(*What);
        }
      }
    return H.Returns = std::move(All);
  }

  /// The pointers a call returns, if its callee can be read for them. False if not.
  bool returned(const CallBase &CB, function_ref<void(const Place &)> Is) {
    const Function *G = body(CB);
    if (!G || !G->getReturnType()->isPointerTy()) return false;
    const std::vector<Given> &All = returns(*G);
    for (const Given &What : All)
      for (Place P : given(CB, What)) {
        std::optional<int64_t> By = What.Offset;
        if (What.Index) {
          const auto *N = dyn_cast<ConstantInt>(bindingRoot(CB.getArgOperand(*What.Index)));
          By = By && N && N->getValue().abs().ult(Far / 4096)
                   ? std::optional<int64_t>(*By + N->getSExtValue() * What.Step) : std::nullopt;
        }
        P.Offset = P.Offset && By ? std::optional<int64_t>(*P.Offset + *By) : std::nullopt;
        Is(P);
      }
    return !All.empty();
  }

  /// `V` is a pointer that is moved by a parameter, so many bytes for each it counts:
  /// `p + n`, `p + 16 * n`.
  std::optional<std::pair<unsigned, int64_t>> index(const Value *V) {
    using namespace PatternMatch;
    const auto *GEP = dyn_cast<GEPOperator>(V);
    const unsigned Bits = DL.getIndexTypeSizeInBits(V->getType());
    MapVector<Value *, APInt> By;
    APInt Constant(Bits, 0);
    if (!GEP || !GEP->collectOffset(DL, Bits, By, Constant) || By.size() != 1 ||
        !Constant.isZero() || By.front().second.uge(4096))
      return std::nullopt;
    const Value *Of = By.front().first, *Less;
    int64_t Step = By.front().second.getSExtValue();
    const APInt *Times;
    while (match(Of, m_ZExtOrSExt(m_Value(Less))) || match(Of, m_c_Mul(m_Value(Less), m_APInt(Times)))) {
      if (isa<BinaryOperator>(Of) && (Times->uge(4096) || (Step *= Times->getZExtValue()) >= Far / 4096))
        return std::nullopt;
      Of = Less;
    }
    const auto Is = parameter(Of);
    if (!Is) return std::nullopt;
    return std::make_pair(*Is, Step);
  }

  /// `P` in terms of what this function is given.
  std::optional<Given> asGiven(const Place &P) const {
    Given What;
    if (const auto *A = dyn_cast<Argument>(P.Object.Base)) What.Arg = A->getArgNo();
    else if (!(What.Global = dyn_cast<GlobalVariable>(P.Object.Base))) return std::nullopt;
    if (P.Object.Pointee) What.Through = P.Object.At;
    What.Offset = P.Offset;
    return What;
  }

  /// Which objects an effect call acts on. A helper whose body is in the module
  /// is read for the answer, because it is that body the inliner will leave in
  /// the call's place. One whose body is not there stays a call for ever, so
  /// that naming every object it could mean does no harm.
  void aimCall(ZeroWrite &W, const CallBase &CB) {
    if (const auto *MS = dyn_cast<AnyMemSetInst>(&CB)) {
      aim(W, places(MS->getRawDest()), 0, MS->getLength(), constantLength(MS->getLength()));
      return;
    }
    const Function &Callee = *CB.getCalledFunction();
    const Value *Length = lengthOf(CB);
    W.HasBody = !Callee.isDeclaration();
    if (W.HasBody) aimWithin(W, CB, rest(Callee));
    else W.Pinned = libFunc(CB) == NumLibFuncs && CB.getMemoryEffects() == MemoryEffects::unknown();
    if (!W.Targets.empty()) return;

    // Nothing to go by but the call. Given a length it clears what it is
    // handed; without one, that or what is kept in it.
    W.Blind = W.HasBody;
    Places At;
    for (const Use &A : CB.args()) {
      if (!A->getType()->isPointerTy()) continue;
      At.append(places(A));
      if (Length) continue;
      for (const Place &P : places(A))
        if (const auto *AI = dyn_cast<AllocaInst>(P.Object.Base); AI && !P.Object.Pointee)
          for (const auto &Pointer : kept(AI).Pointers)
            At.append(places(Pointer.second->getValueOperand()));
    }
    W.Unplaced = At.empty();
    aim(W, At, 0, Length, constantLength(Length), W.Blind);
  }

  /// What a call of a function with a body clears of what it is given. What the
  /// policy names is taken at its word; anything else has to leave it clean.
  void aimWithin(ZeroWrite &W, const CallBase &CB, const Helper &Of) {
    const Value *Length = lengthOf(CB);
    // If it makes a call that clears, that is what was meant and its plain stores are
    // not: `b->n = 0` in a buf_wipe() that also clears b->p is not an erasure.
    const bool Calls = llvm::any_of(Of.Wipes, [&](const HelperWipe &H) {
      return W.Within ? H.Named : !H.ByStores;
    });
    bool Pinned = true;
    for (const HelperWipe &H : Of.Wipes) {
      if (H.ByStores ? Calls : W.Within && !H.Named) continue;
      const Places At = given(CB, H);
      const Value *Len = H.LengthArg ? CB.getArgOperand(*H.LengthArg) : nullptr;
      ZeroWrite Part;
      const bool Partly = W.Within && !H.Clean;
      ZeroWrite &To = Partly ? Part : W;
      if (H.Length || constantLength(Len))
        aim(To, At, H.Offset, Len, H.Length ? H.Length : constantLength(Len));
      else
        aim(To, At, H.Offset ? H.Offset : 0, Len ? Len : Length, constantLength(Length), true);
      if (Partly) {
        for (const ZeroWrite::Target &T : Part.Targets)
          if (H.Named && !H.Pinned) W.Sometimes.push_back({T, H.Own});
        continue;
      }
      W.Blind |= H.Blind;
      W.ByHand |= W.Within && H.ByStores;
      Pinned &= H.Pinned;
    }
    W.Pinned = Pinned && !W.Targets.empty();
  }

  void summarise(Helper &Out);

  /// Which parameter this is, looking through its stack slot.
  std::optional<unsigned> parameter(const Value *V) {
    while (V && isa<CastInst>(V)) V = cast<CastInst>(V)->getOperand(0);
    if (const auto *LI = dyn_cast_or_null<LoadInst>(V)) V = bindingRoot(LI);
    if (const auto *A = dyn_cast_or_null<Argument>(V)) return A->getArgNo();
    return std::nullopt;
  }

  /// A copy out of something that holds nothing but zeros is a write of zeros.
  /// `k = (struct s){0}` is one: clang zeroes a temporary and copies it.
  bool copiesZeros(const AnyMemTransferInst &MT, bool &FromCall) {
    const Places &From = places(MT.getRawSource());
    if (From.size() != 1 || From[0].Object.Pointee) return false;
    const Value *Source = From[0].Object.Base;
    if (const auto *GV = dyn_cast<GlobalVariable>(Source))
      return GV->isConstant() && GV->hasDefinitiveInitializer() &&
             GV->getInitializer()->isNullValue();
    if (!isa<AllocaInst>(Source)) return false;
    bool Zeroed = false;
    SmallVector<const Value *, 8> Work{Source};
    while (!Work.empty()) {
      const Value *V = Work.pop_back_val();
      for (const User *U : V->users()) {
        if (isa<GetElementPtrInst>(U) || isa<BitCastInst>(U) || isa<AddrSpaceCastInst>(U)) {
          Work.push_back(U);
          continue;
        }
        if (isa<LoadInst>(U)) continue;
        if (const auto *II = dyn_cast<IntrinsicInst>(U))
          if (II->isLifetimeStartOrEnd() || isa<DbgInfoIntrinsic>(II)) continue;
        if (const auto *Out = dyn_cast<AnyMemTransferInst>(U); Out && Out->getRawDest() != V)
          continue;
        const auto *MS = dyn_cast<AnyMemSetInst>(U);
        if (!(MS && isZero(MS->getValue())) && !asZeroStore(*cast<Instruction>(U))) return false;
        Zeroed = true;
        FromCall |= isEffectCall(*cast<Instruction>(U));
      }
    }
    return Zeroed;
  }

  void readFact(const Instruction &I) {
    Fact T{&I, writeAt(&I)};
    auto use = [&](const Value *Ptr, auto Set) {
      for (const Place &P : places(Ptr)) {
        Fact::Use U;
        U.Object = P.Object;
        U.Sole = places(Ptr).size() == 1;
        Set(U, P);
        T.Uses.push_back(U);
      }
    };
    auto keep = [&](const Value *V) {
      if (V->getType()->isPointerTy()) use(V, [](Fact::Use &U, const Place &) { U.Keeps = true; });
    };
    auto fill = [&](const Value *Ptr, std::optional<int64_t> Bytes) {
      use(Ptr, [&](Fact::Use &U, const Place &P) {
        U.Fills = true;
        U.Whole = U.Sole && P.Offset && Bytes;
        if (P.Offset) U.Bytes = {*P.Offset, Bytes ? *P.Offset + *Bytes : Far};
      });
    };

    if (const auto *CB = dyn_cast<CallBase>(&I)) {
      // A function of the module does what its body does, and a wipe call with none
      // is a wipe and nothing else.
      const Function *G = T.W && T.W->HasBody ? CB->getCalledFunction() : body(I);
      const Helper *Of = G ? &rest(*G) : nullptr;
      if (Of && Of->Read) {
        T.Opaque = Of->Opaque;
        auto all = [&](const std::vector<Given> &What, bool Fact::Use::*Is) {
          for (const Given &W : What) {
            const Places At = given(*CB, W);
            for (const Place &P : At) {
              Fact::Use U;
              U.Object = P.Object;
              U.Sole = At.size() == 1;
              if (P.Offset && W.Offset) U.Bytes.Lo = *P.Offset + *W.Offset;
              U.*Is = true;
              T.Uses.push_back(U);
            }
          }
        };
        all(Of->Fills, &Fact::Use::Fills);
        all(Of->Keeps, &Fact::Use::Keeps);
        all(Of->Frees, &Fact::Use::Ends);
      } else if (!T.W || !(T.W->ViaCallSite || T.W->Within)) {
        readCall(*CB, T, use, fill);
      }
    } else if (const auto *SI = dyn_cast<StoreInst>(&I)) {
      // An address kept in a local that nobody else can get at has not gone
      // anywhere: what is loaded back from there is followed.
      const Places &Into = places(SI->getPointerOperand());
      const auto *Slot = Into.size() == 1 && !Into[0].Object.Pointee
                             ? dyn_cast<AllocaInst>(Into[0].Object.Base) : nullptr;
      if (!Slot || kept(Slot).Shared) keep(SI->getValueOperand());
      const TypeSize Size = DL.getTypeStoreSize(SI->getValueOperand()->getType());
      if (!isZero(SI->getValueOperand()))
        fill(SI->getPointerOperand(), Size.isScalable()
                                          ? std::nullopt
                                          : std::optional<int64_t>(Size.getFixedValue()));
    } else if (isa<AtomicRMWInst>(I) || isa<AtomicCmpXchgInst>(I)) {
      fill(I.getOperand(0), std::nullopt); // a compare-and-swap need not write
      for (const Use &Op : llvm::drop_begin(I.operands())) keep(Op);
    } else if (isa<PtrToIntInst>(I) || isa<InsertValueInst>(I) || isa<InsertElementInst>(I)) {
      for (const Use &Op : I.operands()) keep(Op);
    } else if (I.isTerminator()) {
      T.Returns = isa<ReturnInst>(I);
      T.Stops = I.getNumSuccessors() == 0 && !T.Returns && !isa<UnreachableInst>(I);
    }
    // A call or a load that hands out a pointer may be where an object starts.
    const bool Starts = I.getType()->isPointerTy() && (isa<CallBase>(I) || isa<LoadInst>(I));
    if (T.W || !T.Uses.empty() || T.Opaque || T.Returns || T.Stops || Starts)
      Facts.push_back(std::move(T));
  }

  template <typename UseFn, typename FillFn>
  void readCall(const CallBase &CB, Fact &T, UseFn use, FillFn fill) {
    // An asm statement with no instructions in it does nothing when the program
    // runs. It is there so that the compiler has to assume it does, which is how
    // a wipe is pinned, by hand or by WipePin.
    if (const auto *IA = dyn_cast<InlineAsm>(CB.getCalledOperand()))
      if (IA->getAsmString().empty()) return;
    if (const auto *II = dyn_cast<IntrinsicInst>(&CB)) {
      if (isa<DbgInfoIntrinsic>(II)) return;
      if (II->isLifetimeStartOrEnd()) {
        use(II->getArgOperand(1), [](Fact::Use &U, const Place &) {
          U.Ends = isa<AllocaInst>(U.Object.Base) && !U.Object.Pointee;
        });
        return;
      }
      if (const auto *MI = dyn_cast<AnyMemIntrinsic>(II)) {
        if (!writeAt(II)) fill(MI->getRawDest(), constantLength(MI->getLength()));
        return;
      }
    }
    if (const Value *Freed = freed(CB)) {
      use(Freed, [](Fact::Use &U, const Place &) { U.Ends = true; });
      return;
    }
    if (allocates(&CB)) return;
    if (CB.doesNotReturn() && isa_and_nonnull<UnreachableInst>(CB.getNextNode())) {
      T.Stops = true;
      return;
    }
    const MemoryEffects ME = CB.getMemoryEffects();
    T.Opaque = isModSet(ME.getModRef(IRMemLocation::Other));
    const bool WritesArgs = isModSet(ME.getModRef(IRMemLocation::ArgMem));
    for (unsigned N = 0; N < CB.arg_size(); ++N) {
      const Value *A = CB.getArgOperand(N);
      if (!A->getType()->isPointerTy() || CB.isByValArgument(N)) continue;
      use(A, [&](Fact::Use &U, const Place &) {
        U.Hands = true;
        U.Fills = WritesArgs && !CB.onlyReadsMemory(N);
        // One that writes nothing can only keep it in what it returns.
        U.Keeps = !CB.doesNotCapture(N) &&
                  (!CB.onlyReadsMemory() || CB.getType()->isPointerTy());
      });
    }
  }

  /// getFreedOperand knows C's functions only by an attribute, and the pass that
  /// adds it has not run at the first checkpoint.
  const Value *freed(const CallBase &CB) {
    if (const Value *P = getFreedOperand(&CB, &tli())) return P;
    const LibFunc Which = libFunc(CB);
    return Which == LibFunc_free || Which == LibFunc_realloc || Which == LibFunc_reallocf
               ? CB.getArgOperand(0) : nullptr;
  }

  LibFunc libFunc(const CallBase &CB) {
    const Function *Callee = CB.getCalledFunction();
    LibFunc Which;
    return Callee && !CB.isNoBuiltin() && tli().getLibFunc(*Callee, Which) && tli().has(Which)
               ? Which : NumLibFuncs;
  }

  /// Loads of one stack slot are one value here. A slot written in between is
  /// not noticed; the only use is to match a test of a length with the length.
  const Value *leaf(const Value *V) {
    if (const auto *LI = dyn_cast<LoadInst>(V))
      if (isPlainScalar(LI->getPointerOperand())) return LI->getPointerOperand();
    return V;
  }

  bool isEffectCall(const Instruction &I) const {
    const auto *CB = dyn_cast<CallBase>(&I);
    const Function *Callee = CB ? CB->getCalledFunction() : nullptr;
    return Callee && matchesSymbol(Callee->getName(), C.EffectSymbols);
  }

  TargetLibraryInfo &tli() {
    if (!Helpers.TLI) {
      Helpers.TLII =
          std::make_unique<TargetLibraryInfoImpl>(Triple(F.getParent()->getTargetTriple()));
      Helpers.TLI = std::make_unique<TargetLibraryInfo>(*Helpers.TLII);
    }
    return *Helpers.TLI;
  }

  const Function &F;
  const ExtractorConfig &C;
  const DataLayout &DL;
  const unsigned Depth; ///< of calls, from the unit to F
  Callees::Bodies &Helpers;
  // Node-based: an answer is still held while the next is being worked out.
  std::map<const Value *, Places> Known;
  std::map<const AllocaInst *, Kept> Slots;
  std::map<const Value *, Pointers> Stored;
  std::vector<ZeroWrite> Writes;
  DenseMap<const Instruction *, const ZeroWrite *> WriteAt;
  std::vector<Fact> Facts;
  std::vector<Way> Ways;
  bool HaveStored = false, HaveWrites = false, HaveFacts = false, HaveWays = false;
  std::unique_ptr<DominatorTree> DT;
  std::unique_ptr<LoopInfo> LI;
  std::unique_ptr<AssumptionCache> AC;
  std::unique_ptr<ScalarEvolution> SE;
};

/// Which ways through the unit the program can take, as far as its own flags say
/// so. In
///
///   int filled = 0;  if (a) { get_secret(key); filled = 1; }  ...  if (filled) wipe(key);
///
/// there is no way from get_secret round the wipe. Clang writes the same thing by
/// itself: a `return` out of an inner scope stores a number, runs the clean-up of
/// that scope, and switches on the number. Followed blindly, every such switch
/// leads from the ordinary end of the scope to the return.
///
/// A flag is a local that is only loaded and stored, or a phi, with a constant
/// among its values; or a condition that is tested more than once.
class Flags {
  Reader &R;
  const Function &F;
  DenseMap<const Value *, unsigned> Keys;
  /// The flags that something further on asks for, at the start of a block.
  DenseMap<const BasicBlock *, SmallBitVector> Live;

  /// What is known of a value: the numbers it can be, or nothing.
  struct Known {
    std::optional<ConstantRange> In;
    bool operator<(const Known &O) const {
      if (!In || !O.In) return !In && O.In;
      return In->getLower() != O.In->getLower() ? In->getLower().ult(O.In->getLower())
                                                : In->getUpper().ult(O.In->getUpper());
    }
  };
  using State = std::vector<Known>;
  State Now;
  /// What the counter of a loop can be in any round. A loop that ends at `++i == 3`
  /// does not say by itself that `i` was never 4.
  State Counts;
  /// The loads of flags in the block that is being gone through: the flag, as
  /// long as it has not been stored to since, and what it held.
  struct Load {
    std::optional<unsigned> Key;
    Known Held;
  };
  DenseMap<const Value *, Load> Loads;
  /// What the branch that is being taken says of a value that is no flag.
  std::pair<const Value *, Known> Said;

  std::optional<unsigned> key(const Value *V) const {
    auto It = Keys.find(V);
    return It == Keys.end() ? std::nullopt : std::optional<unsigned>(It->second);
  }

  static const Value *tested(const BasicBlock &BB) {
    const Instruction *T = BB.getTerminator();
    if (const auto *Br = dyn_cast<BranchInst>(T))
      return Br->isConditional() ? Br->getCondition() : nullptr;
    if (const auto *Sw = dyn_cast<SwitchInst>(T)) return Sw->getCondition();
    return nullptr;
  }

  /// `V` and everything it is computed from, no further than a phi or a load.
  static SmallVector<const Value *, 8> parts(const Value *V) {
    SmallVector<const Value *, 8> Out;
    if (V && !isa<Constant>(V)) Out.push_back(V);
    for (size_t N = 0; N < Out.size() && N < 32; ++N)
      if (Reader::computes(Out[N]))
        for (const Use &Op : cast<Instruction>(Out[N])->operands())
          if (!isa<Constant>(Op) && !llvm::is_contained(Out, Op)) Out.push_back(Op);
    return Out;
  }

  /// The slot a load reads, if it is a local that is only loaded and stored.
  const Value *slot(const Value *V) const {
    const auto *LI = dyn_cast<LoadInst>(V);
    return LI && R.isPlainScalar(LI->getPointerOperand()) ? LI->getPointerOperand() : nullptr;
  }

  void collect() {
    auto constant = [](const Value *V) { return isa<ConstantInt>(V); };
    DenseMap<const Value *, unsigned> Tests;
    SmallVector<const PHINode *, 8> Phis;
    SmallPtrSet<const Value *, 16> Seen;
    auto look = [&](const Value *V) {
      const auto *P = dyn_cast<PHINode>(V);
      if (P && P->getType()->isIntegerTy() && Seen.insert(P).second) Phis.push_back(P);
    };
    for (const BasicBlock &BB : F)
      for (const Value *V : parts(tested(BB))) {
        look(V);
        if (const Value *Slot = slot(V)) {
          if (llvm::any_of(Slot->users(), [&](const User *U) {
                return isa<StoreInst>(U) && constant(cast<StoreInst>(U)->getValueOperand());
              }))
            Keys.try_emplace(Slot, Keys.size());
        } else if (V->getType()->isIntegerTy(1) && !isa<PHINode>(V) && ++Tests[V] == 2) {
          Keys.try_emplace(V, Keys.size());
        }
      }
    for (size_t N = 0; N < Phis.size(); ++N) {
      for (const Value *In : Phis[N]->incoming_values()) look(In);
      if (llvm::any_of(Phis[N]->incoming_values(),
                       [&](const Value *In) { return constant(In) || isa<PHINode>(In); }))
        Keys.try_emplace(Phis[N], Keys.size());
    }
  }

  /// A number that is worked out anew each time round.
  static bool isCount(const Value *V) {
    return isa<BinaryOperator>(V) && !V->getType()->isIntegerTy(1);
  }

  void findCounts() {
    Counts.resize(Keys.size());
    for (const auto &[V, K] : Keys)
      if (const auto *P = dyn_cast<PHINode>(V); P && llvm::any_of(P->incoming_values(), isCount))
        Counts[K] = {R.counts(P)};
  }

  void findLive() {
    struct Sets { SmallBitVector Uses, Kills; };
    std::map<const BasicBlock *, Sets> At;
    const SmallBitVector None(Keys.size());
    for (const BasicBlock &BB : F) {
      Sets &S = At[&BB] = {None, None};
      Live[&BB] = None;
      auto uses = [&](const Value *V) {
        for (const Value *P : parts(V))
          if (auto K = key(slot(P) ? slot(P) : P)) S.Uses.set(*K);
      };
      uses(tested(BB));
      for (const BasicBlock *To : successors(&BB))
        for (const PHINode &P : To->phis())
          if (key(&P)) uses(P.getIncomingValueForBlock(&BB));
      for (const Instruction &I : BB) {
        const auto *SI = dyn_cast<StoreInst>(&I);
        auto K = key(SI ? SI->getPointerOperand() : &I);
        if (!K || isa<PHINode>(I)) continue;
        S.Kills.set(*K);
        if (!SI) S.Uses.reset(*K);
      }
    }
    for (bool Again = true; Again;) {
      Again = false;
      for (const BasicBlock *BB : post_order(&F)) {
        SmallBitVector Out = None;
        for (const BasicBlock *To : successors(BB)) {
          SmallBitVector In = Live[To];
          for (const PHINode &P : To->phis())
            if (auto K = key(&P)) In.reset(*K);
          Out |= In;
        }
        Out.reset(At[BB].Kills);
        Out |= At[BB].Uses;
        Again |= Out != Live[BB];
        Live[BB] = Out;
      }
    }
  }

  Known known(const Value *V) const {
    if (auto It = Loads.find(V); It != Loads.end()) return It->second.Held;
    if (auto K = key(V)) return Now[*K];
    return V == Said.first ? Said.second : Known();
  }

  /// What both say. They contradict each other only where the program never is.
  static Known both(const Known &A, const Known &B) {
    if (!A.In || !B.In) return A.In ? A : B;
    return {A.In->intersectWith(*B.In)};
  }

  static Known only(const Value *V) {
    const auto *C = dyn_cast_or_null<ConstantInt>(V);
    return C ? Known{ConstantRange(C->getValue())} : Known();
  }

  Constant *value(const Value *V) const {
    return R.fold(V, [&](const Value *P) -> Constant * {
      if (const Known K = known(P); K.In && K.In->isSingleElement())
        return ConstantInt::get(P->getContext(), *K.In->getSingleElement());
      const auto *Cmp = dyn_cast<ICmpInst>(P);
      const Known With = Cmp ? only(Cmp->getOperand(1)) : Known();
      const Known Of = With.In ? known(Cmp->getOperand(0)) : Known();
      if (!Of.In) return nullptr;
      for (const bool Is : {false, true})
        if (Of.In->icmp(Is ? Cmp->getPredicate() : Cmp->getInversePredicate(), *With.In))
          return ConstantInt::getBool(P->getContext(), Is);
      return nullptr;
    });
  }

  void pass(const Instruction &I) {
    if (const auto *SI = dyn_cast<StoreInst>(&I)) {
      if (auto K = key(SI->getPointerOperand())) {
        Now[*K] = only(SI->getValueOperand());
        for (auto &L : Loads)
          if (L.second.Key == K) L.second.Key = std::nullopt;
      }
    } else if (const Value *Slot = slot(&I)) {
      if (auto K = key(Slot)) Loads[&I] = {K, Now[*K]};
    } else if (auto K = key(&I); K && !isa<PHINode>(I)) {
      Now[*K] = {}; // computed anew
    }
  }

  /// `V` turned out to be one of these. A counter that has passed `i < 3` is neither
  /// 3 nor more than 2 when that is asked behind the loop.
  void learn(const Value *V, ConstantRange Is) {
    using namespace PatternMatch;
    Is = *both(known(V), {Is}).In;
    if (Is.isEmptySet()) return; // not a way that the program takes
    Said = {V, {Is}};
    if (auto K = key(V)) Now[*K] = {Is};
    if (auto It = Loads.find(V); It != Loads.end() && It->second.Key) Now[*It->second.Key] = {Is};
    if (const auto *Z = dyn_cast<ZExtInst>(V)) {
      const Value *From = Z->getOperand(0);
      const auto All = ConstantRange::getFull(From->getType()->getScalarSizeInBits());
      return learn(From, Is.intersectWith(All.zeroExtend(Is.getBitWidth())).truncate(All.getBitWidth()));
    }
    if (!V->getType()->isIntegerTy(1) || !Is.isSingleElement()) return;
    const bool True = Is.getSingleElement()->isOne();
    const Value *A, *B;
    if (match(V, m_Not(m_Value(A)))) return learn(A, ConstantRange(APInt(1, !True)));
    if (True ? match(V, m_LogicalAnd(m_Value(A), m_Value(B)))
             : match(V, m_LogicalOr(m_Value(A), m_Value(B)))) {
      learn(A, Is);
      learn(B, Is);
    }
    if (const auto *Cmp = dyn_cast<ICmpInst>(V))
      if (const Known With = only(Cmp->getOperand(1)); With.In)
        learn(Cmp->getOperand(0), ConstantRange::makeExactICmpRegion(
                                      True ? Cmp->getPredicate() : Cmp->getInversePredicate(),
                                      *With.In->getSingleElement()));
  }

  /// Go on to a successor. False if it is known that the program does not.
  bool take(const BasicBlock &BB, unsigned Number) {
    const Value *Cond = tested(BB);
    if (!Cond) return true;
    const auto *Is = dyn_cast_or_null<ConstantInt>(value(Cond));
    if (const auto *Sw = dyn_cast<SwitchInst>(BB.getTerminator())) {
      if (Is) return Sw->findCaseValue(Is)->getSuccessorIndex() == Number;
      for (const auto &Case : Sw->cases())
        if (Case.getSuccessorIndex() == Number)
          learn(Cond, *only(Case.getCaseValue()).In);
      return true;
    }
    // Even if it was known: the next round of a loop is told this much of its counter.
    learn(Cond, ConstantRange(APInt(1, Number == 0)));
    return !Is || Is->isZero() == (Number == 1);
  }

public:
  Flags(Reader &R) : R(R), F(R.unit()) {}

  /// Empty when no flag rules anything out.
  std::vector<Way> ways() {
    std::vector<Way> Out;
    collect();
    if (Keys.empty()) return Out;
    findLive();
    findCounts();

    std::vector<State> At;
    std::map<std::pair<const BasicBlock *, State>, unsigned> Index;
    auto way = [&](const BasicBlock *BB, const State &S) {
      const auto [It, New] = Index.try_emplace({BB, S}, Out.size());
      if (New) {
        Out.push_back({BB, {}});
        At.push_back(S);
      }
      return It->second;
    };
    way(&F.getEntryBlock(), State(Keys.size()));
    // More than this is not worth the time. Every way is then one the program can
    // take, which is what was assumed before there were flags.
    const size_t Most = 16 * F.size() + 64;
    for (size_t W = 0; W < Out.size(); ++W) {
      if (Out.size() > Most) return {};
      const BasicBlock &BB = *Out[W].BB;
      Now = At[W];
      Loads.clear();
      for (const Instruction &I : BB) pass(I);
      const State Here = Now;
      unsigned Number = 0;
      for (const BasicBlock *To : successors(&BB)) {
        const unsigned Is = Number++;
        Now = Here;
        Said = {};
        if (!take(BB, Is)) continue;
        State Next(Keys.size());
        for (const auto &[V, K] : Keys) {
          if (!Live[To][K]) continue;
          const auto *P = dyn_cast<PHINode>(V);
          if (!P || P->getParent() != To) {
            Next[K] = Now[K];
            continue;
          }
          // A count is not worked out: each round would be a way of its own.
          const Value *In = P->getIncomingValueForBlock(&BB);
          const Known Is = isCount(In) ? Known() : only(value(In));
          Next[K] = Is.In ? Is : both(known(In), Counts[K]);
        }
        const unsigned Then = way(To, Next);
        Out[W].Next.push_back({Is, Then});
      }
    }
    return Out;
  }
};

const std::vector<Way> &Reader::ways() {
  if (!HaveWays) {
    HaveWays = true;
    Ways = Flags(*this).ways();
  }
  return Ways;
}

/// One object in one unit at one checkpoint: what is put into it, what clears
/// it, where it ends, and which of the first can reach the last.
///
/// Bits are pieces of the object, twice: once for ending at a return and once
/// for leaving any other way (WipeScope::Ahead).
class Flow {
public:
  /// What is worked out about a step.
  struct Reading {
    /// What may be in the object before it; the same if a wipe that does not say how
    /// far it goes has left something of each piece; and as much of that as was not
    /// put in by something that Rules::Doubt names.
    SmallBitVector Found, Rest, Sure;
    /// What may be in the object after it and reach an end with no wipe on the
    /// way; as much of that as was put in by something that Rules::Follow names;
    /// and as much of that even if every MayClear clears. Where the object ends
    /// there is no after, and it is what the end finds there.
    SmallBitVector Open, Old, OldAnyway;
    /// The bits from which an end is reached with no wipe on the way, whether or
    /// not there can be anything in them, and the same if every MayClear clears.
    SmallBitVector Leaks, LeaksAnyway;
    /// The bits that are cleared on some way on from here.
    SmallBitVector Cleared;
    Reading &operator|=(const Reading &O) {
      for (auto Bits : {&Reading::Found, &Reading::Rest, &Reading::Sure, &Reading::Open, &Reading::Old,
                        &Reading::OldAnyway, &Reading::Leaks, &Reading::LeaksAnyway,
                        &Reading::Cleared})
        this->*Bits |= O.*Bits;
      return *this;
    }
  };
  struct Step : Reading {
    const Instruction *I = nullptr;
    const ZeroWrite *W = nullptr;
    const BasicBlock *BB = nullptr; ///< where it counts, and its place in there
    size_t At = 0;
    SmallBitVector Fills;
    SmallBitVector Clears;
    /// Bits that this may clear, in a form this file cannot read.
    SmallBitVector MayClear;
    /// Bits that this writes something else over. That is no wipe, but what was
    /// there is gone.
    SmallBitVector Replaces;
    bool Hands = false, Keeps = false, Opaque = false, Starts = false;
    /// The object is a pointer's, and it may address another one after this.
    bool Rebinds = false;
    /// It fills by a pointer of its own, not one that somebody kept or that may be
    /// into another object.
    bool Direct = false;
    bool Follow = false, Doubt = false; ///< what the Rules of that name say
    bool Ends = false, Returns = false, Stops = false;
    /// Open, with no regard for flags. Worked out at the first checkpoint only.
    SmallBitVector Loose;
    /// Something is in piece `P`, and this clears it.
    bool wipes(unsigned P) const { return Clears[P] && Rest[P]; }
    bool surelyWipes(unsigned P) const { return Clears[P] && Sure[P]; }
    bool loud() const { return Fills.any() || Ends || Returns || Stops || Starts; }
  };
  /// One side of a conditional branch, read like a step.
  struct Turn {
    const BranchInst *At;
    unsigned Side;
    SmallBitVector Found, Open, Old, OldAnyway, Loose;
    /// WipeScope::Taken::Refilled, without what Rules::Doubt names.
    SmallBitVector Refilled, RefilledLoose;
  };
  /// What depends on the first checkpoint, or on being it.
  struct Rules {
    function_ref<void(const ZeroWrite &, Step &)> Clear;
    function_ref<bool(const Instruction &)> IsStop;
    function_ref<bool(const Instruction &)> MayBeWipe;
    /// Is this one to follow on its own (Step::Old)?
    function_ref<bool(const Instruction &)> Follow;
    /// May it have come with a wipe, so that what it puts in proves nothing?
    function_ref<bool(const Instruction &)> Doubt;
    /// Look at Step::Replaces. At the first checkpoint it is left out, so that
    /// what only an overwrite stops is not held to be stopped later as well: an
    /// overwrite nobody reads may go, and no wipe is lost with it.
    bool Replacing;
    /// Reading::Found and Rest are all that is asked for.
    bool OnlyFound = false;
    /// The pieces that some wipe may clear just a part of.
    SmallBitVector Unsure = {};
  };

  Flow(Reader &R, const ObjectRef &O, const std::vector<Span> &Pieces, const Rules &Do)
      : R(R), O(O), Pieces(Pieces) {
    const unsigned N = Pieces.size();
    None.resize(2 * N);
    AtReturn = AtStop = None;
    AtReturn.set(0, N);
    AtStop.set(N, 2 * N);
    build(Do);
    keepers();
    for (Block &B : Blocks)
      for (Step &S : B.Steps)
        if (S.Fills.any()) {
          S.Follow = Do.Follow(*S.I);
          S.Doubt = Do.Doubt(*S.I);
        }
    settle();
    const bool Follow = !R.ways().empty();
    if (!Follow || !(Do.Replacing || Do.OnlyFound)) solve(Do);
    if (!Do.Replacing) {
      Start.Loose = Start.Leaks;
      for (Block &B : Blocks)
        for (Step &S : B.Steps) S.Loose = S.Open;
      for (Turn &T : Turns) {
        T.Loose = T.Open;
        T.RefilledLoose = T.Refilled;
      }
    }
    if (Follow) followFlags(Do);
  }

  /// Every step, and every source among them.
  template <typename Fn> void each(Fn Do) const {
    for (const Block &B : Blocks)
      for (const Step &S : B.Steps) Do(S);
  }
  template <typename Fn> bool any(Fn Is) const {
    return llvm::any_of(Blocks, [&](const Block &B) { return llvm::any_of(B.Steps, Is); });
  }
  /// What the object already held when the unit got it.
  Step Start;
  std::vector<Turn> Turns;
  /// The object does not outlive the unit, or may be known to nobody when it does.
  /// Nobody can see then whether its last wipe was done, which is what entitles a
  /// compiler to leave it out.
  bool dies() const {
    const auto *A = dyn_cast<Argument>(O.Base);
    return (!O.Pointee && (isa<AllocaInst>(O.Base) || R.allocates(O.Base) ||
                           (A && A->hasByValAttr()))) ||
           any([](const Step &S) { return S.Ends; });
  }

  /// Control passes `First` on every way to `Then`.
  bool dominates(const Step &First, const Step &Then) const {
    return First.BB == Then.BB ? First.At < Then.At
                               : R.domTree().properlyDominates(First.BB, Then.BB);
  }

  /// The innermost side of a branch that is taken on every way to `S`.
  std::pair<const BranchInst *, unsigned> behind(const Step &S) const {
    const DominatorTree &DT = R.domTree();
    for (const DomTreeNode *N = DT.getNode(S.BB)->getIDom(); N; N = N->getIDom())
      if (const BranchInst *Br = conditional(N->getBlock()))
        for (unsigned Side : {0, 1})
          if (DT.dominates(BasicBlockEdge(N->getBlock(), Br->getSuccessor(Side)), S.BB))
            return {Br, Side};
    return {nullptr, 0};
  }

private:
  /// What may be in the object somewhere: all of it, and Reading::Rest, Sure, Old and
  /// OldAnyway.
  struct Contents {
    SmallBitVector All, Rest, Sure, Old, OldAnyway;
    bool operator|=(const Contents &O) {
      bool More = false;
      for (auto Bits : {&Contents::All, &Contents::Rest, &Contents::Sure, &Contents::Old,
                        &Contents::OldAnyway}) {
        const SmallBitVector Was = this->*Bits;
        More |= (this->*Bits |= O.*Bits) != Was;
      }
      return More;
    }
  };
  struct Block {
    const BasicBlock *BB;
    std::vector<Step> Steps;
    /// Where it goes on, and which successors of BB those are.
    SmallVector<unsigned, 2> Next, Numbers;
    /// What it leaves in the object, and what of an object as it finds it would
    /// reach an end.
    Contents Out;
    SmallBitVector Leaks, LeaksAnyway, Cleared, Refilled;
  };

  static const BranchInst *conditional(const BasicBlock *BB) {
    const auto *Br = dyn_cast<BranchInst>(BB->getTerminator());
    return Br && Br->isConditional() && Br->getSuccessor(0) != Br->getSuccessor(1) ? Br : nullptr;
  }

  void solve(const Rules &Do) {
    fill(Do);
    if (Do.OnlyFound) return;
    Start.Leaks = leak(&Step::Leaks, &Block::Leaks, false);
    Start.LeaksAnyway = leak(&Step::LeaksAnyway, &Block::LeaksAnyway, true);
    Start.Cleared = backwards(&Step::Cleared, &Block::Cleared, None, None,
                              [](const Step &S, SmallBitVector &Live) { Live |= S.Clears; });
    if (!startsFull()) Start.Leaks = Start.LeaksAnyway = Start.Cleared = None;
    for (Block &B : Blocks)
      for (Step &S : B.Steps) {
        S.Open &= S.Leaks;
        S.Old &= S.Leaks;
        S.OldAnyway &= S.LeaksAnyway;
      }
    refill();
    takeTurns();
  }

  void takeTurns() {
    std::map<std::pair<const BranchInst *, unsigned>, size_t> Index;
    const std::vector<Turn> Before = std::move(Turns);
    Turns.clear();
    for (const Block &B : Blocks) {
      const BranchInst *Br = conditional(B.BB);
      for (size_t N = 0; Br && N < B.Next.size(); ++N) {
        const unsigned Side = B.Numbers[N];
        const auto [It, New] = Index.try_emplace({Br, Side}, Turns.size());
        if (New) Turns.push_back({Br, Side, None, None, None, None, None, None, None});
        Turn &T = Turns[It->second];
        const Block &To = Blocks[B.Next[N]];
        auto put = [](SmallBitVector &Into, SmallBitVector Bits, const SmallBitVector &And) {
          Into |= Bits &= And;
        };
        T.Found |= B.Out.All;
        T.Refilled |= To.Refilled;
        put(T.Open, B.Out.All, To.Leaks);
        put(T.Old, B.Out.Old, To.Leaks);
        put(T.OldAnyway, B.Out.OldAnyway, To.LeaksAnyway);
      }
    }
    for (const Turn &T : Before)
      if (auto It = Index.find({T.At, T.Side}); It != Index.end()) {
        Turns[It->second].Loose = T.Loose;
        Turns[It->second].RefilledLoose = T.RefilledLoose;
      }
  }

  /// The same with every block as often as there are ways to come to it. What the
  /// copies of one step say is put together again.
  void followFlags(const Rules &Do) {
    std::vector<Block> Once = std::move(Blocks);
    DenseMap<const BasicBlock *, unsigned> Index;
    for (size_t B = 0; B < Once.size(); ++B) Index[Once[B].BB] = B;
    Blocks.clear();
    for (const Way &W : R.ways()) {
      const Block &Of = Once[Index[W.BB]];
      Blocks.push_back({W.BB, Of.Steps, {}, {}, {}, {}, {}, {}, {}});
      for (const auto &[Number, To] : W.Next) {
        if (!llvm::is_contained(Of.Numbers, Number)) continue;
        Blocks.back().Next.push_back(To);
        Blocks.back().Numbers.push_back(Number);
      }
    }
    solve(Do);
    const Reading Nothing{None, None, None, None, None, None, None, None, None};
    for (Block &B : Once)
      for (Step &S : B.Steps) static_cast<Reading &>(S) = Nothing;
    for (const Block &B : Blocks) {
      std::vector<Step> &Into = Once[Index[B.BB]].Steps;
      for (size_t N = 0; N < Into.size(); ++N) Into[N] |= B.Steps[N];
    }
    Blocks = std::move(Once);
  }

  /// The object is there from the entry on, unless an instruction makes it.
  bool startsAtEntry() const { return O.Pointee || !isa<Instruction>(O.Base); }
  /// It holds something then. A pointer kept in a local addresses nothing yet.
  bool startsFull() const { return !(isa<AllocaInst>(O.Base) || R.allocates(O.Base)); }
  /// Somebody else knew the address first.
  bool startsShared() const {
    if (const auto *A = dyn_cast<Argument>(O.Base); A && !O.Pointee) return !A->hasByValAttr();
    return startsFull();
  }

  void build(const Rules &Do) {
    DenseMap<const BasicBlock *, unsigned> Index;
    ReversePostOrderTraversal<const Function *> RPO(&R.unit());
    for (const BasicBlock *BB : RPO) {
      Index[BB] = Blocks.size();
      Blocks.push_back({BB, {}, {}, {}, {}, {}, {}, {}, {}});
    }
    for (Block &B : Blocks) {
      const auto *Br = dyn_cast<BranchInst>(B.BB->getTerminator());
      unsigned N = 0;
      for (const BasicBlock *S : successors(B.BB)) {
        // On the way that is taken when its address is null there is no object.
        const bool Taken = N++ == 0;
        if (Br && Br->isConditional() && R.nothingThere(Br->getCondition(), Taken, O, nullptr))
          continue;
        B.Next.push_back(Index[S]);
        B.Numbers.push_back(N - 1);
      }
    }
    // An object that ends on a way that only leads to such a call, or out of the
    // unit by unwinding, ends the way that way does.
    std::vector<char> Comes(Blocks.size());
    for (size_t B = 0; B < Blocks.size(); ++B)
      Comes[B] = isa<ReturnInst>(Blocks[B].BB->getTerminator());
    for (bool Again = true; Again;) {
      Again = false;
      for (size_t B = Blocks.size(); B-- > 0;)
        if (!Comes[B] && llvm::any_of(Blocks[B].Next, [&](unsigned N) { return Comes[N]; }))
          Comes[B] = Again = true;
    }
    for (const Fact &T : R.facts()) {
      auto It = Index.find(T.I->getParent());
      if (It == Index.end()) continue; // unreachable
      Step S;
      S.I = T.I;
      S.Fills = S.Clears = S.MayClear = S.Replaces = None;
      S.Starts = !O.Pointee && T.I == O.Base && !isa<AllocaInst>(T.I);
      S.Opaque = T.Opaque && !S.Starts;
      bool Acts = S.Starts || S.Opaque;
      for (const Fact::Use &U : T.Uses) {
        // Something other than zeros in the slot of the pointer: it addresses memory
        // of somebody else from here on, with whatever is in there.
        if (O.Pointee && U.Fills && U.Object == ObjectRef{O.Base} &&
            U.Bytes.meets({O.At, O.At + 1})) {
          Acts = S.Keeps = S.Rebinds = true;
          S.Fills.set();
        }
        if (!(U.Object == O)) continue;
        Acts = true;
        if (U.Fills)
          for (unsigned P = 0; P < Pieces.size(); ++P)
            if (U.Bytes.meets(Pieces[P])) {
              set(S.Fills, P);
              if (Do.Replacing && U.Whole && U.Bytes.covers(Pieces[P])) set(S.Replaces, P);
            }
        S.Direct |= U.Fills && U.Sole;
        S.Keeps |= U.Keeps;
        S.Hands |= U.Hands;
        S.Ends |= U.Ends;
      }
      S.Returns = T.Returns || (S.Ends && Comes[It->second]);
      S.Stops = !S.Returns && (T.Stops || S.Ends) && Do.IsStop(*T.I);
      if (S.Hands && Do.MayBeWipe(*T.I)) S.MayClear.set();
      if (T.W) Do.Clear(*(S.W = T.W), S);
      S.Fills.reset(S.Clears); // a call that does both leaves it clear
      S.Opaque &= S.Clears.none() && !S.Ends;
      if (Acts || S.Returns || S.Stops || S.Clears.any() || S.MayClear.any())
        Blocks[It->second].Steps.push_back(std::move(S));
    }
  }

  void set(SmallBitVector &Bits, unsigned Piece) const {
    Bits.set(Piece);
    Bits.set(Piece + Pieces.size());
  }

  /// Once somebody may have kept the address, every call that writes memory it
  /// was not given can write the object.
  void keepers() {
    std::vector<char> In(Blocks.size());
    In[0] = startsAtEntry() && startsShared();
    for (bool Again = true; Again;) {
      Again = false;
      for (size_t B = 0; B < Blocks.size(); ++B) {
        bool Shared = In[B];
        for (Step &S : Blocks[B].Steps) {
          if (S.Starts) Shared = startsShared();
          if (S.Opaque && (Shared || S.Keeps)) S.Fills.set();
          Shared = (Shared || S.Keeps) && !S.Ends;
        }
        for (unsigned N : Blocks[B].Next)
          if (Shared && !In[N]) In[N] = Again = true;
      }
    }
  }

  /// A wipe that clears piece by piece, or only when its length is not zero,
  /// looks as if there were a way round it. What a variable-length clear turns
  /// into is a loop behind such a test, so it is counted as done where the loop,
  /// or the test, is entered.
  void settle() {
    std::vector<std::vector<Step>> Front(Blocks.size()), Back(Blocks.size());
    DenseMap<const BasicBlock *, size_t> Index;
    for (size_t B = 0; B < Blocks.size(); ++B) Index[Blocks[B].BB] = B;
    auto quiet = [&](const BasicBlock *BB) {
      auto It = Index.find(BB);
      return It == Index.end() || llvm::none_of(Blocks[It->second].Steps,
                                                [](const Step &S) { return S.loud(); });
    };
    for (size_t B = 0; B < Blocks.size(); ++B)
      for (size_t N = 0; N < Blocks[B].Steps.size(); ++N) {
        Step &S = Blocks[B].Steps[N];
        if (!S.W || S.Clears.none()) continue;
        Reader::Leaves Length;
        for (const ZeroWrite::Target &T : S.W->Targets)
          if (T.Object == O && T.Length) R.leaves(T.Length, Length);

        const BasicBlock *At = Blocks[B].BB, *Before = At->getSinglePredecessor();
        const Loop *Clearing = nullptr;
        if (Blocks.size() > 1)
          for (const Loop *L = R.loops().getLoopFor(At); L && llvm::all_of(L->blocks(), quiet);
               L = L->getParentLoop())
            Clearing = L;
        if (Clearing) {
          for (const BasicBlock *In : Clearing->blocks())
            if (const auto *Br = dyn_cast<BranchInst>(In->getTerminator());
                Br && Br->isConditional())
              R.leaves(Br->getCondition(), Length);
          At = Clearing->getHeader();
          Before = Clearing->getLoopPredecessor();
        } else if (std::any_of(Blocks[B].Steps.begin(), Blocks[B].Steps.begin() + N,
                               [](const Step &T) { return T.loud(); })) {
          Before = nullptr;
        }
        const BasicBlock *Test = nullptr;
        while (Before) {
          const auto *Br = dyn_cast<BranchInst>(Before->getTerminator());
          if (!Br) break;
          if (Br->isConditional()) {
            if (!R.nothingThere(Br->getCondition(), Br->getSuccessor(0) != At, O, &Length)) break;
            Test = Before;
          }
          if (!quiet(Before)) break;
          At = Before;
          Before = At->getSinglePredecessor();
        }
        if (!Test && !Clearing) continue;
        Step Moved = S;
        S.Clears.reset();
        if (Test) Back[Index[Test]].push_back(std::move(Moved));
        else Front[Index[Clearing->getHeader()]].push_back(std::move(Moved));
      }
    for (size_t B = 0; B < Blocks.size(); ++B) {
      std::vector<Step> &Steps = Blocks[B].Steps;
      Steps.insert(Steps.begin(), Front[B].begin(), Front[B].end());
      Steps.insert(Steps.end(), Back[B].begin(), Back[B].end());
      for (size_t N = 0; N < Steps.size(); ++N) {
        Steps[N].BB = Blocks[B].BB;
        Steps[N].At = N;
      }
    }
  }

  /// What may be in the object at each step. Open, Old and OldAnyway get all of
  /// it here; solve() takes out what cannot reach an end.
  void fill(const Rules &Do) {
    const Contents Empty{None, None, None, None, None};
    Contents Full = Empty;
    for (SmallBitVector *Bits : {&Full.All, &Full.Rest, &Full.Sure, &Full.Old, &Full.OldAnyway})
      Bits->set();

    std::vector<Contents> In(Blocks.size(), Empty);
    if (startsAtEntry() && startsFull()) In[0] = Full;
    for (bool Again = true; Again;) {
      Again = false;
      for (size_t B = 0; B < Blocks.size(); ++B) {
        Contents Is = In[B];
        for (Step &S : Blocks[B].Steps) {
          S.Found = Is.All;
          S.Rest = Is.Rest;
          S.Sure = Is.Sure;
          SmallBitVector Whole = S.Clears;
          for (unsigned P : Do.Unsure.set_bits()) Whole.reset(P), Whole.reset(P + Pieces.size());
          Contents Before = Is;
          // A helper that clears or fills what it frees does so before that.
          Before.All |= S.Fills;
          for (SmallBitVector *Bits : {&Before.All, &Before.Old, &Before.OldAnyway})
            Bits->reset(S.Clears);
          if (S.Starts || S.Ends) Is = S.Starts && startsFull() ? Full : Empty;
          for (SmallBitVector *Bits : {&Is.All, &Is.Rest, &Is.Sure, &Is.Old, &Is.OldAnyway}) {
            const bool Any = Bits == &Is.All || Bits == &Is.Rest;
            Bits->reset(Bits == &Is.Rest || Bits == &Is.Sure ? Whole : S.Clears);
            Bits->reset(S.Replaces);
            if (Bits == &Is.OldAnyway) Bits->reset(S.MayClear);
            if (S.Ends && !S.Rebinds) continue;
            if (Any || (Bits == &Is.Sure ? !S.Doubt : S.Follow)) *Bits |= S.Fills;
          }
          const Contents &At = S.Ends ? Before : Is;
          S.Open = At.All;
          S.Old = At.Old;
          S.OldAnyway = At.OldAnyway;
        }
        for (unsigned N : Blocks[B].Next) Again |= In[N] |= Is;
        Blocks[B].Out = std::move(Is);
      }
    }
  }

  /// From each step, the bits that reach an end. Returns the same for the point
  /// at which the object starts.
  SmallBitVector leak(SmallBitVector Step::*Out, SmallBitVector Block::*In, bool Lenient) {
    return backwards(Out, In, AtReturn, AtStop, [&](const Step &S, SmallBitVector &Live) {
      Live.reset(S.Clears);
      Live.reset(S.Replaces);
      if (Lenient) Live.reset(S.MayClear);
    });
  }

  /// What is put in at or after the start of each block and is still there at an
  /// end. Only by who is given the address: whether somebody has kept it, or which
  /// of two addresses it is, can depend on the way to a block that two ways share.
  void refill() {
    for (Block &B : Blocks) {
      B.Refilled = None;
      for (const Step &S : B.Steps)
        if (S.Direct && !S.Doubt) {
          SmallBitVector Bits = S.Fills;
          B.Refilled |= Bits &= S.Leaks;
        }
    }
    for (bool Again = true; Again;) {
      Again = false;
      for (size_t B = Blocks.size(); B-- > 0;)
        for (unsigned N : Blocks[B].Next) {
          const SmallBitVector Was = Blocks[B].Refilled;
          Blocks[B].Refilled |= Blocks[N].Refilled;
          Again |= Blocks[B].Refilled != Was;
        }
    }
  }

  template <typename Fn>
  SmallBitVector backwards(SmallBitVector Step::*Out, SmallBitVector Block::*In,
                           const SmallBitVector &Returning, const SmallBitVector &Stopping,
                           Fn Before) {
    for (Block &B : Blocks) B.*In = None;
    SmallBitVector FromStart = None;
    for (bool Again = true; Again;) {
      Again = false;
      for (size_t B = Blocks.size(); B-- > 0;) {
        SmallBitVector Live = None;
        for (unsigned N : Blocks[B].Next) Live |= Blocks[N].*In;
        for (Step &S : llvm::reverse(Blocks[B].Steps)) {
          // A new object from the same instruction is the end of the last one.
          if (S.Starts) FromStart |= Live;
          const SmallBitVector After = S.Ends && S.Rebinds ? Live : None;
          if (S.Returns || S.Starts) Live = Returning;
          if (S.Stops) Live = Stopping;
          S.*Out = Live;
          S.*Out |= After;
          Before(S, Live);
        }
        Again |= Blocks[B].*In != Live;
        Blocks[B].*In = std::move(Live);
      }
    }
    return startsAtEntry() ? Blocks[0].*In : FromStart;
  }

  Reader &R;
  const ObjectRef O;
  const std::vector<Span> &Pieces;
  SmallBitVector None, AtReturn, AtStop;
  std::vector<Block> Blocks;
};

} // namespace

static bool anyStop(const Instruction &) { return true; }
static bool no(const Instruction &) { return false; }
static std::vector<Span> cut(const std::vector<Span> &Within, const std::vector<Span> &Cuts);
static std::vector<Span> writtenIn(Reader &R, const ObjectRef &O);
static void clearsItsBytes(const ZeroWrite &W, const ObjectRef &O, const std::vector<Span> &Pieces,
                           Flow::Step &S);
static bool named(const ZeroWrite &W);

/// Can something that is put into it be there when the function returns?
bool Reader::leaves(const ObjectRef &O) {
  const std::vector<Span> Pieces = cut({extent(O)}, writtenIn(*this, O));
  const Flow Now(*this, O, Pieces,
                 {[&](const ZeroWrite &By, Flow::Step &S) { clearsItsBytes(By, O, Pieces, S); },
                  anyStop, no, no, no, true});
  return Now.any([&](const Flow::Step &S) {
    SmallBitVector Bits = S.Fills;
    Bits &= S.Open;
    for (unsigned P = 0; P < Pieces.size(); ++P)
      if (Bits[P]) return true;
    return false;
  });
}

void Reader::summarise(Helper &Out) {
  // Where a wipe is followed by something that fills a part again, the rest of it is
  // clean all the same: `memset(c, 0, sizeof *c); c->rounds = 10;`.
  struct State {
    ObjectRef Object;
    std::vector<Span> Pieces;
    std::vector<bool> Clean, Own;
  };
  std::deque<State> States;
  auto state = [&](const ObjectRef &O) -> const State & {
    for (const State &S : States)
      if (S.Object == O) return S;
    std::vector<Span> Cuts;
    for (const Fact &T : facts())
      for (const Fact::Use &U : T.Uses)
        if (U.Fills && U.Object == O) Cuts.push_back(U.Bytes);
    State S{O, cut(writtenIn(*this, O), Cuts), {}, {}};
    const Flow Now(*this, O, S.Pieces,
                   {[&](const ZeroWrite &W, Flow::Step &At) { clearsItsBytes(W, O, S.Pieces, At); },
                    anyStop, no, no, no, true});
    for (unsigned P = 0; P < S.Pieces.size(); ++P) {
      S.Clean.push_back(!Now.Start.Leaks[P] && !Now.any([&](const Flow::Step &At) {
        return At.Open[P] && At.Fills[P];
      }));
      S.Own.push_back(Now.any([&](const Flow::Step &At) { return At.Fills[P] && At.Cleared[P]; }));
    }
    States.push_back(std::move(S));
    return States.back();
  };
  for (const ZeroWrite &W : writes())
    for (const ZeroWrite::Target &T : W.Targets) {
      if (!asGiven({T.Object, 0})) continue; // nothing its caller knows
      const State &S = state(T.Object);
      auto add = [&](const Span &Bytes, bool Exact, bool Clean) {
        HelperWipe H;
        static_cast<Given &>(H) =
            *asGiven({T.Object, Bytes.Lo > -Far ? std::optional<int64_t>(Bytes.Lo) : std::nullopt});
        if (Exact) H.Length = Bytes.Hi - Bytes.Lo;
        else H.LengthArg = parameter(T.Length);
        H.Blind = W.Blind;
        H.ByStores = isa<StoreInst>(W.Inst) || W.ByHand;
        H.Named = named(W);
        H.Pinned = W.Pinned;
        H.Clean = Clean;
        for (unsigned P = 0; P < S.Pieces.size(); ++P)
          H.Own |= S.Own[P] && Bytes.meets(S.Pieces[P]);
        if (!llvm::is_contained(Out.Wipes, H)) Out.Wipes.push_back(H);
      };
      bool All = true;
      for (unsigned P = 0; P < S.Pieces.size(); ++P)
        All &= !T.Bytes.meets(S.Pieces[P]) || S.Clean[P];
      if (All || !T.Exact) {
        add(T.Bytes, T.Exact, All);
        continue;
      }
      for (unsigned P = 0; P < S.Pieces.size();) {
        const unsigned First = P;
        while (P < S.Pieces.size() && S.Clean[P] == S.Clean[First]) ++P;
        const Span Run{std::max(T.Bytes.Lo, S.Pieces[First].Lo), std::min(T.Bytes.Hi, S.Pieces[P - 1].Hi)};
        if (Run.Lo < Run.Hi) add(Run, true, S.Clean[First]);
      }
    }
  // Its own stack objects.
  SmallPtrSet<const Value *, 16> Filled, Cleared, Removable;
  for (const Fact &T : facts())
    for (const Fact::Use &U : T.Uses)
      if (U.Fills && !U.Object.Pointee) Filled.insert(U.Object.Base);
  for (const ZeroWrite &W : writes())
    for (const ZeroWrite::Target &T : W.Targets)
      if (!T.Object.Pointee) {
        Cleared.insert(T.Object.Base);
        if (named(W) && !W.Pinned) Removable.insert(T.Object.Base);
      }
  // The count grows with every way to come to a function. It is of no use above this.
  auto more = [](int64_t &To, int64_t By) { To = std::min<int64_t>(To + By, 1 << 20); };
  for (const Instruction &I : instructions(F)) {
    const auto *AI = dyn_cast<AllocaInst>(&I);
    const Span All = AI ? extent({AI}) : Span{0, Far};
    if (All.Hi < Far && Filled.contains(AI) && !isPlainScalar(AI)) {
      SameSize &Is = Out.Locals[All.Hi];
      if (!Cleared.contains(AI) || leaves({AI})) more(Is.Others, 1);
      else Is.Wiped |= Removable.contains(AI);
    }
    if (const Function *G = body(I))
      for (const auto &[Size, Of] : rest(*G).Locals) {
        Out.Locals[Size].Wiped |= Of.Wiped;
        more(Out.Locals[Size].Others, Of.Others);
      }
  }
  for (const Fact &T : facts()) {
    Out.Opaque |= T.Opaque;
    for (const Fact::Use &U : T.Uses) {
      if (!U.Fills && !U.Keeps && !U.Ends) continue;
      if (!U.Object.Pointee && (isa<AllocaInst>(U.Object.Base) || allocates(U.Object.Base)))
        continue; // its own
      const auto What =
          asGiven({U.Object, U.Bytes.Lo > -Far ? std::optional<int64_t>(U.Bytes.Lo) : std::nullopt});
      if (!What) {
        Out.Opaque |= U.Fills;
        continue;
      }
      auto add = [&](std::vector<Given> &To) {
        if (!llvm::is_contained(To, *What)) To.push_back(*What);
      };
      if (U.Fills) add(Out.Fills);
      if (U.Keeps) add(Out.Keeps);
      if (U.Ends) add(Out.Frees);
    }
  }
}

/// Cut `Within` at every bound in `Cuts`, in order, without the parts in no span
/// of `Within`.
static std::vector<Span> cut(const std::vector<Span> &Within, const std::vector<Span> &Cuts) {
  std::vector<int64_t> Bounds;
  for (const std::vector<Span> *From : {&Within, &Cuts})
    for (const Span &S : *From) {
      Bounds.push_back(S.Lo);
      Bounds.push_back(S.Hi);
    }
  llvm::sort(Bounds);
  Bounds.erase(std::unique(Bounds.begin(), Bounds.end()), Bounds.end());
  std::vector<Span> Out;
  for (size_t N = 1; N < Bounds.size(); ++N) {
    const Span S{Bounds[N - 1], Bounds[N]};
    if (llvm::any_of(Within, [&](const Span &W) { return W.covers(S); })) Out.push_back(S);
  }
  return Out;
}

static std::vector<Span> writtenIn(Reader &R, const ObjectRef &O) {
  std::vector<Span> Out;
  for (const ZeroWrite &W : R.writes())
    for (const ZeroWrite::Target &T : W.Targets)
      if (T.Object == O) Out.push_back(T.Bytes);
  return Out;
}

static void clearsItsBytes(const ZeroWrite &W, const ObjectRef &O, const std::vector<Span> &Pieces,
                           Flow::Step &S) {
  for (const ZeroWrite::Target &T : W.Targets)
    if (T.Object == O)
      for (unsigned P = 0; P < Pieces.size(); ++P)
        if (T.Bytes.covers(Pieces[P])) {
          S.Clears.set(P);
          S.Clears.set(P + Pieces.size());
        }
}

using WriteSet = SmallPtrSet<const Instruction *, 8>;

/// What has to be so for the program to take this side of a branch: a value is,
/// or is not, a constant. A pass that turns `!= 0` round changes neither.
struct Test {
  const Value *On;
  const Constant *Want;
  bool Is;
  bool operator<(const Test &O) const {
    return std::tie(On, Want, Is) < std::tie(O.On, O.Want, O.Is);
  }
};
static Test testOf(const BranchInst &Br, unsigned Side) {
  using namespace PatternMatch;
  const Value *On = Br.getCondition(), *Of;
  bool Is = Side == 0;
  while (true) {
    const auto *Cmp = dyn_cast<ICmpInst>(On);
    const auto *With = Cmp && Cmp->isEquality() ? dyn_cast<Constant>(Cmp->getOperand(1)) : nullptr;
    if (match(On, m_Not(m_Value(Of)))) {
      Is = !Is;
    } else if (With) {
      Is = Is == (Cmp->getPredicate() == ICmpInst::ICMP_EQ);
      Of = Cmp->getOperand(0);
      if (!With->isNullValue() || !match(Of, m_ZExt(m_Value(Of))) || !Of->getType()->isIntegerTy(1))
        return {Cmp->getOperand(0), With, Is};
      Is = !Is;
    } else {
      return {On, ConstantInt::getTrue(On->getType()), Is};
    }
    On = Of;
  }
}

/// The zero writes into `O` that find something there. The others are
/// initialisers, or clear what is clear already. `Named`: a wipe call acts on
/// `O`, and then a store of zero is a field being set. It is not held to stop
/// anything: it may go, and no wipe is lost with it. `Sure`: as in WipeScope::Object.
static WriteSet reachedIn(Reader &R, const ObjectRef &O, bool Named, bool Sure = false) {
  const std::vector<Span> Written = writtenIn(R, O), Pieces = cut(Written, {});
  SmallBitVector Unsure(Pieces.size());
  for (const ZeroWrite &W : R.writes())
    for (const ZeroWrite::Target &T : W.Targets)
      for (unsigned P = 0; P < Pieces.size(); ++P)
        if (T.Object == O && !T.Exact && T.Bytes.covers(Pieces[P])) Unsure.set(P);
  const Flow Now(R, O, Pieces,
                 {[&](const ZeroWrite &W, Flow::Step &S) {
                    if (Sure && W.Ambiguous) return;
                    if (!Named || !isa<StoreInst>(W.Inst)) clearsItsBytes(W, O, Pieces, S);
                  },
                  anyStop, no, no, no, false, true, Unsure});
  WriteSet Out;
  Now.each([&](const Flow::Step &S) {
    for (unsigned P = 0; P < Pieces.size(); ++P)
      if (S.wipes(P)) Out.insert(S.I);
  });
  return Out;
}

/// The objects that writes chosen by `Take` go into, in program order.
template <typename Fn>
static std::vector<ObjectRef> objectsOf(Reader &R, Fn Take) {
  std::vector<ObjectRef> Out;
  for (const ZeroWrite &W : R.writes())
    for (const ZeroWrite::Target &T : W.Targets)
      if (Take(W, T.Object) && !llvm::is_contained(Out, T.Object)) Out.push_back(T.Object);
  return Out;
}

/// A zero write that may be a wipe although no effect call site named its
/// object: a store into the unit's own memory or through a parameter. A memset
/// the policy does not name is left out at the first checkpoint, where a list
/// that names the wrong symbol has to read as ABSENT.
static bool byHand(Reader &R, const ZeroWrite &W, const ObjectRef &O) {
  if (W.ViaCallSite) return true;
  return !O.Pointee && (isa<AllocaInst>(O.Base) || isa<Argument>(O.Base)) &&
         !R.isPlainScalar(O.Base);
}

static bool named(const ZeroWrite &W) {
  return W.ViaCallSite || W.FromCall || (W.Within && !W.ByHand);
}

/// What the body of `F` does that this file has to recognise after inlining, with
/// what the functions do that it calls.
static void lookInto(const Function &F, WipeScope::Point &P) {
  SmallPtrSet<const Function *, 16> Seen{&F};
  SmallVector<const Function *, 16> Work{&F};
  auto writes = [&](const Value *To) { P.Writes |= !isa<AllocaInst>(getUnderlyingObject(To)); };
  while (!Work.empty())
    for (const Instruction &I : instructions(*Work.pop_back_val())) {
      if (isa<StoreInst>(I) && !asZeroStore(I)) writes(cast<StoreInst>(I).getPointerOperand());
      const auto *CB = dyn_cast<CallBase>(&I);
      if (!CB) continue;
      Function *Callee = CB->getCalledFunction();
      if (const auto *IA = dyn_cast<InlineAsm>(CB->getCalledOperand()))
        P.Writes |= !IA->getAsmString().empty();
      else
        P.Indirect |= !Callee;
      const auto *MS = dyn_cast<AnyMemSetInst>(CB);
      if (isa<AnyMemIntrinsic>(CB) && !(MS && isZero(MS->getValue())))
        writes(CB->getArgOperand(0));
      if (!Callee || Callee->isIntrinsic() || !Seen.insert(Callee).second) continue;
      P.Calls.emplace_back(Callee);
      if (!Callee->isDeclaration()) Work.push_back(Callee);
    }
}

WipeScope takeWipeScope(const Function &F, const ExtractorConfig &C) {
  using Basis = WipeScope::Basis;
  WipeScope Scope;
  Reader R(F, C, *Scope.Known->Read);
  WriteSet Stops;
  DenseMap<const Instruction *, size_t> Points;
  std::map<Test, size_t> Turns;
  for (const Fact &T : R.facts()) {
    const auto *CB = dyn_cast<CallBase>(T.I);
    Function *Callee = CB ? CB->getCalledFunction() : nullptr;
    Points[T.I] = Scope.Points.size();
    Scope.Points.push_back({WeakVH(const_cast<Instruction *>(T.I)), WeakVH(Callee),
                            T.I->getOpcode(), Callee && !Callee->isDeclaration(), {}});
    if (Scope.Points.back().HasBody) lookInto(*Callee, Scope.Points.back());
  }
  const std::vector<ZeroWrite> &Writes = R.writes();
  for (const ZeroWrite &W : Writes) {
    WipeScope::Write K;
    K.Inst = const_cast<Instruction *>(W.Inst);
    K.Point = Points.lookup(W.Inst);
    K.Blind = W.Blind;
    K.Ambiguous = W.Ambiguous;
    K.Pinned = W.Pinned;
    K.Wipe = W.Unplaced;
    if (W.Unplaced) Scope.By = Basis::WipedObjects;
    Scope.Unplaced |= W.Unplaced;
    Scope.Writes.push_back(K);
  }

  // What the policy names, unless all of it is initialisers.
  std::vector<ObjectRef> Objects =
      objectsOf(R, [](const ZeroWrite &W, const ObjectRef &) { return named(W); });
  std::vector<WriteSet> Reached;
  for (const ObjectRef &O : Objects) Reached.push_back(reachedIn(R, O, true));
  for (const ZeroWrite &W : Writes)
    if (named(W) && llvm::any_of(Reached, [&](const WriteSet &S) { return S.contains(W.Inst); }))
      Scope.By = Basis::WipedObjects;
  if (Scope.By == Basis::EveryZeroStore) {
    Objects = objectsOf(R, [&](const ZeroWrite &W, const ObjectRef &O) {
      return !W.Unnamed && byHand(R, W, O);
    });
    Reached.clear();
    for (const ObjectRef &O : Objects) Reached.push_back(reachedIn(R, O, false));
  }

  // A loop that clears a whole local, with something in it and nothing left in it in
  // the end, is a wipe of that local, whatever else a call is made for.
  const size_t ByCall = Scope.By == Basis::WipedObjects ? Objects.size() : 0;
  if (Scope.By == Basis::WipedObjects)
    for (const ObjectRef &O : objectsOf(R, [&](const ZeroWrite &W, const ObjectRef &O) {
           const Span All = R.extent(O);
           return (isa<StoreInst>(W.Inst) || W.ByHand) && !O.Pointee && isa<AllocaInst>(O.Base) &&
                  All.Lo == 0 && llvm::any_of(W.Targets, [&](const ZeroWrite::Target &T) {
                    return T.Object == O && !T.Exact && T.Bytes.covers(All);
                  });
         }))
      if (!llvm::is_contained(Objects, O) && !R.leaves(O)) {
        Objects.push_back(O);
        Reached.push_back(reachedIn(R, O, false));
      }

  auto take = [&](const ObjectRef &Is, const WriteSet &Reached, bool Sure, bool ByStores) {
    WipeScope::Object O;
    O.Sure = Sure;
    O.Base = ObjectHandle(Is.Base);
    O.Pointee = Is.Pointee;
    O.At = Is.At;
    if (Is.Pointee)
      for (const Instruction &I : instructions(F)) {
        if (!I.getType()->isPointerTy() || isa<GetElementPtrInst>(I)) continue;
        const Places &P = R.places(&I);
        if (P.size() == 1 && P[0].Object == Is && P[0].Offset)
          O.Names.emplace_back(ObjectHandle(&I), *P[0].Offset);
      }
    std::vector<Span> Wiped;
    for (size_t K = 0; K < Writes.size(); ++K) {
      const ZeroWrite &W = Writes[K];
      if (!Reached.contains(W.Inst) || W.Unnamed || (Sure && W.Ambiguous)) continue;
      if (!ByStores && !named(W)) continue;
      for (const ZeroWrite::Target &T : W.Targets)
        if (T.Object == Is) {
          O.Wipes.push_back({K, T.Bytes, T.Exact});
          Wiped.push_back(T.Bytes);
          Scope.Writes[K].Wipe = true;
        }
    }
    if (O.Wipes.empty()) return;
    // With nothing to name the object, `s.open = 0` is as likely a field being
    // set as a wipe. It counts, but only zeros that may cover the whole object
    // are held against the unit when they go.
    Span All = R.extent(Is);
    if (All.Lo < 0) All.Lo = 0;
    auto wiped = [&](const Span &S) {
      return llvm::any_of(Wiped, [&](const Span &W) { return W.covers(S); });
    };
    if (Scope.By == Basis::EveryZeroStore && !llvm::all_of(cut({All}, Wiped), wiped)) return;

    const std::vector<Span> Pieces = cut(Wiped, writtenIn(R, Is));
    for (const Span &S : Pieces)
      O.Pieces.push_back({S, llvm::none_of(O.Wipes, [&](const WipeScope::Cover &W) {
                            return !W.Exact && W.Bytes.covers(S);
                          })});
    SmallBitVector Unsure(Pieces.size());
    for (size_t P = 0; P < Pieces.size(); ++P) Unsure[P] = !O.Pieces[P].Exact;
    const Flow Now(R, Is, Pieces,
                   {[&](const ZeroWrite &W, Flow::Step &S) {
                      if (Sure && W.Ambiguous) return;
                      if (ByStores || !isa<StoreInst>(W.Inst)) clearsItsBytes(W, Is, Pieces, S);
                    },
                    anyStop, no, no, no, false, false, Unsure});
    O.OpenFromStart = O.Open = Now.Start.Leaks;
    O.LooseFromStart = O.Loose = Now.Start.Loose;
    O.ClearedFromStart = Now.Start.Cleared;
    O.Passes.resize(Pieces.size());
    // Where the program turns the same way at two places, the two are one here,
    // and nothing can reach an end from there if it cannot from either.
    std::map<Test, size_t> Taken;
    for (const Flow::Turn &T : Now.Turns) {
      const Test Is = testOf(*T.At, T.Side);
      const auto [Of, New] = Turns.try_emplace(Is, Scope.Turns.size());
      if (New) Scope.Turns.push_back({ObjectHandle(Is.On), Is.Want, Is.Is});
      const auto [It, First] = Taken.try_emplace(Is, O.Turns.size());
      if (First)
        O.Turns.push_back({Of->second, 0, T.Open, T.Loose, T.Found, T.Refilled, T.RefilledLoose});
      WipeScope::Taken &Into = O.Turns[It->second];
      Into.Branches++;
      Into.Open |= T.Open;
      Into.Loose |= T.Loose;
      Into.Found |= T.Found;
      Into.Refilled |= T.Refilled;
      Into.RefilledLoose |= T.RefilledLoose;
    }
    Now.each([&](const Flow::Step &S) {
      if (S.Fills.any() || !S.Open.all())
        O.Points.push_back(
            {Points.lookup(S.I), S.Open, S.Loose, S.Found, S.Fills, S.Cleared, S.Direct, S.Ends});
      SmallBitVector Open = S.Open, Loose = S.Loose;
      O.Open |= Open &= S.Fills;
      O.Loose |= Loose &= S.Fills;
      for (unsigned P = 0; P < Pieces.size(); ++P) O.Passes[P] += S.wipes(P);
      if (S.W)
        for (const ZeroWrite::Partial &T : S.W->Sometimes)
          if (T.Object == Is && (T.Own || S.Found.any()))
            O.Sometimes.push_back({Points.lookup(S.I), T.Bytes, T.Exact});
      if (S.Stops && Stops.insert(S.I).second)
        Scope.Stops.emplace_back(const_cast<Instruction *>(S.I));
      if (S.Clears.none()) return;
      WipeScope::Clear K{size_t(S.W - Writes.data()), S.Clears, S.Clears, {}, std::nullopt};
      K.Left = K.Reached &= S.Rest;
      K.Left.reset(S.Found);
      if (const auto [Br, Side] = Now.behind(S); Br)
        if (auto It = Taken.find(testOf(*Br, Side)); It != Taken.end()) K.Behind = It->second;
      O.Clears.push_back(std::move(K));
    });
    Scope.Objects.push_back(std::move(O));
  };
  for (size_t N = 0; N < Objects.size(); ++N) {
    take(Objects[N], Reached[N], false, N >= ByCall);
    if (llvm::any_of(Writes, [&](const ZeroWrite &W) {
          return W.Ambiguous && llvm::any_of(W.Targets, [&](const ZeroWrite::Target &T) {
                   return T.Object == Objects[N];
                 });
        }))
      take(Objects[N], reachedIn(R, Objects[N], N < ByCall, true), true, N >= ByCall);
  }
  for (const Instruction &I : instructions(F)) {
    if (isa<AllocaInst>(I)) Scope.Locals.emplace_back(const_cast<Instruction *>(&I));
    const Function *G = R.body(I);
    if (G) Scope.Inner.push_back({Points.lookup(&I), R.rest(*G).Locals});
  }
  return Scope;
}

namespace {
enum class Fate { Held, Undecided, Lost }; // the last is the worst

/// The scope, read at a later checkpoint.
struct Later {
  const WipeScope &Scope;
  Reader &R;
  /// What was there at the first checkpoint and still is.
  DenseMap<const Value *, size_t> Writes, Points;
  SmallPtrSet<const Value *, 4> Stops;
  /// The objects of the first checkpoint, as they are now. An object that is
  /// gone has no Base.
  std::vector<ObjectRef> Objects;

  Later(const WipeScope &Scope, Reader &R) : Scope(Scope), R(R) {
    for (size_t N = 0; N < Scope.Writes.size(); ++N)
      if (const Value *V = Scope.Writes[N].Inst) Writes[V] = N;
    for (size_t N = 0; N < Scope.Points.size(); ++N)
      if (const Value *V = Scope.Points[N].Inst) Points[V] = N;
    for (const WeakVH &V : Scope.Stops)
      if (V) Stops.insert(V);
  }
  Fate judge(const WipeScope::Object &O, const Place &Now, WriteSet &Counted, bool Sure = false);
  /// The pieces of `O` in which only pinned wipes found something. The program that
  /// comes out makes the calls that went in, on the ways it made them on, so that
  /// nothing can have opened there, whatever it looks like.
  SmallBitVector pinned(const WipeScope::Object &O) const {
    const unsigned M = O.Pieces.size();
    SmallBitVector Is(M), Not(M);
    for (const WipeScope::Clear &K : O.Clears)
      for (unsigned Bit : K.Reached.set_bits())
        (Scope.Writes[K.Write].Pinned ? Is : Not).set(Bit % M);
    return Is.reset(Not);
  }
  /// The same without the wipes that may be of another object. If they are all that
  /// answers for this one, nobody can say whether it is cleared.
  Fate withoutEither(const WipeScope::Object &O, const Place &Now) {
    WriteSet Counted;
    return judge(O, Now, Counted, true) == Fate::Held ? Fate::Held : Fate::Undecided;
  }
};
} // namespace

/// Has something changed, since the first checkpoint, about what can reach the
/// end of this object? `Counted` gets the zero writes that count for it. `Sure`: as
/// in WipeScope::Object.
Fate Later::judge(const WipeScope::Object &O, const Place &Now, WriteSet &Counted, bool Sure) {
  const ObjectRef &Is = Now.Object;
  const int64_t Moved = *Now.Offset;
  std::vector<Span> Was;
  for (const WipeScope::Piece &P : O.Pieces)
    Was.push_back({P.Bytes.Lo + Moved, P.Bytes.Hi + Moved});
  const std::vector<Span> Pieces = cut(Was, writtenIn(R, Is));
  const unsigned N = Pieces.size(), M = Was.size();
  std::vector<unsigned> Old; // the piece each was part of
  for (const Span &S : Pieces)
    Old.push_back(llvm::find_if(Was, [&](const Span &W) { return W.covers(S); }) - Was.begin());
  SmallBitVector Unsure(N);
  for (unsigned P = 0; P < N; ++P) Unsure[P] = !O.Pieces[Old[P]].Exact;
  auto old = [&](unsigned Bit) { return Bit < N ? Old[Bit] : Old[Bit - N] + M; };
  auto both = [&](SmallBitVector &Bits, unsigned P) { Bits.set(P); Bits.set(P + N); };

  bool Blind = false;
  SmallVector<size_t, 2> Either; // wipes of this object or another
  for (const WipeScope::Cover &W : O.Wipes) {
    Blind |= Scope.Writes[W.Write].Blind;
    if (Scope.Writes[W.Write].Ambiguous) Either.push_back(W.Write);
  }

  auto clear = [&](const ZeroWrite &W, Flow::Step &S) {
    auto Known = Writes.find(W.Inst);
    const bool New = Known == Writes.end();
    const bool Stores = isa<StoreInst>(W.Inst);
    if (Sure && W.Ambiguous) return;
    // A helper whose body cleared something, and clears nothing now.
    if (!New && W.HasBody && W.Blind && !Scope.Writes[Known->second].Blind) return;
    bool Exact = true, MayBe = false, Here = false, Loose = false;
    for (const ZeroWrite::Target &T : W.Targets) {
      if (!(T.Object == Is)) continue;
      Here = true;
      Exact &= T.Exact;
      for (unsigned P = 0; P < N; ++P) {
        if (!T.Bytes.meets(Pieces[P])) continue;
        Loose |= !O.Pieces[Old[P]].Exact;
        both(T.Exact && T.Bytes.covers(Pieces[P]) ? S.Clears : S.MayClear, P);
      }
    }
    // Where a wipe did not say how far it went, neither can we: a loop that is
    // a memset now is that wipe, and a store may be a part of it.
    if (Loose)
      for (unsigned P = 0; P < N; ++P)
        if (!O.Pieces[Old[P]].Exact) both(Stores && Exact ? S.MayClear : S.Clears, P);
    // A write of the first checkpoint clears what it cleared there: DSE shortens
    // a memset in place when a later write covers the rest. Only a loop's store
    // that is one byte of an unrolled loop now is down to that byte.
    if (!New && !(Stores && Exact))
      for (const WipeScope::Clear &K : O.Clears)
        if (K.Write == Known->second)
          for (unsigned B = 0; B < 2 * N; ++B)
            if (K.Bits[old(B)]) S.Clears.set(B);
    if (!New) return;
    // What a wipe may have become without our being able to say so: something in
    // a helper whose body could not be read, or a write of just one of the objects
    // its pointer could address. The wipe itself may still be there, in one of two
    // copies of the code behind a branch.
    if (Blind && !Here) MayBe = true;
    for (size_t K : Either)
      for (size_t X = 0; X < Scope.Objects.size(); ++X)
        for (const WipeScope::Cover &Other : Scope.Objects[X].Wipes)
          if (Other.Write == K && Objects[X].Base)
            MayBe |= llvm::any_of(W.Targets, [&](const ZeroWrite::Target &T) {
              return T.Object == Objects[X];
            });
    if (MayBe) S.MayClear.set();
  };
  DenseMap<size_t, const WipeScope::Ahead *> Ahead;
  for (const WipeScope::Ahead &K : O.Points) Ahead[K.Point] = &K;
  auto then = [&](const Instruction &I) -> const WipeScope::Ahead * {
    const auto Known = Points.find(&I);
    return Known == Points.end() ? nullptr : Ahead.lookup(Known->second);
  };
  auto calls = [](const Instruction &I) {
    const auto *CB = dyn_cast<CallBase>(&I);
    return CB ? CB->getCalledFunction() : nullptr;
  };
  auto alike = [&](const WipeScope::Point &P, const Instruction &I) {
    return P.Opcode == I.getOpcode() && P.Callee == calls(I);
  };
  // Can it have been in the body of this call, which is gone?
  auto within = [&](const WipeScope::Point &P, const Instruction &I) {
    if (!P.HasBody || P.Inst) return false;
    const Function *Callee = calls(I);
    if (!Callee || Callee->isIntrinsic()) return P.Writes || P.Indirect;
    return P.Indirect || llvm::any_of(P.Calls, [&](const WeakVH &C) { return C == Callee; });
  };
  // ... or in that of a wipe of this object?
  auto ofWipe = [&](const Instruction &I, function_ref<bool(const WipeScope::Clear &)> Of) {
    return llvm::any_of(O.Clears, [&](const WipeScope::Clear &K) {
      return Of(K) && within(Scope.Points[Scope.Writes[K.Write].Point], I);
    });
  };
  const Flow Then(R, Is, Pieces,
                  {clear, [&](const Instruction &I) { return Stops.contains(&I); },
                   [&](const Instruction &I) { return Blind && !Points.contains(&I); },
                   [&](const Instruction &I) {
                     const WipeScope::Ahead *K = then(I);
                     return K && K->Fills.any();
                   },
                   [&](const Instruction &I) {
                     return !Points.contains(&I) &&
                            ofWipe(I, [](const WipeScope::Clear &) { return true; });
                   },
                   true, false, Unsure});

  // A strcpy() that is a memcpy now says how far it goes, and a wipe ahead of it is
  // dead as far as that. When it goes, the copy finds what it had cleared, and does
  // away with it. It may be such a copy if all that is gone and wrote here found
  // nothing.
  auto replaces = [&](const Flow::Step &S, unsigned P) {
    if (!S.Replaces[P] || !S.Found[P] || Points.contains(S.I)) return false;
    bool Any = false;
    for (const WipeScope::Ahead &K : O.Points)
      if (K.Fills[Old[P]] && !Scope.Points[K.Point].Inst) {
        if (K.Found[Old[P]]) return false;
        Any = true;
      }
    return Any;
  };
  // How often each piece is cleared, or written over like that, with something in it
  // that did not come with a wipe; and how often at all, counting the wipes of the
  // first checkpoint that find nothing now.
  std::vector<int64_t> Passes(N), Any(N);
  bool MayBeWiped = false, MadeOne = false;
  Then.each([&](const Flow::Step &S) {
    MayBeWiped |= S.MayClear.any();
    const auto Known = Writes.find(S.I);
    const bool New = Known == Writes.end(), Wiped = !New && Scope.Writes[Known->second].Wipe;
    MadeOne |= S.W && S.W->Ambiguous && S.Clears.any() &&
               (New || !Scope.Writes[Known->second].Ambiguous);
    for (unsigned P = 0; P < N; ++P) {
      const bool Over = replaces(S, P);
      Passes[P] += ((New || Wiped) && S.surelyWipes(P)) || Over;
      Any[P] += (New ? S.wipes(P) : Wiped && S.Clears[P]) || Over;
    }
  });
  auto missing = [&](unsigned Bit) { return Passes[Bit % N] < O.Passes[Old[Bit % N]]; };
  Fate Out = Fate::Held;
  auto worse = [&](Fate Is) { Out = std::max(Out, Is); };
  // A helper that clears it on some ways only, which ones its caller cannot know: if it
  // was inlined, that wipe is one more than there were. Where nothing reaches an end as
  // it is, nobody misses it.
  std::vector<int64_t> More(N);
  SmallBitVector Reaches(N);
  Then.each([&](const Flow::Step &S) {
    for (unsigned B : S.Open.set_bits()) Reaches.set(B % N);
  });
  for (const WipeScope::Partial &K : O.Sometimes) {
    const Span Bytes{K.Bytes.Lo + Moved, K.Bytes.Hi + Moved};
    SmallBitVector Of = Reaches;
    for (unsigned P : Reaches.set_bits())
      if (!Bytes.meets(Pieces[P])) Of.reset(P);
    if (Of.none()) continue;
    if (const Value *V = Scope.Points[K.Point].Inst) {
      const ZeroWrite *W = R.writeAt(cast<Instruction>(V));
      if (!W || W->Sometimes.empty()) worse(Fate::Undecided);
      continue;
    }
    bool Any = false;
    for (unsigned P : Of.set_bits()) {
      More[P] += K.Exact;
      Any |= Passes[P] > O.Passes[Old[P]];
    }
    if (!K.Exact && !Any) worse(Fate::Undecided);
  }
  for (unsigned P = 0; P < N; ++P)
    if (More[P] && Passes[P] < O.Passes[Old[P]] + More[P]) worse(Fate::Undecided);
  const Fate Unwiped = MayBeWiped ? Fate::Undecided : Fate::Lost;
  // Something reaches an end uncleared. That is nothing new if it was open before.
  // If only a flag of the unit's own kept it from the end, a pass may have put the
  // flag in a form that Flags does not know, and as long as every wipe is there
  // nobody can say.
  auto flagged = [&](const SmallBitVector &Loose, unsigned Bit) {
    return Loose[old(Bit)] && !missing(Bit);
  };
  auto opened = [&](const SmallBitVector &Open, const SmallBitVector &Loose, unsigned Bit,
                    Fate Is) {
    if (!Open[old(Bit)]) worse(flagged(Loose, Bit) ? Fate::Undecided : Is);
  };
  // A wipe of memory that outlives the unit can be moved, or made one with
  // another, but not left out. If one is there still, that is all.
  SmallBitVector Judged(2 * N, Then.dies());
  const SmallBitVector Pinned = pinned(O);
  for (unsigned B = 0; B < 2 * N; ++B) {
    if (missing(B) && Passes[B % N] == 0) Judged.set(B);
    if (Pinned[Old[B % N]]) Judged.reset(B);
  }

  // What is in the object on this side of a branch could not reach an end
  // uncleared, and now something can that was there to be put in at the first
  // checkpoint. If nothing was in it yet, the side says nothing: a call that is
  // made on both sides moves in front of the branch.
  struct Side {
    SmallBitVector Open, Loose, Found, Refilled, RefilledLoose; // as it was
    SmallBitVector Old, OldAnyway, New;                         // as it is
    unsigned Were = 0, Are = 0; ///< how many branches have it
    Side(unsigned Then, unsigned Now)
        : Open(Then), Loose(Then), Found(Then, true), Refilled(Then), RefilledLoose(Then),
          Old(Now), OldAnyway(Now), New(Now) {}
  };
  std::map<Test, Side> Sides;
  auto side = [&](const WipeScope::Taken &K) {
    const WipeScope::Turn &T = Scope.Turns[K.Turn];
    return Sides.find({T.On.get(), T.Want, T.Is});
  };
  for (const Flow::Turn &T : Then.Turns) {
    Side &S = Sides.try_emplace(testOf(*T.At, T.Side), 2 * M, 2 * N).first->second;
    S.Old |= T.Old;
    S.OldAnyway |= T.OldAnyway;
    S.New |= T.Refilled;
    S.Are++;
  }
  for (const WipeScope::Taken &K : O.Turns)
    if (auto It = side(K); It != Sides.end()) {
      It->second.Open |= K.Open;
      It->second.Loose |= K.Loose;
      It->second.Found &= K.Found;
      It->second.Refilled |= K.Refilled;
      It->second.RefilledLoose |= K.RefilledLoose;
      It->second.Were += K.Branches;
    }
  // `n > 0` can become `n < 1` in place, or `a && b` its opposite, and the branches
  // on it are turned round with it. The two sides have changed places then.
  auto swapped = [&](const Test &T, SmallBitVector Side::*Was, SmallBitVector Side::*Is,
                     unsigned Bit) {
    if (!T.On->getType()->isIntegerTy(1)) return false; // it is what it was
    const auto Other = Sides.find({T.On, T.Want, !T.Is});
    return Other != Sides.end() && (Other->second.*Was)[old(Bit)] && !(Other->second.*Is)[Bit];
  };
  // So it looks, that is, and only a comparison is as good as known to be turned.
  auto turned = [&](const Test &T, unsigned Bit) {
    if (missing(Bit) || !isa<CmpInst>(T.On)) worse(Fate::Undecided);
  };
  for (const WipeScope::Taken &K : O.Turns)
    if (auto It = side(K); It != Sides.end()) {
      const Side &S = It->second;
      for (unsigned B : S.Old.set_bits())
        if (Judged[B] && S.Found[old(B)]) {
          if (swapped(It->first, &Side::Open, &Side::Old, B)) turned(It->first, B);
          else opened(S.Open, S.Loose, B, S.OldAnyway[B] ? Fate::Lost : Fate::Undecided);
        }
      // Nor could what was put in further on.
      for (unsigned B : S.New.set_bits())
        if (Judged[B]) {
          if (swapped(It->first, &Side::Refilled, &Side::New, B)) turned(It->first, B);
          else opened(S.Refilled, S.RefilledLoose, B, Unwiped);
        }
    }
  // In a loop that was unrolled the calls that are tested are copies. If one side of
  // the call a copy is like was closed, and has no wipe ahead at all now, that side
  // was opened. A call that may have been in the body of another is no copy.
  using Kind = std::tuple<unsigned, const Function *, bool>;
  auto kind = [&](const Flow::Step &S) { return Kind(S.I->getOpcode(), calls(*S.I), S.Direct); };
  std::map<Kind, SmallBitVector> ClosedFor;
  auto closed = [&](const Flow::Step &S) -> const SmallBitVector & {
    const auto [It, New] = ClosedFor.try_emplace(kind(S), 2 * M);
    if (!New ||
        llvm::any_of(Scope.Points, [&](const WipeScope::Point &P) { return within(P, *S.I); }))
      return It->second;
    std::map<std::pair<const Constant *, bool>, SmallBitVector> Closed;
    for (const WipeScope::Taken &K : O.Turns) {
      const WipeScope::Turn &T = Scope.Turns[K.Turn];
      const auto Of = Points.find(T.On.get());
      if (Of == Points.end() || !alike(Scope.Points[Of->second], *S.I)) continue;
      SmallBitVector Bits = K.Found;
      Bits.reset(K.Open);
      Bits.reset(K.Loose);
      Closed.try_emplace({T.Want, T.Is}, Bits).first->second &= Bits;
    }
    for (const auto &[Test, Bits] : Closed) It->second |= Bits;
    return It->second;
  };
  Then.each([&](const Flow::Step &S) {
    if (!isa<CallBase>(S.I) || Points.contains(S.I) || S.Open.none()) return;
    const SmallBitVector &Was = closed(S);
    for (unsigned B : S.Open.set_bits())
      if (Judged[B] && !S.Cleared[B] && Was[old(B)]) worse(Unwiped);
  });
  // A wipe is gone, and what is above does not say that every way it was on has
  // one still: they were made one, then. It says so of the side of the branch that
  // the wipe was behind, if the branch is there. Where there are fewer that test
  // the same, it may be the other one: two loads of a counter are one value now.
  enum Why { Explained, FewerBranches, Unexplained };
  auto explain = [&](unsigned Bit) {
    Why Is = Explained;
    for (const WipeScope::Clear &K : O.Clears) {
      if (!K.Reached[old(Bit)] || Scope.Writes[K.Write].Inst) continue;
      const auto It = K.Behind ? side(O.Turns[*K.Behind]) : Sides.end();
      if (It == Sides.end() || !It->second.Found[old(Bit)] || It->second.Open[old(Bit)] ||
          swapped(It->first, &Side::Open, &Side::Old, Bit))
        return Unexplained;
      if (It->second.Are < It->second.Were) Is = FewerBranches;
    }
    return Is;
  };
  for (const WipeScope::Clear &K : O.Clears)
    for (unsigned B = 0; B < 2 * N && !Scope.Writes[K.Write].Inst; ++B)
      if (K.Left[old(B)] && Judged[B] && missing(B)) worse(Fate::Undecided);
  // Has it come with a wipe? A helper clears the buffer and then hands it to
  // munlock(), or to a log. Then the wipe it came with is in front of it, or
  // what was there to clear is gone altogether.
  auto came = [&](const Flow::Step &S, unsigned Bit) {
    if (S.Old[Bit]) return false;
    return ofWipe(*S.I, [&](const WipeScope::Clear &K) { return K.Bits[old(Bit)]; }) &&
           (!S.Found[Bit] || Then.any([&](const Flow::Step &W) {
             return W.W && W.Clears[Bit] && !Writes.contains(W.I) && Then.dominates(W, S);
           }));
  };
  // The steps of the first checkpoint that a step of now may be a copy of, or have come
  // with: one that is alike, or a call that is gone and may have had it in its
  // body. In the bits of then, of those among them that put something in.
  struct Before {
    SmallBitVector From, Copy, Open, Shut, Loose, Uncleared, NotFirst;
  };
  std::map<Kind, Before> Likes;
  auto like = [&](const Flow::Step &S) -> const Before & {
    const SmallBitVector No(2 * M);
    const auto [It, New] = Likes.try_emplace(kind(S), Before{No, No, No, No, No, No, No});
    for (size_t N = 0; New && N < O.Points.size(); ++N) {
      const WipeScope::Ahead &K = O.Points[N];
      const WipeScope::Point &P = Scope.Points[K.Point];
      if (K.Fills.none() || (S.Direct && !K.Direct)) continue;
      const bool Alike = alike(P, *S.I);
      if (!Alike && !within(P, *S.I)) continue;
      Before &Of = It->second;
      auto add = [&](SmallBitVector &To, const SmallBitVector *And, const SmallBitVector *Not) {
        SmallBitVector Bits = K.Fills;
        if (And) Bits &= *And;
        if (Not) Bits.reset(*Not);
        To |= Bits;
      };
      add(Of.From, nullptr, nullptr);
      if (P.Inst && Alike) add(Of.Copy, nullptr, nullptr);
      add(Of.Open, &K.Open, nullptr);
      add(Of.Shut, nullptr, &K.Open);
      add(Of.Loose, &K.Loose, nullptr);
      add(Of.Uncleared, nullptr, &K.Cleared);
      if (P.Inst || P.Calls.empty() || P.Calls.front() != calls(*S.I))
        add(Of.NotFirst, nullptr, nullptr);
    }
    return It->second;
  };
  // Those that are alike, the ones among them that are gone, how many there are now, and
  // what of the object the copies of them have a wipe ahead for.
  struct Same {
    std::vector<const WipeScope::Ahead *> Then, Gone;
    unsigned Now = 0;
    SmallBitVector Cleared;
  };
  std::map<std::pair<unsigned, const Value *>, Same> Sames;
  for (const WipeScope::Ahead &K : O.Points) {
    const WipeScope::Point &P = Scope.Points[K.Point];
    Same &Of = Sames[{P.Opcode, P.Callee}];
    Of.Then.push_back(&K);
    if (!P.Inst) Of.Gone.push_back(&K);
  }
  for (const WipeScope::Point &P : Scope.Points)
    if (P.Inst) Sames[{P.Opcode, P.Callee}].Now++;
  Then.each([&](const Flow::Step &S) {
    if (Points.contains(S.I)) return;
    Same &Of = Sames[{S.I->getOpcode(), calls(*S.I)}];
    Of.Cleared.resize(2 * N);
    Of.Cleared |= S.Cleared;
  });

  Then.each([&](const Flow::Step &S) {
    SmallBitVector Bits = S.Leaks;
    Bits &= S.Fills;
    if (const WipeScope::Ahead *K = then(*S.I)) {
      Bits &= Judged;
      const Same &Alike = Sames[{S.I->getOpcode(), calls(*S.I)}];
      // Two calls that were alike, one on each side of a test, may be one now, and
      // this one stand for both. It does if it is the only one left, and a call that
      // no pass can leave out.
      auto merged = [&](function_ref<bool(const WipeScope::Ahead &)> Is) {
        return llvm::any_of(Alike.Gone, [&](const WipeScope::Ahead *Other) { return Is(*Other); });
      };
      // Nothing could come through here and reach an end uncleared, and now
      // something can that was there to be put in at the first checkpoint.
      for (unsigned B : S.Old.set_bits()) {
        if (!Judged[B]) continue;
        if (!merged([&](const WipeScope::Ahead &Other) {
              return Other.Open[old(B)] && Other.Ends == K->Ends;
            }))
          opened(K->Open, K->Loose, B, S.OldAnyway[B] ? Fate::Lost : Fate::Undecided);
      }
      // Something could already, and was cleared on another way. No wipe may be
      // missing and yet none be ahead of this one any more: a block that is on
      // two ways is copied, and the wipe left out of one of the copies. Or this
      // call was copied, and what is left here never had one ahead. The copy is of
      // this one if no other was like it.
      for (unsigned B : Bits.set_bits()) {
        if (!K->Cleared[old(B)] && !(missing(B) && merged([&](const WipeScope::Ahead &Other) {
              return Other.Fills[old(B)] && Other.Cleared[old(B)];
            })))
          continue;
        const Function *Callee = calls(*S.I);
        const bool Both = Callee && !Callee->isIntrinsic() &&
                          Alike.Now == unsigned(alike(Scope.Points[K->Point], *S.I));
        const bool Copied = !Alike.Cleared.empty() && Alike.Cleared[B] &&
                            llvm::none_of(Alike.Then, [&](const WipeScope::Ahead *Other) {
                              return Other != K && Other->Fills[old(B)];
                            });
        if (missing(B) ? explain(B) != Explained : !S.Cleared[B] && !Copied)
          worse((K->Cleared[old(B)] || Both) && missing(B) && !S.Cleared[B] &&
                        explain(B) == Unexplained
                    ? Unwiped
                    : Fate::Undecided);
      }
      return;
    }

    // Something new is put in: a call or a store that was inlined or cloned. Or
    // it was there, and only now can be seen to act on this object: v.data()
    // was a call that returned some pointer.
    const bool New = !Points.contains(S.I);
    for (unsigned B : Bits.set_bits()) {
      if (New && came(S, B)) continue;
      if (!Judged[B]) continue;
      if (Any[B % N] == 0 && O.Passes[Old[B % N]] > 0) worse(Unwiped);
      // It may be a copy of a call that is alike, or was in the body of one that
      // is gone. If something could get from there to an end before, there is
      // nothing to explain as long as no wipe is missing. If it may as well be a
      // copy of one from which nothing could, or that only a flag kept from the
      // end, that is no answer: an unrolled loop makes up for a wipe that is gone.
      // It is let pass for a call that can only have kept the address, such as a
      // log on every way out.
      const Before *Of = New && like(S).From[old(B)] ? &like(S) : nullptr;
      const bool Open = Of ? Of->Open[old(B)] : O.Open[old(B)] || !New;
      const bool Loose = Open || flagged(Of ? Of->Loose : O.Loose, B);
      // All of those had a wipe ahead, and this has none. That is so in the last
      // round of any loop that is unrolled. It is not for the first call in a
      // helper, nor for a copy if a wipe is gone too: the copies of another one
      // make up the number then.
      const bool Bare =
          Of && !Of->Uncleared[old(B)] && !S.Cleared[B] &&
          (!Of->NotFirst[old(B)] ||
           (Of->Copy[old(B)] && S.Direct && explain(B) == Unexplained));
      const bool Held = Open && !(Of && Of->Shut[old(B)] && S.Direct) && !missing(B);
      if (Held && !Bare) continue;
      const bool Told = New ? !Loose : Passes[B % N] == 0;
      worse(!Told || S.MayClear[B] || !S.LeaksAnyway[B] ? Fate::Undecided : Fate::Lost);
    }
  });
  for (unsigned B : Then.Start.Leaks.set_bits()) {
    if (!Judged[B]) continue;
    opened(O.OpenFromStart, O.LooseFromStart, B,
           Then.Start.LeaksAnyway[B] ? Fate::Lost : Fate::Undecided);
    if (O.ClearedFromStart[old(B)] && !Then.Start.Cleared[B]) worse(Unwiped);
  }

  // A wipe that nothing reaches any more is still a wipe. A new zero write that
  // nothing reaches is one if nothing was lost and no other write clears the bytes.
  Then.each([&](const Flow::Step &S) {
    if (!S.W || S.Clears.none()) return;
    const auto Known = Writes.find(S.I);
    bool Wipes = Known != Writes.end() && Scope.Writes[Known->second].Wipe;
    for (unsigned P = 0; P < N && Known == Writes.end(); ++P)
      Wipes |= S.wipes(P) || (S.Clears[P] && Any[P] == 0 && Out == Fate::Held);
    if (Wipes) Counted.insert(S.I);
  });
  // The wipes of two objects, on the two sides of a branch, can be made one of
  // either. It vouches for both as long as no wipe is missing.
  for (unsigned P = 0; P < N && MadeOne && !Sure; ++P)
    if (missing(P)) return std::max(Out, withoutEither(O, Now));
  return Out;
}

/// The wipe extractor's half of collectFacts, once the unit has a scope.
static void collectWipe(const Function &F, const ExtractorConfig &C, const WipeScope &Scope,
                        UnitFacts &U) {
  using Basis = WipeScope::Basis;
  Reader R(F, C, *Scope.Known->Read);
  Later L(Scope, R);
  U.Basis = basisName(Scope.By);

  auto here = [&](const ObjectHandle &H) -> const Value * {
    const Value *V = H.get();
    const auto *I = dyn_cast_or_null<Instruction>(V);
    const auto *A = dyn_cast_or_null<Argument>(V);
    return (I && I->getFunction() != &F) || (A && A->getParent() != &F) ? nullptr : V;
  };
  std::vector<std::optional<Place>> Now;
  U.WipedObjectsGone = !Scope.Objects.empty();
  for (const WipeScope::Object &O : Scope.Objects) {
    Places At;
    for (const auto &[Name, By] : O.Names)
      if (const Value *V = here(Name))
        for (Place P : R.places(V)) {
          if (P.Offset) *P.Offset -= By;
          if (!llvm::any_of(At, [&](const Place &Q) {
                return Q.Object == P.Object && Q.Offset == P.Offset;
              }))
            At.push_back(P);
        }
    const Value *Base = here(O.Base);
    if (Base && At.empty()) {
      // The handle may by now stand for a pointer into the object, or for one
      // that was loaded and is known now.
      At = R.places(Base);
      if (O.Pointee) At = R.pointees(At, O.At, nullptr);
    }
    // One that is found where it was is itself, whatever else its pointer may address
    // when a loop comes round to it.
    const ObjectRef Was{Base, O.Pointee, O.At};
    if (llvm::any_of(At, [&](const Place &P) { return P.Object == Was; })) At = {Place{Was, 0}};
    U.WipedObjectsGone &= At.empty();
    const bool One = At.size() == 1 && At[0].Offset;
    Now.push_back(One ? std::optional<Place>(At[0]) : std::nullopt);
    L.Objects.push_back(One ? At[0].Object : ObjectRef());
    if (!O.Sure && !At.empty() && !One && !L.pinned(O).all()) U.WipedObjectsUndecided++;
  }

  // A pinned wipe that is still there is still a wipe, whether or not its object can
  // be made out.
  WriteSet Counted;
  bool Held = false;
  for (const WipeScope::Write &W : Scope.Writes)
    if (const Value *V = W.Inst; V && W.Pinned && W.Wipe) {
      Counted.insert(cast<Instruction>(V));
      U.WipedObjectsGone = false;
      Held = true;
    }
  for (size_t N = 0; N < Scope.Objects.size(); ++N) {
    if (Scope.Objects[N].Sure || !Now[N]) continue;
    Fate Is = L.judge(Scope.Objects[N], *Now[N], Counted);
    if (N + 1 < Scope.Objects.size() && Scope.Objects[N + 1].Sure)
      Is = std::max(Is, L.withoutEither(Scope.Objects[N + 1], *Now[N]));
    switch (Is) {
    case Fate::Held: Held = true; break;
    case Fate::Lost: U.WipedObjectsLeft++; break;
    case Fate::Undecided: U.WipedObjectsUndecided++; break;
    }
  }
  // What a function that was inlined wiped of its own is an object of this unit now.
  // It cannot be told from another of the same size, but there may not be more of
  // them left uncleared than the function left.
  LocalsBySize Left;
  bool Wiped = false;
  for (const WipeScope::Callee &K : Scope.Inner) {
    if (Scope.Points[K.Point].Inst) continue;
    for (const auto &[Size, Of] : K.Locals) {
      Wiped |= Left[Size].Wiped |= Of.Wiped;
      Left[Size].Others += Of.Others;
    }
  }
  if (Wiped) {
    SmallPtrSet<const Value *, 16> Known;
    for (const WeakVH &V : Scope.Locals) Known.insert(V);
    for (const Instruction &I : instructions(F)) {
      const auto *AI = dyn_cast<AllocaInst>(&I);
      if (!AI || Known.contains(AI)) continue;
      const auto It = Left.find(R.extent({AI}).Hi);
      if (It != Left.end() && It->second.Wiped && R.leaves({AI}) && It->second.Others-- == 0)
        U.WipedObjectsUndecided++;
    }
  }

  // Every wipe of the unit has to have been asked about for this, except in objects
  // that are gone. A zero store that covers a part of an object nobody named has not
  // been.
  U.WipedObjectsHeld = Scope.By == Basis::WipedObjects && !Scope.Unplaced && Held;

  // With no object named, every zero store that finds something there counts,
  // whichever object it goes into.
  auto inScope = [&](const ZeroWrite &W, const ObjectRef &O) {
    return Scope.By == Basis::EveryZeroStore ? byHand(R, W, O) : llvm::is_contained(L.Objects, O);
  };
  if (Scope.By == Basis::EveryZeroStore)
    for (const ObjectRef &O : objectsOf(R, inScope))
      for (const Instruction *I : reachedIn(R, O, false)) {
        auto Known = L.Writes.find(I);
        if (Known == L.Writes.end() || Scope.Writes[Known->second].Wipe) Counted.insert(I);
      }

  const DataLayout &DL = F.getParent()->getDataLayout();
  for (const ZeroWrite &W : R.writes()) {
    SmallVector<ObjectRef, 2> Into;
    for (const ZeroWrite::Target &T : W.Targets)
      if (inScope(W, T.Object) && !llvm::is_contained(Into, T.Object)) Into.push_back(T.Object);
    if (W.Targets.empty() && !W.Unplaced && !W.ViaCallSite) continue;
    if (W.ViaCallSite) U.EffectCallSites++;
    else if (W.Within) U.WipeHelperCalls++;
    else if (!Into.empty()) U.ZeroStores++;
    else {
      U.ZeroStoresOutOfScope += isa<StoreInst>(W.Inst);
      U.ZeroedElsewhere |= isa<StoreInst>(W.Inst) && !L.Writes.contains(W.Inst) &&
                           llvm::any_of(W.Targets, [](const ZeroWrite::Target &T) {
                             return !T.Object.Pointee && isa<AllocaInst>(T.Object.Base);
                           });
      continue;
    }
    if (!W.Unplaced && !Counted.contains(W.Inst)) {
      U.UncountedWrites++;
      continue;
    }
    U.CountedWrites++;
    for (const ObjectRef &O : Into)
      U.Targets.push_back(
          O.Pointee ? EffectTarget{TargetKind::Other, -1, W.ViaCallSite || W.Within, std::string()}
                    : classifyObject(O.Base, DL, W.ViaCallSite || W.Within));
    if (W.Unplaced)
      U.Targets.push_back(EffectTarget{TargetKind::Other, -1, W.ViaCallSite, std::string()});
  }
}

/// How many switches on a value decide whether the unit refuses, `Refuses` being the
/// blocks with a deny call. Such a switch is reached without a call having been made;
/// some way out of it can come to one and some way need not. A switch elsewhere in the
/// unit says nothing about a call that is made in every case.
///
/// A block that begins with `unreachable` is no way out. Clang writes one as the
/// default of the switch it puts behind a scope with an early exit. Leaving by an
/// exception does not make a call avoidable: most calls in C++ can do that.
///
/// Not a post-dominator tree: in `for (;;) switch (next()) { ... default: deny(); }`
/// with a deny function that does not return, the deny block is the only end of the
/// function and post-dominates the switch.
static int64_t decidingSwitches(const Function &F,
                                const SmallPtrSet<const BasicBlock *, 4> &Refuses) {
  if (Refuses.empty()) return 0;
  SmallPtrSet<const BasicBlock *, 16> Always(Refuses.begin(), Refuses.end());
  SmallPtrSet<const BasicBlock *, 16> Sometimes = Always;
  const auto CanAvoid = [&](const BasicBlock &BB) {
    const auto *Throws = dyn_cast<InvokeInst>(BB.getTerminator());
    bool AnyWay = false;
    for (const BasicBlock *To : successors(&BB)) {
      if (isa<UnreachableInst>(To->getFirstNonPHIOrDbg())) continue;
      if (Throws && To == Throws->getUnwindDest()) continue;
      if (!Always.contains(To)) return true;
      AnyWay = true;
    }
    return !AnyWay;
  };
  const auto CanRefuse = [&](const BasicBlock &BB) {
    return any_of(successors(&BB), [&](const BasicBlock *To) { return Sometimes.contains(To); });
  };
  for (bool More = true; More;) {
    More = false;
    for (const BasicBlock *BB : post_order(&F)) {
      if (CanRefuse(*BB)) More |= Sometimes.insert(BB).second;
      if (!CanAvoid(*BB)) More |= Always.insert(BB).second;
    }
  }

  int64_t N = 0;
  df_iterator_default_set<const BasicBlock *> Seen;
  Seen.insert(Refuses.begin(), Refuses.end());
  for (const BasicBlock *BB : depth_first_ext(&F, Seen)) {
    const auto *Sw = dyn_cast<SwitchInst>(BB->getTerminator());
    if (Sw && !isa<Constant>(Sw->getCondition()) && CanRefuse(*BB) && CanAvoid(*BB)) N++;
  }
  return N;
}

UnitFacts collectFacts(const Function &F, const ExtractorConfig &C,
                       const WipeScope *Scope) {
  UnitFacts U;
  U.UnitPresent = !F.isDeclaration();
  if (!U.UnitPresent) return U;

  const DataLayout &DL = F.getParent()->getDataLayout();
  SmallPtrSet<const BasicBlock *, 4> Refuses;

  for (const BasicBlock &BB : F) {
    if (const auto *BI = dyn_cast_or_null<BranchInst>(BB.getTerminator()))
      if (BI->isConditional() && !isa<Constant>(BI->getCondition()))
        U.LiveCondBranches++;

    for (const Instruction &I : BB) {
      if (const auto *AI = dyn_cast<AllocaInst>(&I)) {
        U.AllocaCount++;
        int64_t Bytes = -1;
        if (auto Sz = AI->getAllocationSize(DL))
          if (!Sz->isScalable()) {
            Bytes = static_cast<int64_t>(Sz->getFixedValue());
            U.AllocaSizes.push_back(Bytes);
          }
        U.AllocaObjects.emplace_back(AI->getName().str(), Bytes);
        if (allocaEscapesToOpaqueCall(AI)) U.AllocasEscapingToOpaqueCall++;
        continue;
      }

      if (const auto *CB = dyn_cast<CallBase>(&I)) {
        // interfaces.md section 4: resolve the callee of the call instruction.
        // An unresolved (indirect) callee is not counted -- and that is
        // recorded rather than assumed away, because it is a real hole in this
        // oracle and is listed as a degradation risk in properties.json.
        const Function *Callee = CB->getCalledFunction();
        if (!Callee) continue;
        StringRef Name = Callee->getName();
        if (!Scope && matchesSymbol(Name, C.EffectSymbols)) {
          U.EffectCallSites++;
          if (C.Guard) Refuses.insert(&BB);
          if (CB->arg_size() >= 1 && CB->getArgOperand(0)->getType()->isPointerTy())
            U.Targets.push_back(classifyTarget(CB->getArgOperand(0), DL, true));
          else
            U.Targets.push_back(EffectTarget{TargetKind::Other, -1, true, std::string()});
        }
        if (matchesSymbol(Name, C.ForbiddenSymbols)) U.ForbiddenCallSites++;
        continue;
      }

      if (Scope) continue; // collectWipe reads the zero writes
      if (const StoreInst *SI = asZeroStore(I)) {
        const Value *UO = getUnderlyingObject(SI->getPointerOperand());
        if (isa<AllocaInst>(UO) || isa<Argument>(UO)) {
          U.ZeroStores++;
          U.Targets.push_back(classifyTarget(SI->getPointerOperand(), DL, false));
        }
        continue;
      }
    }
  }

  if (Scope) collectWipe(F, C, *Scope, U);
  else U.CountedWrites = U.EffectCallSites + U.ZeroStores;
  if (U.LiveCondBranches == 0) U.LiveCondBranches = decidingSwitches(F, Refuses);

  std::sort(U.AllocaSizes.begin(), U.AllocaSizes.end());
  if (C.Dominance) collectDominance(F, C, U);
  return U;
}

bool naiveModuleSymbolPresent(const Module &M,
                              const std::vector<std::string> &Symbols) {
  for (const Function &F : M)
    if (matchesSymbol(F.getName(), Symbols)) return true;
  return false;
}

std::vector<std::string>
declaredButUncalledSymbols(const Module &M,
                           const std::vector<std::string> &Symbols) {
  std::vector<std::string> Out;
  for (const Function &Cand : M) {
    if (!matchesSymbol(Cand.getName(), Symbols)) continue;
    unsigned Calls = 0;
    for (const Function &F : M) {
      if (F.isDeclaration()) continue;
      for (const BasicBlock &BB : F)
        for (const Instruction &I : BB)
          if (const auto *CB = dyn_cast<CallBase>(&I))
            if (CB->getCalledFunction() == &Cand) Calls++;
    }
    if (Calls == 0) Out.push_back(Cand.getName().str());
  }
  std::sort(Out.begin(), Out.end());
  return Out;
}

int64_t moduleWideCallSites(const Module &M,
                            const std::vector<std::string> &Symbols) {
  int64_t N = 0;
  for (const Function &F : M) {
    if (F.isDeclaration()) continue;
    for (const BasicBlock &BB : F)
      for (const Instruction &I : BB)
        if (const auto *CB = dyn_cast<CallBase>(&I))
          if (const Function *Callee = CB->getCalledFunction())
            if (matchesSymbol(Callee->getName(), Symbols)) N++;
  }
  return N;
}

} // namespace irck
