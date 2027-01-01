import { randomUUID } from 'crypto';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { toolErrorMessage } from '../tool-error-guide';
import { TaxFiscalType } from '../../../domains/store/taxes/dto';
import type { CreateInvoiceDto } from '../../../domains/store/invoicing/dto/create-invoice.dto';
import { resolveIssueDateWindow } from '../../../domains/store/invoicing/dto/invoice-issue-date-window.validator';
import { emissionLockPreview } from './emission-lock';
import type { InvoicingToolDeps } from './invoicing.tools';
import { readBack } from './read-back';

const TARGET = 'Nuevo documento soporte';
const VAT_RATES = [0, 5, 19];
const MAX_ITEMS = 100;
/** El tope de la DIAN que valida la pantalla (`CreateFacturaInvoiceItemDto`). */
const MAX_DESCRIPTION = 300;

interface SupportItem {
  description: string;
  quantity: number;
  unit_price: number;
  tax_rate: number;
}

interface SupportDraft {
  supplier_id: number;
  issue_date: string;
  due_date?: string;
  payment_form: '1' | '2';
  expense_account_code?: string;
  notes?: string;
  items: SupportItem[];
}

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

/** Los argumentos del modelo, o TODO lo que les falta (se pide de una vez). */
function parseDraft(
  args: Record<string, any>,
): { ok: true; draft: SupportDraft } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const supplier_id = Number(args?.supplier_id);
  if (!Number.isInteger(supplier_id) || supplier_id <= 0) {
    missing.push('el proveedor (búscalo con find_supplier)');
  }
  const issue_date = text(args?.issue_date);
  if (!isDate(issue_date)) {
    missing.push('la fecha de la compra (AAAA-MM-DD)');
  } else {
    const { min, max } = resolveIssueDateWindow();
    const date = new Date(`${issue_date}T00:00:00Z`);
    if (date < min || date > max) {
      missing.push('una fecha de compra que no sea futura ni de hace más de 5 años');
    }
  }
  const rows: unknown[] = Array.isArray(args?.items) ? args.items : [];
  if (!rows.length) missing.push('qué se compró, con su valor');
  if (rows.length > MAX_ITEMS) missing.push(`máximo ${MAX_ITEMS} conceptos`);
  const items = rows.map((row, index): SupportItem => {
    const item = (row ?? {}) as Record<string, unknown>;
    const n = rows.length > 1 ? ` del concepto ${index + 1}` : '';
    const description = text(item.description);
    const quantity = item.quantity === undefined ? 1 : Number(item.quantity);
    const unit_price = Number(item.unit_price);
    const tax_rate = item.tax_rate === undefined ? 0 : Number(item.tax_rate);
    if (!description) missing.push(`la descripción${n || ' de lo comprado'}`);
    if (description.length > MAX_DESCRIPTION) {
      missing.push(`una descripción de máximo ${MAX_DESCRIPTION} letras${n}`);
    }
    if (!(quantity > 0)) missing.push(`una cantidad mayor que cero${n}`);
    if (!(unit_price > 0)) missing.push(`el valor unitario${n}`);
    if (!VAT_RATES.includes(tax_rate)) missing.push(`un IVA de 0, 5 o 19${n}`);
    return { description, quantity, unit_price, tax_rate };
  });
  const credit = args?.payment_form === 'credito';
  const due_date = text(args?.due_date);
  if (credit && !isDate(due_date)) {
    missing.push('la fecha de vencimiento, porque es a crédito');
  } else if (due_date && (!isDate(due_date) || due_date < issue_date)) {
    missing.push('un vencimiento igual o posterior a la fecha de la compra');
  }
  if (missing.length) return { ok: false, missing };
  return {
    ok: true,
    draft: {
      supplier_id,
      issue_date,
      payment_form: credit ? '2' : '1',
      ...(due_date ? { due_date } : {}),
      ...(text(args?.expense_account_code)
        ? { expense_account_code: text(args.expense_account_code) }
        : {}),
      ...(text(args?.notes) ? { notes: text(args.notes) } : {}),
      items,
    },
  };
}

function totalsOf(items: SupportItem[]) {
  const round = (value: number) => Math.round(value * 100) / 100;
  const subtotal = items.reduce((sum, i) => sum + i.quantity * i.unit_price, 0);
  const tax = items.reduce(
    (sum, i) => sum + (i.quantity * i.unit_price * i.tax_rate) / 100,
    0,
  );
  return { tax: round(tax), total: round(subtotal + tax) };
}

