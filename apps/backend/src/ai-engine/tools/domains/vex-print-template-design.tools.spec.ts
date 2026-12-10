import { RequestContextService } from '@common/context/request-context.service';
import { TURN_BOUND_CONVERSATION_TOOLS, isForeignSurfaceTool } from '../surface-tools';
import { PRINT_TEMPLATE_DESIGN_TOOL_NAMES } from '../../../domains/store/print-formats/vex-design/print-template-design.types';
import { createVexPrintTemplateDesignTools } from './vex-print-template-design.tools';

/**
 * QUI-1199 (S9, P12) — herramientas `vex_print_template_*`. El servicio del
 * borrador va simulado: su validación tiene su propio spec
 * (`print-template-design.service.spec.ts`); aquí se prueba el alcance.
 */
const ctx = {
  store_id: 22,
  organization_id: 5,
  user_id: 88,
  roles: ['owner'],
  permissions: ['store:templates:manage'],
} as any;

const DEFINITION = { v: 2, paper: { format: 'thermal_80' }, sections: [] };
const STATE = {
  ok: true as const,
  format_type: 'pos_sale_ticket' as const,
  document: { definition: DEFINITION },
  summary: 'Ticket compacto',
  history_depth: 1,
  can_discard: true,
};

function setup(planFeatures?: { assertIncludes: jest.Mock }) {
  const design = {
    read: jest.fn().mockResolvedValue({
      ok: true,
      format_type: 'pos_sale_ticket',
      document: { definition: DEFINITION },
      valid: false,
      issues: [{ field: '', message: 'Falta la leyenda no fiscal.' }],
    }),
    apply: jest.fn().mockResolvedValue(STATE),
    discardLast: jest.fn().mockResolvedValue({ ...STATE, summary: 'Deshecho: Ticket compacto', history_depth: 0 }),
    listImages: jest.fn().mockResolvedValue({
      ok: true,
      images: [{ id: 7, alt: 'Firma del gerente', width: 600, height: 200, in_draft: false }],
    }),
  };
  const byName = Object.fromEntries(
    createVexPrintTemplateDesignTools({ design, planFeatures }).map((t) => [t.name, t]),
  );
  const call = async (name: string, args: Record<string, unknown> = {}, context: Record<string, unknown> = { store_id: 22, conversation_id: 5 }) =>
    JSON.parse((await RequestContextService.run(ctx, () => byName[name].handler!(args, context as any))) as string);
  return { design, byName, call };
}

