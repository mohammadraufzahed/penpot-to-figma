import type { PenpotMediaEntry, PenpotPageMeta, PenpotShape } from "./penpot";
import type { Library } from "./transfer";
import type { ImportWarning } from "./convert/warnings";

import type { Profile } from "./performance";
import type { InspectionOptions } from "./inspection";

export interface ImportOptions {
  pageNumbers?: number[];
  selection?: Record<string, string[]>;
  dependencies?: "include" | "strict" | "independent";
  includeTargets?: boolean;
  scope?: "design" | "components" | "styles" | "tokens";
  trackChanges?: boolean;
  inspection?: InspectionOptions;
  partialSelection?: boolean;
  skipImages?: boolean;
  performanceMode?: boolean;
  destination?: "pages" | "sections" | "current";
  skipPrototype?: boolean;
  skipLibraries?: boolean;
  fromPage?: number;
  toPage?: number;
  fromRoot?: number;
  toRoot?: number;
  resume?: boolean;
}

export interface LayerRecord {
  shape: PenpotShape;
  depth: number;
  children: number;
  main?: string;
  instance?: string;
  target?: boolean;
  /** Original page stacking position of a definition built ahead of its copies. */
  early?: number;
}

export type ImportChunk =
  | {
      kind: "start";
      key: string;
      options: ImportOptions;
      total: number;
      pages: number;
      workload?: number[];
      indexMs?: number;
    }
  | { kind: "library"; library: Library }
  | {
      kind: "page";
      page: PenpotPageMeta;
      dependency?: boolean;
      bounds?: { left: number; top: number; right: number; bottom: number };
    }
  | { kind: "media"; entry: PenpotMediaEntry }
  | { kind: "warnings"; warnings: ImportWarning[]; count: number }
  | {
      kind: "layers";
      pageId: string;
      records: LayerRecord[];
      readMs?: number;
      dependency?: boolean;
    }
  | { kind: "finish" };

export type UIToSandboxMessage =
  | { type: "chunk"; id: number; chunk: ImportChunk }
  | { type: "pause" | "resume" | "cancel" };

export interface ImportProgress {
  phase: string;
  profile?: Profile;
  current: number;
  total: number;
  message?: string;
  page?: string;
  layer?: string;
  pages?: number;
  nodes?: number;
  images?: number;
  components?: number;
  warnings?: number;
}

export interface ImportStats {
  pages: number;
  nodes: number;
  textNodes: number;
  images: number;
  components: number;
  variables: number;
  warnings: number;
  instances: number;
  failed: number;
  restored: number;
}

export interface ImportResult {
  profile?: Profile;
  focusId?: string;
  type: "result";
  success: boolean;
  message: string;
  warnings: ImportWarning[];
  stats: ImportStats;
}
export type SandboxToUIMessage =
  | ImportResult
  | { type: "ack"; id: number; progress?: ImportProgress }
  | { type: "progress"; progress: ImportProgress }
  | { type: "error"; message: string };
