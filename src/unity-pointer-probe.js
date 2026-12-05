// Read-only scan of the loaded Unity heap. Returns addresses only, never calls a function.
function unityPointerProbeScript() {
  return `(() => {
    const module = window.unityInstance && window.unityInstance.Module || window.Module;
    const heap = module && module.HEAPU8;
    if (!heap) return { error: 'Unity heap is not visible' };
    const started = performance.now();
    const budget = 20000;
    let truncated = false;
    const timedOut = () => {
      if (performance.now() - started < budget) return false;
      truncated = true;
      return true;
    };
    const terms = ['SetTimeScale', 'GetTimeScale', 'time.scale'];
    const strings = terms.map((term) => {
      const codes = new Uint8Array(term.length + 1);
      for (let i = 0; i < term.length; i++) codes[i] = term.charCodeAt(i);
      return { term, codes, len: term.length, addresses: [], references: [] };
    });
    const byFirst = new Array(256);
    for (const item of strings) byFirst[item.codes[0]] = item;
    const h = heap, hLen = h.length;
    const f64 = (h.byteOffset & 7) === 0 ? new Float64Array(h.buffer, h.byteOffset, hLen >>> 3) : null;
    const fastEnd = f64 ? (hLen & ~7) : 0;
    let remainingFind = strings.length;
    for (let i = 0; i < hLen && remainingFind > 0; i++) {
      if ((i & 0xfffff) === 0 && timedOut()) break;
      if (f64 && (i & 7) === 0) {
        while (i < fastEnd && f64[i >>> 3] === 0) {
          i += 8;
          if ((i & 0xfffff) === 0 && timedOut()) { remainingFind = 0; break; }
        }
        if (i >= hLen || remainingFind === 0) break;
      }
      const item = byFirst[h[i]];
      if (!item || item.addresses.length >= 8 || i + item.len >= hLen || h[i + item.len] !== 0) continue;
      let matched = true;
      for (let j = 1; j < item.len; j++) if (h[i + j] !== item.codes[j]) { matched = false; break; }
      if (!matched) continue;
      item.addresses.push(i);
      if (item.addresses.length === 8) remainingFind--;
    }
    const hex = (value) => '0x' + (value >>> 0).toString(16);
    const words = heap.byteOffset % 4 === 0 && heap.length % 4 === 0
      ? new Uint32Array(heap.buffer, heap.byteOffset, heap.length >>> 2) : null;
    const targetMap = new Map();
    let minAddr = Infinity, maxAddr = -1, remainingTerms = 0;
    for (const item of strings) {
      if (!item.addresses.length) continue;
      remainingTerms++;
      for (const addr of item.addresses) {
        if (addr < minAddr) minAddr = addr;
        if (addr > maxAddr) maxAddr = addr;
        const list = targetMap.get(addr);
        if (list) list.push(item);
        else targetMap.set(addr, [item]);
      }
    }
    if (words && remainingTerms && !truncated) {
      for (let i = 0, wLen = words.length; i < wLen && remainingTerms > 0; i++) {
        if ((i & 0xfffff) === 0 && timedOut()) break;
        const value = words[i];
        if (value < minAddr || value > maxAddr) continue;
        const matchedItems = targetMap.get(value);
        if (!matchedItems) continue;
        const before = [
          i >= 4 ? hex(words[i - 4]) : null, i >= 3 ? hex(words[i - 3]) : null,
          i >= 2 ? hex(words[i - 2]) : null, i >= 1 ? hex(words[i - 1]) : null,
        ];
        const at = i * 4;
        for (let k = 0; k < matchedItems.length; k++) {
          const item = matchedItems[k];
          if (item.references.length >= 8) continue;
          item.references.push({ at, target: value, before: k === 0 ? before : before.slice() });
          if (item.references.length === 8) remainingTerms--;
        }
      }
    }
    return {
      heapBytes: heap.length, bytesScanned: truncated ? null : heap.length,
      truncated, aligned: !!words, elapsedMs: Math.round(performance.now() - started),
      strings: strings.map(({ term, addresses, references }) => ({ term, addresses, references })),
    };
  })()`;
}

module.exports = { unityPointerProbeScript };
