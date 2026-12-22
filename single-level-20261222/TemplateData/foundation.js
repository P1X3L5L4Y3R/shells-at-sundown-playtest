(() => {
  "use strict";

  const canvas = document.getElementById("unity-canvas");
  const safeAreaProbe = document.getElementById("safe-area");
  const parameters = new URLSearchParams(location.search);
  const hostMuted = parameters.get("mute") === "true";
  const graphicsPreferenceKey = "sas.webGraphicsPreset";
  const presetDprCaps = [1.25, 1.5, 2];
  const defaultGraphicsPreset = 1;
  // Limit the canvas separately from URP's scene scale on large and high-DPI displays.
  const presetPixelBudgets = [1920 * 1080, 2560 * 1440, 3840 * 2160];
  const requestedDpr = Number(parameters.get("dpr"));
  const explicitDprCap = Number.isFinite(requestedDpr) && requestedDpr > 0
    ? Math.max(0.75, Math.min(requestedDpr, 3)) : null;
  const activePointers = new Set();
  let graphicsPreset = readGraphicsPreset();
  let unityModule;
  let pixelRatioQuery;
  let subscriptions = [];
  let observer;
  let interruptionRevision = 0;
  let cancellationRevision = 0;
  let safeAreaRevision = 0;
  let safeInsets = [0, 0, 0, 0];
  let blurred = false;
  let pageHidden = false;
  let interrupted = false;
  let audioBlocked = true;
  let audioGesture = false;
  let managedAudio = false;
  let audio;
  let audioResume;
  let cueRevision = 0;
  const voices = new Set();

  function readGraphicsPreset() {
    switch (parameters.get("quality")?.toLowerCase()) {
      case "potato":
      case "low":
      case "performance": return 0;
      case "default":
      case "medium":
      case "balanced": return 1;
      case "ultra":
      case "high": return 2;
    }
    try {
      const saved = window.localStorage.getItem(graphicsPreferenceKey);
      if (saved === "0" || saved === "1" || saved === "2") return Number(saved);
    } catch {
      // Private or embedded browsing can deny access to storage.
    }
    return defaultGraphicsPreset;
  }

  function canvasDevicePixelRatio() {
    const nativeDpr = window.devicePixelRatio || 1;
    if (explicitDprCap !== null) return Math.min(nativeDpr, explicitDprCap);
    const box = canvas.getBoundingClientRect();
    const width = Math.max(1, box.width);
    const height = Math.max(1, box.height);
    const budgetDpr = Math.sqrt(presetPixelBudgets[graphicsPreset] / (width * height));
    return Math.min(nativeDpr, presetDprCaps[graphicsPreset],
      Math.floor(width * budgetDpr) / width, Math.floor(height * budgetDpr) / height);
  }

  function refreshCanvasResolution() {
    // The Unity 6.3 framework reads this property while synchronizing its canvas.
    if (unityModule) unityModule.devicePixelRatio = canvasDevicePixelRatio();
  }

  function setGraphicsPreset(preset, module) {
    if (!Number.isInteger(preset) || preset < 0 || preset >= presetDprCaps.length) return;
    if (module) unityModule = module;
    graphicsPreset = preset;
    try {
      window.localStorage.setItem(graphicsPreferenceKey, String(preset));
    } catch {
      // The selection still applies to the current play session.
    }
    refreshCanvasResolution();
  }

  function watchPixelRatio() {
    pixelRatioQuery?.removeEventListener?.("change", onPixelRatioChanged);
    pixelRatioQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    pixelRatioQuery?.addEventListener?.("change", onPixelRatioChanged);
  }

  function onPixelRatioChanged() {
    watchPixelRatio();
    refreshCanvasResolution();
  }

  function listen(target, type, handler, capture = false) {
    target.addEventListener(type, handler, capture);
    subscriptions.push(() => target.removeEventListener(type, handler, capture));
  }

  function cancelInput() {
    for (const pointerId of activePointers) {
      if (canvas.hasPointerCapture && canvas.hasPointerCapture(pointerId))
        canvas.releasePointerCapture(pointerId);
    }
    activePointers.clear();
    cancellationRevision++;
  }

  function stopCue() {
    cueRevision++;
    for (const voice of voices) {
      voice.stop();
      voice.disconnect();
    }
    voices.clear();
  }

  function refreshInterruption() {
    const next = blurred || pageHidden || document.hidden;
    if (next && !interrupted) {
      interruptionRevision++;
      cancelInput();
      stopCue();
    }
    interrupted = next;
  }

  function refreshSafeArea() {
    const css = getComputedStyle(safeAreaProbe);
    const box = canvas.getBoundingClientRect();
    const left = parseFloat(css.paddingLeft) || 0;
    const top = parseFloat(css.paddingTop) || 0;
    const right = innerWidth - (parseFloat(css.paddingRight) || 0);
    const bottom = innerHeight - (parseFloat(css.paddingBottom) || 0);
    const clamp = value => Math.min(1, Math.max(0, value));
    const width = Math.max(1, box.width);
    const height = Math.max(1, box.height);
    const next = [
      clamp((left - box.left) / width),
      clamp((top - box.top) / height),
      clamp((box.right - right) / width),
      clamp((box.bottom - bottom) / height)
    ];
    if (next.some((value, edge) => Math.abs(value - safeInsets[edge]) > 0.0001)) {
      safeInsets = next;
      safeAreaRevision++;
    }
  }

  function refreshCanvasLayout() {
    refreshSafeArea();
    refreshCanvasResolution();
  }

  function activateAudio(event) {
    if (!event.isTrusted || interrupted) return;
    audioGesture = true;
    if (managedAudio) return;
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    try {
      audio ||= new Audio();
      if (audio.state !== "running") {
        audioResume = audio.resume().catch(() => {});
      }
    } catch {
      audio = undefined;
      audioResume = undefined;
    }
  }

  function playCue(isShot = false) {
    if (interrupted || audioBlocked || hostMuted || !audio) return;
    if (audio.state !== "running") {
      if (!audioResume) return;
      const request = ++cueRevision;
      const requestedAt = performance.now();
      audioResume.then(() => {
        if (request === cueRevision && performance.now() - requestedAt < 400 && audio.state === "running")
          playCue(isShot);
      });
      return;
    }
    stopCue();
    const now = audio.currentTime;
    const voice = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    const duration = isShot ? 0.110 : 0.180;
    if (isShot) {
      voice.type = "square";
      voice.frequency.setValueAtTime(330, now);
      voice.frequency.exponentialRampToValueAtTime(110, now + 0.075);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.002);
    } else {
      voice.type = "triangle";
      voice.frequency.setValueAtTime(494, now);
      voice.frequency.setValueAtTime(659, now + 0.070);
      gain.gain.exponentialRampToValueAtTime(0.090, now + 0.014);
    }
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration - 0.005);
    voice.connect(gain);
    gain.connect(audio.destination);
    voices.add(voice);
    voice.onended = () => {
      voices.delete(voice);
      voice.disconnect();
      gain.disconnect();
    };
    voice.start(now);
    voice.stop(now + duration);
  }

  function connect(module) {
    if (module) unityModule = module;
    refreshCanvasResolution();
    if (subscriptions.length) return;
    listen(document, "visibilitychange", () => {
      refreshInterruption();
      refreshCanvasLayout();
    });
    listen(window, "blur", () => {
      blurred = true;
      refreshInterruption();
    });
    listen(window, "focus", () => {
      blurred = false;
      refreshInterruption();
    });
    listen(window, "pagehide", () => {
      pageHidden = true;
      refreshInterruption();
    });
    listen(window, "pageshow", () => {
      pageHidden = false;
      refreshInterruption();
      refreshCanvasLayout();
    });
    listen(window, "resize", refreshCanvasLayout);
    if (window.visualViewport) listen(window.visualViewport, "resize", refreshCanvasLayout);
    if (window.ResizeObserver) {
      observer = new ResizeObserver(refreshCanvasLayout);
      observer.observe(canvas);
    }
    watchPixelRatio();
    listen(canvas, "contextmenu", event => event.preventDefault());
    listen(canvas, "pointerdown", event => {
      // Unity can suppress native mouse focus. A click back into a visible
      // iframe arrives before window.focus, while interrupted is still true.
      if (event.isTrusted && event.button === 0 && event.pointerType !== "touch" &&
          !pageHidden && !document.hidden && (document.activeElement !== canvas || !document.hasFocus()))
        canvas.focus({ preventScroll: true });
      activePointers.add(event.pointerId);
      if (event.isTrusted && canvas.setPointerCapture) {
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch (error) {
          if (error.name !== "NotFoundError") throw error;
        }
      }
      activateAudio(event);
    }, true);
    listen(window, "pointerup", event => activePointers.delete(event.pointerId), true);
    const cancelPointer = event => {
      // Unity's Input System clears an individual canceled touch. This fallback handles
      // a missing release for the last canvas pointer without canceling a different finger.
      if (activePointers.delete(event.pointerId) && activePointers.size === 0) cancellationRevision++;
    };
    listen(window, "pointercancel", cancelPointer, true);
    listen(canvas, "lostpointercapture", cancelPointer);
    listen(canvas, "pointerup", activateAudio, true);
    listen(canvas, "click", activateAudio, true);
    listen(canvas, "keydown", activateAudio, true);
    refreshInterruption();
    refreshCanvasLayout();
  }

  function disconnect() {
    for (const remove of subscriptions) remove();
    subscriptions = [];
    if (observer) observer.disconnect();
    observer = undefined;
    pixelRatioQuery?.removeEventListener?.("change", onPixelRatioChanged);
    pixelRatioQuery = undefined;
    unityModule = undefined;
    cancelInput();
    stopCue();
    if (audio) audio.close().catch(() => {});
    audio = undefined;
    audioResume = undefined;
    audioBlocked = true;
    managedAudio = false;
    blurred = false;
    pageHidden = false;
    interrupted = false;
  }

  window.ShellsFoundation = {
    connect,
    disconnect,
    getGraphicsPreset: () => graphicsPreset,
    setGraphicsPreset,
    canvasDevicePixelRatio,
    isInterrupted: () => interrupted,
    isHostMuted: () => hostMuted,
    hasAudioGesture: () => audioGesture,
    useUnityAudio: () => { managedAudio = true; },
    interruptionRevision: () => interruptionRevision,
    cancellationRevision: () => cancellationRevision,
    safeAreaRevision: () => safeAreaRevision,
    safeInset: edge => safeInsets[edge],
    setAudioBlocked(blocked) {
      audioBlocked = blocked;
      if (blocked) stopCue();
    },
    playCue
  };
})();
