// Only applied to the DMM osapi game-host frame, never to the game's canvas.
function osapiLayoutScript(enabled) {
  return `(() => {
    const key = '__cristeOsapiLayout';
    if (!window[key]) {
      const saved = new Map();
      let activeFrame = null;
      let scheduled = false;
      let lastScale = -1;
      const set = (element, property, value) => {
        if (!saved.has(element)) saved.set(element, element.getAttribute('style'));
        element.style.setProperty(property, value, 'important');
      };
      const restore = () => {
        for (const [element, style] of saved) {
          if (style === null) element.removeAttribute('style');
          else element.setAttribute('style', style);
        }
        saved.clear();
        activeFrame = null;
        lastScale = -1;
      };
      const update = () => {
        scheduled = false;
        if (!window[key].enabled) { if (saved.size) restore(); return; }
        if (!document.body) return;
        let frame = activeFrame && activeFrame.isConnected ? activeFrame : null;
        if (!frame) {
          const iframes = document.getElementsByTagName('iframe');
          for (let i = 0; i < iframes.length; i++) {
            const rect = iframes[i].getBoundingClientRect();
            if (rect.width >= 480 && rect.height >= 320) { frame = iframes[i]; break; }
          }
        }
        if (!frame) return;
        const scale = Math.min(innerWidth / 1136, innerHeight / 640);
        if (frame === activeFrame) {
          if (scale !== lastScale) {
            lastScale = scale;
            set(frame, 'transform', 'translate(-50%, -50%) scale(' + scale + ')');
          }
          return;
        }
        restore();
        activeFrame = frame;
        lastScale = scale;
        set(document.documentElement, 'height', '100%');
        set(document.documentElement, 'background', '#fff');
        set(document.body, 'height', '100vh');
        set(document.body, 'min-height', '100vh');
        set(document.body, 'margin', '0');
        set(document.body, 'background', '#fff');
        for (let node = frame.parentElement; node && node !== document.body; node = node.parentElement) {
          set(node, 'overflow', 'visible');
          set(node, 'transform', 'none');
        }
        set(frame, 'position', 'fixed');
        set(frame, 'top', '50%');
        set(frame, 'left', '50%');
        set(frame, 'width', '1136px');
        set(frame, 'height', '640px');
        set(frame, 'transform-origin', 'center center');
        set(frame, 'transform', 'translate(-50%, -50%) scale(' + scale + ')');
        set(frame, 'margin', '0');
        set(frame, 'background', '#fff');
      };
      const schedule = () => {
        if (!scheduled) { scheduled = true; requestAnimationFrame(update); }
      };
      window[key] = { enabled: false, update };
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
      window.addEventListener('resize', schedule);
    }
    window[key].enabled = ${JSON.stringify(enabled)};
    window[key].update();
  })();`;
}

module.exports = { osapiLayoutScript };
