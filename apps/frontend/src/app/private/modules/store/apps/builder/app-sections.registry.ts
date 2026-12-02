import { CRM_BLOCK_TYPES } from '../../../../../public/dynamic-landing/blocks/landing-blocks.types';
import type { AppKind } from '../interfaces/store-app.interface';
import { LANDING_MAX_BLOCKS } from '../landing-builder/landing-builder.catalog';
import { MAX_PAGE_BLOCKS } from '../page-builder/page-builder-document';
import { APP_PAGE_TEMPLATES, PAGE_APP_KINDS, type PageAppKind } from '../templates';

/**
 * QUI-1091 S1/S6 — which sections each app type offers in the single section
 * configurator, and which editor edits it. Frontend mirror of the backend
 * registry (`apps/shared/app-sections.registry.ts`): the builder catalogs are
 * checked against this table in `app-sections.registry.spec.ts`, so a section
 * never shows up in an app that cannot render it.
 */
export type AppEditor = 'page' | 'landing';
export type AppDocumentKind = 'app_page' | 'crm_landing';

export interface AppSectionEntry {
  /** `false` keeps the app type registered but without a section editor. */
  enabled: boolean;
  editor: AppEditor | null;
  document: AppDocumentKind | null;
  /** Section types the editor offers (the cover of the page apps is the virtual `hero`). */
  sections: readonly string[];
  /** Sections allowed at most once per page. */
  singleSections: readonly string[];
  maxSections: number;
}

/** The cover of the page apps, edited as a virtual section. */
const HERO = 'hero';

/** Mirrors the backend `SINGLE_APP_PAGE_BLOCKS` (the sections the public layout draws itself). */
const SINGLE_PAGE_SECTIONS: Record<PageAppKind, readonly string[]> = {
  product_page: ['complements'],
  service_page: ['services', 'products'],
  booking: ['search', 'checkin_info', 'products'],
  store_home: ['apps'],
};

function pageEntry(kind: PageAppKind): AppSectionEntry {
  return {
    enabled: true,
    editor: 'page',
    document: 'app_page',
    sections: [HERO, ...APP_PAGE_TEMPLATES[kind].blocks.map((b) => b.type)],
    singleSections: [HERO, ...SINGLE_PAGE_SECTIONS[kind]],
    maxSections: MAX_PAGE_BLOCKS,
  };
}

const PAGE_ENTRIES = Object.fromEntries(PAGE_APP_KINDS.map((kind) => [kind, pageEntry(kind)])) as Record<
  PageAppKind,
  AppSectionEntry
>;

export const APP_SECTION_REGISTRY: Record<AppKind, AppSectionEntry> = {
  ...PAGE_ENTRIES,
  landing: {
    enabled: true,
    editor: 'landing',
    document: 'crm_landing',
    sections: [...CRM_BLOCK_TYPES],
    singleSections: ['hero', 'contact'],
    maxSections: LANDING_MAX_BLOCKS,
  },
  // Registered but off: the online store keeps its own screen (QUI-1091 S6).
  ecommerce: { enabled: false, editor: null, document: null, sections: [], singleSections: [], maxSections: 0 },
};

function entryOf(kind: string | null | undefined): AppSectionEntry | null {
  return kind && Object.prototype.hasOwnProperty.call(APP_SECTION_REGISTRY, kind)
    ? APP_SECTION_REGISTRY[kind as AppKind]
    : null;
}

/** Section types the app offers (`[]` for an unknown or disabled app). */
export function appSections(kind: AppKind | string | null | undefined): readonly string[] {
  return entryOf(kind)?.sections ?? [];
}

export function isSectionAllowed(kind: AppKind | string | null | undefined, type: string): boolean {
  return appSections(kind).includes(type);
}

/** The editor that edits this app's sections, or `null` when it has none. */
export function editorFor(kind: AppKind | string | null | undefined): AppEditor | null {
  const entry = entryOf(kind);
  return entry?.enabled ? entry.editor : null;
}
