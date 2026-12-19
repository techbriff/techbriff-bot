// Comandos para parar/voltar a receber avisos. Só a mensagem inteira conta,
// para "cancelar meu pedido" ou "quero parar de pagar frete" não virarem descadastro.
const OUT = new Set([
  'parar',
  'pare',
  'sair',
  'stop',
  'descadastrar',
  'parar avisos',
  'cancelar avisos',
  'nao quero receber avisos',
  'nao quero mais receber avisos',
  'nao quero mais receber mensagens',
]);
const IN = new Set(['receber avisos', 'voltar a receber avisos', 'quero receber avisos']);

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function optCommand(text: string | null): 'out' | 'in' | null {
  if (!text) return null;
  const t = normalize(text);
  if (OUT.has(t)) return 'out';
  if (IN.has(t)) return 'in';
  return null;
}
