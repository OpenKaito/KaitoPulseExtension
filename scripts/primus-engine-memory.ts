export const ENGINE_MEMORY_SCRIPT = 'kaito-engine-memory.js';

const FALLBACK_PAGES = [16384, 8192] as const;

type MemoryImport = { minOffset: number; minLength: number; min: number; max: number };

function readLeb(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let next = offset;
  for (;;) {
    if (next >= bytes.length || shift > 28) throw new Error('[primus] malformed wasm LEB128');
    const byte = bytes[next++];
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (byte < 0x80) return { value, next };
  }
}

function readName(bytes: Uint8Array, offset: number): { name: string; next: number } {
  const { value: length, next } = readLeb(bytes, offset);
  return {
    name: new TextDecoder().decode(bytes.subarray(next, next + length)),
    next: next + length,
  };
}

function findSharedMemoryImport(bytes: Uint8Array): MemoryImport {
  if (
    bytes.length < 8 ||
    bytes[0] !== 0 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d
  ) {
    throw new Error('[primus] client_plugin.wasm is not a wasm module');
  }
  let offset = 8;
  while (offset < bytes.length) {
    const id = bytes[offset];
    const { value: size, next: body } = readLeb(bytes, offset + 1);
    if (id === 2) {
      let cursor = body;
      const count = readLeb(bytes, cursor);
      cursor = count.next;
      for (let i = 0; i < count.value; i += 1) {
        const module = readName(bytes, cursor);
        const field = readName(bytes, module.next);
        cursor = field.next;
        const kind = bytes[cursor++];
        if (kind === 0) {
          cursor = readLeb(bytes, cursor).next;
        } else if (kind === 1) {
          cursor += 1;
          const flags = bytes[cursor++];
          cursor = readLeb(bytes, cursor).next;
          if (flags & 1) cursor = readLeb(bytes, cursor).next;
        } else if (kind === 2) {
          const flags = bytes[cursor++];
          const min = readLeb(bytes, cursor);
          if (module.name !== 'env' || field.name !== 'memory' || flags !== 0x03) {
            throw new Error(
              `[primus] unexpected wasm memory import ${module.name}.${field.name} flags=${flags}`,
            );
          }
          const max = readLeb(bytes, min.next);
          return {
            minOffset: cursor,
            minLength: min.next - cursor,
            min: min.value,
            max: max.value,
          };
        } else if (kind === 3) {
          cursor += 2;
        } else {
          throw new Error(`[primus] unknown wasm import kind ${kind}`);
        }
      }
      break;
    }
    offset = body + size;
  }
  throw new Error('[primus] client_plugin.wasm has no shared memory import');
}

function encodePaddedLeb(value: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let rest = value;
  for (let i = 0; i < length; i += 1) {
    const low = rest & 0x7f;
    rest = Math.floor(rest / 128);
    out[i] = i < length - 1 ? low | 0x80 : low;
  }
  if (rest !== 0) throw new Error(`[primus] ${value} does not fit in ${length} LEB128 bytes`);
  return out;
}

export function engineMemoryPages(wasm: Uint8Array): number[] {
  const memory = findSharedMemoryImport(wasm);
  if (memory.min !== memory.max) {
    throw new Error(
      `[primus] client_plugin.wasm memory is no longer fixed (min=${memory.min} max=${memory.max}); revisit the engine memory fallback`,
    );
  }
  return [memory.max, ...FALLBACK_PAGES.filter((pages) => pages < memory.max)];
}

export function lowerEngineMemoryMinimum(wasm: Uint8Array, pages: number): Uint8Array {
  const memory = findSharedMemoryImport(wasm);
  if (pages > memory.max) throw new Error('[primus] engine memory minimum above its maximum');
  const patched = new Uint8Array(wasm);
  patched.set(encodePaddedLeb(pages, memory.minLength), memory.minOffset);
  if (!WebAssembly.validate(patched))
    throw new Error('[primus] patched client_plugin.wasm does not validate');
  return patched;
}

export function engineMemoryScript(pages: readonly number[]): string {
  return [
    '(() => {',
    `  const tiers = ${JSON.stringify(pages)};`,
    '  const failed = [];',
    '  for (const pages of tiers) {',
    '    try {',
    '      const wasmMemory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });',
    '      globalThis.Module = Object.assign(globalThis.Module || {}, { wasmMemory });',
    '      globalThis.__kaitoEngineMemory = { pages, failed };',
    "      if (failed.length) console.warn('[kaito-ext] engine memory fell back to', pages * 64 / 1024, 'MB after', failed);",
    '      return;',
    '    } catch (error) {',
    '      failed.push(pages);',
    '    }',
    '  }',
    '  globalThis.__kaitoEngineMemory = { pages: 0, failed };',
    "  console.error('[kaito-ext] engine memory unavailable', failed);",
    '})();',
    '',
  ].join('\n');
}

export function injectOffscreenScripts(html: string, scripts: readonly string[]): string {
  const entry = '<script src="offscreen.js"></script>';
  const parts = html.split(entry);
  if (parts.length !== 2) {
    throw new Error('[primus] offscreen.html no longer loads offscreen.js exactly once');
  }
  const [before, after] = parts;
  const missing = scripts.filter((script) => !before.includes(`src="${script}"`));
  return [
    before,
    ...missing.map((script) => `<script src="${script}"></script>\n  `),
    entry,
    after,
  ].join('');
}
