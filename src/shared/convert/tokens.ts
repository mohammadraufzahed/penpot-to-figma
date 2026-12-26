import type { PenpotToken, PenpotTokensFile } from "../penpot";
import { parseHexColor, type Rgba } from "./color";

interface TokenIdentity {
  /** Set-qualified path, distinct even when two sets define the same token. */
  path: string;
  name: string;
  collectionName: string;
  description?: string;
}

interface FlatToken extends TokenIdentity {
  set: string;
  value: unknown;
  type?: string;
}

type Literal = {
  type: "COLOR" | "FLOAT" | "STRING" | "BOOLEAN";
  value: Rgba | number | string | boolean;
};
export type VariablePlan = TokenIdentity &
  (
    | (Literal & { alias?: string; unresolved?: undefined })
    | {
        unresolved: string;
        value?: undefined;
        type?: undefined;
        alias?: undefined;
      }
  );

export interface TokenResolution {
  variables: VariablePlan[];
  resolved: Map<string, unknown>;
}

interface TokenSet {
  name?: string;
  tokens?: Record<string, PenpotToken>;
}

/** Penpot libraries wrap each set in {name, tokens}; DTCG files put sets at the root. */
export function flattenTokensFile(
  tokensFile: PenpotTokensFile | undefined,
): FlatToken[] {
  const result: FlatToken[] = [];
  if (!tokensFile) return result;

  function walk(
    node: unknown,
    set: string,
    collectionName: string,
    prefix: string,
    inheritedType?: string,
  ): void {
    if (!node || typeof node !== "object") return;
    const token = node as PenpotToken & { $description?: string };
    const type = token.$type ?? inheritedType;
    if (
      "$value" in token ||
      ("value" in token &&
        (typeof token.value !== "object" || typeof token.type === "string"))
    ) {
      // Flat ID-keyed tokens carry their full name. Nested maps can carry only the leaf name.
      const name =
        typeof token.name === "string" &&
        (!prefix.includes(".") || token.name.includes("."))
          ? token.name
          : prefix;
      const description = token.$description ?? token.description;
      result.push({
        set,
        path: name ? `${set}.${name}` : set,
        name: name || set,
        collectionName,
        value: "$value" in token ? token.$value : token.value,
        type: token.type ?? type,
        description: typeof description === "string" ? description : undefined,
      });
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key.startsWith("$") && key !== "$root") continue;
      walk(
        child,
        set,
        collectionName,
        key === "$root" ? prefix : prefix ? `${prefix}.${key}` : key,
        type,
      );
    }
  }

  function walkSets(sets: object, group: string): void {
    for (const [key, child] of Object.entries(sets)) {
      if (!child || typeof child !== "object") continue;
      const set = child as TokenSet;
      const path = group + key.replace(/^[GS]-/, "");
      if (set.tokens) {
        walk(
          set.tokens,
          path,
          typeof set.name === "string" ? set.name : path,
          "",
        );
      } else {
        walkSets(child, `${path}/`);
      }
    }
  }

  if (tokensFile.sets && typeof tokensFile.sets === "object") {
    walkSets(tokensFile.sets, "");
  } else {
    for (const [set, tokens] of Object.entries(tokensFile)) {
      if (!set.startsWith("$")) walk(tokens, set, set, "");
    }
  }
  return result;
}

function literal(token: FlatToken): Literal | undefined {
  const { type, value } = token;
  if (typeof value === "boolean") return { type: "BOOLEAN", value };
  if (typeof value === "number" && Number.isFinite(value))
    return { type: "FLOAT", value };
  if (value && typeof value === "object") {
    if (
      "unit" in value &&
      value.unit === "px" &&
      "value" in value &&
      typeof value.value === "number" &&
      Number.isFinite(value.value)
    ) {
      return { type: "FLOAT", value: value.value };
    }
    if (
      "colorSpace" in value &&
      value.colorSpace === "srgb" &&
      "components" in value &&
      Array.isArray(value.components) &&
      value.components.length === 3
    ) {
      const [r, g, b] = value.components;
      const a = "alpha" in value ? value.alpha : 1;
      if (
        typeof a === "number" &&
        [r, g, b, a].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
      ) {
        return { type: "COLOR", value: { r, g, b, a } };
      }
    }
  }
  if (typeof value !== "string" || /\{[^{}]+\}/.test(value)) return;
  const text = value.trim();
  if (type === "string") return { type: "STRING", value };
  if (type === "color" || text.startsWith("#")) {
    const color = /^#?[\da-f]+$/i.test(text) && parseHexColor(text);
    if (color) return { type: "COLOR", value: color };
    if (type === "color") return;
  }
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:px|%)?$/i.test(text)) {
    const n = parseFloat(text);
    if (Number.isFinite(n) && !text.endsWith("%"))
      return { type: "FLOAT", value: n };
    if (Number.isFinite(n) && type === "opacity")
      return { type: "FLOAT", value: n / 100 };
  }
  return { type: "STRING", value };
}

