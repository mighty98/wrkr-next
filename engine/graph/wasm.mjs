// V8 compiles WebAssembly in the background, and with these very large parsers that goes wrong: Node 24 can die in it
// ("Fatal process out of memory: Zone"), and Node 22 can finish its work and never exit: often while it goes on
// optimising after the start, and now and then, on a busy computer, still while it compiles at all. So nothing of it is
// left to the background. A short run is as quick as before or quicker, reading a big project about a quarter slower than
// with optimising.
// Import this before the first parser is loaded.
import v8 from 'node:v8';

for (const flag of ['--no-wasm-tier-up', '--no-wasm-dynamic-tiering', '--no-wasm-async-compilation', '--wasm-num-compilation-tasks=0']) v8.setFlagsFromString(flag);
