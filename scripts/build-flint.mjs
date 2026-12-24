// Compiles src/client/flint/flint.c into flint.wasm. Needs clang and wasm-ld (the `lld` package, or the copy inside a Rust
// toolchain). The result is kept in the repository, so only someone who changes the C file has to run this.
import { execFileSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const names = ['wasm-ld', 'wasm-ld-20', 'wasm-ld-19', 'wasm-ld-18'];
const ld = process.env.WASM_LD
  ?? process.env.PATH.split(delimiter).flatMap((d) => names.map((n) => join(d, n))).find((p) => existsSync(p))
  ?? globSync(join(homedir(), '.rustup/toolchains/*/lib/rustlib/*/bin/gcc-ld/wasm-ld'))[0];
if (!ld) throw new Error('No wasm-ld found. Install lld, or set WASM_LD to its path.');
execFileSync('clang', ['--target=wasm32', '-O3', '-ffast-math', '-fno-finite-math-only', '-msimd128', '-mbulk-memory', '-mnontrapping-fptoint', '-nostdlib', '-ffreestanding', '-Wall', '-Wextra', `-fuse-ld=${ld}`,
  '-Wl,--no-entry', '-Wl,--strip-all', '-Wl,-z,stack-size=65536', '-Wl,--initial-memory=33554432', '-o', 'src/client/flint/flint.wasm', 'src/client/flint/flint.c'], { stdio: 'inherit' });
