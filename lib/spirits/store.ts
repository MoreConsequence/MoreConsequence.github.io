import { useSyncExternalStore } from "react";
import { SPIRIT_ORDER } from "./catalog";
import type {
  ArticleSpiritContext,
  SpiritAffinityRecord,
  SpiritId,
  SpiritPersistedState,
  SpiritRoamMode,
  SpiritSelectionMode,
} from "./types";

const STORAGE_KEY = "haoyu-spirit-companion-v1";

export type SpiritCommand =
  | { type: "drop-snacks"; count?: number; x?: number; y?: number }
  | { type: "beckon" }
  | { type: "celebrate" }
  | { type: "whisper"; text: string };

type CommandListener = (cmd: SpiritCommand) => void;

export interface SpiritRuntimeSnapshot extends SpiritPersistedState {
  articleContext: ArticleSpiritContext | null;
  articleOverrideId: SpiritId | null;
  readingProgress: number;
  activeSpiritId: SpiritId;
}

function createDefaultRecords(): Record<SpiritId, SpiritAffinityRecord> {
  return {
    "chrono-papillon": { snacksFed: 0, pats: 0, affinity: 82 },
    kitsune: { snacksFed: 0, pats: 0, affinity: 72 },
    aurelia: { snacksFed: 0, pats: 0, affinity: 68 },
    owl: { snacksFed: 0, pats: 0, affinity: 70 },
    axolotl: { snacksFed: 0, pats: 0, affinity: 74 },
    koi: { snacksFed: 0, pats: 0, affinity: 69 },
  };
}

const DEFAULT_PERSISTED: SpiritPersistedState = {
  selectionMode: "auto",
  manualSpiritId: "chrono-papillon",
  roamMode: "roam",
  records: createDefaultRecords(),
};

let state: SpiritRuntimeSnapshot = {
  ...DEFAULT_PERSISTED,
  articleContext: null,
  articleOverrideId: null,
  readingProgress: 0,
  activeSpiritId: "chrono-papillon",
};

let hydrated = false;
const listeners = new Set<() => void>();
const commandListeners = new Set<CommandListener>();

function computeActiveSpirit(s: Omit<SpiritRuntimeSnapshot, "activeSpiritId">): SpiritId {
  if (s.selectionMode === "manual") {
    return s.manualSpiritId;
  }
  if (s.articleOverrideId) {
    return s.articleOverrideId;
  }
  if (s.articleContext) {
    return s.articleContext.matchedSpiritId;
  }
  return s.manualSpiritId;
}

function emitChange(): void {
  listeners.forEach((fn) => fn());
}

