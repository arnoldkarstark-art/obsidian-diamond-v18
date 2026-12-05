import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

function loadEngineSource(root) {
  const candidates = [
    path.join(root, "docs", "engine.js"),
    path.join(root, "index.html"),
    path.join(root, "release", "index.html"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    if (file.endsWith(".js")) return raw;
    const startIdx = raw.indexOf("const ObsidianEngine = (() => {");
    if (startIdx >= 0) {
      const endMarker = "})();";
      const scriptEnd = raw.indexOf("</script>", startIdx);
      const endIdx = raw.lastIndexOf(endMarker, scriptEnd > 0 ? scriptEnd : raw.length);
      if (endIdx > startIdx) return raw.slice(startIdx, endIdx + endMarker.length);
    }
  }
  throw new Error("Could not find ObsidianEngine in index.html or docs/engine.js");
}

export function createFileBackedStorage(memoryFile) {
  const store = {};
  if (fs.existsSync(memoryFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(memoryFile, "utf8"));
      if (Array.isArray(parsed.predictions)) store["obsidian_v18_live_predictions"] = JSON.stringify(parsed.predictions);
      if (Array.isArray(parsed.radar_observations)) store["obsidian_v18_radar_observations"] = JSON.stringify(parsed.radar_observations);
      if (parsed.weights) store["obsidian_v18_live_weights"] = JSON.stringify(parsed.weights);
      if (Array.isArray(parsed.logs)) store["obsidian_v18_live_logs"] = JSON.stringify(parsed.logs);
      if (parsed.bankroll) store["obsidian_v18_bankroll"] = JSON.stringify(parsed.bankroll);
      if (parsed.usage) store["obsidian_v18_usage"] = JSON.stringify(parsed.usage);
    } catch (e) {
      console.warn("Could not parse existing memory.json, starting fresh:", e.message);
    }
  }
  return {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    _raw: store,
  };
}

export function loadEngine(root, localStorage, fetcher = globalThis.fetch) {
  const engineCode = loadEngineSource(root);
  const ctx = {
    localStorage,
    fetch: fetcher,
    console, Date, Math, Set, Map, Promise, JSON, Number, String, Array, Object, Boolean, Error, TypeError,
    Intl, parseInt, parseFloat, isNaN, encodeURIComponent, URLSearchParams,
  };
  vm.createContext(ctx);
  vm.runInContext(engineCode + "\nglobalThis.ObsidianEngine = ObsidianEngine;", ctx);
  return ctx.ObsidianEngine;
}
