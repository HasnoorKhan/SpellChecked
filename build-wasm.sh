#!/bin/sh
# Build the C engine as WebAssembly (web/engine.wasm) and copy the dictionary
# next to it so the "web" folder is a complete static website.
#
# Needs a C compiler that can target WebAssembly/WASI. The easiest one:
#     pip install ziglang
# (clang with the wasm32-wasi target works too.)
set -e
cd "$(dirname "$0")"
python3 -m ziglang cc -target wasm32-wasi -mexec-model=reactor -O2 -std=c11 -D_WASI_EMULATED_PROCESS_CLOCKS -Wl,--strip-all \
    -o web/engine.wasm wasm_api.c spell_checker.c dictionary.c suggestion.c -lwasi-emulated-process-clocks
cp dictionary.txt web/dictionary.txt
ls -l web/engine.wasm web/dictionary.txt
echo "WebAssembly build OK."
