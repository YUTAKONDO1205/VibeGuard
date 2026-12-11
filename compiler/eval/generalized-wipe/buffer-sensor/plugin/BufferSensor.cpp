//===- BufferSensor.cpp - a lifetime-end reader on every aggregate ---------===//
//
// Lab-only LLVM 18 pass plugin of the generalised wipe-detection study
// (../../prereg.json, experiment idea5-buffer-sensor). The tracked repair
// pass (compiler/llvm-repair) and its record schema are not touched and not
// linked: this is a separate module, built outside the checkout.
//
// What it does. At pipeline start, in each function the command line names
// (the functions being DEFINED; no callee is ever looked at by name), it
// takes every aggregate stack object - an alloca of an array or struct type,
// or an array allocation (a variable-length array) - numbers them in
// instruction order, and
//
//   -gwbs-mode=tag     attaches the census node !gwbs.obj to each and lists
//                      the nodes in the named metadata !gwbs.census. Nothing
//                      else changes. Metadata of an unknown kind does not reach
//                      code generation; the runner checks that the target
//                      function's and the control's assembly are byte-equal to
//                      a build without the plugin (tagInert).
//   -gwbs-mode=sensor  (default) the same census, plus the buffer barrier of
//                      compiler/schema/wipe-pin.md section 14.6 on every one of
//                      those objects (or only on the indices -gwbs-objs lists:
//                      the two-pass repair):
//                        call void asm sideeffect "", "r,~{memory}"(ptr %obj)
//                      directly before each point where the object's lifetime
//                      ends on a path from where it begins.
//
// Placement (wipe-pin.md 14.6, with "a wipe of the buffer reaches" replaced by
// "the buffer's lifetime reaches", because there is no wipe to start from):
// walk forward from each reachable llvm.lifetime.start of the object (from the
// alloca itself when it has none: every object at -O0, a variable-length array
// at every level). A lifetime end of the object is a place, and the walk stops
// there. A lifetime start of the object stops the walk (that start is walked
// on its own). A `ret` reached first is a place; when it follows a musttail
// call the barrier goes before the call, since nothing may stand between the
// two. If the walk reaches a `ret` the alloca does not dominate, or a block
// that ends in `unreachable` after other instructions (a call that does not
// return), the object gets no barrier at all and its census node says why
// ("ret-not-dominated", "reaches-unreachable"), as the tracked buffer barrier
// refuses such a buffer. A block whose only instruction is `unreachable` is a
// path the program promises never to take - clang's cleanup dispatch (a
// switch over the cleanup destination, emitted with lifetime markers) has one
// as its default - so the walk ends there with neither a place nor a refusal.
// (The tracked barrier walks from the wipe, which usually lies after such a
// dispatch; walking from the lifetime start, every loop with a break or a
// continue in a scope with a lifetime would otherwise refuse its buffers.)
//
// The census node of an object:
//   !{!"<function>", i32 <index>, i64 <bytes or -1>, !"<IR name or empty>",
//     !"<tag|sensor|refused|no-place|not-selected>", i32 <barriers placed>,
//     !"<refusal reason or empty>"}
// The IR name is empty unless the compile keeps value names
// (-fno-discard-value-names). It is written for the scorer's join with the
// labels; nothing in this plugin or in the reader decides on it.
//
// Options (registered when the module is loaded with -Xclang -load, which
// clang does before it parses -mllvm):
//   -gwbs-fn=<f>[,<g>...]   the functions in scope (none: the pass does nothing)
//   -gwbs-mode=tag|sensor
//   -gwbs-objs=<i>[,<j>...] sensor only on these census indices (default: all)
//
// After placing, the function is run through the IR verifier and the compile
// stops with a fatal error if it is broken (a release clang does not verify).
//
//===----------------------------------------------------------------------===//

#include "llvm/ADT/SmallPtrSet.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/Analysis/ValueTracking.h"
#include "llvm/IR/CFG.h"
#include "llvm/IR/Constants.h"
#include "llvm/IR/DataLayout.h"
#include "llvm/IR/Dominators.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/IRBuilder.h"
#include "llvm/IR/InlineAsm.h"
#include "llvm/IR/InstIterator.h"
#include "llvm/IR/Instructions.h"
#include "llvm/IR/IntrinsicInst.h"
#include "llvm/IR/Metadata.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/PassManager.h"
#include "llvm/IR/Verifier.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/Passes/PassPlugin.h"
#include "llvm/Support/CommandLine.h"
#include "llvm/Support/ErrorHandling.h"
#include "llvm/Support/raw_ostream.h"

