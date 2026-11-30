import fs from "node:fs";
import path from "node:path";
import { isRuntimeMode } from "./runtimeModes.js";
import { renameFileAtomic } from "./store.js";
import type {
  DelegateSettings,
  ModelOptionValues,
  ProviderCapability,
  ProviderDefaults,
  ProviderModelInfo,
  ProviderOptionDescriptor,
  ResolvedProviderDefault,
  RuntimeMode,
} from "./types.js";

const DEFAULT_SETTINGS: DelegateSettings = {
  version: 1,
  defaultProvider: "codex",
  runtimeModeCeiling: "auto",
  providers: {},
};

function sanitizeOptionValues(raw: unknown): ModelOptionValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: ModelOptionValues = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === "string" || typeof val === "boolean") {
      out[key] = val;
    }
  }
  return out;
}

function sanitizeSettings(raw: unknown): DelegateSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return structuredClone(DEFAULT_SETTINGS);
  }
  const obj = raw as Record<string, unknown>;
  const defaultProvider =
    typeof obj.defaultProvider === "string" && obj.defaultProvider.trim().length > 0
      ? obj.defaultProvider.trim()
      : "codex";
  const runtimeModeCeiling: RuntimeMode = isRuntimeMode(obj.runtimeModeCeiling)
    ? obj.runtimeModeCeiling
    : "auto";

  const providers: Record<string, ProviderDefaults> = {};
  if (obj.providers && typeof obj.providers === "object" && !Array.isArray(obj.providers)) {
    for (const [providerId, entry] of Object.entries(obj.providers as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      const model =
        typeof e.model === "string" && e.model.trim().length > 0 ? e.model.trim() : null;
      providers[providerId] = {
        model,
        options: sanitizeOptionValues(e.options),
      };
    }
  }

  return {
    version: 1,
    defaultProvider,
    runtimeModeCeiling,
    providers,
  };
}

function isOptionValueValid(
  descriptor: ProviderOptionDescriptor,
  value: string | boolean | undefined,
): value is string | boolean {
  if (value === undefined) return false;
  if (descriptor.type === "boolean") {
    return typeof value === "boolean";
  }
  if (typeof value !== "string") return false;
  if (!descriptor.options || descriptor.options.length === 0) return true;
  return descriptor.options.some((opt) => opt.id === value);
}

function defaultValueForDescriptor(
  descriptor: ProviderOptionDescriptor,
): string | boolean | undefined {
  if (descriptor.defaultValue !== undefined && descriptor.defaultValue !== null) {
    if (isOptionValueValid(descriptor, descriptor.defaultValue)) {
      return descriptor.defaultValue;
    }
  }
  if (descriptor.type === "boolean") {
    return false;
  }
  return descriptor.options?.[0]?.id;
}

export function resolveEffectiveDefaults(
  settings: DelegateSettings,
  capability: ProviderCapability,
): ResolvedProviderDefault {
  const saved = settings.providers[capability.provider];
  const models = capability.models ?? [];

  let model: string | null = null;
  if (saved?.model) {
    if (models.length === 0 || models.some((m) => m.id === saved.model)) {
      model = saved.model;
    }
  }
  if (!model) {
    model = models[0]?.id ?? capability.defaultModel ?? null;
  }

  const modelInfo = models.find((m) => m.id === model);
  const options: ModelOptionValues = {};
  const savedOptions = saved?.options ?? {};

  if (modelInfo?.options && modelInfo.options.length > 0) {
    for (const descriptor of modelInfo.options) {
      const candidate = savedOptions[descriptor.id];
      if (isOptionValueValid(descriptor, candidate)) {
        options[descriptor.id] = candidate;
      } else {
        const fallback = defaultValueForDescriptor(descriptor);
        if (fallback !== undefined) {
          options[descriptor.id] = fallback;
        }
      }
    }
  } else {
    for (const [k, v] of Object.entries(savedOptions)) {
      options[k] = v;
    }
  }

  return {
    provider: capability.provider,
    model,
    options,
  };
}

