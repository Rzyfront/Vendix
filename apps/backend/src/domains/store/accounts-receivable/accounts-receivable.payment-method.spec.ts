import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { WORKFLOW_VENDIX_ACTION_MAP_KEYS } from '@common/workflows/contract';
import { createReceivablesPayablesTools } from '../../../ai-engine/tools/domains/receivables-payables.tools';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { SettleStopDto } from '../dispatch-routes/dto/settle-stop.dto';
import { WorkflowSalesActions } from '../workflows/engine/actions/sales.actions';
import { applyActionList } from '../workflows/engine/workflow-rules';
import {
  AR_PAYMENT_METHODS,
  RegisterArPaymentDto,
} from './dto/register-ar-payment.dto';

/**
 * Cada puerta que registra un abono de Cartera dice por dónde entró el dinero:
 * transferencia → Bancos, efectivo → Caja, y sin medio no pasa callado.
 */
describe('abono de Cartera · el medio de pago en cada puerta', () => {
  const BANK = 'payment.received.bank';
  const CASH = 'payment.received.cash';
  /** La cuenta que elige el motor contable de verdad para ese medio. */
  const accountOf = (method?: string): string =>
    Object.create(AutoEntryService.prototype).resolveCashBankKey(method);

  const registerPayment = jest.fn();
  const receivables = {
    registerPayment,
    findOne: jest.fn().mockResolvedValue({ id: 31, customer_name: 'Juan', balance: 200000, status: 'open' }),
  };
  const savedMethod = () => registerPayment.mock.calls[0][1].payment_method;

  beforeEach(() =>
    registerPayment.mockReset().mockResolvedValue({ payment: { id: 77 }, ar: { id: 31 } }),
  );

  describe('Vex (collect_receivable)', () => {
    const tool = createReceivablesPayablesTools({
      accountsReceivableService: receivables,
      accountsPayableService: {},
    } as any).find(({ name }) => name === 'collect_receivable')!;
    const context = { organization_id: 3, store_id: 7, user_id: 11 } as any;
    const args = { receivable_id: 31, amount: 50000 };

    it.each([
      ['bank_transfer', 'Transferencia bancaria', BANK],
      ['cash', 'Efectivo', CASH],
      ['check', 'Cheque', BANK],
    ])('%s: la tarjeta lo muestra y el dinero queda donde entró', async (payment_method, label, account) => {
      const card = await tool.preview!({ ...args, payment_method }, context);
      expect(card.status).toBe('ok');
      expect(card.changes).toContainEqual({
        field: 'payment_method',
        label: 'Medio de pago',
        from: null,
        to: label,
      });
      await tool.handler!({ ...args, payment_method }, context);
      expect(accountOf(savedMethod())).toBe(account);
    });

    it.each([undefined, '', 'como siempre'])('sin medio claro (%p) lo pregunta y no registra', async (payment_method) => {
      const card = await tool.preview!({ ...args, payment_method }, context);
      expect(card).toMatchObject({ status: 'error', message: expect.stringContaining('pregúntale a la persona') });
      expect(await tool.handler!({ ...args, payment_method }, context)).toContain('Falta el medio de pago');
      expect(registerPayment).not.toHaveBeenCalled();
    });

    it('ofrece los mismos medios de la pantalla y lo declara obligatorio', () => {
      expect(tool.parameters.properties.payment_method.enum).toEqual(['cash', 'bank_transfer', 'check']);
      expect(tool.parameters.required).toContain('payment_method');
    });
  });

  describe('flujo («Cobrar cartera»)', () => {
    const run = (map: Record<string, unknown>) =>
      new WorkflowSalesActions(
        {} as never,
        {} as never,
        receivables as never,
        {} as never,
        {} as never,
      ).handlers['vendix.receivable.register_payment']!({
        instance: { reference: 'FLU-1' },
        map: { receivable_id: '31', amount: '50000', ...map },
        actingUserId: 5,
        permissions: [],
        asPublisher: (fn: () => unknown) => fn(),
      } as never);

    it.each([
      ['bank_transfer', BANK],
      ['Transferencia', BANK],
      ['cash', CASH],
    ])('%s queda donde entró', async (payment_method, account) => {
      const result = await run({ payment_method });
      expect(result).toEqual({ record_id: 77 });
      expect(accountOf(savedMethod())).toBe(account);
    });

    it('«efectivo» se guarda con el nombre que entra a la caja', async () => {
      await run({ payment_method: 'Efectivo' });
      expect(savedMethod()).toBe('cash');
    });

    it('el editor lo exige: sin medio no se publica', () => {
      expect(
        WORKFLOW_VENDIX_ACTION_MAP_KEYS['vendix.receivable.register_payment'].required,
      ).toContain('payment_method');
    });

    it.each(['', 'caja', 'como siempre'])('con el medio puesto pero sin quedar claro (%p) se detiene y no registra', async (payment_method) => {
      await expect(run({ payment_method })).rejects.toThrow('El abono no se registró');
      expect(registerPayment).not.toHaveBeenCalled();
    });

    it('un flujo viejo sin medio sigue, sin inventarlo y con aviso', async () => {
      const result = await run({});
      expect(result.record_id).toBe(77);
      expect(result.warnings?.[0]).toContain('no dice el medio de pago');
      expect(registerPayment.mock.calls[0][1]).not.toHaveProperty('payment_method');
    });

    /** El mapa como lo deja el motor para un medio escrito en el flujo. */
    const resolved = (payment_method: string) =>
      applyActionList(
        [{ action: 'vendix.receivable.register_payment', map: { payment_method } }],
        { medio: '' },
      ).vendix[0].map_resolved;

    it.each(['', ' '])('un flujo viejo con el texto del medio borrado (%p) también sigue, con aviso', async (blank) => {
      const result = await run(resolved(blank));
      expect(result.record_id).toBe(77);
      expect(result.warnings?.[0]).toContain('no dice el medio de pago');
      expect(registerPayment.mock.calls[0][1]).not.toHaveProperty('payment_method');
    });

    it('un campo que llega sin llenar sí se detiene', async () => {
      await expect(run(resolved('{{fields.medio}}'))).rejects.toThrow('llegó vacío');
      expect(registerPayment).not.toHaveBeenCalled();
    });
  });

  describe('recaudo de una parada de ruta (POST …/stops/:stopId/settle)', () => {
    const settle = (body: Record<string, unknown>) =>
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }).transform(body, { type: 'body', metatype: SettleStopDto });

    it.each([
      ['transfer', BANK],
      ['card', BANK],
      ['cash', CASH],
    ])('%s queda donde entró', async (payment_method, account) => {
      const dto = await settle({ result: 'delivered', collected_amount: 80000, payment_method });
      expect(accountOf(dto.payment_method)).toBe(account);
    });

    it.each([undefined, null, '', ' '])('con recaudo y sin medio (%p) responde 400', async (payment_method) => {
      const error = await settle({ result: 'delivered', collected_amount: 80000, payment_method }).catch((e) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify(error.getResponse())).toContain('Falta el medio de pago');
    });

    it.each([
      { result: 'delivered' },
      { result: 'delivered', collected_amount: 0, payment_method: 'prepaid' },
      { result: 'rejected', reason: 'No estaba' },
      { result: 'delivered', collected_amount: 80000, payment_breakdown: { cash: 30000, transfer: 50000 } },
    ])('sin dinero, o con el desglose por medio, no lo pide (%j)', async (body) => {
      await expect(settle(body)).resolves.toMatchObject({ result: body.result });
    });
  });

  describe('POST accounts-receivable/:id/payment (tienda y organización)', () => {
    // Misma configuración que el ValidationPipe global (main.ts).
    const validate = (body: Record<string, unknown>) =>
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }).transform(body, { type: 'body', metatype: RegisterArPaymentDto });

    it.each([
      ['bank_transfer', BANK],
      ['cash', CASH],
    ])('%s queda donde entró', async (payment_method, account) => {
      const dto = await validate({ amount: 50000, payment_method });
      expect(accountOf(dto.payment_method)).toBe(account);
    });

    it.each([undefined, '', 'otro'])('sin un medio de la pantalla (%p) responde 400', async (payment_method) => {
      const error = await validate({ amount: 50000, payment_method }).catch((e) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify(error.getResponse())).toContain('Falta el medio de pago');
    });

    it('acepta exactamente los tres medios de la pantalla', () => {
      expect(AR_PAYMENT_METHODS).toEqual(['cash', 'bank_transfer', 'check']);
    });
  });
});
