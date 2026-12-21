(() => {
  "use strict";

  const databaseName = "shells-at-sundown-playtest";
  const activeKey = "sas.telemetry.breadcrumb.active";
  const interruptedKey = "sas.telemetry.breadcrumb.interrupted";
  const readOnly = document.documentElement?.dataset?.readOnlyDiagnostics === "true";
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
  // One bounded write ledger per run. A queued update can supersede an
  // earlier header while the in-flight transaction still owns its chunks.
  let storage;
  let databaseState = "opening";
  const clock = () => Math.round(performance.now() * 10) / 10;
  function storageFor(runId) {
    if (storage?.runId !== runId) {
      storage = { runId, submissions: 0, coalesced: 0, commits: 0, failedWrites: 0, durableChunks: 0,
        totalWriteMs: 0, worstWriteMs: 0, worstQueueMs: 0, inFlight: false, recent: [] };
    }
    return storage;
  }

  function storageSnapshot(runId) {
    const stats = storageFor(runId);
    return { ...stats, indexedDB: databaseState, queued: queued?.runId === runId };
  }
  const longTasks = [];
  const slowFrames = [];
  const downloads = [];
  const supports = type => window.PerformanceObserver?.supportedEntryTypes?.includes(type) === true;
  // Only retain the duration and category of work. Never export URLs, query
  // parameters, script source or data from third-party browser extensions.
  function observe(type, collect) {
    if (readOnly || !supports(type)) return;
    try {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) collect(entry);
      }).observe({ type, buffered: true });
    } catch { /* Some WebViews list unsupported entry types. */ }
  }
  observe("long-animation-frame", frame => {
    if (frame.duration < 65) return;
    let scriptMs = 0;
    for (const script of frame.scripts || []) scriptMs += script.duration;
    if (slowFrames.length >= 24) slowFrames.shift();
    slowFrames.push({ atMs: Math.round(frame.startTime), durationMs: Math.round(frame.duration),
      blockingMs: Math.round(frame.blockingDuration), scriptMs: Math.round(scriptMs),
      renderMs: frame.renderStart ? Math.round(frame.startTime + frame.duration - frame.renderStart) : null });
  });
  observe("resource", entry => {
    const item = /\/(?:Build|StreamingAssets\/route)\/([\w.-]+\.(?:unityweb|bundle|loader\.js))(?:[?#]|$)/i.exec(entry.name);
    if (!item) return;
    if (downloads.length >= 20) downloads.splice(4, 1);
    downloads.push({ asset: item[1].slice(0, 80), atMs: Math.round(entry.startTime),
      durationMs: Math.round(entry.duration), bytesTransferred: entry.transferSize,
      bytesEncoded: entry.encodedBodySize, httpStatus: entry.responseStatus ?? null });
  });
  function deviceSnapshot(runId, compact = false) {
    try {
      const meter = window.ShellsDevicePerformance;
      if (!meter || readOnly) return;
      meter.beginRun?.(runId);
      const sample = meter.snapshot();
      sample.playtestBuild = "s26-fast-20261221-2";
      if (compact) {
        // Keep synchronous crash breadcrumbs short. Preserve full timelines
        // in the asynchronous checkpoint, and the latest values here.
        for (const group of [sample.battery, sample.graphics, sample.network])
          if (group?.timeline) group.timeline = group.timeline.slice(-2);
      }
      sample.page = { observedAtMs: clock(), supportsLongFrames: supports("long-animation-frame"),
        slowFrames: slowFrames.slice(compact ? -2 : 0), downloads: downloads.slice(compact ? -1 : 0) };
      return sample;
    } catch { return undefined; }
  }
  const observesLongTasks = window.PerformanceObserver?.supportedEntryTypes?.includes("longtask") === true;
  observe("longtask", entry => {
    longTasks.push({ elapsedMilliseconds: entry.startTime, durationMilliseconds: entry.duration, name: entry.name });
    if (longTasks.length > 40) longTasks.shift();
  });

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
  if (!readOnly && previous?.runId && !previous.ended) {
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
            databaseState = "closed";
            databasePromise = null;
          };
          databaseState = "open";
          resolve(database);
        };
        request.onerror = request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }).then(database => {
      if (!database) databaseState = "unavailable";
      return database;
    });
    return databasePromise;
  }

  function legacyMetadata(report) {
    const header = typeof report === "string" ? report.slice(0, 2048) : "";
    const runId = /"runId"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    const outcome = /"outcome"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    return runId && outcome ? { runId, ended: outcome !== "in-progress" } : null;
  }

  // "latest" and "interrupted" may still contain full JSON from older builds.
  // New manifests point to immutable chunks in the same v1 store. IndexedDB clones
  // Blob handles on reload, so recovery doesn't parse or recreate all prior rows.
  const chunkFormat = "sas-checkpoint-1";
  const chunkKeys = (runId, count = Number.MAX_SAFE_INTEGER) =>
    IDBKeyRange.bound(["chunk", runId, 0], ["chunk", runId, count - 1]);

  function restore(store, manifest, accept) {
    if (typeof manifest === "string") return accept(manifest);
    if (manifest?.format !== chunkFormat || !manifest.runId || typeof manifest.header !== "string" ||
        !Number.isSafeInteger(manifest.count) || manifest.count < 0) return;
    if (!manifest.count) return accept({ ...manifest, chunks: [] });
    const request = store.getAll(chunkKeys(manifest.runId, manifest.count));
    request.onsuccess = () => {
      // Never export a partial timeline as though it was a complete checkpoint.
      if (request.result.length === manifest.count) accept({ ...manifest, chunks: request.result });
    };
  }

  function prepare() {
    if (loading) return loading;
    loading = open().then(database => {
      if (!database) return;
      return new Promise(resolve => {
        try {
          const transaction = database.transaction("reports", readOnly ? "readonly" : "readwrite");
          const store = transaction.objectStore("reports");
          const latest = store.get("latest");
          const metadata = store.get("latestMetadata");
          const archive = store.get("interrupted");
          archive.onsuccess = () => {
            const lastRun = metadata.result || legacyMetadata(latest.result);
            const shouldArchive = !readOnly && lastRun && !lastRun.ended &&
              !(previous?.runId === lastRun.runId && previous.ended);
            restore(store, latest.result, report => {
              if (!latestReport) savedReport = report;
              if (!shouldArchive) return;
              interruptedReport = checkpointBlob(report);
              interruptedRunId = lastRun.runId;
              const old = archive.result;
              if (old?.report?.format === chunkFormat && old.runId !== interruptedRunId)
                store.delete(chunkKeys(old.runId));
              store.put({ report: latest.result, runId: interruptedRunId }, "interrupted");
              store.put({ ...lastRun, archivedRunId: interruptedRunId }, "latestMetadata");
            });
            if (!shouldArchive && archive.result) {
              restore(store, archive.result.report, report => {
                interruptedReport = checkpointBlob(report);
                interruptedRunId = archive.result.runId;
              });
            }
          };
          transaction.oncomplete = transaction.onabort = resolve;
        } catch {
          resolve();
        }
      });
    }).finally(() => { loaded = true; });
    return loading;
  }

  function persist(database, { report, runId, ended, stats, submitted }) {
    const startMs = clock();
    let newChunks = 0;
    let failure;
    stats.inFlight = true;
    stats.worstQueueMs = Math.max(stats.worstQueueMs, startMs - submitted);
    return new Promise(resolve => {
      function finish(success, reason) {
        const writeMs = Math.round((clock() - startMs) * 10) / 10;
        stats.inFlight = false;
        stats.totalWriteMs += writeMs;
        stats.worstWriteMs = Math.max(stats.worstWriteMs, writeMs);
        if (success) {
          stats.commits++;
          stats.durableChunks = report.count || 0;
        } else {
          stats.failedWrites++;
          stats.lastFailure = reason || "abort";
        }
        if (stats.recent.length === 8) stats.recent.shift();
        stats.recent.push({ startMs, writeMs, newChunks, success });
        resolve(success);
      }
      try {
        const transaction = database.transaction("reports", "readwrite");
        transaction.oncomplete = () => finish(true);
        transaction.onabort = () => finish(false, failure || transaction.error?.name);
        const store = transaction.objectStore("reports");
        const metadata = store.get("latestMetadata");
        metadata.onsuccess = () => {
          try {
            const prior = metadata.result;
            const archivedRunId = prior?.archivedRunId;
            const chunked = report.format === chunkFormat;
            const appending = chunked && prior?.runId === runId;
            if (prior?.count && !appending && prior.runId !== archivedRunId)
              store.delete(chunkKeys(prior.runId));

            // Commit only the new suffix, header and watermark together. If a
            // transaction aborts, the next write retries from the durable count.
            const count = chunked ? report.count : 0;
            const start = appending ? prior.count || 0 : 0;
            if (start > count) return transaction.abort();
            newChunks = count - start;
            for (let i = start; i < count; i++)
              store.put(report.chunks[i], ["chunk", runId, i]);
            store.put(chunked ? { format: chunkFormat, runId, header: report.header, count,
              devicePerformance: report.devicePerformance } : report, "latest");
            store.put({ runId, ended, count, archivedRunId }, "latestMetadata");
          } catch (error) {
            failure = error?.name;
            transaction.abort();
          }
        };
      } catch (error) {
        finish(false, error?.name);
      }
    });
  }

  async function flush() {
    writing = true;
    await prepare();
    const database = await open();
    while (database && queued) {
      const snapshot = queued;
      queued = null;
      // Keep a complete in-memory export even if the browser has no quota.
      if (!await persist(database, snapshot) && !queued) await persist(database, snapshot);
    }
    writing = false;
  }

  function saveReport(report, runId, ended) {
    if (!report || readOnly) return;
    const devicePerformance = deviceSnapshot(runId);
    if (devicePerformance) {
      if (report.format === chunkFormat) report.devicePerformance = devicePerformance;
      else if (typeof report === "string" && report.startsWith("{") && report.endsWith("}") && report.length > 2)
        report = report.slice(0, -1) + ',"devicePerformance":' + JSON.stringify(devicePerformance) + "}";
    }
    // Release the previous game's header and JS chunk index. Interrupted
    // recovery retains just the browser-managed Blob and its breadcrumb.
    savedReport = "";
    if (history?.runId !== runId) history = null;
    latestReport = report;
    const stats = storageFor(runId);
    stats.submissions++;
    if (queued?.runId === runId) stats.coalesced++;
    queued = { report, runId, ended, stats, submitted: clock() };
    if (!writing) void flush();
  }

  // These immutable slices stay separate from the last exportable checkpoint
  // until its matching header arrives. Never contaminate a retry or another run.
  const sliceColumns = new Set(["events","route","samples","situations","inputSegments"]);
  function stageRows(runId, column, batch) {
    if (readOnly || !history || history.ended || history.runId !== runId ||
        !sliceColumns.has(column) || !batch?.startsWith('{"rows":[') || !batch.endsWith(']}')) return false;
    const rows = batch.slice(9, -2);
    if (!rows || history.sliceCount >= 96) return false;
    const blob = new Blob([rows]);
    const parts = history.slices[column] ||= [];
    if (parts.length) parts.push(",");
    parts.push(blob);
    history.sliceCount++;
    return true;
  }

  // Keep the exact JSON bytes (including 64-bit counters). Closed rows are
  // immutable. Each checkpoint replaces the header containing the live tails.
  function saveCheckpoint(header, runId, ended, events, route, samples, situations, inputSegments,
                          waves, visits, hitches) {
    if (!runId || !header?.startsWith("{") || !header.endsWith("}")) return false;
    if (history?.runId === runId && history.ended) return ended;
    const batches = { events, route, samples, situations, inputSegments };
    // Older Unity builds only send the first five columns.
    if (waves !== undefined) batches.waves = waves;
    if (visits !== undefined) batches.visits = visits;
    if (hitches !== undefined) batches.hitches = hitches;
    const chunk = {};
    const pending = history?.runId === runId ? history.slices : null;
    for (const [key, batch] of Object.entries(batches)) {
      if (!header.includes('"' + key + '":[')) return false;
      if (batch && (!batch.startsWith('{"rows":[') || !batch.endsWith(']}'))) return false;
      const rows = batch ? batch.slice('{"rows":['.length, -2) : "";
      const parts = pending?.[key];
      if (parts) chunk[key] = new Blob(rows ? [...parts, ",", rows] : parts);
      else if (rows) chunk[key] = new Blob([rows]);
    }
    const chunks = history?.runId === runId ? history.chunks : [];
    if (Object.keys(chunk).length) chunks.push(chunk);
    history = { runId, chunks, ended, slices: {}, sliceCount: 0 };
    saveReport({ format: chunkFormat, runId, header, chunks, count: chunks.length }, runId, ended);
    return true;
  }

  // Defer assembly until the user or the playtest agent actually requests it.
  // Blob parts avoid a second, contiguous copy of the run on the JS heap.
  function checkpointBlob(report) {
    if (typeof report === "string") return new Blob([report]);
    const { header, chunks, count } = report;
    const fields = /"(events|route|samples|situations|inputSegments|waves|visits|hitches)":\[/g;
    const parts = [];
    let start = 0;
    for (const match of header.matchAll(fields)) {
      const offset = match.index + match[0].length;
      parts.push(header.slice(start, offset));
      start = offset;
      let hasRows = false;
      for (let i = 0; i < count; i++) {
        const rows = chunks[i][match[1]];
        if (!rows) continue;
        if (hasRows) parts.push(",");
        parts.push(rows);
        hasRows = true;
      }
      if (hasRows && header[offset] !== "]") parts.push(",");
    }
    if (report.devicePerformance) {
      parts.push(header.slice(start, -1), ',"devicePerformance":', JSON.stringify(report.devicePerformance), "}");
    } else parts.push(header.slice(start));
    return new Blob(parts, { type: "application/json" });
  }

  async function readLatestReport() {
    await prepare();
    const report = latestReport || savedReport;
    return typeof report === "string" ? report : checkpointBlob(report).text();
  }

  function saveBreadcrumb(json) {
    if (readOnly) return;
    try {
      const crumb = JSON.parse(json);
      if (!crumb?.runId) return;
      const failure = current?.runId === crumb.runId ? current.failure : null;
      current = { ...crumb, browser, longTasks: longTasks.slice(), storage: storageSnapshot(crumb.runId),
        devicePerformance: deviceSnapshot(crumb.runId, true) };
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
      current.storage = storageSnapshot(current.runId);
      current.longTasks = longTasks.slice();
      current.devicePerformance = deviceSnapshot(current.runId, true) || current.devicePerformance;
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
    if (includeCurrent && current && (latestReport.runId || legacyMetadata(latestReport)?.runId) === current.runId)
      report = checkpointBlob(latestReport);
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
      const body = checkpointBlob(payload);
      if ((typeof payload === "string" && payload[0] !== "{") || (!report && !latestReport))
        return download([body], "playtest");
      const sample = JSON.stringify({ browser, longTasks,
        storage: storage && storageSnapshot(storage.runId) });
      return download(['{"webDiagnostics":', sample, ",", body.slice(1)], "playtest");
    };
    if (loaded || (!recover && (report || latestReport))) return exportStatus = active();
    exportStatus = 2;
    void prepare().then(() => {
      if (exportRequest === request) exportStatus = active();
    });
    return exportStatus;
  }

  // Opened in a separate tab after a crash. Never reclassify an active run,
  // start Unity, or attribute a stale checkpoint to a newly started game.
  function savedSummary() {
    const latestId = savedReport?.runId || legacyMetadata(savedReport)?.runId;
    const archived = interruptedRunId || interrupted?.runId;
    return { latest: !!(previous?.runId || savedReport), breadcrumb: previous || null,
      interrupted: !!archived && archived !== (previous?.runId || latestId) };
  }

  function downloadSaved(archive, heat) {
    if (!readOnly || !loaded) return 0;
    const crumb = archive ? interrupted : previous;
    const id = archive ? interruptedRunId : (savedReport?.runId || legacyMetadata(savedReport)?.runId);
    let body = archive ? interruptedReport : (savedReport && checkpointBlob(savedReport));
    if (crumb?.runId && crumb.runId !== id) body = null;
    if (!body && !crumb) return 0;
    const felt = ["cool", "warm", "hot", "very-hot"].includes(heat) ? heat : null;
    return download(['{"schemaVersion":1,"kind":"saved-playtest","userReportedHeat":', JSON.stringify(felt),
      ',"browserFailure":', JSON.stringify(crumb?.failure || null), ',"breadcrumb":', JSON.stringify(crumb || null),
      ',"playtest":', body || "null", "}"], "diagnostics");
  }

  window.ShellsRunTelemetry = {
    savedSummary, downloadSaved,
    chunkedCheckpoints: true, readLatestReport,
    prepare, saveReport, saveCheckpoint, stageRows, saveBreadcrumb, recordFailure, exportReport,
    exportStatus: () => exportStatus
  };
  void prepare();
})();
