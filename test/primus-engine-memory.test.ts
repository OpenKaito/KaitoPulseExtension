import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  engineMemoryPages,
  engineMemoryScript,
  injectOffscreenScripts,
  lowerEngineMemoryMinimum,
} from '../scripts/primus-engine-memory.ts';

const leb = (value: number, length: number) => {
  const out: number[] = [];
  for (let i = 0; i < length; i += 1) {
    const low = value & 0x7f;
    value = Math.floor(value / 128);
    out.push(i < length - 1 ? low | 0x80 : low);
  }
  return out;
};
const name = (text: string) => [text.length, ...Buffer.from(text)];

function wasmWithMemory(min: number, max: number, flags = 0x03): Uint8Array {
  const imports = [
    2,
    ...name('env'),
    ...name('fn'),
    0x00,
    0,
    ...name('env'),
    ...name('memory'),
    0x02,
    flags,
    ...leb(min, 3),
    ...leb(max, 3),
  ];
  const typeSection = [0x01, 4, 1, 0x60, 0, 0];
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...typeSection, 0x02, imports.length, ...imports]);
}

test('the engine keeps its full memory as the first choice and falls back to 1 GB and 512 MB', () => {
  assert.deepEqual(engineMemoryPages(wasmWithMemory(56000, 56000)), [56000, 16384, 8192]);
  assert.throws(() => engineMemoryPages(wasmWithMemory(256, 56000)), /no longer fixed/);
  assert.throws(() => engineMemoryPages(wasmWithMemory(56000, 56000, 0x01)), /unexpected wasm memory import/);
  assert.throws(() => engineMemoryPages(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])), /not a wasm module/);
});

test('only the declared minimum changes, so every fallback size links against the module', async () => {
  const original = wasmWithMemory(56000, 56000);
  const patched = lowerEngineMemoryMinimum(original, 8192);
  assert.equal(patched.length, original.length);
  assert.deepEqual(engineMemoryPages(original), [56000, 16384, 8192]);
  const differing = [...patched].flatMap((byte, i) => (byte === original[i] ? [] : [i]));
  assert.ok(differing.length > 0 && differing.length <= 3);
  const module = await WebAssembly.compile(lowerEngineMemoryMinimum(wasmWithMemory(4, 4), 1).slice());
  const memoryImport = WebAssembly.Module.imports(module).find((i) => i.kind === 'memory');
  assert.equal(memoryImport?.name, 'memory');
  for (const pages of [4, 2, 1]) {
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    await WebAssembly.instantiate(module, { env: { fn: () => {}, memory } });
  }
});

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

function runScript(pages: number[], allocatable: (pages: number) => boolean, Module?: Record<string, unknown>) {
  const attempts: number[] = [];
  const warnings: unknown[][] = [];
  class Memory {
    readonly descriptor: { initial: number };
    constructor(descriptor: { initial: number }) {
      this.descriptor = descriptor;
      attempts.push(descriptor.initial);
      if (!allocatable(descriptor.initial)) throw new RangeError('WebAssembly.Memory(): could not allocate memory');
    }
  }
  const context: Record<string, unknown> = {
    ...(Module ? { Module } : {}),
    WebAssembly: { Memory },
    console: { warn: (...args: unknown[]) => warnings.push(args), error: (...args: unknown[]) => warnings.push(args) },
  };
  context.globalThis = context;
  vm.runInNewContext(engineMemoryScript(pages), context);
  return { context, attempts, warnings };
}

test('a machine that can commit the full memory gets exactly what it got before', () => {
  const { context, attempts, warnings } = runScript([56000, 16384, 8192], () => true);
  assert.deepEqual(attempts, [56000]);
  assert.equal((context.Module as { wasmMemory: { descriptor: { initial: number } } }).wasmMemory.descriptor.initial, 56000);
  assert.deepEqual(warnings, []);
});

test('a machine that cannot commit the full memory starts the engine on the largest size it can', () => {
  const { context, attempts, warnings } = runScript([56000, 16384, 8192], (pages) => pages <= 8192);
  assert.deepEqual(attempts, [56000, 16384, 8192]);
  assert.deepEqual(plain(context.__kaitoEngineMemory), { pages: 8192, failed: [56000, 16384] });
  assert.equal(warnings.length, 1);
});

test('existing Module settings survive and nothing is provided when every size fails', () => {
  const preset = { print: 'keep' };
  const kept = runScript([56000, 16384], (pages) => pages === 16384, preset);
  assert.equal(kept.context.Module, preset);
  assert.equal(preset.print, 'keep');
  assert.ok((preset as { wasmMemory?: unknown }).wasmMemory);
  const none = runScript([56000, 16384], () => false);
  assert.equal(none.context.Module, undefined);
  assert.deepEqual(plain(none.context.__kaitoEngineMemory), { pages: 0, failed: [56000, 16384] });
});

test('the memory script always loads before the engine, even when the guard is already there', () => {
  const scripts = ['kaito-runtime-guard.js', 'kaito-engine-memory.js'];
  const order = (html: string) => [...html.matchAll(/src="([^"]+)"/g)].map((m) => m[1]);
  const vendor = '<body>\n  <script src="offscreen.js"></script>\n  <script src="client_plugin.js"></script>\n</body>';
  const expected = [...scripts, 'offscreen.js', 'client_plugin.js'];
  assert.deepEqual(order(injectOffscreenScripts(vendor, scripts)), expected);
  const guarded = vendor.replace('<script src="offscreen.js">', '<script src="kaito-runtime-guard.js"></script><script src="offscreen.js">');
  assert.deepEqual(order(injectOffscreenScripts(guarded, scripts)), expected);
  const done = injectOffscreenScripts(vendor, scripts);
  assert.equal(injectOffscreenScripts(done, scripts), done);
  assert.throws(() => injectOffscreenScripts('<body></body>', scripts), /exactly once/);
});

test('a truncated engine binary is refused instead of shipped', () => {
  const full = wasmWithMemory(56000, 56000);
  assert.throws(() => lowerEngineMemoryMinimum(full.slice(0, full.length - 1), 8192));
});
