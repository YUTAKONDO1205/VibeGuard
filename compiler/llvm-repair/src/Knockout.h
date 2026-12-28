// The knockout build of this plugin, libWipeKnockout.so: WipePin.cpp compiled
// with WPIN_KNOCKOUT_BUILD. It makes every repair libWipePin.so makes, and then
// takes the write of one of them out of the program again. ../../pin-wrapper/
// vgpin-confirm compiles a unit with each and compares the two objects: what the
// first writes and the second does not is that one wipe.
//
// A second library and not a switch, because a repair plugin that deletes a wipe
// when an environment variable says so is a way to attack a build. Nothing in
// this file is in libWipePin.so, and what this one writes says so: another
// component and another schemaVersion, which every reader of repair records
// refuses.
//
//   WPIN_KNOCKOUT  "none", "where", or "<list>:<n>:<function>": the n-th entry,
//                  from 0, that the record's <list> has for <function>. The
//                  lists are `pinned`, `barrierCalls`, `zeroCopy` and
//                  `bufferBarriers`.
//
// "where" takes nothing out. It puts a mark behind every write of every entry,
// and the object then says in which functions each of them ended up: a wipe in a
// helper is one entry, and has to be in every function the helper was inlined to.
//
// Only the write goes. A barrier the repair put after it stays, so that the
// buffer is as much in memory as before and what differs is the wipe alone. For
// a buffer barrier, the writes are the zero fills it is there for: with the
// barrier taken out instead, a wipe that something else keeps would not show.
//
// Included by WipePin.cpp inside its namespaces.

/// Parsed WPIN_KNOCKOUT.
struct KnockoutRequest {
  std::string Text; // "none", "where", or the entry as Repair::Site has it
  bool Where = false;
};

/// False, with the reason, when WPIN_KNOCKOUT does not say what to take out.
bool readKnockoutRequest(KnockoutRequest &R, std::string &Why) {
  const char *V = std::getenv("WPIN_KNOCKOUT");
  R.Text = V ? V : "";
  if (R.Text == "none") return true;
  if (R.Text == "where") return R.Where = true;
  const size_t A = R.Text.find(':');
  const size_t B = A == std::string::npos ? A : R.Text.find(':', A + 1);
  if (B != std::string::npos && B + 1 < R.Text.size()) {
    const std::string List = R.Text.substr(0, A), N = R.Text.substr(A + 1, B - A - 1);
    if ((List == "pinned" || List == "barrierCalls" || List == "zeroCopy" || List == "bufferBarriers") &&
        !N.empty() && N.size() < 9 && N.find_first_not_of("0123456789") == std::string::npos)
      return true;
  }
  Why = "WPIN_KNOCKOUT='" + R.Text + "' is not none, where or <list>:<n>:<function>";
  return false;
}

/// One entry of the record's lists, and the instructions that write its zeros.
struct Repair {
  std::string Site; // "<list>:<n>:<function>"
  std::vector<const Instruction *> Writes;
  int64_t Buffer = 0;  // the size of the buffer a buffer barrier is for, -1 when it has none
  int64_t Marked = 0;  // with "where": how many of Writes have a mark
};

/// What a mark is until the optimiser is done: an `llvm.sideeffect` with the number
/// of the entry, the bytes of a loop, and a length if there is one. It keeps the calls
/// that lead to it, as an asm would, and costs the inliner nothing. With an asm, a
/// function that the repaired unit inlines stayed a call in the marked one.
constexpr const char MarkBundle[] = "wpin-mark";

/// The entries of the record's lists, in the order the census fills them, and what
/// became of the one asked for.
struct Knockout {
  /// A write that was taken out, as the instruction itself says it.
  struct Taken {
    std::string Site, Function;
    int64_t Bytes = -1, Line = -1;
  };

