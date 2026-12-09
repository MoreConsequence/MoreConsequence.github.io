import type { PillarId } from "@/lib/content/taxonomy";

export type SpiritId =
  | "chrono-papillon"
  | "kitsune"
  | "aurelia"
  | "owl"
  | "axolotl"
  | "koi";

export type SpiritRoamMode = "roam" | "perch" | "hidden";

export type SpiritSelectionMode = "auto" | "manual";

export interface SpiritProfile {
  id: SpiritId;
  name: string;
  title: string;
  nameEn: string;
  pillarId: PillarId;
  domainLabel: string;
  kinematicsTag: string;
  temperament: string;
  lore: string;
  anatomyNotes: string[];
  signatureColors: {
    primary: string;
    secondary: string;
    glow: string;
    eye: string;
  };
  idleWhispers: string[];
  petWhispers: string[];
  feedWhispers: string[];
  celebrateWhisper: string;
}

export interface ArticleSpiritContext {
  slug: string;
  title: string;
  pillarId: PillarId;
  series?: string;
  tags: string[];
  matchedSpiritId: SpiritId;
  resonanceReason: string;
  resonanceWhisper: string;
}

export interface SpiritAffinityRecord {
  snacksFed: number;
  pats: number;
  affinity: number;
}

export interface SpiritPersistedState {
  selectionMode: SpiritSelectionMode;
  manualSpiritId: SpiritId;
  roamMode: SpiritRoamMode;
  records: Record<SpiritId, SpiritAffinityRecord>;
}

export interface SpiritThemePalette {
  isLight: boolean;
  accent: string;
  accentSecondary: string;
  foreground: string;
  surface: string;
  muted: string;
  themeId: string;
}