#include <string>
#include <vector>

using namespace llvm;

namespace {

cl::list<std::string> TargetFns("gwbs-fn", cl::CommaSeparated,
                                cl::desc("buffer-sensor: functions in scope (by the name they are defined with)"));
cl::opt<std::string> Mode("gwbs-mode", cl::init("sensor"),
                          cl::desc("buffer-sensor: tag (census only) or sensor (census and barriers)"));
cl::list<unsigned> OnlyObjs("gwbs-objs", cl::CommaSeparated,
                            cl::desc("buffer-sensor: census indices that get a barrier (default: all)"));

/// The function being defined is in scope. This is scope selection, as the
/// tracked repair pass is told its functions; it never looks at a callee.
bool inScope(const Function &F) {
  for (const std::string &S : TargetFns)
    if (F.getName() == S) return true;
  return false;
}

bool selected(unsigned Idx) {
  if (OnlyObjs.empty()) return true;
  for (unsigned O : OnlyObjs)
    if (O == Idx) return true;
  return false;
}

bool isAggregateObject(const AllocaInst &AI) {
  return AI.isArrayAllocation() || AI.getAllocatedType()->isAggregateType();
}

/// A lifetime marker (an effect description, not a spelling) of `AI`.
bool lifetimeOf(const Instruction &I, Intrinsic::ID ID, const AllocaInst *AI) {
  const auto *II = dyn_cast<IntrinsicInst>(&I);
  return II && II->getIntrinsicID() == ID &&
         getUnderlyingObject(II->getArgOperand(II->arg_size() - 1)) == AI;
}

struct Placement {
  std::vector<Instruction *> Places; // in instruction order
  const char *Refused = nullptr;
};

Placement placesFor(AllocaInst *AI, Function &F, const DominatorTree &DT) {
  Placement P;
  SmallVector<Instruction *, 4> Starts;
  for (Instruction &I : instructions(F))
    if (DT.isReachableFromEntry(I.getParent()) && lifetimeOf(I, Intrinsic::lifetime_start, AI))
      Starts.push_back(&I);
  if (Starts.empty()) Starts.push_back(AI);

  SmallPtrSet<Instruction *, 8> Chosen;
  SmallPtrSet<BasicBlock *, 16> Entered;
  SmallVector<BasicBlock *, 16> Work;
  // false: the object is refused (P.Refused says why).
  auto Walk = [&](BasicBlock::iterator It, BasicBlock *BB) -> bool {
    for (; It != BB->end(); ++It) {
      Instruction &I = *It;
      if (lifetimeOf(I, Intrinsic::lifetime_end, AI)) {
        Chosen.insert(&I);
        return true;
      }
      if (lifetimeOf(I, Intrinsic::lifetime_start, AI)) return true;
      if (!I.isTerminator()) continue;
      if (isa<ReturnInst>(I)) {
        Instruction *At = &I;
        if (CallInst *MustTail = BB->getTerminatingMustTailCall()) At = MustTail;
        if (!DT.dominates(AI, At)) {
          P.Refused = "ret-not-dominated";
          return false;
        }
        Chosen.insert(At);
        return true;
      }
      if (isa<UnreachableInst>(I)) {
        if (BB->getFirstNonPHIOrDbg() == &I) return true; // a promised-dead path
        P.Refused = "reaches-unreachable";
        return false;
      }
      for (BasicBlock *S : successors(BB))
        if (Entered.insert(S).second) Work.push_back(S);
      return true;
    }
    return true;
  };
  for (Instruction *S : Starts) {
    if (!Walk(std::next(S->getIterator()), S->getParent())) return P;
    while (!Work.empty()) {
      BasicBlock *B = Work.pop_back_val();
      if (!Walk(B->begin(), B)) return P;
    }
  }
  for (Instruction &I : instructions(F))
    if (Chosen.count(&I)) P.Places.push_back(&I);
  return P;
}

void barrierBefore(Instruction &At, Value &Obj) {
  LLVMContext &Ctx = At.getContext();
  FunctionType *FT = FunctionType::get(Type::getVoidTy(Ctx), {Obj.getType()}, false);
  InlineAsm *IA = InlineAsm::get(FT, "", "r,~{memory}", /*hasSideEffects=*/true);
  IRBuilder<> B(&At);
  CallInst *Bar = B.CreateCall(FT, IA, {&Obj});
  Bar->setDebugLoc(At.getDebugLoc());
}

MDNode *censusNode(LLVMContext &Ctx, StringRef Fn, unsigned Idx, int64_t Bytes, StringRef Name,
                   StringRef State, unsigned Barriers, StringRef Refused) {
  Type *I32 = Type::getInt32Ty(Ctx);
  Type *I64 = Type::getInt64Ty(Ctx);
  Metadata *Ops[] = {
      MDString::get(Ctx, Fn),
      ConstantAsMetadata::get(ConstantInt::get(I32, Idx)),
      ConstantAsMetadata::get(ConstantInt::getSigned(I64, Bytes)),
      MDString::get(Ctx, Name),
      MDString::get(Ctx, State),
      ConstantAsMetadata::get(ConstantInt::get(I32, Barriers)),
      MDString::get(Ctx, Refused),
  };
  return MDNode::get(Ctx, Ops);
}

struct BufferSensorPass : PassInfoMixin<BufferSensorPass> {
  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    if (Mode != "tag" && Mode != "sensor")
      report_fatal_error(Twine("buffer-sensor: -gwbs-mode must be tag or sensor, not ") + Mode.getValue());
    const bool Sensor = Mode == "sensor";
    const DataLayout &DL = M.getDataLayout();
    LLVMContext &Ctx = M.getContext();
    bool Changed = false;
    for (Function &F : M) {
      if (F.isDeclaration() || !inScope(F)) continue;
      std::vector<AllocaInst *> Objects;
      for (Instruction &I : instructions(F))
        if (auto *AI = dyn_cast<AllocaInst>(&I))
          if (isAggregateObject(*AI)) Objects.push_back(AI);
      const DominatorTree DT(F);
      // The census reads the unmodified function; barriers are placed after.
      std::vector<std::pair<AllocaInst *, std::vector<Instruction *>>> ToPlace;
      for (unsigned Idx = 0; Idx < Objects.size(); ++Idx) {
        AllocaInst *AI = Objects[Idx];
        int64_t Bytes = -1;
        if (auto Bits = AI->getAllocationSizeInBits(DL))
          if (!Bits->isScalable()) Bytes = static_cast<int64_t>(Bits->getFixedValue() / 8);
        StringRef State = "tag";
        StringRef Refused = "";
        unsigned Barriers = 0;
        if (Sensor) {
          if (!selected(Idx)) {
            State = "not-selected";
          } else {
            Placement P = placesFor(AI, F, DT);
            if (P.Refused) {
              State = "refused";
              Refused = P.Refused;
            } else if (P.Places.empty()) {
              State = "no-place";
            } else {
              State = "sensor";
              Barriers = static_cast<unsigned>(P.Places.size());
              ToPlace.emplace_back(AI, std::move(P.Places));
            }
          }
        }
        MDNode *N = censusNode(Ctx, F.getName(), Idx, Bytes, AI->hasName() ? AI->getName() : "",
                               State, Barriers, Refused);
        AI->setMetadata("gwbs.obj", N);
        M.getOrInsertNamedMetadata("gwbs.census")->addOperand(N);
        Changed = true;
      }
      for (auto &[AI, Places] : ToPlace)
        for (Instruction *At : Places) barrierBefore(*At, *AI);
      if (!ToPlace.empty() && verifyFunction(F, &errs()))
        report_fatal_error(Twine("buffer-sensor: placing the barriers left invalid IR in ") + F.getName());
    }
    return Changed ? PreservedAnalyses::none() : PreservedAnalyses::all();
  }
};

} // namespace

extern "C" LLVM_ATTRIBUTE_WEAK PassPluginLibraryInfo llvmGetPassPluginInfo() {
  return {LLVM_PLUGIN_API_VERSION, "GwBufferSensor", LLVM_VERSION_STRING, [](PassBuilder &PB) {
            PB.registerPipelineStartEPCallback(
                [](ModulePassManager &MPM, OptimizationLevel) { MPM.addPass(BufferSensorPass()); });
          }};
}