  KnockoutRequest Request;
  std::vector<Repair> Repairs;
  std::map<std::string, unsigned> Known; // how many entries a list has for a function so far
  int64_t Matched = 0;                   // entries taken out: 1, or 0 when there is none
  std::vector<Taken> Removed;            // the writes of it
  const char *Fill = nullptr;            // "zero", or "variable" (FillValue::Variable)

  void note(const char *List, const Function &F, std::vector<const Instruction *> Writes, int64_t Buffer = 0) {
    const std::string In = ":" + F.getName().str();
    Repair R;
    R.Site = List + (":" + std::to_string(Known[List + In]++)) + In;
    R.Writes = std::move(Writes);
    R.Buffer = Buffer;
    Repairs.push_back(std::move(R));
  }

  /// WPIN_ZERO_COPY replaced an instruction: the wipe is the new one.
  void replaced(const Instruction *Old, const Instruction *New) {
    for (Repair &R : Repairs)
      for (const Instruction *&I : R.Writes)
        if (I == Old) I = New;
  }

  /// Takes out one write. A call's value is what the function called returns:
  /// the destination, and for mempcpy the byte after what was written. With a
  /// call of a checked function the check goes too; it writes nothing, so no
  /// zero is counted that the wipe did not write.
  static bool takeOut(Instruction &I) {
    if (isa<StoreInst>(I)) {
      I.eraseFromParent();
      return true;
    }
    auto *Call = dyn_cast<CallInst>(&I);
    if (!Call) return false;
    if (!Call->use_empty()) {
      const CopyArgs A = copyArgsOf(I);
      Value *Dest = Call->getArgOperand(A.DestArg);
      IRBuilder<> B(Call);
      if (A.Form && (hasPrefix(A.Callee, "mempcpy") || hasPrefix(A.Callee, "__mempcpy")))
        Dest = B.CreateGEP(B.getInt8Ty(), Dest, Call->getArgOperand(2));
      if (Dest->getType() != Call->getType()) return false;
      Call->replaceAllUsesWith(Dest);
    }
    Call->eraseFromParent();
    return true;
  }

  /// How many bytes a store writes each time.
  static int64_t bytesOf(const StoreInst &S) {
    const DataLayout &DL = S.getModule()->getDataLayout();
    return static_cast<int64_t>(DL.getTypeStoreSize(S.getValueOperand()->getType()).getFixedValue());
  }

  /// How many bytes one write clears, or null.
  static Value *lengthOf(const Instruction &I) {
    if (const auto *S = dyn_cast<StoreInst>(&I))
      return ConstantInt::get(Type::getInt64Ty(I.getContext()), static_cast<uint64_t>(bytesOf(*S)));
    const auto *Call = dyn_cast<CallInst>(&I);
    if (!Call || !Call->getCalledFunction()) return nullptr;
    const StringRef Name = Call->getCalledFunction()->getName();
    const unsigned At = Name == "bzero" || hasPrefix(Name, "bzero.") ? 1 : 2;
    return At < Call->arg_size() ? Call->getArgOperand(At) : nullptr;
  }

  /// What a store in a loop has written when the loop is over, at most: one for
  /// each element of the array it goes through, or, by way of a pointer, the
  /// buffer. -1 when neither has a size, 0 when it writes one place every time.
  static int64_t sweptBy(const StoreInst &S, int64_t Buffer) {
    const Value *P = S.getPointerOperand();
    bool Moves = false;
    while (const auto *G = dyn_cast<GEPOperator>(P)) {
      if (!G->hasAllConstantIndices()) {
        const auto *Array = dyn_cast<ArrayType>(G->getSourceElementType());
        if (Array && G->getNumIndices() == 2) return static_cast<int64_t>(Array->getNumElements()) * bytesOf(S);
        Moves = true;
      }
      P = G->getPointerOperand();
    }
    return Moves || !isa<AllocaInst>(P) ? Buffer : 0;
  }

