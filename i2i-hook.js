// 폴더 i2i: swaps the next NovelAI generate request for an image-to-image one.
//
// Runs in the PAGE (MAIN world) of novelai.net/image, because only there can
// it see NovelAI's own fetch. The panel (content.js, isolated world) "arms" it
// with one picture and that picture's settings; the next press of Generate
// sends NovelAI's own request, and this file rewrites that request on the way
// out: action → img2img, the picture, strength / noise, size, and (when the
// picture carried NovelAI data) its prompts, character prompts and settings.
//
// Why rewrite NovelAI's request instead of building one: the request NovelAI
// builds already has the right shape for the model picked on screen (V4.5
// sends JSON, V5 sends multipart/form-data with the picture as its own part,
// params_version, presets, streaming flag …), and NovelAI's screen still
// receives and shows the answer like any other picture. Only fields both
// shapes share are changed. A different model FAMILY (4.5 ↔ 5) would need a
// different request shape, so that is refused before anything is sent.
//
// Nothing happens unless armed. An armed picture stays armed until the panel
// disarms it (so NovelAI's own retries and "n pictures per source" all stay
// image-to-image); while a run is on ("guard"), a generate request with
// nothing armed is refused, so a plain picture can never be saved under an
// i2i name.
(function initI2IHook(root) {
  "use strict";

  const TAG = "__iasI2I";
  const GENERATE_RE = /\/ai\/generate-image(-stream)?(\?|$)/;

  // ------------------------------------------------------------ pure part ---
  function modelFamily(model) {
    const m = String(model || "");
    if (/^nai-diffusion-5/.test(m)) return "v5";
    if (/^nai-diffusion-4-5/.test(m)) return "v4.5";
    if (/^nai-diffusion-4/.test(m)) return "v4";
    if (/^nai-diffusion-3/.test(m) || /^nai-diffusion-furry-3/.test(m)) return "v3";
    return m ? "other" : "";
  }
  const FAMILY_LABEL = { v5: "V5", "v4.5": "V4.5", v4: "V4", v3: "V3", other: "다른 모델" };
  const MAX_CHARS = { v5: 32, "v4.5": 6, v4: 6 };

  // 그림 프롬프트 고치기: drop listed tags, then keep / add / replace.
  // edit = { mode: "keep" | "add" | "replace", text, remove: [tags] }
  function editPrompt(original, edit) {
    let text = String(original || "");
    if (!edit || typeof edit !== "object") return text.trim();
    const remove = new Set((edit.remove || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
    if (remove.size) {
      text = text.split(",").filter((tag) => !remove.has(tag.trim().toLowerCase())).join(",").replace(/^\s*,\s*|\s*,\s*$/g, "");
    }
    const extra = String(edit.text || "").trim();
    if (edit.mode === "replace") return extra;
    if (edit.mode === "add" && extra) return [text.trim(), extra].filter(Boolean).join(", ");
    return text.trim();
  }

  function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
  }

  // Fields that carry pictures or vibes into a request. A record keeps none
  // of them, so a replayed picture never takes any from the screen.
  const PICTURE_FIELDS = [
    "image", "mask", "strength", "noise", "extra_noise_seed", "color_correct", "add_original_image",
    "image_cache_secret_key", "mask_cache_secret_key", "inpaintImg2ImgStrength",
    "reference_image", "reference_information_extracted", "reference_strength",
    "reference_image_multiple", "reference_information_extracted_multiple", "reference_strength_multiple",
    "reference_image_cache_secret_key", "reference_image_cache_secret_keys",
    "director_reference_images", "director_reference_descriptions", "director_reference_information_extracted",
    "director_reference_strength_values", "director_reference_secondary_strength_values",
    "director_reference_images_cached", "director_reference_image_cache_secret_keys",
    "controlnet_condition", "controlnet_model", "controlnet_strength",
  ];

  const REF_FIELDS = [
    "director_reference_images",
    "director_reference_descriptions",
    "director_reference_information_extracted",
    "director_reference_strength_values",
    "director_reference_secondary_strength_values",
    "director_reference_images_cached",
    "director_reference_image_cache_secret_keys",
  ];
  const REF_FIELD_SET = new Set(REF_FIELDS);
  const VALID_REF_MODES = new Set(["character&style", "character", "style", "outfit"]);

  function applyReferencesToParams(params, family, refMeta, { multipart = false } = {}) {
    if (!Array.isArray(refMeta) || !refMeta.length) return 0;
    if (family !== "v5" && family !== "v4.5") return 0;
    const maxRefs = family === "v5" ? 8 : 6;
    const slice = refMeta.slice(0, maxRefs);
    if (!slice.length) return 0;

    for (const key of REF_FIELDS) delete params[key];

    const imgs = [];
    const descs = [];
    const extracted = [];
    const strengths = [];
    const secStrengths = [];
    const cacheKeys = [];

    for (let i = 0; i < slice.length; i += 1) {
      const r = slice[i] || {};
      let mode = String(r.mode || "character&style").trim().toLowerCase();
      if (!VALID_REF_MODES.has(mode)) mode = "character&style";
      if (mode === "outfit" && family !== "v5") mode = "character&style";
      const stNum = Number(r.strength);
      const fdNum = Number(r.fidelity);
      const st = Number.isFinite(stNum) ? Math.min(1, Math.max(0.05, Math.round(stNum * 100) / 100)) : 1;
      const fd = Number.isFinite(fdNum) ? Math.min(1, Math.max(0, Math.round(fdNum * 100) / 100)) : 1;
      const sec = Math.round((1 - fd) * 100) / 100;

      imgs.push(multipart ? `director_reference_image_${i}` : String(r.imageBase64 || ""));
      if (multipart) cacheKeys.push(String(r.cacheKey || ""));
      descs.push({
        caption: { base_caption: mode, char_captions: [] },
        legacy_uc: false,
      });
      extracted.push(1);
      strengths.push(st);
      secStrengths.push(sec);
    }

    params.director_reference_images = imgs;
    params.director_reference_descriptions = descs;
    params.director_reference_information_extracted = extracted;
    params.director_reference_strength_values = strengths;
    params.director_reference_secondary_strength_values = secStrengths;
    if (multipart) {
      params.director_reference_image_cache_secret_keys = cacheKeys;
    }
    return imgs.length;
  }

  // spec.record: { prompt, negative, characters[{prompt, negative, center}],
  // useCoords, useOrder, legacyUc, seed, steps, scale, cfgRescale, sampler,
  // noiseSchedule, width, height } — the values NovelAI wrote into the
  // picture. The prompts there already hold the quality tags and the
  // Undesired Content preset NovelAI's screen added, so the screen must not
  // add them again (qualityToggle off, preset "none").
  // spec.options: { variety: "off" | "screen", ucPreset: value for "none" }
  function replayRequest(request, params, spec, family, { multipart = false, refMeta = null } = {}) {
    const r = spec.record || {};
    const opt = spec.options || {};
    let chars = Array.isArray(r.characters) ? r.characters.filter((c) => c && (c.prompt || c.negative)) : [];
    let dropped = 0;
    const cap = MAX_CHARS[family];
    if (cap && chars.length > cap) {
      dropped = chars.length - cap;
      chars = chars.slice(0, cap);
    }
    const center = (c) => (c.center && isFiniteNumber(c.center.x) && isFiniteNumber(c.center.y) ? { x: c.center.x, y: c.center.y } : { x: 0.5, y: 0.5 });
    const useCoords = typeof r.useCoords === "boolean" ? r.useCoords : chars.some((c) => c.center && (c.center.x !== 0.5 || c.center.y !== 0.5));
    const base = String(r.prompt ?? "");
    const neg = String(r.negative ?? "");
    request.action = "generate";
    request.input = base;
    if ("prompt" in params) params.prompt = base;
    params.negative_prompt = neg;
    if ("uc" in params) params.uc = neg;
    if (family === "v4" || family === "v4.5" || family === "v5") {
      const oldV4p = params.v4_prompt && typeof params.v4_prompt === "object" ? params.v4_prompt : {};
      const oldV4n = params.v4_negative_prompt && typeof params.v4_negative_prompt === "object" ? params.v4_negative_prompt : {};
      params.v4_prompt = {
        ...oldV4p,
        caption: { base_caption: base, char_captions: chars.map((c) => ({ char_caption: String(c.prompt || ""), centers: [center(c)] })) },
        use_coords: useCoords,
        use_order: typeof r.useOrder === "boolean" ? r.useOrder : (oldV4p.use_order ?? true),
      };
      params.v4_negative_prompt = {
        ...oldV4n,
        caption: { base_caption: neg, char_captions: chars.map((c) => ({ char_caption: String(c.negative || ""), centers: [center(c)] })) },
        legacy_uc: typeof r.legacyUc === "boolean" ? r.legacyUc : false,
      };
      params.characterPrompts = chars.map((c) => ({ prompt: String(c.prompt || ""), uc: String(c.negative || ""), center: center(c), enabled: true }));
      params.use_coords = useCoords;
    }
    // the record's prompts are final: no tags or preset added on top
    params.qualityToggle = false;
    if ("ucPreset" in params || opt.ucPreset != null) params.ucPreset = opt.ucPreset ?? 3;
    if ("ucPresetId" in params) params.ucPresetId = "none";
    if (isFiniteNumber(r.width) && isFiniteNumber(r.height)) {
      params.width = r.width;
      params.height = r.height;
    }
    for (const [key, value] of [["steps", r.steps], ["scale", r.scale], ["cfg_rescale", r.cfgRescale]]) {
      if (isFiniteNumber(value)) params[key] = value;
    }
    if (r.sampler) params.sampler = String(r.sampler);
    if (r.noiseSchedule) params.noise_schedule = String(r.noiseSchedule);
    if (isFiniteNumber(r.seed)) params.seed = Math.max(0, Math.floor(r.seed)) % 4294967296;
    params.n_samples = 1;
    const hasCustomRefs = Array.isArray(refMeta) && refMeta.length > 0;
    const keepScreenRefs = Boolean(opt.keepScreenRefs) && !hasCustomRefs;
    for (const key of PICTURE_FIELDS) {
      if (keepScreenRefs && REF_FIELD_SET.has(key)) continue;
      delete params[key];
    }
    const appliedRefs = hasCustomRefs ? applyReferencesToParams(params, family, refMeta, { multipart }) : 0;
    // Variety+ is not in the record: off unless the panel says keep the screen's
    if (opt.variety !== "screen") params.skip_cfg_above_sigma = null;
    return { request, model: request.model, family, droppedCharacters: dropped, replay: true, references: appliedRefs };
  }

  // template: NovelAI's request object ({ input, model, action, parameters }).
  // spec: what the panel armed (see content.js buildI2ISpec).
  // Returns { request, model, family, error? }. Never mutates `template`.
  function transformRequest(template, spec, { multipart = false, refMeta = null } = {}) {
    const request = JSON.parse(JSON.stringify(template || {}));
    const params = request.parameters && typeof request.parameters === "object" ? request.parameters : (request.parameters = {});
    const screenModel = String(request.model || "").replace(/-inpainting$/, "");
    const screenFamily = modelFamily(screenModel);
    const wanted = String(spec.model || "").trim();
    if (wanted) {
      const wantedFamily = modelFamily(wanted);
      if (screenFamily && wantedFamily !== screenFamily) {
        return {
          request: null,
          model: screenModel,
          family: screenFamily,
          error: "family",
          message: `NovelAI 화면 모델이 지금 ${FAMILY_LABEL[screenFamily] || screenModel} 쪽이라 아무것도 보내지 않고 멈췄어요. NovelAI 화면에서 모델을 ${FAMILY_LABEL[wantedFamily] || wanted} 쪽으로 바꾼 뒤 다시 시작해 주세요.`,
        };
      }
      request.model = wanted;
    } else {
      request.model = screenModel;
    }
    const family = modelFamily(request.model);
    let dropped = 0;

    // 대기열 / 바로 생성 settings (+ optional reference images): a normal picture
    if (spec.mode === "settings") {
      const st = spec.settings || {};
      if (isFiniteNumber(st.steps) && !/-medium$/.test(request.model)) params.steps = st.steps;
      if (isFiniteNumber(st.scale)) params.scale = st.scale;
      if (isFiniteNumber(st.width) && isFiniteNumber(st.height)) {
        params.width = st.width;
        params.height = st.height;
      }
      // 시드 고정: every picture of the run gets this seed
      if (isFiniteNumber(st.seed)) {
        params.seed = Math.max(0, Math.floor(st.seed)) % 4294967296;
        if ("extra_noise_seed" in params) params.extra_noise_seed = params.seed;
      }
      const appliedRefs = (Array.isArray(refMeta) && refMeta.length)
        ? applyReferencesToParams(params, family, refMeta, { multipart })
        : 0;
      return { request, model: request.model, family, droppedCharacters: 0, references: appliedRefs };
    }

    // 보관함 기록으로 다시 생성: a plain picture made from one record
    if (spec.mode === "replay") return replayRequest(request, params, spec, family, { multipart, refMeta });

    // ---- prompts (only when the picture carried NovelAI data) ----
    const p = spec.prompt;
    if (p && typeof p === "object") {
      const join = (a, b) => [String(a || "").trim(), String(b || "").trim()].filter(Boolean).join(", ");
      const base = spec.baseEdit ? editPrompt(p.base, spec.baseEdit) : join(p.base, spec.addBase);
      const neg = spec.negEdit ? editPrompt(p.negative, spec.negEdit) : join(p.negative, spec.addNegative);
      let chars = Array.isArray(p.characters) ? p.characters.filter((c) => c && (c.prompt || c.negative)) : [];
      const cap = MAX_CHARS[family];
      if (cap && chars.length > cap) {
        dropped = chars.length - cap;
        chars = chars.slice(0, cap);
      }
      const center = (c) => (c.center && isFiniteNumber(c.center.x) && isFiniteNumber(c.center.y) ? { x: c.center.x, y: c.center.y } : { x: 0.5, y: 0.5 });
      const useCoords = typeof p.useCoords === "boolean" ? p.useCoords : chars.some((c) => c.center && (c.center.x !== 0.5 || c.center.y !== 0.5));
      request.input = base;
      params.prompt = base;
      params.negative_prompt = neg;
      if ("uc" in params) params.uc = neg;
      const oldV4p = params.v4_prompt && typeof params.v4_prompt === "object" ? params.v4_prompt : {};
      const oldV4n = params.v4_negative_prompt && typeof params.v4_negative_prompt === "object" ? params.v4_negative_prompt : {};
      params.v4_prompt = {
        ...oldV4p,
        caption: { base_caption: base, char_captions: chars.map((c) => ({ char_caption: String(c.prompt || ""), centers: [center(c)] })) },
        use_coords: useCoords,
        use_order: typeof p.useOrder === "boolean" ? p.useOrder : (oldV4p.use_order ?? true),
      };
      params.v4_negative_prompt = {
        ...oldV4n,
        caption: { base_caption: neg, char_captions: chars.map((c) => ({ char_caption: String(c.negative || ""), centers: [center(c)] })) },
        legacy_uc: typeof p.legacyUc === "boolean" ? p.legacyUc : (oldV4n.legacy_uc ?? false),
      };
      params.characterPrompts = chars.map((c) => ({ prompt: String(c.prompt || ""), uc: String(c.negative || ""), center: center(c), enabled: true }));
      if ("use_coords" in params || chars.length) params.use_coords = useCoords;
    } else if (spec.baseEdit || spec.negEdit) {
      // no data in the picture: the screen's prompts get the same edit
      // each copy is edited in place (the screen may have added its preset tags to some of them)
      if (spec.baseEdit) {
        request.input = editPrompt(request.input, spec.baseEdit);
        if ("prompt" in params) params.prompt = editPrompt(params.prompt, spec.baseEdit);
        if (params.v4_prompt?.caption) params.v4_prompt.caption.base_caption = editPrompt(params.v4_prompt.caption.base_caption, spec.baseEdit);
      }
      if (spec.negEdit) {
        params.negative_prompt = editPrompt(params.negative_prompt, spec.negEdit);
        if (params.v4_negative_prompt?.caption) params.v4_negative_prompt.caption.base_caption = editPrompt(params.v4_negative_prompt.caption.base_caption, spec.negEdit);
      }
    } else if (spec.addBase || spec.addNegative) {
      // no data in the picture: NovelAI's own prompts stay, the extra tags are added
      const add = (text, extra) => [String(text || "").trim(), String(extra || "").trim()].filter(Boolean).join(", ");
      if (spec.addBase) {
        request.input = add(request.input, spec.addBase);
        if ("prompt" in params) params.prompt = add(params.prompt, spec.addBase);
        if (params.v4_prompt?.caption) params.v4_prompt.caption.base_caption = add(params.v4_prompt.caption.base_caption, spec.addBase);
      }
      if (spec.addNegative) {
        params.negative_prompt = add(params.negative_prompt, spec.addNegative);
        if (params.v4_negative_prompt?.caption) params.v4_negative_prompt.caption.base_caption = add(params.v4_negative_prompt.caption.base_caption, spec.addNegative);
      }
    }

    // ---- settings ----
    const s = spec.settings || {};
    for (const [key, value] of [["steps", s.steps], ["scale", s.scale], ["cfg_rescale", s.cfgRescale]]) {
      if (isFiniteNumber(value)) params[key] = value;
    }
    if (s.sampler) params.sampler = String(s.sampler);
    if (s.noiseSchedule) params.noise_schedule = String(s.noiseSchedule);
    // V5 Full Medium (Effort: Medium) only runs with NovelAI's fixed settings
    if (/-medium$/.test(request.model)) {
      params.steps = 14;
      params.sampler = "k_euler_ancestral";
      params.cfg_rescale = 0;
      params.ucPresetId = "heavy";
      if (/-medium$/.test(screenModel)) {
        // the screen already wrote the fixed Undesired Content: keep it
        params.negative_prompt = template.parameters?.negative_prompt ?? params.negative_prompt;
        if (template.parameters?.v4_negative_prompt) {
          params.v4_negative_prompt = { ...template.parameters.v4_negative_prompt, caption: { ...template.parameters.v4_negative_prompt.caption, char_captions: (params.v4_negative_prompt?.caption?.char_captions || []).map((c) => ({ ...c, char_caption: "" })) } };
        }
      }
    }
    if (isFiniteNumber(spec.seed)) params.seed = Math.max(0, Math.floor(spec.seed)) % 4294967296;
    if (!isFiniteNumber(params.seed)) params.seed = Math.floor(Math.random() * 4294967295);

    // ---- image to image ----
    if (isFiniteNumber(spec.width) && isFiniteNumber(spec.height)) {
      params.width = spec.width;
      params.height = spec.height;
    }
    request.action = "img2img";
    params.strength = spec.strength;
    params.noise = spec.noise;
    params.extra_noise_seed = params.seed;
    params.color_correct = true;
    params.sm = false;
    params.sm_dyn = false;
    delete params.mask;
    delete params.mask_cache_secret_key;
    if (multipart) {
      params.image = "image"; // name of the form part that carries the picture
      params.image_cache_secret_key = spec.cacheKey || "";
    } else {
      params.image = spec.imageBase64 || "";
      delete params.image_cache_secret_key;
    }
    const appliedRefs = (Array.isArray(refMeta) && refMeta.length)
      ? applyReferencesToParams(params, family, refMeta, { multipart })
      : 0;
    return { request, model: request.model, family, droppedCharacters: dropped, references: appliedRefs };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { transformRequest, applyReferencesToParams, modelFamily, editPrompt, PICTURE_FIELDS, REF_FIELDS };
  }
  if (typeof window === "undefined" || !root.fetch) return;
  if (root[TAG + "Installed"]) return;
  root[TAG + "Installed"] = true;

  // ------------------------------------------------------------ page part ---
  let armed = null; // { id, spec, png: ArrayBuffer, sent: number }
  // A run is on until guardUntil. The panel renews it every minute while
  // the run lasts; if the panel goes away mid-run (extension reloaded), the
  // armed picture and the guard both lapse after a few minutes, so the
  // page's own generating is never changed or blocked for long.
  let guardUntil = 0;
  const GUARD_MS = 3 * 60 * 1000;
  const guarded = () => Date.now() < guardUntil;
  const activeJob = () => {
    if (armed && !guarded() && !(Date.now() < armed.until)) armed = null;
    return armed;
  };

  function reply(message) {
    try {
      window.postMessage({ [TAG]: "out", ...message }, location.origin);
    } catch (error) {
      void error;
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data[TAG] !== "in") return;
    if (data.type === "ping") {
      reply({ type: "pong", id: data.id });
    } else if (data.type === "arm") {
      armed = {
        id: data.id,
        spec: data.spec || {},
        png: data.png || null,
        refs: Array.isArray(data.refs) ? data.refs : [],
        sent: 0,
        until: Date.now() + GUARD_MS,
      };
      if (data.spec?.mode !== "settings") guardUntil = Date.now() + GUARD_MS;
      reply({ type: "armed", id: data.id });
    } else if (data.type === "touch") {
      if (armed) armed.until = Date.now() + GUARD_MS;
      reply({ type: "touched", id: data.id });
    } else if (data.type === "guard") {
      guardUntil = data.on ? Date.now() + GUARD_MS : 0;
      if (!data.on) armed = null;
      reply({ type: "guarded", id: data.id, on: Boolean(data.on) });
    } else if (data.type === "disarm") {
      armed = null;
      reply({ type: "disarmed", id: data.id });
    }
  });

  function bytesToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let out = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(out);
  }

  async function sha256Hex(buffer) {
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function buildRefMeta(refs, multipart) {
    if (!Array.isArray(refs) || !refs.length) return [];
    const out = [];
    for (const r of refs) {
      if (!r || !r.png) continue;
      if (multipart) {
        out.push({
          mode: r.mode,
          strength: r.strength,
          fidelity: r.fidelity,
          cacheKey: await sha256Hex(r.png),
          png: r.png,
        });
      } else {
        out.push({
          mode: r.mode,
          strength: r.strength,
          fidelity: r.fidelity,
          imageBase64: bytesToBase64(r.png),
        });
      }
    }
    return out;
  }

  function isRefFormPart(name) {
    return /^director_reference_image_\d+$/.test(String(name || ""));
  }

  // Returns a new body, or throws { refuse: message } to stop the request.
  async function rewriteBody(body, job) {
    if (typeof body === "string") {
      const template = JSON.parse(body);
      const refMeta = await buildRefMeta(job.refs, false);
      const result = transformRequest(template, { ...job.spec, imageBase64: bytesToBase64(job.png) }, { multipart: false, refMeta });
      if (result.error) throw { refuse: result.message, result };
      return { body: JSON.stringify(result.request), result };
    }
    if (body instanceof FormData) {
      const part = body.get("request");
      if (!part) throw new Error("multipart without a request part");
      const text = typeof part === "string" ? part : await part.text();
      const template = JSON.parse(text);
      const cacheKey = await sha256Hex(job.png);
      const refMeta = await buildRefMeta(job.refs, true);
      const result = transformRequest(template, { ...job.spec, cacheKey }, { multipart: true, refMeta });
      if (result.error) throw { refuse: result.message, result };
      const next = new FormData();
      // pictures first, then the request — the order NovelAI's page uses
      next.append("image", new Blob([job.png], { type: "image/png" }), "blob");
      const usedRefs = Math.min(refMeta.length, result.references || 0);
      for (let i = 0; i < usedRefs; i += 1) {
        next.append(`director_reference_image_${i}`, new Blob([refMeta[i].png], { type: "image/png" }), "blob");
      }
      for (const [name, value] of body.entries()) {
        if (name === "request" || name === "image" || name === "mask") continue;
        if (refMeta.length > 0 && isRefFormPart(name)) continue;
        if (typeof value === "string") next.append(name, value);
        else next.append(name, value, value.name || "blob");
      }
      next.append("request", new Blob([JSON.stringify(result.request)], { type: "application/json" }), "blob");
      return { body: next, result };
    }
    if (body instanceof Blob) {
      const rewritten = await rewriteBody(await body.text(), job);
      return { body: new Blob([rewritten.body], { type: body.type || "application/json" }), result: rewritten.result };
    }
    throw new Error(`unknown body type: ${Object.prototype.toString.call(body)}`);
  }

  async function rewriteSettings(body, spec, refs = []) {
    if (typeof body === "string") {
      const refMeta = await buildRefMeta(refs, false);
      const result = transformRequest(JSON.parse(body), spec, { multipart: false, refMeta });
      return { body: JSON.stringify(result.request), result };
    }
    if (body instanceof FormData) {
      const part = body.get("request");
      const text = typeof part === "string" ? part : await part.text();
      const refMeta = await buildRefMeta(refs, true);
      const result = transformRequest(JSON.parse(text), spec, { multipart: true, refMeta });
      const next = new FormData();
      const usedRefs = Math.min(refMeta.length, result.references || 0);
      for (let i = 0; i < usedRefs; i += 1) {
        next.append(`director_reference_image_${i}`, new Blob([refMeta[i].png], { type: "image/png" }), "blob");
      }
      for (const [name, value] of body.entries()) {
        if (name === "request") continue;
        if (refMeta.length > 0 && isRefFormPart(name)) continue;
        if (typeof value === "string") next.append(name, value);
        else next.append(name, value, value.name || "blob");
      }
      next.append("request", new Blob([JSON.stringify(result.request)], { type: "application/json" }), "blob");
      return { body: next, result };
    }
    if (body instanceof Blob) {
      const out = await rewriteSettings(await body.text(), spec, refs);
      return { body: new Blob([out.body], { type: body.type || "application/json" }), result: out.result };
    }
    throw new Error("unknown body type");
  }

  // 보관함 재생성: the whole request comes from the record (+ optional reference override).
  async function rewriteReplay(body, spec, refs = []) {
    const run = (text, multipart, refMeta) => {
      const template = JSON.parse(text);
      const result = transformRequest(template, spec, { multipart, refMeta });
      if (result.error) throw { refuse: result.message, result };
      return { template, result };
    };
    if (typeof body === "string") {
      const refMeta = await buildRefMeta(refs, false);
      const { template, result } = run(body, false, refMeta);
      return { body: JSON.stringify(result.request), result, template };
    }
    if (body instanceof FormData) {
      const part = body.get("request");
      if (!part) throw new Error("multipart without a request part");
      const refMeta = await buildRefMeta(refs, true);
      const { template, result } = run(typeof part === "string" ? part : await part.text(), true, refMeta);
      const next = new FormData();
      const usedRefs = Math.min(refMeta.length, result.references || 0);
      for (let i = 0; i < usedRefs; i += 1) {
        next.append(`director_reference_image_${i}`, new Blob([refMeta[i].png], { type: "image/png" }), "blob");
      }
      const keepScreenRefs = Boolean(spec.options?.keepScreenRefs) && !refMeta.length;
      const dropped = [];
      for (const [name, value] of body.entries()) {
        if (name === "request") continue;
        if (keepScreenRefs && isRefFormPart(name)) {
          if (typeof value === "string") next.append(name, value);
          else next.append(name, value, value.name || "blob");
          continue;
        }
        dropped.push(name);
      }
      next.append("request", new Blob([JSON.stringify(result.request)], { type: "application/json" }), "blob");
      return { body: next, result, template, droppedParts: dropped };
    }
    if (body instanceof Blob) {
      const out = await rewriteReplay(await body.text(), spec, refs);
      return { ...out, body: new Blob([out.body], { type: body.type || "application/json" }) };
    }
    throw new Error(`unknown body type: ${Object.prototype.toString.call(body)}`);
  }

  // For showing a request: long strings (pictures as base64) cut short.
  function shrink(value) {
    return JSON.parse(JSON.stringify(value, (key, v) => (typeof v === "string" && v.length > 400 ? `${v.slice(0, 60)}…(${v.length}자)` : v)));
  }

  function describe(result) {
    const r = result.request || {};
    const params = r.parameters || {};
    return {
      model: result.model,
      family: result.family,
      action: r.action,
      width: params.width,
      height: params.height,
      steps: params.steps,
      scale: params.scale,
      sampler: params.sampler,
      seed: params.seed,
      strength: params.strength,
      noise: params.noise,
      characters: (params.v4_prompt?.caption?.char_captions || []).length,
      droppedCharacters: result.droppedCharacters || 0,
      references: result.references || 0,
    };
  }

  // Takes the armed job (once). Returns the new body, the original body when
  // nothing is armed / it went wrong, or throws a refusal.
  async function handleGenerate(url, body) {
    const job = activeJob();
    if (!job) {
      if (!guarded()) return body;
      const message = "폴더 i2i 중에 그림이 준비되지 않은 생성 요청이 있어서 막았어요.";
      reply({ type: "refused", id: "", message, unarmed: true });
      const refusal = new Error(message);
      refusal.__iasRefused = true;
      throw refusal;
    }
    // the picture's own seed only for the first picture made from it;
    // more pictures from the same source get NovelAI's (random) seed
    const spec = job.sent === 0 ? job.spec : { ...job.spec, seed: null };
    job.sent += 1;
    if (spec.mode === "replay") {
      try {
        const { body: next, result, template, droppedParts } = await rewriteReplay(body, spec, job.refs || []);
        if (spec.dryRun) {
          // 요청 미리보기: show what would go out, send nothing
          reply({ type: "dry", id: job.id, template: shrink(template), request: shrink(result.request), droppedParts: droppedParts || [] });
          armed = null;
          const refusal = new Error("미리보기라서 보내지 않았어요.");
          refusal.__iasRefused = true;
          refusal.__iasDry = true;
          throw refusal;
        }
        reply({ type: "applied", id: job.id, info: { ...describe(result), replay: true, droppedParts: droppedParts || [] }, url: String(url) });
        return next;
      } catch (error) {
        if (error && error.__iasDry) throw error;
        const message = error && error.refuse ? error.refuse : `기록으로 요청을 만들지 못했어요: ${error?.message || error}`;
        reply({ type: "refused", id: job.id, message, model: error?.result?.model || "" });
        armed = null;
        const refusal = new Error(message);
        refusal.__iasRefused = true;
        throw refusal;
      }
    }
    if (spec.mode === "settings") {
      try {
        const { body: next, result } = await rewriteSettings(body, spec, job.refs || []);
        reply({ type: "settings-applied", id: job.id, info: { ...(spec.settings || {}), references: result?.references || 0 } });
        return next;
      } catch (error) {
        reply({ type: "settings-failed", id: job.id, message: String(error?.message || error) });
        return body; // a plain picture with the screen's settings is still fine
      }
    }
    try {
      const { body: next, result } = await rewriteBody(body, { ...job, spec });
      reply({ type: "applied", id: job.id, info: describe(result), url: String(url) });
      return next;
    } catch (error) {
      if (error && error.refuse) {
        reply({ type: "refused", id: job.id, message: error.refuse, model: error.result?.model || "" });
        armed = null;
        const refusal = new Error(error.refuse);
        refusal.__iasRefused = true;
        throw refusal;
      }
      // Could not rewrite: refuse too, otherwise a plain picture would be
      // saved under the i2i name.
      const message = `i2i 요청을 만들지 못했어요: ${error?.message || error}`;
      reply({ type: "refused", id: job.id, message });
      armed = null;
      const refusal = new Error(message);
      refusal.__iasRefused = true;
      throw refusal;
    }
  }

  function urlOf(input) {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === "string") return input.url;
    return "";
  }

  const originalFetch = root.fetch;
  root.fetch = async function iasFetch(input, init) {
    const url = urlOf(input);
    if ((!activeJob() && !guarded()) || !GENERATE_RE.test(url)) {
      return originalFetch.apply(this, arguments);
    }
    if (input instanceof Request && !(init && "body" in init)) {
      // body lives in the Request object
      const contentType = input.headers.get("content-type") || "";
      const body = /multipart\/form-data/i.test(contentType) ? await input.clone().formData() : await input.clone().text();
      const next = await handleGenerate(url, body);
      const headers = new Headers(input.headers);
      if (next instanceof FormData) headers.delete("content-type");
      return originalFetch.call(this, new Request(input, { body: next, headers }));
    }
    const nextInit = { ...(init || {}) };
    const nextBody = await handleGenerate(url, nextInit.body);
    if (nextBody !== nextInit.body) {
      nextInit.body = nextBody;
      if (nextBody instanceof FormData && nextInit.headers) {
        // the browser must write the new multipart boundary itself
        const headers = new Headers(nextInit.headers);
        headers.delete("content-type");
        nextInit.headers = headers;
      }
    }
    return originalFetch.call(this, input, nextInit);
  };

  const OriginalXHR = root.XMLHttpRequest;
  if (OriginalXHR) {
    const open = OriginalXHR.prototype.open;
    const send = OriginalXHR.prototype.send;
    OriginalXHR.prototype.open = function iasOpen(method, url) {
      this.__iasUrl = String(url || "");
      return open.apply(this, arguments);
    };
    OriginalXHR.prototype.send = function iasSend(body) {
      if ((!activeJob() && !guarded()) || !GENERATE_RE.test(this.__iasUrl || "")) {
        return send.apply(this, arguments);
      }
      const xhr = this;
      handleGenerate(xhr.__iasUrl, body).then(
        (next) => send.call(xhr, next),
        () => {
          try {
            xhr.abort();
          } catch (error) {
            void error;
          }
        },
      );
      return undefined;
    };
  }
  reply({ type: "ready" });
})(typeof globalThis !== "undefined" ? globalThis : this);
