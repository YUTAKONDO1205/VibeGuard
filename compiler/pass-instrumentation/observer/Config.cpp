//===- Config.cpp ---------------------------------------------------------===//
//
// Part of the property observer plugin. Licence: Apache-2.0 WITH
// LLVM-exception (see compiler/LICENSE).
//
//===----------------------------------------------------------------------===//

#include "Config.h"

#include <cstdlib>

namespace propobs {

static std::string envOr(const char *Name, const char *Default) {
  const char *V = std::getenv(Name);
  return V ? std::string(V) : std::string(Default);
}

std::vector<std::string> splitCommas(const std::string &S) {
  std::vector<std::string> Out;
  std::string Cur;
  for (char C : S) {
    if (C == ',') {
      if (!Cur.empty())
        Out.push_back(Cur);
      Cur.clear();
    } else {
      Cur.push_back(C);
    }
  }
  if (!Cur.empty())
    Out.push_back(Cur);
  return Out;
}

const char *modeName(Mode M) {
  switch (M) {
  case Mode::Standard:
    return "standard";
  case Mode::Trace:
    return "trace";
  case Mode::Forensic:
    return "forensic";
  }
  return "standard";
}

/// Distinguishes "unset" from "set to the empty string". For the existing
/// variables the two have always meant the same thing; for the opt-in ones
/// they must not, because `OBS_EFFECT_ASM=$PATTERN` with `$PATTERN` empty is a
/// configuration that asked for something and would otherwise silently get
/// nothing.
static bool envIfSet(const char *Name, std::string &Out) {
  const char *V = std::getenv(Name);
  if (!V)
    return false;
  Out = V;
  return true;
}

static bool hasRecordBreaker(const std::string &S) {
  return S.find_first_of("\t\n\r") != std::string::npos;
}

bool isOutTemplate(const std::string &Out) {
  for (size_t I = 0; I + 1 < Out.size(); ++I) {
    if (Out[I] != '%')
      continue;
    const char N = Out[I + 1];
    if (N == 'm' || N == 'p')
      return true;
    if (N == '%')
      ++I;
  }
  return false;
}

std::string checkOutTemplate(const std::string &Out) {
  const size_t Slash = Out.rfind('/');
  for (size_t I = 0; I < Out.size(); ++I) {
    if (Out[I] != '%')
      continue;
    if (I + 1 >= Out.size())
      return "OBS_OUT ends in a lone '%'; the tokens are %m, %p and %%";
    const char N = Out[I + 1];
    if (N != 'm' && N != 'p' && N != '%')
      return std::string("OBS_OUT holds '%") + N +
             "', which is not a token; the tokens are %m, %p and %%";
    if ((N == 'm' || N == 'p') && Slash != std::string::npos && I < Slash)
      return std::string("OBS_OUT has '%") + N +
             "' in a directory; tokens are expanded in the file name only";
    ++I;
  }
  return "";
}

std::string expandOutTemplate(const std::string &Out,
                              const std::string &ModuleToken,
                              unsigned long long Pid) {
  std::string R;
  for (size_t I = 0; I < Out.size(); ++I) {
    if (Out[I] == '%' && I + 1 < Out.size()) {
      const char N = Out[I + 1];
      if (N == 'm') {
        R += ModuleToken;
        ++I;
        continue;
      }
      if (N == 'p') {
        R += std::to_string(Pid);
        ++I;
        continue;
      }
      if (N == '%') {
        R += '%';
        ++I;
        continue;
      }
    }
    R += Out[I];
  }
  return R;
}

static Mode parseMode(const std::string &S, bool &Known) {
  Known = true;
  if (S == "standard" || S.empty())
    return Mode::Standard;
  if (S == "trace")
    return Mode::Trace;
  if (S == "forensic")
    return Mode::Forensic;
  Known = false;
  return Mode::Standard;
}

Config loadConfig() {
  Config C;
  C.TargetFn = envOr("OBS_TARGET_FN", "");
  C.ControlFn = envOr("OBS_CONTROL_FN", "");
  C.EffectSymbols = splitCommas(envOr("OBS_EFFECT_SYMBOLS", ""));
  C.OutPath = envOr("OBS_OUT", "");
  C.SnapshotDir = envOr("OBS_SNAPSHOT_DIR", "");
  C.RequireLiveBranch = envOr("OBS_REQUIRE_LIVE_BRANCH", "0") == "1";

  // The two opt-in effect forms. Unset, both are empty and the effect is
  // exactly what OBS_EFFECT_SYMBOLS alone made it before they existed.
  std::string PtrRaw, AsmRaw;
  const bool PtrSet = envIfSet("OBS_EFFECT_POINTERS", PtrRaw);
  const bool AsmSet = envIfSet("OBS_EFFECT_ASM", AsmRaw);
  C.EffectPointers = splitCommas(PtrRaw);
  C.EffectAsm = AsmRaw;
  C.HaveEffectAsm = AsmSet && !AsmRaw.empty();
  bool PtrBreaksRecord = false;
  for (const std::string &P : C.EffectPointers)
    PtrBreaksRecord = PtrBreaksRecord || hasRecordBreaker(P);

  C.OutTemplate = isOutTemplate(C.OutPath);

  bool ModeKnown = false;
  C.ObsMode = parseMode(envOr("OBS_MODE", "standard"), ModeKnown);

  // Fail closed on configuration, and say which field is missing. A plugin that
  // silently observes nothing produces an empty log, and an empty log that a
  // driver reads as "nothing was lost" is the failure mode this component is
  // supposed to make impossible.
  //
  // Every check added for the opt-in variables fires only when one of them is
  // SET, so a configuration that sets none of them meets exactly the checks,
  // in exactly the order, with exactly the messages it met before.
  if (C.TargetFn.empty())
    C.Rejected = "OBS_TARGET_FN is not set";
  else if (C.ControlFn.empty())
    C.Rejected = "OBS_CONTROL_FN is not set";
  else if (PtrSet && C.EffectPointers.empty())
    C.Rejected = "OBS_EFFECT_POINTERS is set but names no global";
  else if (AsmSet && AsmRaw.empty())
    C.Rejected = "OBS_EFFECT_ASM is set but empty";
  else if (PtrBreaksRecord)
    C.Rejected = "OBS_EFFECT_POINTERS holds a tab or newline, which the log "
                 "cannot record";
  else if (C.HaveEffectAsm && hasRecordBreaker(C.EffectAsm))
    C.Rejected = "OBS_EFFECT_ASM holds a tab or newline, which the log cannot "
                 "record; give a substring of the asm text that has neither";
  else if (C.EffectSymbols.empty() && C.EffectPointers.empty() &&
           !C.HaveEffectAsm)
    C.Rejected = "OBS_EFFECT_SYMBOLS is not set";
  else if (C.OutPath.empty())
    C.Rejected = "OBS_OUT is not set";
  else if (C.OutTemplate && !checkOutTemplate(C.OutPath).empty())
    C.Rejected = checkOutTemplate(C.OutPath);
  else if (!ModeKnown)
    C.Rejected = "OBS_MODE is not one of standard, trace, forensic";
  else if (C.ObsMode == Mode::Forensic && C.SnapshotDir.empty())
    C.Rejected = "OBS_MODE=forensic requires OBS_SNAPSHOT_DIR";

  C.Valid = C.Rejected.empty();
  return C;
}

} // namespace propobs
