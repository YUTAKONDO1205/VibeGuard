// The knockout build of this plugin, libWipeKnockoutGcc.so: WipePinGcc.cpp
// compiled with WPIN_KNOCKOUT_BUILD. It makes every repair libWipePinGcc.so
// makes, and then takes the write of one of them out of the program again.
// ../../pin-wrapper/vgpin-confirm compiles a unit with each and compares the two
// objects: what the first writes and the second does not is that one wipe.
// ../../llvm-repair/src/Knockout.h is the clang half and says why this is a
// library of its own; WPIN_KNOCKOUT and the record's `knockout` are the same.
//
//   WPIN_KNOCKOUT  "none", "where", or "<list>:<n>:<function>": the n-th entry,
//                  from 0, that the record's <list> has for <function>. The
//                  lists are `pinned`, `barrierCalls`, `zeroCopy` and
//                  `bufferBarriers`.
//
// "where" takes nothing out, and puts a mark behind every write of every entry.
//
// Only the write goes and the barrier stays. For a buffer barrier, the writes
// are the zero fills it is there for.
//
// Included by WipePinGcc.cpp inside its namespaces.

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

/// One copy the gimplifier made of an assignment can be several stores, and the
/// number of "copies lowering folds" goes to the last. The others carry it with
/// this bit, because the wipe is all of them.
const unsigned PartOfCopy = 1u << 30;

/// One entry of the record's lists, and the statements that write its zeros. Those
/// live no longer than the pass over the function they are in.
struct Repair {
  std::string Site; // "<list>:<n>:<function>"
  std::vector<gimple *> Stmts;
  int64_t Buffer = 0;  // the size of the buffer a buffer barrier is for, -1 when it has none
  int64_t Writes = 0;  // how many of Stmts there were, and
  int64_t Marked = 0;  // with "where", how many of them have a mark
};

/// The entries of the record's four lists, collected by the census in the order it
/// fills them, and what became of the one asked for.
struct Knockout {
  /// A write that was taken out, as the statement itself says it.
  struct Taken {
    std::string Site, Function;
    int64_t Bytes = -1, Line = -1;
  };

  KnockoutRequest Request;
  std::vector<Repair> Repairs;           // of the unit so far
  size_t First = 0;                      // the first of them that is of this function
  int64_t Matched = 0;                   // entries taken out: 1, or 0 when there is none
  std::vector<Taken> Removed;            // the writes of it
  const char *Fill = nullptr;            // "zero", or "variable" (Fill::Variable)

  std::string Function;                  // the one being read
  std::map<std::string, unsigned> Known; // how many entries each list has for it so far
  std::map<unsigned, std::vector<gimple *>> Parts;

  void enter(const std::string &Name) {
    Function = Name;
    First = Repairs.size();
    Known.clear();
    Parts.clear();
  }

  /// Reads the statement's number when it is a part of a copy, as the census
  /// reads the whole one's.
  void part(gimple *Stmt) {
    const unsigned Uid = gimple_uid(Stmt);
    if (!(Uid & PartOfCopy)) return;
    Parts[Uid & ~PartOfCopy].push_back(Stmt);
    gimple_set_uid(Stmt, 0);
  }

  void note(const char *List, std::vector<gimple *> Stmts, unsigned Copy = 0, int64_t Buffer = 0) {
    const auto Rest = Parts.find(Copy);
    if (Rest != Parts.end()) Stmts.insert(Stmts.end(), Rest->second.begin(), Rest->second.end());
    Repair R;
    R.Site = List + (":" + std::to_string(Known[List]++)) + ":" + Function;
    R.Writes = static_cast<int64_t>(Stmts.size());
    R.Stmts = std::move(Stmts);
    R.Buffer = Buffer;
    Repairs.push_back(std::move(R));
  }

