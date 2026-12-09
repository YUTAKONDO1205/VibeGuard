# GwBufferSensor - lab-only LLVM 18 pass plugin of the generalised
# wipe-detection study, lane buffer-sensor (../README.md). Built outside the
# checkout, like every native component here:
#
#   cmake -S compiler/eval/generalized-wipe/buffer-sensor/plugin \
#         -B "$HOME/vg-build/gw-buffer-sensor" -G Ninja \
#         -DLLVM_DIR=$(llvm-config-18 --cmakedir)
#   ninja -C "$HOME/vg-build/gw-buffer-sensor" -j2
#
# or simply `node ../run-build-plugin.mjs`, which also copies the module to a
# file name that carries its sha256 and writes LAB/gw-buffer-sensor/toggle.json.

cmake_minimum_required(VERSION 3.20)
project(GwBufferSensor C CXX)

find_package(LLVM REQUIRED CONFIG)
message(STATUS "GwBufferSensor: LLVM ${LLVM_PACKAGE_VERSION} from ${LLVM_DIR}")

add_library(GwBufferSensor MODULE BufferSensor.cpp)
target_include_directories(GwBufferSensor SYSTEM PRIVATE ${LLVM_INCLUDE_DIRS})
target_compile_definitions(GwBufferSensor PRIVATE ${LLVM_DEFINITIONS})
set_target_properties(GwBufferSensor PROPERTIES
  CXX_STANDARD 17
  CXX_STANDARD_REQUIRED ON
  CXX_EXTENSIONS OFF
  PREFIX "lib")
# The host LLVM is built without RTTI.
target_compile_options(GwBufferSensor PRIVATE -fno-rtti -Wall -Wextra)
