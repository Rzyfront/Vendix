import {
  CRM_LANDING_SCHEMA_VERSION,
  emptyCrmLandingDocument,
  type CrmBlock,
  type CrmBlockType,
  type CrmLandingDocument,
} from '../../../../../public/dynamic-landing/blocks/landing-blocks.types';
import type { BuilderBlock } from '../builder/builder.types';

/**
 * QUI-1091 S2 — read/write adapter between the stored landing document
 * (`crm_landing_pages.content_json`, `CrmLandingDocument` v1) and the section
 * list the single configurator edits (`BuilderBlock[]`). No migration: the
 * storage format is unchanged and a document that is read and written back
 * without edits is deep-equal to the original (unknown props, legacy aliases,
 * an absent `hidden` and the key order are all kept).
 */

/** The document's blocks as builder sections (props copied; `hidden` only when the block has it). */
export function landingToSections(doc: CrmLandingDocument): BuilderBlock[] {
  return (doc.blocks ?? []).map((block) => {
    const section: BuilderBlock = { id: block.id, type: block.type, props: { ...block.props } };
    if ('hidden' in block && block.hidden !== undefined) section.hidden = block.hidden;
    return section;
  });
}

/**
 * `base` with its blocks replaced by `blocks`. Everything else of `base`
 * (theme, seo, unknown keys, key order) is kept; a block that existed in `base`
 * keeps its unknown keys, and drops `hidden` when the section no longer has it.
 */
export function sectionsToLanding(blocks: readonly BuilderBlock[], base: CrmLandingDocument): CrmLandingDocument {
  const previous = new Map<string, CrmBlock>((base.blocks ?? []).map((b) => [b.id, b]));
  const written = blocks.map((section): CrmBlock => {
    const block = { ...(previous.get(section.id) ?? {}) } as CrmBlock;
    block.id = section.id;
    block.type = section.type as CrmBlockType;
    block.props = { ...section.props } as CrmBlock['props'];
    if (section.hidden === undefined) delete block.hidden;
    else block.hidden = section.hidden;
    return block;
  });
  return { ...base, blocks: written };
}

/** The draft the builder edits: the stored content, or the starter document when it has no blocks list. */
export function readLandingDocument(content: unknown): CrmLandingDocument {
  const doc = content as Partial<CrmLandingDocument> | null;
  if (doc && typeof doc === 'object' && Array.isArray(doc.blocks)) {
    return { ...doc, schema_version: CRM_LANDING_SCHEMA_VERSION, blocks: doc.blocks } as CrmLandingDocument;
  }
  return emptyCrmLandingDocument();
}