describe('vex_print_template_* tools (editor de impresión)', () => {
  it('registra las herramientas con el permiso de plantillas, ligadas al turno y solo para Vex', () => {
    const { byName } = setup();
    expect(Object.keys(byName).sort()).toEqual([...PRINT_TEMPLATE_DESIGN_TOOL_NAMES].sort());
    for (const tool of Object.values(byName)) {
      expect(tool.requiredPermissions).toEqual(['store:templates:manage']);
      expect(tool.domain).toBe('vex_print_template_design');
      expect(TURN_BOUND_CONVERSATION_TOOLS.has(tool.name)).toBe(true);
      expect(isForeignSurfaceTool(tool.name, 'vexi')).toBe(true);
    }
    expect(byName['vex_print_template_read'].readOnly).toBe(true);
    expect(byName['vex_print_template_apply'].readOnly).toBeFalsy();
    expect(byName['vex_print_template_list_images'].readOnly).toBe(true);
  });

  it('QUI-1200 · list_images lista la galería de la tienda del contexto y la conversación del turno', async () => {
    const { call, design } = setup();
    const out = await call('vex_print_template_list_images', { store_id: 33 });
    expect(design.listImages).toHaveBeenCalledWith(22, 5);
    expect(out.data.images).toEqual([{ id: 7, alt: 'Firma del gerente', width: 600, height: 200, in_draft: false }]);
    expect(JSON.stringify(out)).not.toMatch(/https?:/);

    design.listImages.mockResolvedValueOnce({ ok: true, images: [] });
    const empty = await call('vex_print_template_list_images');
    expect(empty.data.note).toContain('suba la imagen');

    // r2 H3 — an organization template takes only the store logo, and says why.
    design.listImages.mockResolvedValueOnce({ ok: true, images: [], organization_template: true });
    const organization = await call('vex_print_template_list_images');
    expect(organization.data.images).toEqual([]);
    expect(organization.data.note).toContain('plantilla de la organización');
    expect(organization.data.note).toContain('store_logo');

    design.listImages.mockResolvedValueOnce({ ok: false, error: 'No hay un borrador abierto para esta conversación.' });
    const missing = await call('vex_print_template_list_images');
    expect(missing.error).toContain('No hay un borrador');
  });

  it('QUI-1200 · list_images exige la conversación del turno y el plan con Vex', async () => {
    const { call, design } = setup();
    const out = await call('vex_print_template_list_images', {}, { store_id: 22 });
    expect(out.error).toContain('conversación');
    expect(design.listImages).not.toHaveBeenCalled();

    const planFeatures = { assertIncludes: jest.fn().mockRejectedValue(new Error('Plan sin Vex')) };
    const gated = setup(planFeatures);
    const denied = await gated.call('vex_print_template_list_images');
    expect(denied.error_code).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(gated.design.listImages).not.toHaveBeenCalled();
  });

  it('read devuelve la definición y el veredicto del guardado', async () => {
    const { call, design } = setup();
    const out = await call('vex_print_template_read');
    expect(design.read).toHaveBeenCalledWith(22, 5);
    expect(out.data).toEqual(
      expect.objectContaining({ format_type: 'pos_sale_ticket', definition: DEFINITION, valid: false }),
    );
    expect(out.data.issues[0].message).toContain('leyenda');
  });

  it('apply pasa la definición y el resumen; si se rechaza devuelve los problemas para corregir', async () => {
    const { call, design } = setup();
    const ok = await call('vex_print_template_apply', { definition: DEFINITION, summary: 'Ticket compacto' });
    expect(design.apply).toHaveBeenCalledWith(22, 5, DEFINITION, 'Ticket compacto');
    expect(ok.data).toEqual(expect.objectContaining({ summary: 'Ticket compacto', history_depth: 1 }));

    design.apply.mockResolvedValueOnce({
      ok: false,
      error: 'La validación del guardado rechazó la propuesta; no se aplicó ningún cambio.',
      issues: [{ field: 'sections[2].custom_content', message: '«cliente.apodo» no existe.' }],
    });
    const rejected = await call('vex_print_template_apply', { definition: DEFINITION, summary: 'x' });
    expect(rejected.error).toContain('no se aplicó ningún cambio');
    expect(rejected.issues).toEqual([{ field: 'sections[2].custom_content', message: '«cliente.apodo» no existe.' }]);
  });

  it('discard deshace el último cambio', async () => {
    const { call, design } = setup();
    const out = await call('vex_print_template_discard');
    expect(design.discardLast).toHaveBeenCalledWith(22, 5);
    expect(out.data).toEqual({ summary: 'Deshecho: Ticket compacto', history_depth: 0 });
  });

  it('exige la conversación del turno y no toca el borrador sin ella', async () => {
    const { call, design } = setup();
    const out = await call('vex_print_template_apply', { definition: DEFINITION, summary: 'x' }, { store_id: 22 });
    expect(out.error).toContain('conversación');
    expect(design.apply).not.toHaveBeenCalled();
  });

  it('sin el switch de plan responde con el detalle del gate y no aplica', async () => {
    const planFeatures = { assertIncludes: jest.fn().mockRejectedValue(new Error('Plan sin Vex')) };
    const { call, design } = setup(planFeatures);
    const out = await call('vex_print_template_apply', { definition: DEFINITION, summary: 'x' });
    expect(out.error_code).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(planFeatures.assertIncludes).toHaveBeenCalledWith('vex_editor', 22);
    expect(design.apply).not.toHaveBeenCalled();
  });
});