function activeSets(file: PenpotTokensFile): Set<string> {
  if (file.$metadata?.activeSets) return new Set(file.$metadata.activeSets);
  const active = new Set<string>();
  if (file.themes && Array.isArray(file.activeThemes)) {
    const themes = file.themes as Record<string, { sets?: string[] }>;
    for (const key of file.activeThemes) {
      const sets = themes[key]?.sets;
      if (Array.isArray(sets)) for (const set of sets) active.add(set);
    }
  }
  return active;
}

/** Resolve forward and cross-set aliases once, emitting their targets first. */
export function planVariables(
  tokensFile: PenpotTokensFile | undefined,
): TokenResolution {
  const variables: VariablePlan[] = [];
  const resolved = new Map<string, unknown>();
  if (!tokensFile) return { variables, resolved };
  const flat = flattenTokensFile(tokensFile);
  const active = activeSets(tokensFile);
  const order = new Map(
    tokensFile.$metadata?.tokenSetOrder?.map((name, i) => [name, i]),
  );
  const byPath = new Map<string, FlatToken>();
  const byName = new Map<string, FlatToken | null>();
  const activeByName = new Map<string, FlatToken>();
  for (const token of flat) {
    byPath.set(token.path, token);
    if (token.collectionName !== token.set)
      byPath.set(`${token.collectionName}.${token.name}`, token);
    byName.set(token.name, byName.has(token.name) ? null : token);
    if (active.has(token.set) || active.has(token.collectionName)) {
      const previous = activeByName.get(token.name);
      if (
        !previous ||
        (order.get(token.collectionName) ?? 0) >=
          (order.get(previous.collectionName) ?? 0)
      ) {
        activeByName.set(token.name, token);
      }
    }
  }

  // An undefined entry marks a token on the current chain, breaking cycles without recursion.
  const plans = new Map<FlatToken, VariablePlan | undefined>();
  const chain: FlatToken[] = [];
  for (const start of flat) {
    if (plans.has(start)) continue;
    let token: FlatToken | undefined = start;
    while (token && !plans.has(token)) {
      plans.set(token, undefined);
      chain.push(token);
      if (typeof token.value !== "string") break;
      const alias: string | undefined = token.value
        .trim()
        .match(/^\{([^{}]+)\}$/)?.[1]
        .trim();
      if (!alias) break;
      token =
        byPath.get(`${token.set}.${alias}`) ??
        byPath.get(alias) ??
        activeByName.get(alias) ??
        byName.get(alias) ??
        undefined;
    }
    let target: VariablePlan | undefined = token && plans.get(token);
    while (chain.length) {
      const current = chain.pop()!;
      const { path, name, collectionName, description } = current;
      const base = { path, name, collectionName, description };
      const value = target ? undefined : literal(current);
      let plan: VariablePlan;
      if (target && target.unresolved === undefined) {
        plan = {
          ...base,
          type: target.type,
          value: target.value,
          alias: target.path,
        };
        resolved.set(path, resolved.get(target.path));
      } else if (value) {
        plan = { ...base, ...value };
        resolved.set(
          path,
          value.type === "COLOR" ? current.value : value.value,
        );
      } else {
        const reason =
          typeof current.value === "string"
            ? current.value
            : (current.type ?? "unsupported value");
        plan = {
          ...base,
          unresolved: `could not resolve token value: ${reason}`,
        };
      }
      variables.push(plan);
      plans.set(current, plan);
      target = plan;
    }
  }
  return { variables, resolved };
}
