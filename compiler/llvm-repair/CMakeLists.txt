# WipePin - standalone CMake project, built on its own like every other
# component here (see compiler/pass-instrumentation/marker/CMakeLists.txt for
# why there is no aggregate build).
#
#   cmake -S compiler/llvm-repair -B ~/vg-build/llvm-repair -G Ninja \
#         -DLLVM_DIR=$(llvm-config-18 --cmakedir)
#   ninja -C ~/vg-build/llvm-repair        # -> libWipePin.so, libWipeKnockout.so
#
# Nothing is built under compiler/.

cmake_minimum_required(VERSION 3.20)
# C as well as CXX: LLVM 15, 16 and 17's LLVMConfig.cmake run
# check_c_source_compiles (FindFFI, FindTerminfo), which stops the configure
# with "C: needs to be enabled before use" in a CXX-only project. Nothing here
# is compiled as C; 18 to 20 configure either way.
project(WipePin C CXX)

# No version argument on purpose: LLVM 18's config-version file rejects a bare
# "18" as incompatible with 18.1.3. Point at the tree with -DLLVM_DIR instead.
find_package(LLVM REQUIRED CONFIG)

message(STATUS "WipePin: LLVM ${LLVM_PACKAGE_VERSION} from ${LLVM_DIR}")

# WipePin repairs. WipeKnockout is the same source built to take one repaired
# wipe out again, for vgpin-confirm to compare with (src/Knockout.h); it is a
# library of its own so that the repair plugin holds no code that deletes one.
foreach(t WipePin WipeKnockout)
  add_library(${t} MODULE
    src/WipePin.cpp
    src/PinSelector.cpp
    # The canonical JSON writer the observer's records are written with, compiled
    # in unchanged so that both components' records obey interfaces.md section 5
    # through one implementation of it rather than two.
    ../llvm-pass/src/Record.cpp
  )

  # LLVM's headers as SYSTEM, so that -Wall -Wextra speaks about this component's
  # code and not about the host's headers.
  target_include_directories(${t} SYSTEM PRIVATE ${LLVM_INCLUDE_DIRS})
  target_include_directories(${t} PRIVATE src ../llvm-pass/src)

  set_target_properties(${t} PROPERTIES
    CXX_STANDARD 17
    CXX_STANDARD_REQUIRED ON
    CXX_EXTENSIONS OFF
    PREFIX "lib")

  # The host LLVM is built without RTTI; a plugin that disagrees fails to load
  # with an undefined typeinfo rather than with a readable message.
  target_compile_options(${t} PRIVATE -fno-rtti -Wall -Wextra)

  # Some of what the pass asks of a function takes time in the square of the zero
  # copies in it: a build without a build type is optimised (README.md, *2026-12-24*,
  # has the seconds). The assertions of LLVM's headers stay on.
  if(NOT CMAKE_BUILD_TYPE)
    target_compile_options(${t} PRIVATE -O2)
  endif()
endforeach()
target_compile_definitions(WipeKnockout PRIVATE WPIN_KNOCKOUT_BUILD)
