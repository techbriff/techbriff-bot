import { describe, it, expect } from 'vitest';
import { optCommand } from '../../src/conversation/optout.js';

describe('optCommand', () => {
  it.each([
    'PARAR',
    'parar',
    ' Parar. ',
    'pare',
    'sair',
    'stop',
    'descadastrar',
    'parar avisos',
    'cancelar avisos',
    'Não quero mais receber avisos',
  ])('"%s" é pedido para parar', (t) => expect(optCommand(t)).toBe('out'));
  it.each(['receber avisos', 'RECEBER AVISOS!', 'voltar a receber avisos'])('"%s" é pedido para voltar', (t) => {
    expect(optCommand(t)).toBe('in');
  });
  it.each(['cancelar meu pedido', 'quero parar de pagar frete', 'cadê meu pedido?', 'sair para entrega já?', ''])(
    '"%s" não é comando',
    (t) => expect(optCommand(t)).toBeNull(),
  );
});
