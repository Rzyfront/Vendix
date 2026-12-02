import type { CrmLandingDocument } from '../../../../../public/dynamic-landing/blocks/landing-blocks.types';
import { readLandingDocument, landingToSections, sectionsToLanding } from './landing-sections.adapter';

/** A document as stored before QUI-1091: no `hidden`, aliases, unknown props. */
const LEGACY: CrmLandingDocument = {
  schema_version: 1,
  theme: { primary_color: '#059669', secondary_color: '#0F172A', border_radius: 'rounded-2xl', whatsapp_number: '573001112233' },
  seo: { title: 'Mi tienda', description: 'Desc' },
  blocks: [
    { id: 'hero_1', type: 'hero', props: { title: 'Hola', badge: 'Nuevo', legacy_extra: { a: 1 } } },
    {
      id: 'faq_1',
      type: 'faq',
      props: { title: 'FAQ', items: [{ title: 'Pregunta vieja', description: 'Respuesta vieja' }, { question: 'Q', answer: 'A' }] },
      hidden: true,
    },
    { id: 'faq_2', type: 'faq', props: { items: '¿Pago? | Nequi' }, hidden: false },
    { id: 'contact_1', type: 'contact', props: {} },
  ],
  future_key: 'kept',
} as CrmLandingDocument;

describe('landing sections adapter (QUI-1091 S2)', () => {
  it('reads blocks as builder sections without inventing `hidden`', () => {
    const sections = landingToSections(LEGACY);
    expect(sections.map((s) => s.id)).toEqual(['hero_1', 'faq_1', 'faq_2', 'contact_1']);
    expect('hidden' in sections[0]).toBeFalse();
    expect(sections[1].hidden).toBeTrue();
    expect(sections[2].hidden).toBeFalse();
    expect(sections[0].props['legacy_extra']).toEqual({ a: 1 });
  });

  it('round-trips a stored document deep-equal (keys, aliases, absent hidden, key order)', () => {
    const copy = JSON.parse(JSON.stringify(LEGACY)) as CrmLandingDocument;
    const back = sectionsToLanding(landingToSections(copy), copy);
    expect(back).toEqual(LEGACY);
    expect(JSON.stringify(back)).toBe(JSON.stringify(LEGACY));
  });

  it('does not mutate the document it reads', () => {
    const copy = JSON.parse(JSON.stringify(LEGACY)) as CrmLandingDocument;
    const sections = landingToSections(copy);
    sections[0].props['title'] = 'Otro';
    expect(copy.blocks[0].props['title']).toBe('Hola');
  });

  it('keeps unknown block keys of the base and drops `hidden` when the section is shown again', () => {
    const base = { ...LEGACY, blocks: [{ id: 'a', type: 'faq', props: {}, hidden: true, note: 'x' }] } as unknown as CrmLandingDocument;
    const sections = landingToSections(base).map((s) => {
      const { hidden: _hidden, ...rest } = s;
      return rest;
    });
    const out = sectionsToLanding(sections, base);
    expect(out.blocks[0]).toEqual({ id: 'a', type: 'faq', props: {}, note: 'x' } as never);
  });

  it('writes new, moved and removed sections while keeping theme, seo and extras', () => {
    const sections = landingToSections(LEGACY);
    const reordered = [sections[3], sections[0], { id: 'new_1', type: 'about', props: { title: 'Nosotros' } }];
    const out = sectionsToLanding(reordered, LEGACY);
    expect(out.blocks.map((b) => b.id)).toEqual(['contact_1', 'hero_1', 'new_1']);
    expect(out.theme).toEqual(LEGACY.theme);
    expect(out.seo).toEqual(LEGACY.seo);
    expect((out as unknown as Record<string, unknown>)['future_key']).toBe('kept');
    expect('hidden' in out.blocks[2]).toBeFalse();
  });

  describe('readLandingDocument', () => {
    it('keeps a stored document and forces the schema version', () => {
      const out = readLandingDocument({ ...LEGACY, schema_version: 7 });
      expect(out.schema_version).toBe(1);
      expect(out.blocks.length).toBe(4);
      expect((out as unknown as Record<string, unknown>)['future_key']).toBe('kept');
    });

    it('falls back to the empty starter document', () => {
      for (const bad of [null, undefined, 'x', {}, { blocks: 'no' }]) {
        const out = readLandingDocument(bad);
        expect(out.blocks).toEqual([]);
        expect(out.schema_version).toBe(1);
        expect(out.theme?.primary_color).toBe('#1E40AF');
      }
    });
  });
});
