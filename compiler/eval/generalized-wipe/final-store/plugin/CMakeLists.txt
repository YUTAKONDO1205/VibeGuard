# FinalStore - the read-only pass plugin of the final-store lane
# (../../prereg.json, experiments.idea2-final-store). Standalone, as
# compiler/wipe-witness is: building it cannot touch any other plugin.
#
#   cmake -S compiler/eval/generalized-wipe/final-store/plugin -B <build dir> -G Ninja \
#         -DLLVM_DIR=$(llvm-config-18 --cmakedir)
#   ninja -C <build dir> -j2            # -> libFinalStore.so
#
# Nothing is built inside the checkout.

cmake_minimum_required(VERSION 3.20)
# C as well as CXX: LLVMConfig.cmake runs check_c_source_compiles on some
# versions (the reason compiler/llvm-repair/CMakeLists.txt gives).
project(FinalStore C CXX)

find_package(LLVM REQUIRED CONFIG)
message(STATUS "FinalStore: LLVM ${LLVM_PACKAGE_VERSION} from ${LLVM_DIR}")

add_library(FinalStore MODULE FinalStore.cpp)
target_include_directories(FinalStore SYSTEM PRIVATE ${LLVM_INCLUDE_DIRS})
set_target_properties(FinalStore PROPERTIES
  CXX_STANDARD 17
  CXX_STANDARD_REQUIRED ON
  CXX_EXTENSIONS OFF
  PREFIX "lib")
# The host LLVM is built without RTTI.
target_compile_options(FinalStore PRIVATE -fno-rtti -Wall -Wextra)
