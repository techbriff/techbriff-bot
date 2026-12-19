import type { ToolDef } from '../ai/types.js';
import type { Tenant } from '../tenants/repo.js';
import type { Contact } from '../contacts/repo.js';
import { appGet } from './appClient.js';

const NO_ARGS = { type: 'object', properties: {} };

export function buildTools(
  tenant: Tenant,
  contact: Contact,
  onHandoff: (motivo: string) => void,
  fetchFn?: typeof fetch,
): ToolDef[] {
  const byPhone = (path: string) => () =>
    contact.phone
      ? appGet(tenant, path, { phone: contact.phone }, fetchFn)
      : Promise.resolve({ erro: 'cliente sem telefone (só BSUID); consulta por telefone indisponível' });
  const tools: ToolDef[] = [];

  if (tenant.appType === 'nham') {
    tools.push(
      {
        name: 'consultarPedidos',
        description: 'Lista os pedidos recentes deste cliente e o status de cada um.',
        parameters: NO_ARGS,
        run: byPhone('/bot/orders'),
      },
      {
        name: 'consultarInfoRestaurante',
        description: 'Horário de funcionamento, cardápio resumido e taxa de entrega do restaurante.',
        parameters: NO_ARGS,
        run: () => appGet(tenant, '/bot/info', {}, fetchFn),
      },
    );
  } else if (tenant.appType === 'habitae') {
    tools.push({
      name: 'consultarEntregas',
      description: 'Lista as entregas deste cliente com data, janela de horário e status.',
      parameters: NO_ARGS,
      run: byPhone('/bot/deliveries'),
    });
  } else if (tenant.appType === 'vision') {
    tools.push({
      name: 'consultarAlertas',
      description: 'Lista os alertas recentes e o status das câmeras deste cliente.',
      parameters: NO_ARGS,
      run: byPhone('/bot/alerts'),
    });
  }

  tools.push({
    name: 'transferirParaHumano',
    description:
      'Passa a conversa para um atendente humano. Use quando o cliente pedir, quando estiver irritado, ou quando você não puder resolver.',
    parameters: {
      type: 'object',
      properties: { motivo: { type: 'string', description: 'Resumo curto do que o cliente precisa.' } },
      required: ['motivo'],
    },
    run: async (args) => {
      onHandoff(String(args.motivo ?? 'sem motivo informado').slice(0, 300));
      return { ok: true, instrucao: 'Avise o cliente que um atendente vai responder por aqui em breve.' };
    },
  });
  return tools;
}
