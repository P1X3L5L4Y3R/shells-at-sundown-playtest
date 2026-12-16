(() => {
  "use strict";

  const databaseName = "shells-at-sundown-playtest";
  const activeKey = "sas.telemetry.breadcrumb.active";
  const interruptedKey = "sas.telemetry.breadcrumb.interrupted";
  let databasePromise;
  let loading;
  let loaded = false;
  let latestReport = "";
  let history;
  let savedReport = "";
  let interruptedReport = "";
  let interruptedRunId = "";
  let queued;
  let writing = false;
  let exportStatus = 0;
  let exportRequest = 0;
  let current;
  let browserFailure;
  const longTasks = [];
  const observesLongTasks = window.PerformanceObserver?.supportedEntryTypes?.includes("longtask") === true;
  if (observesLongTasks) {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        longTasks.push({ elapsedMilliseconds: entry.startTime, durationMilliseconds: entry.duration, name: entry.name });
        if (longTasks.length > 40) longTasks.shift();
      }
    }).observe({ type: "longtask", buffered: true });
  }

  function readLocal(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  }

  function writeLocal(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  let interrupted = readLocal(interruptedKey);
  const previous = readLocal(activeKey);
  if (previous?.runId && !previous.ended) {
    interrupted = {
      ...previous,
      recovery: {
        detectedUtc: new Date().toISOString(),
        browserDiscardedPreviousPage: document.wasDiscarded === true
      }
    };
    if (writeLocal(interruptedKey, interrupted)) {
      try { localStorage.removeItem(activeKey); } catch { /* Browser storage may be unavailable. */ }
    }
  }

  const browser = {
    userAgent: navigator.userAgent,
    deviceMemoryGiB: navigator.deviceMemory ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    devicePixelRatio: window.devicePixelRatio,
    pageTimeOriginMillisecondsUtc: performance.timeOrigin,
    observesLongTasks
  };

  function open() {
    if (databasePromise) return databasePromise;
    databasePromise = new Promise(resolve => {
      try {
        const request = indexedDB.open(databaseName, 1);
        request.onupgradeneeded = () => request.result.createObjectStore("reports");
        request.onsuccess = () => {
          const database = request.result;
          database.onversionchange = () => {
            database.close();
            databasePromise = null;
          };
          resolve(database);
        };
        request.onerror = request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return databasePromise;
  }

  function legacyMetadata(report) {
    const header = typeof report === "string" ? report.slice(0, 2048) : "";
    const runId = /"runId"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    const outcome = /"outcome"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    return runId && outcome ? { runId, ended: outcome !== "in-progress" } : null;
  }

  function prepare() {
    if (loading) return loading;
    loading = open().then(database => {
      if (!database) return;
      return new Promise(resolve => {
        try {
          const transaction = database.transaction("reports", "readwrite");
          const store = transaction.objectStore("reports");
          const latest = store.get("latest");
          const metadata = store.get("latestMetadata");
          const archive = store.get("interrupted");
          archive.onsuccess = () => {
            savedReport = typeof latest.result === "string" ? latest.result : "";
            const lastRun = metadata.result || legacyMetadata(savedReport);
            interruptedReport = archive.result?.report || "";
            interruptedRunId = archive.result?.runId || "";
            if (savedReport && lastRun && !lastRun.ended && !(previous?.runId === lastRun.runId && previous.ended)) {
              interruptedReport = savedReport;
              interruptedRunId = lastRun.runId;
              store.put({ report: savedReport, runId: lastRun.runId }, "interrupted");
            }
          };
          transaction.oncomplete = transaction.onabort = transaction.onerror = resolve;
        } catch {
          resolve();
        }
      });
    }).finally(() => { loaded = true; });
    return loading;
  }

  async function flush() {
    writing = true;
    await prepare();
    const database = await open();
    while (database && queued) {
      const snapshot = queued;
      queued = null;
      await new Promise(resolve => {
        try {
          const transaction = database.transaction("reports", "readwrite");
          const store = transaction.objectStore("reports");
          store.put(snapshot.report, "latest");
          store.put(snapshot.metadata, "latestMetadata");
          transaction.oncomplete = transaction.onabort = transaction.onerror = resolve;
        } catch {
          resolve();
        }
      });
    }
    writing = false;
  }

  function saveReport(report, runId, ended) {
    if (!report) return;
    latestReport = report;
    queued = { report, metadata: { runId, ended } };
    if (!writing) void flush();
  }

  // Unity serializes each append-only batch as {"rows":[...]}. Keep its exact JSON,
  // including 64-bit counters, and stitch it into the small live report once per checkpoint.
  function saveCheckpoint(header, runId, ended, events, route, samples, situations, inputSegments) {
    const previous = history?.runId === runId ? history : null;
    const next = { runId };
    const batches = { events, route, samples, situations, inputSegments };
    for (const [key, batch] of Object.entries(batches)) {
      if (batch && (!batch.startsWith('{"rows":[') || !batch.endsWith(']}'))) return false;
      const rows = batch ? batch.slice('{"rows":['.length, -2) : "";
      const prefix = previous?.[key] || "";
      next[key] = prefix && rows ? prefix + "," + rows : prefix || rows;
    }
    const found = new Set();
    const report = header.replace(/"(events|route|samples|situations|inputSegments)":\[/g,
      (marker, key, offset) => {
        if (found.has(key)) return marker;
        found.add(key);
        const hasLiveRow = header[offset + marker.length] !== "]";
        return marker + next[key] + (hasLiveRow && next[key] ? "," : "");
      });
    if (found.size !== Object.keys(batches).length) return false;
    history = ended ? null : next;
    saveReport(report, runId, ended);
    return true;
  }

  function saveBreadcrumb(json) {
    try {
      const crumb = JSON.parse(json);
      if (!crumb?.runId) return;
      const failure = current?.runId === crumb.runId ? current.failure : null;
      current = { ...crumb, browser, longTasks: longTasks.slice() };
      if (failure) current.failure = failure;
      writeLocal(activeKey, current);
    } catch {
      // Preserve the most recent complete breadcrumb.
    }
  }

  function recordFailure(kind, message) {
    if (browserFailure) return;
    browserFailure = {
      kind, message: String(message || "").slice(0, 450),
      atUtc: new Date().toISOString(), visibility: document.visibilityState
    };
    if (current) {
      current.failure = browserFailure;
      current.longTasks = longTasks.slice();
      writeLocal(activeKey, current);
    }
  }

  function download(parts, name) {
    let url;
    let link;
    try {
      link = document.createElement("a");
      if (!("download" in link)) return -1;
      url = URL.createObjectURL(new Blob(parts, { type: "application/json" }));
      link.href = url;
      link.download = `shells-at-sundown-${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return 1;
    } catch {
      if (url) URL.revokeObjectURL(url);
      return -1;
    } finally {
      link?.remove();
    }
  }

  function downloadRecovery(includeCurrent) {
    const breadcrumb = includeCurrent && current ? current : interrupted;
    let report = interruptedRunId && (!breadcrumb || breadcrumb.runId === interruptedRunId) ? interruptedReport : "";
    if (includeCurrent && current && legacyMetadata(latestReport)?.runId === current.runId) report = latestReport;
    if (!report && !breadcrumb && !(includeCurrent && browserFailure)) return 0;
    // Blob parts keep the large JSON report out of a second parse/stringify pass.
    return download([
      '{"schemaVersion":1,"kind":"interrupted-playtest","browserFailure":',
      JSON.stringify(includeCurrent ? browserFailure || null : breadcrumb?.failure || null),
      ',"breadcrumb":', JSON.stringify(breadcrumb || null), ',"playtest":', report || "null", "}"
    ], "interrupted");
  }

  function exportReport(report, recover = false, includeCurrent = false) {
    const request = ++exportRequest;
    const active = () => {
      if (recover) return downloadRecovery(includeCurrent);
      const payload = report || latestReport || savedReport;
      if (!payload) return 0;
      if (payload[0] !== "{" || (!report && !latestReport)) return download([payload], "playtest");
      const sample = JSON.stringify({ browser, longTasks });
      return download(['{"webDiagnostics":', sample, ",", payload.slice(1)], "playtest");
    };
    if (loaded || (!recover && (report || latestReport))) return exportStatus = active();
    exportStatus = 2;
    void prepare().then(() => {
      if (exportRequest === request) exportStatus = active();
    });
    return exportStatus;
  }

  window.ShellsRunTelemetry = {
    prepare, saveReport, saveCheckpoint, saveBreadcrumb, recordFailure, exportReport,
    exportStatus: () => exportStatus
  };
  void prepare();
})();
