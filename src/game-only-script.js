// Runs in the DMM play page's main world. Leave the page and its game frame in place:
// changing iframe src or moving it can invalidate its DMM launch/session context.
function gameOnlyScript(enabled) {
  return `(() => {
    const key = '__cristeGameOnly';
    if (!window[key]) {
      const previous = new Map();
      let scheduled = false;
      let stage = null;
      let colors = ['#20222a', '#20222a', '#20222a', '#20222a'];
      const remember = (element) => {
        if (!previous.has(element)) previous.set(element, element.getAttribute('style'));
      };
      const set = (element, name, value) => {
        remember(element);
        element.style.setProperty(name, value, 'important');
      };
      const restore = () => {
        for (const [element, style] of previous) {
          if (style === null) element.removeAttribute('style');
          else element.setAttribute('style', style);
        }
        previous.clear();
        stage = null;
      };
      let lastIframeCount = -1;
      const adPattern = /google|doubleclick|googletagmanager|recaptcha|twitter/i;
      const candidate = () => {
        const iframes = document.getElementsByTagName('iframe');
        let bestFrame = null, bestArea = 0;
        for (let i = 0; i < iframes.length; i++) {
          const frame = iframes[i];
          const src = frame.getAttribute('src') || '';
          if (adPattern.test(src)) continue;
          const rect = frame.getBoundingClientRect();
          if (rect.width >= 480 && rect.height >= 320) {
            const area = rect.width * rect.height;
            if (area > bestArea) { bestArea = area; bestFrame = frame; }
          }
        }
        if (bestFrame) return bestFrame;
        // Some games draw directly on the play page instead of in an iframe.
        const canvases = document.getElementsByTagName('canvas');
        let bestCanvas = null;
        bestArea = 0;
        for (let i = 0; i < canvases.length; i++) {
          const canvas = canvases[i];
          const rect = canvas.getBoundingClientRect();
          if (rect.width >= 480 && rect.height >= 320) {
            const area = rect.width * rect.height;
            if (area > bestArea) { bestArea = area; bestCanvas = canvas; }
          }
        }
        return bestCanvas?.parentElement || null;
      };
      const update = () => {
        scheduled = false;
        if (!document.body) return;
        if (!window[key].enabled) { if (previous.size) restore(); lastIframeCount = -1; return; }
        const iframeCount = document.getElementsByTagName('iframe').length;
        if (stage && stage.isConnected && stage.tagName === 'IFRAME' && iframeCount === lastIframeCount) return;
        const found = candidate();
        if (!found) { if (previous.size) restore(); lastIframeCount = -1; return; }
        lastIframeCount = iframeCount;
        if (found === stage) return;
        const rect = found.getBoundingClientRect();
        const ratio = Math.min(2.5, Math.max(0.5, rect.width / rect.height));
        restore();
        stage = found;
        const path = [];
        for (let node = stage; node && node !== document.body; node = node.parentElement) path.push(node);
        if (!path.length || path[path.length - 1].parentElement !== document.body) return;
        for (const node of path) {
          for (const sibling of node.parentElement.children) {
            if (sibling !== node) set(sibling, 'visibility', 'hidden');
          }
          set(node, 'visibility', 'visible');
          if (node !== stage) {
            set(node, 'overflow', 'visible');
            set(node, 'transform', 'none');
            set(node, 'contain', 'none');
            set(node, 'position', 'relative');
            set(node, 'z-index', '2147483646');
            set(node, 'background', 'transparent');
          }
        }
        set(document.documentElement, 'overflow', 'hidden');
        set(document.body, 'overflow', 'hidden');
        set(document.documentElement, 'background', '#20222a');
        set(document.body, 'background', 'transparent');
        set(stage, 'position', 'fixed');
        set(stage, 'inset', 'auto');
        set(stage, 'top', '50%');
        set(stage, 'left', '50%');
        // Fit the whole game at its native aspect ratio, without a size cap.
        const aspect = stage.tagName === 'IFRAME' ? 1136 / 640 : ratio;
        const width = 'min(100vw, calc(100vh * ' + aspect + '))';
        const height = 'min(100vh, calc(100vw / ' + aspect + '))';
        set(stage, 'width', width);
        set(stage, 'height', height);
        set(stage, 'transform', 'translate(-50%, -50%)');
        set(stage, 'margin', '0');
        set(stage, 'border', '0');
        set(stage, 'box-shadow', 'none');
        set(stage, 'mask-image', 'none');
        set(stage, 'z-index', '2147483647');
        window[key].setColors(colors);
      };
      const schedule = () => {
        if (!scheduled) { scheduled = true; requestAnimationFrame(update); }
      };
      window[key] = {
        enabled: false,
        update,
        getStageRect: () => {
          if (!window[key].enabled || !stage?.isConnected) return null;
          const rect = stage.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
            viewportWidth: innerWidth, viewportHeight: innerHeight };
        },
        setColors: (next) => {
          if (!Array.isArray(next) || next.length !== 4 ||
              !next.every((color) => /^#[0-9a-f]{6}$/i.test(color))) return;
          colors = next;
          if (stage) set(document.documentElement, 'background',
            'conic-gradient(from 0deg at 50% 50%, ' +
            colors[0] + ' 0deg, ' + colors[1] + ' 90deg, ' +
            colors[2] + ' 180deg, ' + colors[3] + ' 270deg, ' +
            colors[0] + ' 360deg)');
        },
      };
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
      window.addEventListener('resize', schedule);
    }
    window[key].enabled = ${JSON.stringify(enabled)};
    window[key].update();
  })();`;
}

module.exports = { gameOnlyScript };