  /// Puts a mark there, for `Length` bytes, or for a loop that writes at most `Loop`.
  static CallInst *markAt(Instruction &Next, size_t Site, Value *Length, int64_t Loop) {
    IRBuilder<> B(&Next);
    SmallVector<Value *, 3> Values{B.getInt64(Site), B.getInt64(static_cast<uint64_t>(Loop))};
    if (Length) Values.push_back(Length);
    // By name: what Intrinsic calls the function that declares one differs between versions.
    const FunctionCallee Free = Next.getModule()->getOrInsertFunction("llvm.sideeffect", B.getVoidTy());
    CallInst *Mark = B.CreateCall(Free, {}, {OperandBundleDef(MarkBundle, ArrayRef<Value *>(Values))});
    Mark->setOnlyAccessesInaccessibleMemory(); // it keeps no store alive
    return Mark;
  }

  /// Writes the mark: a `nop`, and in a section of its own the address of that, the
  /// number of the entry, and a length, as the assembler sees it. That is `$32` or a
  /// register, and `loop:32` for a loop.
  static void write(CallInst &Mark, const OperandBundleUse &Of) {
    const auto Site = cast<ConstantInt>(Of.Inputs[0])->getZExtValue();
    const auto Loop = cast<ConstantInt>(Of.Inputs[1])->getSExtValue();
    Value *Length = Of.Inputs.size() > 2 ? Of.Inputs[2].get() : nullptr;
    const std::string Bytes = Length ? "$0" : "loop:" + (Loop < 0 ? std::string() : std::to_string(Loop));
    const std::string Text = "1:\tnop\n\t.pushsection .wpin.where,\"\",@progbits\n\t.quad 1b\n\t.long " +
                             std::to_string(Site) + "\n\t.asciz \"" + Bytes + "\"\n\t.popsection";
    IRBuilder<> B(&Mark);
    SmallVector<Type *, 1> Types;
    SmallVector<Value *, 1> Values;
    if (Length) {
      Types.push_back(Length->getType());
      Values.push_back(Length);
    }
    FunctionType *FT = FunctionType::get(B.getVoidTy(), Types, false);
    CallInst *Asm = B.CreateCall(FT, InlineAsm::get(FT, Text, Length ? "ir" : "", /*hasSideEffects=*/true), Values);
    Asm->setOnlyAccessesInaccessibleMemory();
    Asm->setDoesNotThrow();
    Mark.eraseFromParent();
  }

  struct Shape {
    DominatorTree DT;
    LoopInfo LI;
    explicit Shape(Function &F) : DT(F), LI(DT) {}
  };

  /// The end of the block a loop is entered from, one that nothing else leads
  /// through; null when there cannot be one.
  static Instruction *before(const Loop &L, Shape &S) {
    BasicBlock *BB = L.getLoopPreheader();
    if (!BB) {
      SmallVector<BasicBlock *, 2> Outside;
      for (BasicBlock *P : predecessors(L.getHeader()))
        if (!L.contains(P) && !is_contained(Outside, P)) Outside.push_back(P);
      if (!L.getHeader()->isEHPad())
        BB = SplitBlockPredecessors(L.getHeader(), Outside, ".before", &S.DT, &S.LI);
    }
    return BB ? BB->getTerminator() : nullptr;
  }

  /// Marks every write of every entry. One in a loop gets its mark where the loop is
  /// entered: inside it would keep LLVM from making a memset of it, and would be
  /// there as often as the loop is unrolled. The mark of a store is an asm at once,
  /// for the loop around it: LLVM unrolls one by what it costs, and leaves an
  /// `llvm.sideeffect` out when it vectorises one, so the mark would be there too
  /// often or not at all.
  void mark() {
    std::map<const Function *, Shape> Shapes;
    for (size_t Site = 0; Site < Repairs.size(); ++Site)
      for (const Instruction *CI : Repairs[Site].Writes) {
        auto &I = const_cast<Instruction &>(*CI);
        Value *Length = lengthOf(I);
        const auto *S = dyn_cast<StoreInst>(&I);
        const int64_t Loop = S ? sweptBy(*S, Repairs[Site].Buffer) : 0;
        Instruction *At = Length ? I.getNextNode() : nullptr;
        if (Loop) {
          Function &F = *I.getFunction();
          Shape &Of = Shapes.try_emplace(&F, F).first->second;
          const auto *L = Of.LI.getLoopFor(I.getParent());
          At = L ? before(*L, Of) : nullptr;
          Length = nullptr;
        }
        if (!At) continue; // no mark, and nothing is decided about the entry
        CallInst *Mark = markAt(*At, Site, Length, Loop);
        if (S) write(*Mark, *Mark->getOperandBundle(MarkBundle));
        Repairs[Site].Marked++;
      }
  }

