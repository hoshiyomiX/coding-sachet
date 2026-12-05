'use strict';

// Only explicit gateway metadata is authoritative. A model name or a generic
// `reasoning: true` flag does not establish which controls its API accepts.
const levelPattern = /^[a-z0-9_-]{1,32}$/;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const levels = (value) => Array.isArray(value)
  ? [...new Set(value.filter((v) => typeof v === 'string' && levelPattern.test(v) && v !== 'default'))] : [];

function effortCapabilities(model) {
  // An API parameter enum is more specific than generic model capabilities.
  // An explicit empty list is authoritative, including over variant presets.
  const declarations = [model?.parameters?.reasoning_effort?.enum,
    model?.capabilities?.reasoning?.effort, model?.reasoning?.effort];
  const declared = declarations.find(Array.isArray);
  if (declared !== undefined) return { effort: levels(declared), effortKnown: true };

  // Gateway-declared OpenCode variants can carry effort without an enum.
  // Never treat variant IDs, thinking budgets or model names as effort levels.
  const variants = Array.isArray(model?.variants) ? model.variants : Object.values(object(model?.variants));
  const values = [];
  for (const variant of variants) {
    if (!variant || variant.disabled === true) continue;
    const value = [variant.settings?.reasoningEffort, variant.options?.reasoningEffort,
      variant.body?.reasoning_effort, variant.body?.reasoning?.effort, variant.reasoningEffort]
      .find((v) => typeof v === 'string' && levelPattern.test(v));
    if (value !== undefined) values.push(value);
  }
  return { effort: levels(values), effortKnown: values.length > 0 };
}

function capabilities(model) {
  const parameters = model?.parameters || {};
  const thinkingLevel = levels(parameters.thinking_level?.enum);
  const budget = parameters.thinking_budget;
  return {
    ...effortCapabilities(model),
    thinkingLevel,
    thinking: parameters.enable_thinking?.type === 'boolean',
    ...(Number.isSafeInteger(budget?.minimum) && Number.isSafeInteger(budget?.maximum) &&
      budget.minimum >= 0 && budget.maximum >= budget.minimum
      ? { budget: { min: budget.minimum, max: budget.maximum } } : {}),
  };
}

function sanitize(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 2)
    throw new Error('modelReasoning harus objek untuk maksimal dua model');
  const out = Object.create(null);
  for (const [model, options] of Object.entries(value)) {
    if (!model || model.length > 256 || !options || typeof options !== 'object' || Array.isArray(options))
      throw new Error('Konfigurasi reasoning model tidak valid');
    const clean = {};
    for (const [key, v] of Object.entries(options)) {
      if (['effort', 'thinkingLevel'].includes(key) && typeof v === 'string' && /^[a-z0-9_-]{1,32}$/.test(v)) clean[key] = v;
      else if (key === 'thinking' && typeof v === 'boolean') clean[key] = v;
      else if (key === 'thinkingBudget' && Number.isSafeInteger(v) && v >= 0) clean[key] = v;
      else throw new Error(`Opsi reasoning tidak valid: ${key}`);
    }
    if (clean.thinking === false && (clean.thinkingBudget !== undefined || clean.thinkingLevel !== undefined))
      throw new Error('Thinking nonaktif tidak boleh digabung dengan level/budget');
    if (Object.keys(clean).length) out[model] = clean;
  }
  return out;
}

function validate(value, metadata, models) {
  const clean = sanitize(value);
  for (const [model, options] of Object.entries(clean)) {
    if (!models.includes(model)) throw new Error(`Reasoning bukan untuk model aktif: ${model}`);
    const caps = metadata[model];
    for (const [key, v] of Object.entries(options)) {
      const supported = key === 'effort' ? caps?.effort?.includes(v)
        : key === 'thinkingLevel' ? caps?.thinkingLevel?.includes(v)
        : key === 'thinking' ? caps?.thinking === true
        : caps?.budget && v >= caps.budget.min && v <= caps.budget.max;
      if (!supported) {
        if (key === 'effort' && !caps?.effortKnown && !caps?.effort?.length)
          throw new Error(`Dukungan effort untuk ${model} belum diketahui; pilih Default provider`);
        throw new Error(`Gateway belum menyatakan dukungan ${key}=${v} untuk ${model}; pilih Default provider`);
      }
    }
  }
  return clean;
}

// 2.4.2 exposes reasoningEffort natively on both Chat and Responses transports.
// Other controls are API body fields, exposed only by explicit parameter metadata.
// V1-compatible model options must be flat: OpenCode's compatibleModel migrator
// moves unknown keys into the model body overlay. A nested `options.body` is a
// reserved provider setting and is not migrated into that overlay.
function settings(options) {
  if (!options) return {};
  const body = {};
  if (options.thinkingLevel !== undefined) body.thinking_level = options.thinkingLevel;
  if (options.thinkingBudget !== undefined) body.thinking_budget = options.thinkingBudget;
  if (options.thinking !== undefined) body.enable_thinking = options.thinking;
  return {
    ...(options.effort !== undefined ? { reasoningEffort: options.effort } : {}),
    ...body,
  };
}

module.exports = { capabilities, sanitize, validate, settings };
