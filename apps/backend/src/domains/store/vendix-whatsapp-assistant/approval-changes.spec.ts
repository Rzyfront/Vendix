import type { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import type { RegisteredTool, ToolPreview } from '../../../ai-engine/tools/interfaces/tool.interface';
import { collectToolCatalog } from '../../../ai-engine/tools/tool-catalog.test-helper';
import { parseWebhook } from '../../../vendix-whatsapp/inbound/vendix-whatsapp-inbound.parser';
import {
  APPROVABLE_CHANGES,
  APPROVAL_READ_TOOL_NAMES,
  AmountReader,
  approvableTools,
  changeAmount,
  describeChange,
  readAmount,
} from './approval-changes';
import { CONSULT_TOOL_NAMES, consultTools } from './consult-tools';

const preview = (extra: Partial<ToolPreview> = {}): ToolPreview => ({
  status: 'ok',
  target: 'Café 500 g',
  changes: [],
  ...extra,
});
const no_tool = () => false;

describe('qué se aprueba por WhatsApp (T3.3)', () => {
  let catalog: Pick<AIToolRegistry, 'get'>;

  beforeAll(() => {
    const tools = new Map(collectToolCatalog().map(({ tool }): [string, RegisteredTool] => [tool.name, tool]));
    catalog = { get: (name) => tools.get(name) };
  });

  it('cada cambio de la lista existe en Vex, muestra su resumen y pide confirmar', () => {
    expect(approvableTools(catalog)).toEqual(Object.keys(APPROVABLE_CHANGES));
  });

  it('cada lectura de la lista existe y solo lee', () => {
    const names = [...CONSULT_TOOL_NAMES, ...APPROVAL_READ_TOOL_NAMES];
    expect(consultTools(catalog, APPROVAL_READ_TOOL_NAMES)).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
  });

  it('deja fuera nómina, clientes, usuarios, contabilidad y llamadas abiertas', () => {
    expect(Object.keys(APPROVABLE_CHANGES).join()).not.toMatch(
      /payroll|employee|customer|crm|user|role|permission|certificate|resolution|journal|account|subscription|workflow|bulk|import|endpoint|delete/,
    );
  });
});

describe('de cuánto es el cambio', () => {
  const db = {
    orders: { findFirst: async () => ({ grand_total: '59500.00' }) },
    invoices: { findFirst: async () => null },
  } as unknown as AmountReader;

  it('sale de Vendix, no de lo que diga la IA', async () => {
    expect(await changeAmount('cancel_order', { order_id: 1, amount: 1 }, preview(), db)).toEqual({ needed: true, value: 59500 });
    expect(await changeAmount('create_expense', { amount: 45000 }, preview(), db)).toEqual({ needed: true, value: 45000 });
    expect(await changeAmount('update_product', {}, preview(), db)).toEqual({ needed: false });
  });

  it('si es dinero y no se sabe cuánto, lo dice', async () => {
    for (const [action, args] of [
      ['validate_invoice', { invoice_id: 9 }],
      ['create_expense', {}],
      ['create_expense', { amount: -5 }],
      ['refund_order', {}],
    ] as const) {
      expect(await changeAmount(action, args, preview(), db)).toEqual({ needed: true, value: null });
    }
  });
});

describe('el valor que escribe la persona', () => {
  it.each<[string, number]>([
    ['150000', 150000],
    ['$150.000', 150000],
    ['$ 1.250.000 pesos', 1250000],
    ['150,000.50', 150000.5],
    ['150.000,50', 150000.5],
    ['99,9', 99.9],
    ['0', 0],
  ])('«%s»', (text, value) => expect(readAmount(text)).toBe(value));

  it.each(['sí', '150 mil', '1.50.000', '150.000 y ya', '-5', '1.000.00', '1.000,000', ''])(
    '«%s» no es un valor',
    (text) => expect(readAmount(text)).toBeNull(),
  );
});

describe('el resumen', () => {
  it('muestra cada dato antes y después, en palabras de la persona', () => {
    const text = describeChange(
      preview({
        changes: [
          { field: 'price', label: 'Precio', from: 12000, to: 13500 },
          { field: 'state', label: 'Estado', from: 'draft', to: 'approved' },
          { field: 'on', label: 'En línea', from: null, to: true },
        ],
        message: 'Revisa el margen.',
        fiscalResponsibility: 'fiscal' as never,
      }),
      no_tool,
    );
    expect(text).toBe(
      'Café 500 g\n• Precio: 12.000 → 13.500\n• Estado: borrador → aprobado\n• En línea: sí\nRevisa el margen.\n' +
        'Es un cambio fiscal o contable: quien lo aprueba responde por él.',
    );
  });

  it('si algún dato no se puede mostrar, no hay resumen', () => {
    const hidden = preview({ changes: [{ field: 'x', label: 'Datos', from: null, to: { a: 1 } }] });
    expect(describeChange(hidden, no_tool)).toBeNull();
  });
});

describe('el botón «Cancelar»', () => {
  const read = (message: object) =>
    parseWebhook(
      {
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: '333' },
                  messages: [{ id: 'wamid.1', from: '573000000001', ...message }],
                },
              },
            ],
          },
        ],
      },
      { phone_number_id: '333', waba_id: null, assistant: true },
    )[0];

  it('no es la palabra CANCELAR, que desconecta el celular', () => {
    expect(read({ interactive: { button_reply: { id: 'wa:discard:5', title: 'Cancelar' } } })).toMatchObject({
      intent: { kind: 'other' },
      input: { type: 'choice', id: 'wa:discard:5' },
    });
    expect(read({ text: { body: 'CANCELAR' } })).toMatchObject({ intent: { kind: 'cancel' } });
  });
});