function persistToStorage(): void {
  if (typeof window === "undefined") return;
  try {
    const payload: SpiritPersistedState = {
      selectionMode: state.selectionMode,
      manualSpiritId: state.manualSpiritId,
      roamMode: state.roamMode,
      records: state.records,
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function hydrateSpiritStore(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<SpiritPersistedState>;
    const validManual =
      parsed.manualSpiritId && SPIRIT_ORDER.includes(parsed.manualSpiritId)
        ? parsed.manualSpiritId
        : DEFAULT_PERSISTED.manualSpiritId;
    const validSelection: SpiritSelectionMode =
      parsed.selectionMode === "manual" ? "manual" : "auto";
    const validRoam: SpiritRoamMode =
      parsed.roamMode === "perch" || parsed.roamMode === "hidden"
        ? parsed.roamMode
        : "roam";

    const mergedRecords = createDefaultRecords();
    if (parsed.records) {
      for (const id of SPIRIT_ORDER) {
        const rec = parsed.records[id];
        if (rec && typeof rec.affinity === "number") {
          mergedRecords[id] = {
            snacksFed: Math.max(0, Number(rec.snacksFed) || 0),
            pats: Math.max(0, Number(rec.pats) || 0),
            affinity: Math.min(100, Math.max(0, Number(rec.affinity) || 70)),
          };
        }
      }
    }

    const nextBase = {
      ...state,
      selectionMode: validSelection,
      manualSpiritId: validManual,
      roamMode: validRoam,
      records: mergedRecords,
    };
    state = {
      ...nextBase,
      activeSpiritId: computeActiveSpirit(nextBase),
    };
    emitChange();
  } catch {
    // Ignore malformed localStorage
  }
}

function updateState(
  updater: (prev: SpiritRuntimeSnapshot) => Omit<SpiritRuntimeSnapshot, "activeSpiritId">,
  shouldPersist = false,
): void {
  const nextBase = updater(state);
  state = {
    ...nextBase,
    activeSpiritId: computeActiveSpirit(nextBase),
  };
  if (shouldPersist) persistToStorage();
  emitChange();
}

export function selectSpiritCompanion(
  id: SpiritId,
  options: { lockGlobal?: boolean } = {},
): void {
  updateState((prev) => {
    if (options.lockGlobal) {
      return {
        ...prev,
        selectionMode: "manual",
        manualSpiritId: id,
        articleOverrideId: null,
        roamMode: prev.roamMode === "hidden" ? "roam" : prev.roamMode,
      };
    }
    // If on an article in auto mode, override for this article while also updating default favorite
    if (prev.selectionMode === "auto" && prev.articleContext) {
      return {
        ...prev,
        manualSpiritId: id,
        articleOverrideId: id,
        roamMode: prev.roamMode === "hidden" ? "roam" : prev.roamMode,
      };
    }
    return {
      ...prev,
      manualSpiritId: id,
      roamMode: prev.roamMode === "hidden" ? "roam" : prev.roamMode,
    };
  }, true);
}

export function setSpiritSelectionMode(mode: SpiritSelectionMode): void {
  updateState(
    (prev) => ({
      ...prev,
      selectionMode: mode,
      articleOverrideId: null,
    }),
    true,
  );
}

export function setSpiritRoamMode(roamMode: SpiritRoamMode): void {
  updateState((prev) => ({ ...prev, roamMode }), true);
}

export function setArticleSpiritContext(ctx: ArticleSpiritContext | null): void {
  updateState((prev) => {
    const isSameSlug = prev.articleContext?.slug === ctx?.slug;
    return {
      ...prev,
      articleContext: ctx,
      articleOverrideId: isSameSlug ? prev.articleOverrideId : null,
      readingProgress: isSameSlug ? prev.readingProgress : 0,
    };
  }, false);
}

export function setSpiritReadingProgress(progress: number): void {
  const clamped = Math.max(0, Math.min(100, Math.round(progress)));
  if (state.readingProgress === clamped) return;
  const wasBelow100 = state.readingProgress < 100;
  updateState((prev) => ({ ...prev, readingProgress: clamped }), false);
  if (wasBelow100 && clamped === 100) {
    dispatchSpiritCommand({ type: "celebrate" });
  }
}

export function recordSpiritInteraction(
  id: SpiritId,
  kind: "feed" | "pat",
): void {
  updateState((prev) => {
    const curr = prev.records[id];
    const nextRec: SpiritAffinityRecord = {
      snacksFed: curr.snacksFed + (kind === "feed" ? 1 : 0),
      pats: curr.pats + (kind === "pat" ? 1 : 0),
      affinity: Math.min(100, curr.affinity + (kind === "feed" ? 2 : 1)),
    };
    return {
      ...prev,
      records: {
        ...prev.records,
        [id]: nextRec,
      },
    };
  }, true);
}

export function dispatchSpiritCommand(cmd: SpiritCommand): void {
  commandListeners.forEach((fn) => fn(cmd));
}

export function subscribeSpiritCommands(listener: CommandListener): () => void {
  commandListeners.add(listener);
  return () => commandListeners.delete(listener);
}

function subscribeStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const SERVER_SNAPSHOT: SpiritRuntimeSnapshot = {
  ...DEFAULT_PERSISTED,
  articleContext: null,
  articleOverrideId: null,
  readingProgress: 0,
  activeSpiritId: "chrono-papillon",
};

function getServerSnapshot(): SpiritRuntimeSnapshot {
  return SERVER_SNAPSHOT;
}

export function getSpiritSnapshot(): SpiritRuntimeSnapshot {
  return state;
}

export function useSpiritStore(): SpiritRuntimeSnapshot {
  return useSyncExternalStore(subscribeStore, getSpiritSnapshot, getServerSnapshot);
}