export function validateAndNormalizeModelOptions(
  modelInfo: ProviderModelInfo | undefined,
  requested: ModelOptionValues | undefined,
): ModelOptionValues {
  if (!requested) return {};
  const normalized: ModelOptionValues = {};
  const descriptors = modelInfo?.options ?? [];

  for (const [key, value] of Object.entries(requested)) {
    if (value === undefined) continue;
    if (descriptors.length === 0) {
      if (typeof value === "string" || typeof value === "boolean") {
        normalized[key] = value;
      }
      continue;
    }
    const descriptor = descriptors.find((d) => d.id === key);
    if (!descriptor) {
      const supportedKeys = descriptors.map((d) => d.id).join(", ") || "none";
      throw new Error(
        `invalid_model_option: Model "${modelInfo?.id}" does not support option "${key}". Supported options: ${supportedKeys}.`,
      );
    }
    if (!isOptionValueValid(descriptor, value)) {
      const validChoices =
        descriptor.type === "boolean"
          ? "true, false"
          : (descriptor.options?.map((o) => o.id).join(", ") ?? "");
      throw new Error(
        `invalid_model_option: Option "${key}" for model "${modelInfo?.id}" rejected value "${String(value)}". Allowed: ${validChoices}.`,
      );
    }
    normalized[key] = value;
  }

  return normalized;
}

export class SettingsStore {
  readonly filePath: string;
  private settings: DelegateSettings;
  private lastMtimeMs: number | null = null;

  constructor(dataDir: string) {
    this.filePath = path.join(path.resolve(dataDir), "settings.json");
    this.settings = this.loadFromDisk();
  }

  private loadFromDisk(): DelegateSettings {
    if (!fs.existsSync(this.filePath)) {
      this.lastMtimeMs = null;
      return structuredClone(DEFAULT_SETTINGS);
    }
    try {
      const stat = fs.statSync(this.filePath);
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      this.lastMtimeMs = stat.mtimeMs;
      return sanitizeSettings(parsed);
    } catch {
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  private reloadIfChanged(): void {
    if (!fs.existsSync(this.filePath)) {
      if (this.lastMtimeMs !== null) {
        this.lastMtimeMs = null;
        this.settings = structuredClone(DEFAULT_SETTINGS);
      }
      return;
    }
    try {
      const mtimeMs = fs.statSync(this.filePath).mtimeMs;
      if (this.lastMtimeMs === null || mtimeMs !== this.lastMtimeMs) {
        this.settings = this.loadFromDisk();
      }
    } catch {
      // Keep current in-memory settings on transient stat failure
    }
  }

  private writeSeq = 0;

  private persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${++this.writeSeq}`;
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
    renameFileAtomic(tmp, this.filePath);
    try {
      this.lastMtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      this.lastMtimeMs = Date.now();
    }
  }

  get(): DelegateSettings {
    this.reloadIfChanged();
    return structuredClone(this.settings);
  }

  getProviderDefaults(providerId: string): ProviderDefaults | undefined {
    this.reloadIfChanged();
    const entry = this.settings.providers[providerId];
    return entry ? structuredClone(entry) : undefined;
  }

  update(patch: {
    defaultProvider?: string;
    runtimeModeCeiling?: RuntimeMode;
    provider?: string;
    model?: string | null;
    options?: ModelOptionValues;
  }): DelegateSettings {
    this.reloadIfChanged();
    const next = structuredClone(this.settings);
    if (typeof patch.defaultProvider === "string" && patch.defaultProvider.trim().length > 0) {
      next.defaultProvider = patch.defaultProvider.trim();
    }
    if (patch.runtimeModeCeiling !== undefined && isRuntimeMode(patch.runtimeModeCeiling)) {
      next.runtimeModeCeiling = patch.runtimeModeCeiling;
    }

    const targetProvider =
      typeof patch.provider === "string" && patch.provider.trim().length > 0
        ? patch.provider.trim()
        : patch.model !== undefined || patch.options !== undefined
          ? next.defaultProvider
          : undefined;

    if (targetProvider) {
      const current = next.providers[targetProvider] ?? { model: null, options: {} };
      const updatedModel =
        patch.model !== undefined
          ? typeof patch.model === "string" && patch.model.trim().length > 0
            ? patch.model.trim()
            : null
          : current.model;
      const updatedOptions =
        patch.options !== undefined
          ? sanitizeOptionValues(patch.options)
          : current.options;
      next.providers[targetProvider] = {
        model: updatedModel,
        options: updatedOptions,
      };
    }

    this.settings = next;
    this.persist();
    return this.get();
  }
}
