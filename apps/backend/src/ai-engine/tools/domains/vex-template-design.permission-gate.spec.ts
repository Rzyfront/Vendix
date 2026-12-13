import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../common/errors';
import { AIToolRegistry } from '../ai-tool-registry';
import type { RegisteredTool } from '../interfaces/tool.interface';
import { createVexEmailDesignTools } from './vex-email-design.tools';
import { createVexPrintTemplateDesignTools } from './vex-print-template-design.tools';
import { createVexWaTemplateDesignTools } from './vex-wa-template-design.tools';

/**
 * QUI-1199 r8 H27 · the real `permissionCheck` of the nine template design
 * tools, through the registry: the old permission of a channel opens that
 * channel's tools (as its own endpoints do, D3), and the old permission of
 * another channel is refused with AI_AGENT_004 without reaching the service.
 */
type Channel = 'print' | 'email' | 'whatsapp';

const OLD_MANAGE: Record<Channel, string> = {
  print: 'store:settings:update',
  email: 'store:email_templates:write',
  whatsapp: 'store:social_sales:manage',
};

function designMock() {
  return {
    read: jest.fn().mockResolvedValue({ ok: false, error: 'no session' }),
    apply: jest.fn().mockResolvedValue({ ok: false, error: 'no session' }),
    discardLast: jest.fn().mockResolvedValue({ ok: false, error: 'no session' }),
  };
}

function buildChannels() {
  const designs: Record<Channel, ReturnType<typeof designMock>> = {
    print: designMock(),
    email: designMock(),
    whatsapp: designMock(),
  };
  const tools: Record<Channel, RegisteredTool[]> = {
    print: createVexPrintTemplateDesignTools({ design: designs.print as never }),
    email: createVexEmailDesignTools({ design: designs.email as never }),
    whatsapp: createVexWaTemplateDesignTools({ design: designs.whatsapp as never }),
  };
  const registry = new AIToolRegistry({ issue: jest.fn(), redeem: jest.fn() } as never);
  for (const channel of Object.keys(tools) as Channel[]) {
    for (const tool of tools[channel]) registry.register(tool);
  }
  return { registry, tools, designs };
}

function asUser<T>(permissions: string[], fn: () => Promise<T>): Promise<T> {
  const ctx = { user_id: 1, store_id: 10, organization_id: 100, roles: ['custom'], permissions };
  return RequestContextService.asyncLocalStorage.run(ctx as never, fn);
}

const CHANNELS: Channel[] = ['print', 'email', 'whatsapp'];

describe('Vex template design tools · permission gate per channel (QUI-1199 r8 H27)', () => {
  it('registers three tools per channel, each with its own permissionCheck', () => {
    const { tools } = buildChannels();
    for (const channel of CHANNELS) {
      expect(tools[channel]).toHaveLength(3);
      for (const tool of tools[channel]) expect(typeof tool.permissionCheck).toBe('function');
    }
  });

  it.each(CHANNELS)('the old manage permission of %s offers exactly that channel', (channel) => {
    const { registry, tools } = buildChannels();
    const offered = registry.getAvailableDefinitions([OLD_MANAGE[channel]]).map((d) => d.function.name).sort();
    expect(offered).toEqual(tools[channel].map((t) => t.name).sort());
  });

  it('store:templates:manage offers the nine tools', () => {
    const { registry, tools } = buildChannels();
    const offered = registry.getAvailableDefinitions(['store:templates:manage']).map((d) => d.function.name).sort();
    expect(offered).toEqual(CHANNELS.flatMap((c) => tools[c].map((t) => t.name)).sort());
  });

  it.each(CHANNELS)('the old manage permission of %s executes its tools and no tool of another channel', async (channel) => {
    const { registry, tools, designs } = buildChannels();
    const held = [OLD_MANAGE[channel]];

    for (const tool of tools[channel]) {
      await expect(asUser(held, () => registry.executeTool(tool.name, { conversation_id: 5 }))).resolves.toBeDefined();
    }

    for (const other of CHANNELS.filter((c) => c !== channel)) {
      for (const tool of tools[other]) {
        await expect(
          asUser(held, () => registry.executeTool(tool.name, { conversation_id: 5 })),
        ).rejects.toMatchObject({ errorCode: ErrorCodes.AI_AGENT_004.code });
      }
      expect(designs[other].read).not.toHaveBeenCalled();
      expect(designs[other].apply).not.toHaveBeenCalled();
      expect(designs[other].discardLast).not.toHaveBeenCalled();
    }
  });

  it.each(CHANNELS)('a read-only permission of %s never opens its design tools', async (channel) => {
    const { registry, tools } = buildChannels();
    const readOnly = { print: 'store:settings:read', email: 'store:email_templates:read', whatsapp: 'store:social_sales:read' }[channel];
    expect(registry.getAvailableDefinitions([readOnly, 'store:templates:read'])).toEqual([]);
    await expect(
      asUser([readOnly], () => registry.executeTool(tools[channel][0].name, { conversation_id: 5 })),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.AI_AGENT_004.code });
  });
});
