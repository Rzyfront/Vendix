import { APP_KINDS, AppKind } from '../apps.catalog';
import { CRM_BLOCK_TYPES } from '../../crm/crm-blocks.contract';
import {
  APP_PAGE_BLOCKS,
  MAX_APP_PAGE_BLOCKS,
  PAGE_APP_KINDS,
  PageAppKind,
  SINGLE_APP_PAGE_BLOCKS,
} from './app-page.contract';

/**
 * QUI-1091 Phase B — registry of the sections each app type offers.
 *
 * One entry per app kind, so the configurator (and Vex) can offer ONLY the
 * sections that are valid for the app being configured. Page kinds derive
 * their lists from the page contract and the landing from the CRM landing
 * contract; nothing is duplicated here. The frontend mirrors this file in
 * `builder/app-sections.registry.ts`.
 */
export interface AppSectionsEntry {
  /** Whether the app type has a section editor at all. */
  enabled: boolean;
  /** Which editor configures it (`null` = none). */
  editor: 'page' | 'landing' | null;
  /** Document the editor persists (`null` = none). */
  document: 'app_page' | 'crm_landing' | null;
  /** Section types the app accepts. */
  sections: readonly string[];
  /** Section types that may appear only once. */
  singleSections: readonly string[];
  maxSections: number;
}

/**
 * Same cap as `validateCrmLandingDocument` (`MAX_BLOCKS` there is private; the
 * spec pins both numbers together).
 */
export const LANDING_MAX_SECTIONS = 20;

/** Landing sections that may appear only once. */
export const LANDING_SINGLE_SECTIONS: readonly string[] = ['hero', 'contact'];

const pageEntry = (kind: PageAppKind): AppSectionsEntry => ({
  enabled: true,
  editor: 'page',
  document: 'app_page',
  // The hero of a page is virtual (`page.hero`), always offered to editors.
  sections: ['hero', ...Object.keys(APP_PAGE_BLOCKS[kind])],
  singleSections: [...SINGLE_APP_PAGE_BLOCKS[kind]],
  maxSections: MAX_APP_PAGE_BLOCKS,
});

const entryFor = (kind: AppKind): AppSectionsEntry => {
  if ((PAGE_APP_KINDS as readonly string[]).includes(kind)) {
    return pageEntry(kind as PageAppKind);
  }
  if (kind === 'landing') {
    return {
      enabled: true,
      editor: 'landing',
      document: 'crm_landing',
      sections: [...CRM_BLOCK_TYPES],
      singleSections: [...LANDING_SINGLE_SECTIONS],
      maxSections: LANDING_MAX_SECTIONS,
    };
  }
  // `ecommerce`: registered but switched off, to be integrated later.
  return {
    enabled: false,
    editor: null,
    document: null,
    sections: [],
    singleSections: [],
    maxSections: 0,
  };
};

export const APP_SECTION_REGISTRY: Readonly<Record<AppKind, AppSectionsEntry>> =
  Object.fromEntries(APP_KINDS.map((kind) => [kind, entryFor(kind)])) as Record<
    AppKind,
    AppSectionsEntry
  >;

/** Registry entry of an app kind; unknown kinds read as a disabled app. */
export function appSections(kind: string): AppSectionsEntry {
  return (
    (APP_SECTION_REGISTRY as Record<string, AppSectionsEntry | undefined>)[
      kind
    ] ?? entryFor('ecommerce')
  );
}

/** Whether `type` is a valid section for the app kind. */
export function isSectionAllowed(kind: string, type: string): boolean {
  return appSections(kind).sections.includes(type);
}
