(function attachQueueStore(global) {
  "use strict";

  const APP_NAME = "NAI-Auto-Saver";
  const QUEUE_SCHEMA_VERSION = 3;
  const DEFAULT_COUNT = 1;
  const MAX_COUNT = 9999;

  function cloneJson(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function normalizeCount(value) {
    const numeric = Number.parseInt(value, 10);
    if (!Number.isFinite(numeric) || numeric < 1) {
      return DEFAULT_COUNT;
    }
    return Math.min(MAX_COUNT, numeric);
  }

  function normalizeTitle(value, fallback = "무제") {
    const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, 80);
    return text || fallback;
  }

  function normalizePrompt(value) {
    return String(value == null ? "" : value).replace(/\r\n?/g, "\n");
  }

  function generateId(seed) {
    if (seed) {
      return String(seed);
    }
    return `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // base prompt + character prompt(s) -> single NovelAI prompt string.
  // NovelAI V4 splits the base prompt and character prompts with the "|" character,
  // so "base | character" reliably routes each segment to the right box without
  // needing to target the dynamically-added character DOM nodes.
  function buildCombinedPrompt(basePrompt, characterPrompt) {
    const base = normalizePrompt(basePrompt).trim();
    const chars = normalizePrompt(characterPrompt)
      .split(/\s*(?:;;|；；)\s*/u)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (!chars.length) {
      return base;
    }
    // When base is empty the result starts with "| ..." (empty base segment).
    return [base, ...chars].join(" | ").trimStart();
  }

  // Optional explicit character folder for an item (set by the combination
  // generator, so the folder stays right even when the name doesn't start with
  // the character). Only present when non-empty, to keep old data unchanged.
  function withFolderName(item, folderName) {
    const clean = sanitizeFolderSegment(folderName);
    if (clean) {
      item.folderName = clean;
    }
    return item;
  }

  // Which combination an item came from ({ char, bg, emo }), so the queue can
  // be regrouped by character or background later. Optional.
  function normalizeAxes(value) {
    if (!value || typeof value !== "object") return null;
    const pick = (v) => String(v == null ? "" : v).trim().slice(0, 80);
    const axes = { char: pick(value.char), bg: pick(value.bg), emo: pick(value.emo) };
    return axes.char || axes.bg || axes.emo ? axes : null;
  }
  function withAxes(item, value) {
    const axes = normalizeAxes(value);
    if (axes) item.axes = axes;
    return item;
  }

  // Optional per-item generation settings: steps, guidance (Prompt
  // Guidance / scale) and V5 Full effort ("high" | "medium"). Missing =
  // whatever the NovelAI screen has. Accepts "scale" / "Effort" as aliases.
  function normalizeSettings(value) {
    if (!value || typeof value !== "object") return {};
    const out = {};
    const steps = Number(value.steps);
    if (value.steps !== "" && value.steps != null && Number.isFinite(steps)) out.steps = Math.min(50, Math.max(1, Math.round(steps)));
    const rawGuidance = value.guidance ?? value.scale ?? value.promptGuidance;
    const guidance = Number(rawGuidance);
    if (rawGuidance !== "" && rawGuidance != null && Number.isFinite(guidance)) out.guidance = Math.min(10, Math.max(0, Math.round(guidance * 10) / 10));
    const effort = String(value.effort ?? value.Effort ?? "").trim().toLowerCase();
    if (effort === "high") out.effort = "high";
    else if (effort === "medium" || effort === "normal") out.effort = "medium";
    const resolution = normalizeResolution(value.resolution ?? value.Resolution ?? value.size);
    if (resolution) out.resolution = resolution;
    const model = normalizeModel(value.model ?? value.Model ?? value.version);
    if (model) out.model = model;
    // 시드 고정 (비우면 NovelAI가 매번 랜덤)
    const seed = normalizeSeed(value.seed ?? value.Seed);
    if (seed != null) out.seed = seed;
    return out;
  }

  // NovelAI seeds are 0 … 4294967295. "", null, "랜덤" → null (random).
  function normalizeSeed(value) {
    if (value == null) return null;
    const raw = String(value).trim().replace(/[,\s]/g, "");
    if (!raw || !/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n <= 4294967295 ? n : null;
  }

  // 대기열 항목 모델: "4.5" | "4.5-curated" | "5" | "5-curated"
  const QUEUE_MODELS = {
    "4.5": { id: "nai-diffusion-4-5-full", label: "V4.5 Full" },
    "4.5-curated": { id: "nai-diffusion-4-5-curated", label: "V4.5 Curated" },
    "5": { id: "nai-diffusion-5-full", label: "V5 Full" },
    "5-curated": { id: "nai-diffusion-5-curated", label: "V5 Curated" },
  };

  function normalizeModel(value) {
    let raw = String(value ?? "").trim().toLowerCase().replace(/^nai-diffusion-/, "").replace(/^v/, "").replace(/[\s_]+/g, "-").replace(/-full$/, "");
    raw = raw.replace(/^4-5/, "4.5");
    if (raw === "4.5" || raw === "45") return "4.5";
    if (raw === "4.5-curated") return "4.5-curated";
    if (raw === "5") return "5";
    if (raw === "5-curated") return "5-curated";
    return "";
  }

  // NovelAI's resolution presets. Normal sizes cost no Anlas on Opus.
  const RESOLUTIONS = {
    "portrait": { width: 832, height: 1216, label: "Normal 세로" },
    "landscape": { width: 1216, height: 832, label: "Normal 가로" },
    "square": { width: 1024, height: 1024, label: "Normal 정사각" },
    "small-portrait": { width: 512, height: 768, label: "Small 세로" },
    "small-landscape": { width: 768, height: 512, label: "Small 가로" },
    "small-square": { width: 640, height: 640, label: "Small 정사각" },
    "large-portrait": { width: 1024, height: 1536, label: "Large 세로", anlas: true },
    "large-landscape": { width: 1536, height: 1024, label: "Large 가로", anlas: true },
    "large-square": { width: 1472, height: 1472, label: "Large 정사각", anlas: true },
    "wallpaper-portrait": { width: 1088, height: 1920, label: "Wallpaper 세로", anlas: true },
    "wallpaper-landscape": { width: 1920, height: 1088, label: "Wallpaper 가로", anlas: true },
  };
  const RESOLUTION_ALIASES = { "세로": "portrait", "가로": "landscape", "정사각": "square", "정사각형": "square", "normal-portrait": "portrait", "normal-landscape": "landscape", "normal-square": "square" };

  function normalizeResolution(value) {
    const raw = String(value ?? "").trim().toLowerCase().replace(/\s*([x×*])\s*/g, "$1").replace(/[\s_]+/g, "-");
    if (!raw) return "";
    if (raw === "screen" || raw === "화면-그대로" || raw === "화면그대로") return "screen";
    if (Object.hasOwn(RESOLUTIONS, raw)) return raw;
    if (Object.hasOwn(RESOLUTION_ALIASES, raw)) return RESOLUTION_ALIASES[raw];
    const m = raw.match(/^(custom:)?(\d{2,4})[x×*](\d{2,4})$/);
    if (!m) return "";
    const width = Number(m[2]), height = Number(m[3]);
    if (!width || !height || width % 64 || height % 64) return "";
    // Keep the editor open when a custom size happens to match a preset.
    const preset = !m[1] && Object.keys(RESOLUTIONS).find((k) => RESOLUTIONS[k].width === width && RESOLUTIONS[k].height === height);
    return preset || `custom:${width}x${height}`;
  }

  // No key in a legacy queue means Normal landscape. Only "screen" opts out.
  function resolveResolution(value) {
    const key = normalizeResolution(value) || "landscape";
    if (key === "screen") return null;
    if (RESOLUTIONS[key]) return RESOLUTIONS[key];
    const [width, height] = key.slice("custom:".length).split("x").map(Number);
    return { width, height, label: "커스텀", custom: true, anlas: width * height > 1024 * 1024 };
  }

  const REF_MODES = new Set(["character&style", "character", "style", "outfit"]);

  function normalizeReferenceEntry(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id || "").trim();
    const dataUrl = raw.dataUrl ? String(raw.dataUrl) : "";
    const b64 = raw.b64 ? String(raw.b64) : "";
    const path = raw.path ? String(raw.path).trim() : "";
    if (!id && !dataUrl && !b64 && !path) return null;
    const modeRaw = String(raw.mode || "character&style").trim().toLowerCase();
    const stNum = Number(raw.strength);
    const fdNum = Number(raw.fidelity);
    const out = {
      id: id || `ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      name: String(raw.name || (path ? path.split(/[\\/]/).pop() : "레퍼런스")).trim().slice(0, 80) || "레퍼런스",
      enabled: raw.enabled !== false,
      mode: REF_MODES.has(modeRaw) ? modeRaw : "character&style",
      strength: Number.isFinite(stNum) ? Math.min(1, Math.max(0.05, Math.round(stNum * 100) / 100)) : 1,
      fidelity: Number.isFinite(fdNum) ? Math.min(1, Math.max(0, Math.round(fdNum * 100) / 100)) : 1,
    };
    // Set by the whole-set switch: this picture was on before the set was turned off.
    if (!out.enabled && raw.wasOn === true) out.wasOn = true;
    if (raw.thumb) out.thumb = String(raw.thumb);
    if (dataUrl) out.dataUrl = dataUrl;
    if (b64) out.b64 = b64;
    if (path) out.path = path;
    return out;
  }

  function normalizeReferences(list, maxCount = 8) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const raw of list) {
      if (out.length >= maxCount) break;
      const entry = normalizeReferenceEntry(raw);
      if (entry) out.push(entry);
    }
    return out;
  }

  function withReferences(item, list) {
    const refs = normalizeReferences(list);
    if (refs.length) item.references = refs;
    return item;
  }

  function withSettings(item, value) {
    return Object.assign(item, normalizeSettings(value));
  }

  function createItem(options = {}) {
    return withReferences(withSettings(withAxes(withFolderName({
      id: generateId(options.id),
      title: normalizeTitle(options.title),
      basePrompt: normalizePrompt(options.basePrompt),
      baseNegativePrompt: normalizePrompt(options.baseNegativePrompt),
      characterPrompt: normalizePrompt(options.characterPrompt),
      negativePrompt: normalizePrompt(options.negativePrompt),
      count: normalizeCount(options.count),
    }, options.folderName), options.axes), options), options.references);
  }

  // Expand a naming pattern. Tokens: {n} 1-based index, {nn} zero-padded to 2,
  // {nnn} padded to 3. Anything else is literal. index is 0-based.
  function applyNamePattern(pattern, index) {
    const n = index + 1;
    if (!pattern || !pattern.trim()) {
      return "";
    }
    return pattern
      .replace(/\{nnn\}/g, String(n).padStart(3, "0"))
      .replace(/\{nn\}/g, String(n).padStart(2, "0"))
      .replace(/\{n\}/g, String(n))
      .slice(0, 80);
  }

  // The base prompt actually sent for an item, honoring the global-base option.
  function effectiveBase(item, options = {}) {
    if (options.useGlobalBase && String(options.globalBase || "").trim()) {
      return normalizePrompt(options.globalBase);
    }
    return normalizePrompt(item.basePrompt);
  }

  // The base Undesired Content actually sent for an item. Shares the
  // `useGlobalBase` switch with the positive base: when the switch is on and a
  // shared negative is filled in, every item uses it. An empty shared negative
  // falls back to the item's own value, exactly like the positive base does, so
  // turning the switch on never silently wipes per-item negatives.
  function effectiveBaseNegative(item, options = {}) {
    if (options.useGlobalBase && String(options.globalBaseNegative || "").trim()) {
      return normalizePrompt(options.globalBaseNegative);
    }
    return normalizePrompt(item.baseNegativePrompt);
  }

  function normalizeItem(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    // Migration: schema v2 stored a single `prompt` field. Fold it into basePrompt.
    let basePrompt = value.basePrompt;
    if (basePrompt == null && value.prompt != null) {
      basePrompt = value.prompt;
    }
    const characterPrompt = value.characterPrompt;

    const hasTitle = String(value.title == null ? "" : value.title).trim().length > 0;
    const hasBase = String(basePrompt == null ? "" : basePrompt).trim().length > 0;
    const hasChar = String(characterPrompt == null ? "" : characterPrompt).trim().length > 0;
    if (!hasTitle && !hasBase && !hasChar) {
      return null;
    }
    return withReferences(withSettings(withAxes(withFolderName({
      id: generateId(value.id),
      title: normalizeTitle(value.title),
      basePrompt: normalizePrompt(basePrompt),
      baseNegativePrompt: normalizePrompt(value.baseNegativePrompt),
      characterPrompt: normalizePrompt(characterPrompt),
      negativePrompt: normalizePrompt(value.negativePrompt),
      count: normalizeCount(value.count),
    }, value.folderName), value.axes), value), value.references);
  }

  function normalizeState(value) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const rawItems = Array.isArray(source.items) ? source.items : (Array.isArray(value) ? value : []);
    const items = [];
    for (const rawItem of rawItems) {
      const item = normalizeItem(rawItem);
      if (item) {
        items.push(item);
      }
    }
    const options = source.options && typeof source.options === "object" && !Array.isArray(source.options)
      ? source.options
      : {};
    return {
      schemaVersion: QUEUE_SCHEMA_VERSION,
      items,
      options: {
        loop: Boolean(options.loop),
        useGlobalBase: Boolean(options.useGlobalBase),
        globalBase: normalizePrompt(options.globalBase),
        globalBaseNegative: normalizePrompt(options.globalBaseNegative),
        namePattern: typeof options.namePattern === "string" ? options.namePattern.slice(0, 80) : "",
        groupFirst: options.groupFirst === "bg" ? "bg" : "char",
        resume: normalizeResume(options.resume),
        progress: normalizeProgress(options.progress),
        runOrder: options.runOrder === "turns" ? "turns" : "each",
        turnSize: [1, 3, 5, 10, 20].includes(Number(options.turnSize)) ? Number(options.turnSize) : 5,
        charSort: ["asc", "desc"].includes(options.charSort) ? options.charSort : "",
        useAutoReferences: Boolean(options.useAutoReferences),
        references: normalizeReferences(options.references),
      },
    };
  }

  // How many pictures each item already has in the run being worked through,
  // keyed by its save name (progressKey), not its id: a queue rebuilt from the
  // combination screen gets new ids but the same names, so the count carries over.
  function normalizeProgress(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out = {};
    let n = 0;
    for (const [key, raw] of Object.entries(value)) {
      const done = Math.floor(Number(raw) || 0);
      if (!key || done <= 0) continue;
      out[String(key).slice(0, 120)] = Math.min(MAX_COUNT, done);
      if ((n += 1) >= 20000) break;
    }
    return out;
  }
  // Save name + which one of that name it is (two items may share a name).
  function progressKeys(items) {
    const seen = new Map();
    return (items || []).map((item) => {
      const title = normalizeTitle(item?.title);
      const k = seen.get(title) || 0;
      seen.set(title, k + 1);
      return k ? `${title}#${k + 1}` : title;
    });
  }

  // Where a stopped queue run left off: the item (by id) and how many of its
  // pictures were already saved. null = nothing to continue.
  function normalizeResume(value) {
    if (!value || typeof value !== "object") return null;
    const itemId = typeof value.itemId === "string" ? value.itemId : "";
    if (!itemId) return null;
    return { itemId, done: Math.max(0, Math.floor(Number(value.done) || 0)), at: Number(value.at) || 0 };
  }

  function createExportEnvelope(state, options = {}) {
    return {
      app: APP_NAME,
      queueSchemaVersion: QUEUE_SCHEMA_VERSION,
      exportedAt: options.exportedAt || new Date().toISOString(),
      queue: normalizeState(state),
    };
  }

  function parseExportEnvelope(input) {
    let parsed = input;
    if (typeof input === "string") {
      try {
        parsed = JSON.parse(input);
      } catch (error) {
        return { ok: false, error: "JSON 파일을 읽지 못했습니다." };
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "대기열 파일 형식이 올바르지 않습니다." };
    }
    if (parsed.app !== APP_NAME) {
      return { ok: false, error: "NAI 자동저장기 대기열 파일이 아닙니다." };
    }
    if (!parsed.queue) {
      return { ok: false, error: "대기열 파일에 queue 데이터가 없습니다." };
    }
    return { ok: true, queue: normalizeState(parsed.queue) };
  }

  function materializeQueueItems(queue, seenIds, { bakeGlobal = true } = {}) {
    const opts = queue.options || {};
    const hasGlobalBase = bakeGlobal && Boolean(opts.useGlobalBase && String(opts.globalBase || "").trim());
    const hasGlobalNeg = bakeGlobal && Boolean(opts.useGlobalBase && String(opts.globalBaseNegative || "").trim());
    const out = [];
    for (const raw of queue.items || []) {
      const copy = cloneJson(raw);
      if (hasGlobalBase) {
        copy.basePrompt = effectiveBase(copy, opts);
      }
      if (hasGlobalNeg) {
        copy.baseNegativePrompt = effectiveBaseNegative(copy, opts);
      }
      let nextId = copy.id ? String(copy.id) : "";
      while (!nextId || seenIds.has(nextId)) {
        nextId = generateId();
      }
      copy.id = nextId;
      seenIds.add(nextId);
      const item = normalizeItem(copy);
      if (item) {
        out.push(item);
      }
    }
    return out;
  }

  function hasGlobalBaseConflict(activeOptions, otherQueue) {
    const opts = activeOptions || {};
    const gb = String(opts.globalBase || "").trim();
    const gbn = String(opts.globalBaseNegative || "").trim();
    if (!opts.useGlobalBase || (!gb && !gbn)) {
      return false;
    }
    const otherOpts = otherQueue.options || {};
    for (const item of otherQueue.items || []) {
      const itemBase = effectiveBase(item, otherOpts).trim();
      const itemNeg = effectiveBaseNegative(item, otherOpts).trim();
      if ((gb && itemBase !== gb) || (gbn && itemNeg !== gbn)) {
        return true;
      }
    }
    return false;
  }

  // Merge one or more imported queues into currentState ("append" or "replace").
  // Preserves item order across files, deduplicates colliding item IDs, and
  // protects per-file global bases when merging queues with different bases.
  function mergeQueues(currentState, importedQueues, { mode = "append" } = {}) {
    const current = normalizeState(currentState);
    const queues = (Array.isArray(importedQueues) ? importedQueues : [importedQueues])
      .filter(Boolean)
      .map((q) => normalizeState(q));
    if (!queues.length) {
      return { queue: current, addedCount: 0, firstAddedId: null, unlinkedGlobalBase: false };
    }

    const effectiveMode = mode === "replace" || current.items.length === 0 ? "replace" : "append";
    const seenIds = new Set();

    if (effectiveMode === "replace") {
      if (queues.length === 1) {
        const items = materializeQueueItems(queues[0], seenIds, { bakeGlobal: false });
        const nextOptions = cloneJson(queues[0].options);
        if (mode === "append" && current.items.length === 0) {
          if (current.options.loop) nextOptions.loop = true;
          if (current.options.runOrder === "turns") {
            nextOptions.runOrder = "turns";
            nextOptions.turnSize = current.options.turnSize;
          }
        }
        return {
          queue: normalizeState({ items, options: nextOptions }),
          addedCount: items.length,
          firstAddedId: items[0]?.id || null,
          unlinkedGlobalBase: false,
        };
      }
      const nextOptions = cloneJson(queues[0].options);
      const conflict = queues.slice(1).some((q) => hasGlobalBaseConflict(nextOptions, q));
      if (conflict) {
        nextOptions.useGlobalBase = false;
      }
      if (mode === "append" && current.items.length === 0) {
        if (current.options.loop) nextOptions.loop = true;
        if (current.options.runOrder === "turns") {
          nextOptions.runOrder = "turns";
          nextOptions.turnSize = current.options.turnSize;
        }
      }
      const allItems = [];
      const mergedProgress = {};
      for (const q of queues) {
        allItems.push(...materializeQueueItems(q, seenIds, { bakeGlobal: true }));
        Object.assign(mergedProgress, q.options?.progress || {});
      }
      nextOptions.progress = mergedProgress;
      return {
        queue: normalizeState({ items: allItems, options: nextOptions }),
        addedCount: allItems.length,
        firstAddedId: allItems[0]?.id || null,
        unlinkedGlobalBase: conflict,
      };
    }

    // Append onto non-empty current queue
    const conflict = queues.some((q) => hasGlobalBaseConflict(current.options, q));
    const existingItems = materializeQueueItems(current, seenIds, { bakeGlobal: conflict });
    const addedItems = [];
    for (const q of queues) {
      addedItems.push(...materializeQueueItems(q, seenIds, { bakeGlobal: true }));
    }
    const nextOptions = cloneJson(current.options);
    if (conflict) {
      nextOptions.useGlobalBase = false;
    }
    return {
      queue: normalizeState({ items: [...existingItems, ...addedItems], options: nextOptions }),
      addedCount: addedItems.length,
      firstAddedId: addedItems[0]?.id || null,
      unlinkedGlobalBase: conflict,
    };
  }

  function sanitizeFileName(value, fallback = "image") {
    const safe = String(value == null ? "" : value)
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    return safe || fallback;
  }

  // ---------------------------------------------------------------------------
  // Save-folder classification: <folder>/<YYYY-MM-DD>/<character>/
  // ---------------------------------------------------------------------------
  const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

  // One folder segment that is safe on Windows/macOS. Empty when nothing usable.
  function sanitizeFolderSegment(value) {
    let seg = String(value == null ? "" : value)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60)
      .replace(/[. ]+$/g, "")
      .trim();
    if (!seg || seg === "." || seg === "..") {
      return "";
    }
    if (WINDOWS_RESERVED.test(seg)) {
      seg = `_${seg}`;
    }
    return seg;
  }

  // "김춘자_교실_웃음" -> "김춘자". No "_" (or nothing before it) -> "".
  function extractCharacterName(saveName) {
    const text = String(saveName == null ? "" : saveName).trim();
    const index = text.indexOf("_");
    if (index <= 0) {
      return "";
    }
    return sanitizeFolderSegment(text.slice(0, index));
  }

  function formatDateFolder(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    return [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ].join("-");
  }

  function buildSaveFolder(options = {}) {
    const base = String(options.folder == null ? "" : options.folder).trim() || "NovelAI";
    const parts = [base];
    if (options.byDate) {
      parts.push(formatDateFolder(options.date || new Date()));
    }
    if (options.byCharacter) {
      const character = sanitizeFolderSegment(options.characterName) || extractCharacterName(options.saveName);
      if (character) {
        parts.push(character);
      }
    }
    return parts.join("/");
  }

  // ---------------------------------------------------------------------------
  // Combination generator: names, order, plan
  // ---------------------------------------------------------------------------
  const COMBO_AXES = ["char", "bg", "emo"];
  const COMBO_SEPARATORS = ["_", "-", " "];

  function normalizeAxisOrder(value) {
    const list = Array.isArray(value) ? value.filter((axis) => COMBO_AXES.includes(axis)) : [];
    const unique = [...new Set(list)];
    for (const axis of COMBO_AXES) {
      if (!unique.includes(axis)) {
        unique.push(axis);
      }
    }
    return unique;
  }

  // Defaults reproduce the old fixed behaviour: name "캐릭터_배경_감정",
  // generated character → background → emotion.
  function normalizeComboNaming(value) {
    const source = value && typeof value === "object" ? value : {};
    const on = source.nameOn && typeof source.nameOn === "object" ? source.nameOn : {};
    const nameOn = {};
    for (const axis of COMBO_AXES) {
      nameOn[axis] = on[axis] !== false;
    }
    if (!COMBO_AXES.some((axis) => nameOn[axis])) {
      nameOn.char = true;
    }
    const naming = {
      nameOrder: normalizeAxisOrder(source.nameOrder),
      nameOn,
      nameSep: COMBO_SEPARATORS.includes(source.nameSep) ? source.nameSep : "_",
      loopOrder: normalizeAxisOrder(source.loopOrder),
    };
    // A free-form name like "{캐릭터}_{배경} {표정}" overrides order/separator.
    const template = typeof source.template === "string" ? source.template.trim().slice(0, 120) : "";
    if (template) naming.template = template;
    return naming;
  }

  const TEMPLATE_TOKENS = { 캐릭터: "char", char: "char", 배경: "bg", bg: "bg", 표정: "emo", 감정: "emo", emo: "emo" };
  // "{캐릭터}_{배경} {표정}" + { char, bg, emo } -> "김춘자_교실 웃음"
  function renderNameTemplate(template, values) {
    const out = String(template || "").replace(/\{\s*([^{}\s]+)\s*\}/g, (whole, key) => {
      const axis = TEMPLATE_TOKENS[key] || TEMPLATE_TOKENS[String(key).toLowerCase()];
      return axis ? String(values[axis] || "") : whole;
    });
    return out.replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim().slice(0, 120);
  }

  // "웃음 = smiling, open mouth" -> { name: "웃음", tags: "smiling, open mouth" }.
  // Lines without "=" keep working: { name: "", tags: line }.
  function parseComboLine(line) {
    const text = String(line == null ? "" : line).trim();
    const match = text.match(/^([^=,{}\[\]]{1,30}?)\s*=\s*(.*)$/s);
    if (!match || /=/.test(match[2].slice(0, 1))) {
      return { name: "", tags: text };
    }
    return { name: match[1].trim(), tags: match[2].trim() };
  }

  // chars: [{ name, emotionNames: [..], emotionCount }], bgs: [{ name }]
  // Returns entries in generation order with their file name.
  function buildComboPlan(chars, bgs, namingInput) {
    const naming = normalizeComboNaming(namingInput);
    const entries = [];
    (chars || []).forEach((ch, ci) => {
      const charName = String(ch && ch.name != null ? ch.name : "").trim();
      if (!charName) {
        return;
      }
      const count = Math.max(0, Number(ch.emotionCount) || 0);
      // A character can carry its own background list (when 배경 is not shared).
      (Array.isArray(ch.bgs) ? ch.bgs : bgs || []).forEach((bg, bi) => {
        const bgName = String(bg && bg.name != null ? bg.name : "").trim();
        if (!bgName) {
          return;
        }
        for (let ei = 0; ei < count; ei += 1) {
          const emoName = String((ch.emotionNames && ch.emotionNames[ei]) || "").trim() || String(ei + 1);
          const values = { char: charName, bg: bgName, emo: emoName };
          const title = (naming.template && renderNameTemplate(naming.template, values)) || naming.nameOrder
            .filter((axis) => naming.nameOn[axis])
            .map((axis) => values[axis])
            .join(naming.nameSep);
          entries.push({ ci, bi, ei, charName, bgName, emoName, emoNumber: ei + 1, title, folderName: charName });
        }
      });
    });
    const index = { char: "ci", bg: "bi", emo: "ei" };
    const keys = naming.loopOrder.map((axis) => index[axis]);
    entries.sort((a, b) => {
      for (const key of keys) {
        if (a[key] !== b[key]) {
          return a[key] - b[key];
        }
      }
      return 0;
    });
    return entries;
  }

  function findDuplicateTitles(entries) {
    const seen = new Map();
    for (const entry of entries) {
      seen.set(entry.title, (seen.get(entry.title) || 0) + 1);
    }
    return [...seen.entries()].filter(([, n]) => n > 1).map(([title, n]) => ({ title, count: n }));
  }

  const api = {
    renderNameTemplate,
    APP_NAME,
    COMBO_AXES,
    buildComboPlan,
    findDuplicateTitles,
    normalizeComboNaming,
    parseComboLine,
    buildSaveFolder,
    normalizeSettings,
    normalizeResolution,
    resolveResolution,
    normalizeSeed,
    normalizeReferenceEntry,
    normalizeReferences,
    RESOLUTIONS,
    QUEUE_MODELS,
    normalizeModel,
    extractCharacterName,
    formatDateFolder,
    sanitizeFolderSegment,
    QUEUE_SCHEMA_VERSION,
    buildCombinedPrompt,
    applyNamePattern,
    effectiveBase,
    effectiveBaseNegative,
    cloneJson,
    createExportEnvelope,
    createItem,
    normalizeCount,
    normalizeItem,
    normalizePrompt,
    normalizeState,
    normalizeTitle,
    progressKeys,
    parseExportEnvelope,
    mergeQueues,
    sanitizeFileName,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  global.NAIQueueStore = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
