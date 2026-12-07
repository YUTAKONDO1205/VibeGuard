//===- Oracle.cpp ---------------------------------------------------------===//
//
// Part of the property observer plugin. Licence: Apache-2.0 WITH
// LLVM-exception (see compiler/LICENSE).
//
//===----------------------------------------------------------------------===//

#include "Oracle.h"

#include "llvm/IR/BasicBlock.h"
#include "llvm/IR/Constant.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/GlobalVariable.h"
#include "llvm/IR/InlineAsm.h"
#include "llvm/IR/InstrTypes.h"
#include "llvm/IR/Instructions.h"
#include "llvm/IR/Module.h"

using namespace llvm;

namespace propobs {

bool hasLiveConditionalBranch(const Function &F) {
  for (const BasicBlock &BB : F) {
    const auto *BI = dyn_cast_or_null<BranchInst>(BB.getTerminator());
    if (BI && BI->isConditional() && !isa<Constant>(BI->getCondition()))
      return true;
  }
  return false;
}

unsigned countEffect(const Function &F, const std::vector<std::string> &Symbols,
                     bool RequireLiveBranch) {
  static const std::vector<std::string> NoPointers;
  static const std::string NoAsm;
  return countEffect(F, Symbols, NoPointers, NoAsm, RequireLiveBranch);
}

/// Exact name or lineage. The lineage half is for ThinLTO, which promotes an
/// internal global to `p.llvm.<hash>` when it has to be visible across
/// modules; without it the pointer would silently stop matching under exactly
/// the link mode in which it matters most.
static bool nameMatches(StringRef Name, const std::string &Want) {
  return Name == Want || lineageRoot(Name) == Want;
}

/// The global a call's callee was loaded from, or null. Only the direct shape
/// `call (load @g)` -- through pointer casts -- is recognised: a callee that is
/// a phi, a select, or a load from a field of a struct is not counted, and
/// README says so rather than this guessing at which of those is the wipe.
static const GlobalVariable *calleeLoadedFrom(const CallBase &CB) {
  const Value *V = CB.getCalledOperand();
  if (!V)
    return nullptr;
  const auto *LI = dyn_cast<LoadInst>(V->stripPointerCasts());
  if (!LI)
    return nullptr;
  return dyn_cast<GlobalVariable>(LI->getPointerOperand()->stripPointerCasts());
}

static bool asmMatches(const CallBase &CB, const std::string &Pattern) {
  const auto *IA = dyn_cast<InlineAsm>(CB.getCalledOperand());
  return IA && IA->getAsmString().find(Pattern) != std::string::npos;
}

unsigned countEffect(const Function &F, const std::vector<std::string> &Symbols,
                     const std::vector<std::string> &Pointers,
                     const std::string &AsmPattern, bool RequireLiveBranch) {
  if (RequireLiveBranch && !hasLiveConditionalBranch(F))
    return 0;
  unsigned N = 0;
  for (const BasicBlock &BB : F) {
    for (const Instruction &I : BB) {
      const auto *CB = dyn_cast<CallBase>(&I);
      if (!CB)
        continue;
      const Function *Callee = CB->getCalledFunction();
      if (!Callee) {
        // Where the original rule stopped. Everything below this line runs
        // only for a call the symbol rule cannot see, and only when one of the
        // opt-in forms is configured, so it cannot change what a configuration
        // without them counts.
        if (CB->isInlineAsm()) {
          if (!AsmPattern.empty() && asmMatches(*CB, AsmPattern))
            N++;
          continue;
        }
        if (Pointers.empty())
          continue;
        if (const GlobalVariable *G = calleeLoadedFrom(*CB)) {
          for (const std::string &P : Pointers) {
            if (nameMatches(G->getName(), P)) {
              N++;
              break;
            }
          }
        }
        continue;
      }
      StringRef Name = Callee->getName();
      for (const std::string &S : Symbols) {
        if (Name == S) {
          N++;
          break;
        }
        // Intrinsics carry a type suffix: llvm.memset -> llvm.memset.p0.i64
        if (Name.starts_with(S) && Name.size() > S.size() &&
            Name[S.size()] == '.') {
          N++;
          break;
        }
      }
    }
  }
  return N;
}

bool moduleHasPointerGlobal(const Module &M, StringRef Name) {
  for (const GlobalVariable &G : M.globals())
    if (nameMatches(G.getName(), Name.str()))
      return true;
  return false;
}

bool moduleHasFunctionNamed(const Module &M, StringRef Name) {
  for (const Function &F : M)
    if (nameMatches(F.getName(), Name.str()))
      return true;
  return false;
}

unsigned moduleAsmMatches(const Module &M, const std::string &Pattern) {
  if (Pattern.empty())
    return 0;
  unsigned N = 0;
  for (const Function &F : M) {
    if (F.isDeclaration())
      continue;
    for (const BasicBlock &BB : F)
      for (const Instruction &I : BB)
        if (const auto *CB = dyn_cast<CallBase>(&I))
          if (CB->isInlineAsm() && asmMatches(*CB, Pattern))
            N++;
  }
  return N;
}

/// Strip one trailing clone suffix, if the name has one. Returns false when
/// nothing was stripped.
static bool stripOneSuffix(StringRef &Name) {
  // The numeric tail first: every one of these suffixes may or may not carry
  // one, and `.llvm.10412843` is `.llvm` plus a number rather than a suffix of
  // its own.
  size_t Dot = Name.rfind('.');
  if (Dot == StringRef::npos || Dot == 0 || Dot + 1 >= Name.size())
    return false;
  StringRef Tail = Name.substr(Dot + 1);

  bool AllDigits = true;
  for (char C : Tail)
    if (C < '0' || C > '9')
      AllDigits = false;
  if (AllDigits) {
    Name = Name.substr(0, Dot);
    return true;
  }

  // Named suffixes. `.cold` and `.part` are outlined fragments rather than
  // whole clones, but they belong to the same lineage for the purpose of
  // grouping, and grouping is all this is used for.
  static const char *const Named[] = {"llvm",  "specialized", "__uniq",
                                      "cold",  "constprop",   "part",
                                      "isra",  "internal",    "clone"};
  for (const char *S : Named) {
    if (Tail == S) {
      Name = Name.substr(0, Dot);
      return true;
    }
  }
  return false;
}

std::string lineageRoot(StringRef Name) {
  StringRef Cur = Name;
  // Bounded so that a pathological name cannot spin here.
  for (unsigned I = 0; I < 8; ++I) {
    StringRef Before = Cur;
    if (!stripOneSuffix(Cur))
      break;
    if (Cur.empty()) {
      Cur = Before;
      break;
    }
  }
  return Cur.str();
}

} // namespace propobs
