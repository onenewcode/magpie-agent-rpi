/** Magpie wire values mapped to rpi's supported UI levels. */
const effortLevels = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const;
type SupportedEffort = keyof typeof effortLevels;
const supportedEfforts = new Set(Object.keys(effortLevels));
// Magpie advertises ultra, but rpi has no corresponding level.
export type MagpieEffort = SupportedEffort | "ultra";
export type RpiThinkingLevel = (typeof effortLevels)[SupportedEffort];
type ThinkingLevelMap = Record<RpiThinkingLevel, SupportedEffort | null>;
// Magpie provides console in moejs; the runtime has no DOM or Node globals.
declare const console: { warn(message: string): void };

export interface MagpieModel {
  readonly id: string;
  readonly name?: string | null;
  readonly context?: number | null;
  readonly output?: number | null;
  readonly images?: boolean | null;
  readonly efforts?: readonly string[] | null;
  readonly native_endpoints?: readonly string[];
  /** USD/token strings; deliberately not used for rpi cost estimates. */
  readonly pricing?: Readonly<Record<string, string>>;
}

export interface MagpieConnectInput {
  readonly gateway: {
    readonly url?: string;
    readonly v1: string;
    readonly key: string;
  };
  readonly models?: readonly MagpieModel[] | null;
  readonly model?: MagpieModel;
  readonly decisionModels?: readonly unknown[] | null;
  readonly agent?: {
    readonly id: string;
    readonly config: string;
  };
}

export interface RpiModel {
  id: string;
  name: string;
  input: ("text" | "image")[];
  reasoning: boolean;
  contextWindow?: number;
  maxTokens?: number;
  thinkingLevelMap?: ThinkingLevelMap;
}

export interface RpiConnection {
  "providers.magpie": {
    name: "Magpie";
    api: "openai-completions";
    models: RpiModel[];
  };
  "providers.magpie.baseUrl": string;
  "providers.magpie.apiKey": string;
}

// This module executes inside Magpie's moejs runtime. Keep it free of
// filesystem/process access, Node imports, and other runtime dependencies.
const agentDir = "~/.rpi/agent";
export const agent = {
  id: "rpi",
  name: "pi-rust (rpi)",
  bin: "rpi",
  dir: agentDir,
  config: `${agentDir}/models.json`,
  format: "json",
  merge: ["providers.magpie"],
  startup: {
    config: `${agentDir}/settings.json`,
    format: "json",
    model: "defaultModel",
    keys: { defaultProvider: "magpie" },
  },
  ua: ["rpi"],
  notice: "请重启 rpi 或开启新会话以读取配置。",
  library: {
    instructions: `${agentDir}/AGENTS.md`,
    skills: `${agentDir}/skills`,
  },
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(path: string, reason: string): never {
  throw new Error(`[magpie-agent-rpi] ${path}: ${reason}`);
}

function isSupportedEffort(value: string): value is SupportedEffort {
  return supportedEfforts.has(value);
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function convertEfforts(value: unknown, path: string): ThinkingLevelMap | undefined {
  const efforts: unknown = value ?? [];
  if (!Array.isArray(efforts)) {
    invalid(`${path}.efforts`, "expected an array or null");
  }

  let map: ThinkingLevelMap | undefined;
  for (let index = 0; index < efforts.length; index += 1) {
    const effort: unknown = efforts[index];
    if (!isNonemptyString(effort)) {
      invalid(`${path}.efforts[${index}]`, "expected a nonempty reasoning effort string");
    }
    if (!isSupportedEffort(effort)) {
      console.warn(`[magpie-agent-rpi] ${path}: ignored unsupported reasoning effort ${JSON.stringify(effort)}`);
      continue;
    }

    // Missing entries enable rpi defaults. Allocate only when a supported
    // effort is present, and explicitly disable every unsupported level.
    map ??= {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    };
    map[effortLevels[effort]] = effort;
  }
  return map;
}

function convertModel(value: unknown, index: number): RpiModel {
  let path = `models[${index}]`;
  if (!isObject(value)) {
    invalid(path, "expected a model object");
  }
  if (!isNonemptyString(value.id)) {
    invalid(`${path}.id`, "expected a nonempty model ID");
  }
  const id = value.id;
  path += ` (${JSON.stringify(id)})`;

  if (value.name != null && typeof value.name !== "string") {
    invalid(`${path}.name`, "expected a string or null");
  }
  if (value.images != null && typeof value.images !== "boolean") {
    invalid(`${path}.images`, "expected a boolean or null");
  }

  const thinkingLevelMap = convertEfforts(value.efforts, path);
  const model: RpiModel = {
    id,
    name: isNonemptyString(value.name) ? value.name : id,
    input: value.images === true ? ["text", "image"] : ["text"],
    reasoning: thinkingLevelMap !== undefined,
  };
  if (isPositiveInteger(value.context)) {
    model.contextWindow = value.context;
  }
  if (isPositiveInteger(value.output)) {
    model.maxTokens = value.output;
  }
  if (thinkingLevelMap !== undefined) {
    model.thinkingLevelMap = thinkingLevelMap;
  }
  return model;
}

function convertCatalog(value: unknown): RpiModel[] {
  const catalog: unknown = value ?? [];
  if (!Array.isArray(catalog)) {
    invalid("models", "expected an array or null");
  }
  const models: RpiModel[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < catalog.length; index += 1) {
    const model = convertModel(catalog[index], index);
    if (ids.has(model.id)) {
      invalid(`models[${index}].id`, `duplicate model ID ${JSON.stringify(model.id)}`);
    }
    ids.add(model.id);
    models.push(model);
  }
  return models;
}

/**
 * Pure boundary for Magpie's untrusted runtime input. Magpie, rather than
 * this module, writes the result and owns synchronization and restoration.
 * Validation must finish before returning any managed configuration keys.
 */
export function connect(input: unknown): RpiConnection {
  if (!isObject(input)) {
    invalid("input", "expected a connect input object");
  }
  if (!isObject(input.gateway)) {
    invalid("gateway", "expected a gateway object");
  }
  const { v1, key } = input.gateway;
  if (!isNonemptyString(v1)) {
    invalid("gateway.v1", "expected a nonempty URL string");
  }
  if (!isNonemptyString(key)) {
    // Never interpolate input values here: the gateway key is a secret.
    invalid("gateway.key", "expected a nonempty key string");
  }

  return {
    "providers.magpie": {
      name: "Magpie",
      api: "openai-completions",
      models: convertCatalog(input.models),
    },
    // These stay separate so Magpie can track both strings and mark key
    // ownership. Do not duplicate them inside the merged provider object.
    "providers.magpie.baseUrl": v1,
    "providers.magpie.apiKey": key,
  };
}
