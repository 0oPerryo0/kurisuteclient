// Read-only inspection: never calls Unity exports, SendMessage or game methods.
const { inspectManagedStoryAssembly } = require('./managed-story-metadata');
function storyDiagnosticScript() {
  return `(async () => {
    const names = (value) => {
      try { return value ? Object.getOwnPropertyNames(value) : []; } catch { return []; }
    };
    const wanted = /story|scenario|dialog|plot|messagewindow|textwindow|hideui|setvisible/i;
    const runtimeWanted = /hybridclr|hotupdate|assembly|il2cpp/i;
    const anyWanted = /story|scenario|dialog|plot|messagewindow|textwindow|hideui|setvisible|hybridclr|hotupdate|assembly|il2cpp/i;
    const noise = /history|^_ST_|^System[.]|^Microsoft[.]|^UnityEngine[.]|^Dmm[.]/i;
    const instance = window.unityInstance;
    const module = instance?.Module || window.Module;
    const exports = module?.wasmExports || module?.asm || module?.instance?.exports;
    const canvases = [...document.querySelectorAll('canvas')].slice(0, 10).map((canvas) => ({
      width: canvas.width, height: canvas.height,
    }));
    const resources = [...new Set(performance.getEntriesByType('resource').map((entry) => {
      try {
        const name = new URL(entry.name).pathname.split('/').pop();
        return /^[\\w.-]{1,180}$/.test(name || '') &&
          /\\.(?:dll|bytes|bundle|wasm|data|json|unityweb|br|gz)$/i.test(name) ? name : null;
      } catch { return null; }
    }).filter(Boolean))].slice(0, 200);
    let heap = module?.HEAPU8;
    const candidates = new Set();
    const runtimeCandidates = new Set();
    const inspectAssembly = ${inspectManagedStoryAssembly.toString()};
    const managedStoryAssemblies = [];
    const heapBytes = heap?.length || 0;
    const limit = Math.min(heapBytes, 768 * 1024 * 1024);
    const chunkBytes = 4 * 1024 * 1024;
    let storyNamesTruncated = false;
    let heapChanged = false;
    let scanned = 0;
    if (heap) {
      // 1 = valid identifier start [A-Za-z_], 2 = valid continuation [0-9.+-], 0 = invalid.
      const idChar = new Uint8Array(128);
      for (let c = 65; c <= 90; c++) idChar[c] = 1;
      for (let c = 97; c <= 122; c++) idChar[c] = 1;
      idChar[95] = 1;
      for (let c = 48; c <= 57; c++) idChar[c] = 2;
      idChar[46] = 2; idChar[43] = 2; idChar[45] = 2;
      let start = 0;
      let idValid = true;
      for (let offset = 0; offset < limit; offset += chunkBytes) {
        const currentHeap = module?.HEAPU8;
        if (!currentHeap || currentHeap.length < limit) { heapChanged = true; break; }
        if (currentHeap !== heap) { heapChanged = true; heap = currentHeap; }
        const h = heap;
        const f64 = (h.byteOffset & 7) === 0 ? new Float64Array(h.buffer, h.byteOffset, h.length >>> 3) : null;
        const end = Math.min(limit, offset + chunkBytes);
        const fastEnd = f64 ? (end & ~7) : 0;
        for (let i = offset; i < end; i++) {
          if (i === start && f64 && (i & 7) === 0) {
            while (i < fastEnd && f64[i >>> 3] === 0) i += 8;
            start = i;
            if (i >= end) break;
          }
          const byte = h[i];
          if (byte >= 32 && byte <= 126) {
            if (byte === 77 && i + 64 <= limit && h[i + 1] === 90 && managedStoryAssemblies.length < 4) {
              const pe = (h[i + 60] | h[i + 61] << 8 | h[i + 62] << 16 | h[i + 63] << 24) >>> 0;
              if (pe <= 4096 && i + pe + 4 <= limit &&
                  h[i + pe] === 80 && h[i + pe + 1] === 69 && h[i + pe + 2] === 0 && h[i + pe + 3] === 0) {
                const result = inspectAssembly(h, i);
                if (result) managedStoryAssemblies.push(result);
              }
            }
            if (idValid) {
              const kind = idChar[byte];
              if (i === start ? kind !== 1 : (kind === 0 || i - start >= 100)) idValid = false;
            }
            continue;
          }
          if (byte === 0 && idValid) {
            const length = i - start;
            if (length >= 5 && length <= 100) {
              const text = String.fromCharCode.apply(null, h.subarray(start, i));
              if (anyWanted.test(text)) {
                if (wanted.test(text) && !noise.test(text)) {
                  if (candidates.size < 500) candidates.add(text);
                  else if (!candidates.has(text)) storyNamesTruncated = true;
                }
                if (runtimeWanted.test(text) && runtimeCandidates.size < 40) runtimeCandidates.add(text);
              }
            }
          }
          start = i + 1;
          idValid = true;
        }
        scanned = end;
        // Yield between chunks so the game/browser can process input and paint.
        if (end < limit) await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return {
      engine: 'Unity WebGL', unityReady: !!instance,
      sendMessageAvailable: typeof instance?.SendMessage === 'function',
      moduleAvailable: !!module, canvases, resourceFileNames: resources,
      globalCandidateNames: names(window).filter((name) => wanted.test(name)).slice(0, 80),
      moduleCandidateNames: names(module).filter((name) => wanted.test(name)).slice(0, 80),
      exportCount: names(exports).length,
      exportCandidateNames: names(exports).filter((name) => wanted.test(name)).slice(0, 100),
      diagnosticVersion: 5,
      managedStoryAssemblies,
      heapBytes, heapBytesScanned: scanned,
      heapScanPartial: heapBytes > scanned, heapChangedDuringScan: heapChanged,
      heapCandidateNames: [...candidates],
      runtimeCandidateNames: [...runtimeCandidates], storyNamesTruncated,
      note: 'Names are leads only, not proof of active story objects or callable methods. Hot-loaded assemblies may need separate inspection.',
    };
  })()`;
}

module.exports = { storyDiagnosticScript };