/**
 * QUI-1548 — documento soporte desde el chat. Siempre queda en BORRADOR, aunque
 * la tienda tenga activo el envío automático: la persona lo revisa y lo envía
 * a la DIAN desde la pantalla.
 */
export function createSupportDocumentTool(deps: InvoicingToolDeps): RegisteredTool {
  const { invoicingService, planEmissionGate, supportDocuments } = deps;

  /** Lo que comparten la vista previa y la ejecución. */
  async function check(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<
    | { ok: true; draft: SupportDraft; supplier: string; account: string | null }
    | { ok: false; message: string; preview?: ToolPreview }
  > {
    const parsed = parseDraft(args);
    if (parsed.ok === false) {
      return {
        ok: false,
        message: `Falta: ${parsed.missing.join('; ')}. Pide solo eso a la persona.`,
      };
    }
    const locked = await emissionLockPreview(planEmissionGate, {
      family: 'invoicing',
      document: 'support_document',
      context,
      target: TARGET,
    });
    if (locked) {
      return {
        ok: false,
        message: locked.message ?? 'Tu plan no incluye facturación electrónica.',
        preview: locked,
      };
    }
    if (!supportDocuments) {
      return { ok: false, message: 'El documento soporte no está disponible aquí.' };
    }
    const { draft } = parsed;
    const { ready, missing, supplier } =
      await supportDocuments.supplierReadiness(draft.supplier_id);
    if (!ready) {
      return {
        ok: false,
        message: `A la ficha del proveedor le falta: ${missing.map((gap) => gap.label).join('. ')}. Se completa en Inventario → Proveedores.`,
      };
    }
    let account: string | null = null;
    if (draft.expense_account_code) {
      const { accounts } = await supportDocuments.formOptions(draft.issue_date);
      const found = accounts.find(
        ({ code }) => code === draft.expense_account_code,
      );
      if (!found) {
        return {
          ok: false,
          message: `La cuenta ${draft.expense_account_code} no sirve para un documento soporte: debe ser una cuenta auxiliar activa de gasto o costo. Omítela para usar la de la tienda.`,
        };
      }
      account = `${found.code} ${found.name}`;
    }
    // Hay fichas con el dígito ya escrito en el NIT.
    const tax_id =
      supplier.tax_id && supplier.verification_digit && !supplier.tax_id.includes('-')
        ? `${supplier.tax_id}-${supplier.verification_digit}`
        : supplier.tax_id;
    return {
      ok: true,
      draft,
      supplier: tax_id ? `${supplier.name} (${tax_id})` : supplier.name,
      account,
    };
  }

  return {
    name: 'create_support_document',
    version: '1',
    domain: 'invoicing',
    irreversible: true,
    description:
      'Crea el borrador de un documento soporte: la compra a alguien que no factura, como una cuenta de cobro. Úsala para «hazle un documento soporte a Juan por 300 mil de aseo». No la uses para vender (create_invoice_from_order), para un gasto sin documento (create_expense) ni para enviarlo a la DIAN: queda en borrador y la persona lo envía desde Facturación → Documentos soporte. Requiere el número del proveedor (find_supplier) con su ficha completa, la fecha de la compra y cada concepto con su valor antes de IVA; si es a crédito, el vencimiento. Si la persona adjuntó la cuenta de cobro, toma los datos de ahí y pregunta solo lo que falte. Devuelve número, estado y total. Ejemplo: {"supplier_id":12,"issue_date":"2026-09-30","items":[{"description":"Servicio de aseo","quantity":1,"unit_price":300000,"tax_rate":0}]}.',
    parameters: {
      type: 'object',
      properties: {
        supplier_id: {
          type: 'number',
          description: 'Número del proveedor (sale de find_supplier).',
        },
        issue_date: {
          type: 'string',
          description: 'Fecha de la compra (AAAA-MM-DD).',
        },
        items: {
          type: 'array',
          description: 'Lo que se compró.',
          items: {
            type: 'object',
            properties: {
              description: {
                type: 'string',
                description: 'Concepto (máximo 300 letras).',
              },
              quantity: {
                type: 'number',
                description: 'Cantidad (por defecto 1).',
              },
              unit_price: {
                type: 'number',
                description: 'Valor unitario antes de IVA, en pesos.',
              },
              tax_rate: {
                type: 'number',
                enum: VAT_RATES,
                description: 'IVA en porcentaje (por defecto 0).',
              },
            },
            required: ['description', 'unit_price'],
          },
        },
        payment_form: {
          type: 'string',
          enum: ['contado', 'credito'],
          description: 'Forma de pago (por defecto contado).',
        },
        due_date: {
          type: 'string',
          description: 'Vencimiento (AAAA-MM-DD); obligatorio a crédito.',
        },
        expense_account_code: {
          type: 'string',
          description:
            'Cuenta contable de gasto o costo (opcional; sin ella se usa la configurada en la tienda).',
        },
        notes: { type: 'string', description: 'Notas (opcional).' },
      },
      required: ['supplier_id', 'issue_date', 'items'],
    },
    requiredPermissions: ['invoicing:write'],
    requiresConfirmation: true,
    fiscalResponsibility: 'strict',
    preview: async (args, context): Promise<ToolPreview> => {
      const fail = (message: string): ToolPreview => ({
        status: 'error',
        target: TARGET,
        changes: [],
        message,
        domain: 'invoicing',
      });
      try {
        const checked = await check(args, context);
        if (checked.ok === false) {
          return checked.preview ?? fail(checked.message);
        }
        const { draft, supplier, account } = checked;
        const { tax, total } = totalsOf(draft.items);
        const change = (field: string, label: string, to: unknown) => ({
          field,
          label,
          from: null,
          to,
        });
        return {
          status: 'ok',
          target: TARGET,
          changes: [
            change('supplier_id', 'Proveedor', supplier),
            change('issue_date', 'Fecha de la compra', draft.issue_date),
            ...draft.items.map((item, index) =>
              change(
                `item_${index + 1}`,
                'Concepto',
                `${item.description}: ${item.quantity} × ${item.unit_price}, IVA ${item.tax_rate} %`,
              ),
            ),
            change(
              'payment_form',
              'Forma de pago',
              draft.payment_form === '2'
                ? `Crédito, vence ${draft.due_date}`
                : 'Contado',
            ),
            change(
              'expense_account_code',
              'Cuenta contable',
              account ?? 'La configurada en la tienda',
            ),
            change('iva', 'IVA', tax),
            change('total', 'Total', total),
          ],
          message:
            'Queda en borrador: no se envía a la DIAN. Revísalo y envíalo desde Facturación → Documentos soporte.',
          domain: 'invoicing',
        };
      } catch (error) {
        return fail(toolErrorMessage(error));
      }
    },
    handler: async (args, context: ToolExecutionContext) => {
      const fail = (error: string, next_step: string) =>
        JSON.stringify({ error, next_step });
      let created: { id?: number; status?: string } | null;
      try {
        const checked = await check(args, context);
        if (checked.ok === false) {
          return fail(checked.message, 'Corrige eso y vuelve a proponerlo.');
        }
        const { items, ...draft } = checked.draft;
        const dto = {
          ...draft,
          // El medio de pago con el que abre la pantalla; se cambia al revisar.
          payment_means_code: '10',
          invoice_type: 'support_document',
          client_request_id: randomUUID(),
          items: items.map(({ tax_rate, ...item }) => ({
            ...item,
            discount_amount: 0,
            ...(tax_rate > 0
              ? {
                  taxes: [
                    {
                      tax_name: 'IVA',
                      tax_rate,
                      tax_type: TaxFiscalType.IVA,
                      is_inclusive: false,
                    },
                  ],
                }
              : { tax_amount: 0 }),
          })),
        } as CreateInvoiceDto;
        created = (await invoicingService.createIdempotently(dto)).invoice as {
          id?: number;
          status?: string;
        };
      } catch (error) {
        return fail(
          `No se pudo crear el documento soporte: ${toolErrorMessage(error)}`,
          'Corrige lo que dice el error; no lo repitas igual.',
        );
      }
      const id = Number(created?.id);
      const back = await readBack(
        async () => invoicingService.findOne(id),
        (document: any) => ({
          numero: document.invoice_number ?? null,
          estado: String(document.status),
          total: Number(document.total_amount),
        }),
        `get_invoice_status (invoice_id ${id})`,
      );
      return JSON.stringify({
        invoice_id: id || null,
        ...back,
        next_step:
          'Dile que quedó en borrador y que lo revise y envíe a la DIAN desde Facturación → Documentos soporte.',
        ...(id > 0 && created?.status === 'draft'
          ? { applied: true, resource_ids: { invoice_id: id } }
          : {}),
      });
    },
  };
}