  /// Takes out one write. A call's value is what the function called returns:
  /// the destination, and for mempcpy the byte after what was written. With a
  /// checked call the check goes too; it writes nothing, so no zero is counted
  /// that the wipe did not write.
  static void takeOut(gimple *Stmt) {
    gimple_stmt_iterator Gsi = gsi_for_stmt(Stmt);
    basic_block BB = gimple_bb(Stmt);
    gcall *Call = dyn_cast<gcall *>(Stmt);
    if (Call && gimple_call_lhs(Call)) {
      bool Library = false;
      unsigned DestArg = 0;
      const bool Copy = isCopyCall(Call, Library, DestArg);
      tree Dest = unshare_expr(gimple_call_arg(Call, DestArg));
      tree To = gimple_call_lhs(Call);
      gimple *Value = Copy && calleeNameOf(Call).find("mempcpy") != std::string::npos
                          ? gimple_build_assign(To, POINTER_PLUS_EXPR, Dest, gimple_call_arg(Call, 2))
                          : gimple_build_assign(To, Dest);
      gimple_set_location(Value, gimple_location(Stmt));
      gsi_replace(&Gsi, Value, true);
    } else {
      gsi_remove(&Gsi, true);
    }
    // A call that could throw, or come back through setjmp, ended its block.
    gimple_purge_dead_eh_edges(BB);
    gimple_purge_dead_abnormal_call_edges(BB);
  }

  /// How many bytes one write clears, or null.
  static tree lengthOf(gimple *Stmt) {
    if (gcall *Call = dyn_cast<gcall *>(Stmt)) {
      const unsigned At = calleeNameOf(Call).find("bzero") != std::string::npos ? 1 : 2;
      return At < gimple_call_num_args(Call) ? gimple_call_arg(Call, At) : NULL_TREE;
    }
    if (!is_gimple_assign(Stmt)) return NULL_TREE;
    tree Size = TYPE_SIZE_UNIT(TREE_TYPE(gimple_assign_lhs(Stmt)));
    return Size && TREE_CODE(Size) == INTEGER_CST ? Size : NULL_TREE;
  }

  /// What a store in a loop has written when the loop is over, at most: one for
  /// each element of the array it goes through, or, by way of a pointer, the
  /// buffer. -1 when neither has a size, 0 when it writes one place every time.
  static int64_t sweptBy(gimple *Stmt, int64_t Buffer) {
    tree Lhs = gimple_assign_lhs(Stmt), T = Lhs;
    int64_t Stored = 0, Element = 0, Array = 0;
    for (; handled_component_p(T); T = TREE_OPERAND(T, 0))
      if (TREE_CODE(T) == ARRAY_REF && TREE_CODE(TREE_OPERAND(T, 1)) != INTEGER_CST) {
        if (constantLength(TYPE_SIZE_UNIT(TREE_TYPE(Lhs)), Stored) &&
            constantLength(TYPE_SIZE_UNIT(TREE_TYPE(T)), Element) && Element > 0 &&
            constantLength(TYPE_SIZE_UNIT(TREE_TYPE(TREE_OPERAND(T, 0))), Array))
          return Array / Element * Stored;
        return Buffer;
      }
    return TREE_CODE(T) == MEM_REF && TREE_CODE(TREE_OPERAND(T, 0)) != ADDR_EXPR ? Buffer : 0;
  }

  /// Puts a mark after `At`, or before it: a `nop`, and in a section of its own the
  /// address of that, the number of the entry, and a length, as the assembler sees
  /// it. That is `$32` or a register for `Length`, and `loop:32` for a loop that
  /// writes at most `Loop`.
  static void markAt(gimple_stmt_iterator At, bool After, size_t Site, tree Length, int64_t Loop, location_t Loc) {
    const std::string Bytes = Length ? "%0" : "loop:" + (Loop < 0 ? std::string() : std::to_string(Loop));
    const std::string Text = "1:\tnop\n\t.pushsection .wpin.where,\"\",@progbits\n\t.quad 1b\n\t.long " +
                             std::to_string(Site) + "\n\t.asciz \"" + Bytes + "\"\n\t.popsection";
    vec<tree, va_gc> *In = nullptr;
    if (Length)
      vec_safe_push(In, build_tree_list(build_tree_list(NULL_TREE, build_string(2, "ir")), unshare_expr(Length)));
    gasm *A = gimple_build_asm_vec(ggc_strdup(Text.c_str()), In, nullptr, nullptr, nullptr);
    gimple_asm_set_volatile(A, true);
    gimple_asm_set_inline(A, true); // so that the inliner takes it for one instruction
    gimple_set_location(A, Loc);
    if (After)
      gsi_insert_after(&At, A, GSI_SAME_STMT);
    else
      gsi_insert_before(&At, A, GSI_SAME_STMT);
  }