  /// After every repair has been made.
  void run() {
    if (Request.Where) return mark();
    for (const Repair &R : Repairs) {
      if (R.Site != Request.Text) continue;
      Matched++;
      Fill = "zero";
      for (const Instruction *CI : R.Writes) {
        auto &I = const_cast<Instruction &>(*CI);
        Taken T;
        T.Site = R.Site;
        T.Function = I.getFunction()->getName().str();
        if (const auto *N = dyn_cast_or_null<ConstantInt>(lengthOf(I)))
          if (N->getValue().getActiveBits() <= 63) T.Bytes = static_cast<int64_t>(N->getZExtValue());
        if (const DebugLoc &DL = I.getDebugLoc()) T.Line = static_cast<int64_t>(DL.getLine());
        if (R.Site.compare(0, 13, "barrierCalls:") == 0) {
          const auto *MS = dyn_cast<MemSetInst>(&I);
          const auto &Call = cast<CallInst>(I);
          const StringRef Name = Call.getCalledFunction()->getName();
          if (MS || !(Name == "bzero" || hasPrefix(Name, "bzero.")))
            if (fillValueOf(MS ? MS->getValue() : Call.getArgOperand(1)) != FillValue::Zero) Fill = "variable";
        }
        if (takeOut(I)) Removed.push_back(std::move(T));
      }
    }
  }

  void sign(Json &R) const {
    const auto Known = [](int64_t N) { return N < 0 ? Json::null() : Json::integer(N); };
    Json Out = Json::array(), Marks = Json::array();
    for (const Taken &T : Removed)
      Out.push(Json::object()
                   .set("site", Json::str(T.Site))
                   .set("function", Json::str(T.Function))
                   .set("lengthBytes", Known(T.Bytes))
                   .set("line", Known(T.Line)));
    if (Request.Where)
      for (const Repair &Of : Repairs)
        Marks.push(Json::object()
                       .set("site", Json::str(Of.Site))
                       .set("writes", Json::integer(static_cast<int64_t>(Of.Writes.size())))
                       .set("marked", Json::integer(Of.Marked)));
    R.set("schemaVersion", Json::str("wipe-knockout-v1"));
    R.set("component", Json::str("WipeKnockout"));
    R.set("knockout", Json::object()
                          .set("site", Json::str(Request.Text))
                          .set("matched", Json::integer(Matched))
                          .set("removed", std::move(Out))
                          .set("fill", Fill ? Json::str(Fill) : Json::null())
                          .set("marks", std::move(Marks)));
  }
};

/// Set when the plugin loads, with the request.
Knockout Knock;

/// Writes the marks, at the end of the pipeline.
struct WriteMarksPass : PassInfoMixin<WriteMarksPass> {
  static bool isRequired() { return true; }
  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    SmallVector<CallInst *, 16> Marks;
    for (Function &F : M)
      for (Instruction &I : instructions(F))
        if (auto *C = dyn_cast<CallInst>(&I))
          if (C->getOperandBundle(MarkBundle)) Marks.push_back(C);
    for (CallInst *C : Marks) Knockout::write(*C, *C->getOperandBundle(MarkBundle));
    return Marks.empty() ? PreservedAnalyses::all() : PreservedAnalyses::none();
  }
};