  /// Marks the way into a loop, in a block that nothing else leads through. False
  /// when there cannot be one.
  static bool markBefore(loop_p L, size_t Site, int64_t Loop, location_t Loc) {
    std::vector<edge> Into;
    edge E;
    edge_iterator It;
    FOR_EACH_EDGE (E, It, L->header->preds) {
      if (flow_bb_inside_loop_p(L, E->src)) continue;
      if (E->flags & EDGE_COMPLEX) return false;
      Into.push_back(E);
    }
    for (edge One : Into) markAt(gsi_start_bb(split_edge(One)), false, Site, NULL_TREE, Loop, Loc);
    return !Into.empty();
  }

  /// Marks every write of every entry of the function. One in a loop gets its mark
  /// where the loop is entered: inside it would keep GCC from making a memset of
  /// it, and would be there as often as the loop is unrolled.
  void mark() {
    for (size_t Site = First; Site < Repairs.size(); ++Site)
      for (gimple *Stmt : Repairs[Site].Stmts) {
        const location_t Loc = gimple_location(Stmt);
        basic_block BB = gimple_bb(Stmt);
        const bool Store = is_gimple_assign(Stmt) && is_gimple_reg_type(TREE_TYPE(gimple_assign_lhs(Stmt)));
        const int64_t Loop = Store ? sweptBy(Stmt, Repairs[Site].Buffer) : 0;
        if (Loop && BB->loop_father && loop_depth(BB->loop_father) > 0) {
          Repairs[Site].Marked += markBefore(BB->loop_father, Site, Loop, Loc);
          continue;
        }
        tree Length = lengthOf(Stmt);
        if (stmt_ends_bb_p(Stmt) || !Length) continue; // no mark, and nothing is decided about the entry
        markAt(gsi_for_stmt(Stmt), true, Site, Length, -1, Loc);
        Repairs[Site].Marked++;
      }
  }

  /// After every repair of the function has been made.
  void run() {
    if (Request.Where) return mark();
    for (size_t K = First; K < Repairs.size(); ++K) {
      const Repair &R = Repairs[K];
      if (R.Site != Request.Text) continue;
      Matched++;
      Fill = "zero";
      for (gimple *Stmt : R.Stmts) {
        if (R.Site.compare(0, 13, "barrierCalls:") == 0 && gimple_call_num_args(Stmt) >= 3 &&
            fillOf(as_a<gcall *>(Stmt)) == wpg::Fill::Variable)
          Fill = "variable";
        Taken T;
        T.Site = R.Site;
        T.Function = Function;
        if (tree Length = lengthOf(Stmt)) constantLength(Length, T.Bytes);
        lineOf(Stmt, T.Line);
        Removed.push_back(std::move(T));
        takeOut(Stmt);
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
                       .set("writes", Json::integer(Of.Writes))
                       .set("marked", Json::integer(Of.Marked)));
    R.set("schemaVersion", Json::str("wipe-knockout-v1"));
    R.set("component", Json::str("WipeKnockoutGcc"));
    R.set("knockout", Json::object()
                          .set("site", Json::str(Request.Text))
                          .set("matched", Json::integer(Matched))
                          .set("removed", std::move(Out))
                          .set("fill", Fill ? Json::str(Fill) : Json::null())
                          .set("marks", std::move(Marks)));
  }
};

/// Set in plugin_init, with the request.
Knockout Knock;
