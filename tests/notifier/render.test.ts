import { describe, it, expect } from 'vitest';
import {
  renderTemplateParams,
  renderFallback,
  MissingVariableError,
  type TemplateRow,
} from '../../src/notifier/render.js';

const t: TemplateRow = {
  eventType: 'order.dispatched',
  waTemplateName: 'pedido_saiu',
  language: 'pt_BR',
  variables: ['data.orderNumber', 'data.eta'],
  fallbackText: 'Seu pedido {{data.orderNumber}} saiu! Chega em {{data.eta}}.',
};
const payload = { phone: '+55', data: { orderNumber: '123', eta: '20 min' } };

describe('render', () => {
  it('maps variables to params', () => {
    expect(renderTemplateParams(t, payload)).toEqual(['123', '20 min']);
  });
  it('renders the fallback text', () => {
    expect(renderFallback(t, payload)).toBe('Seu pedido 123 saiu! Chega em 20 min.');
  });
  it('throws MissingVariableError naming the path', () => {
    const p = { data: { orderNumber: '123' } };
    expect(() => renderTemplateParams(t, p)).toThrow(MissingVariableError);
    expect(() => renderTemplateParams(t, p)).toThrow(/data\.eta/);
    expect(() => renderFallback(t, p)).toThrow(/data\.eta/);
  });
  it('treats null and empty string as missing, numbers as text', () => {
    expect(() => renderTemplateParams(t, { data: { orderNumber: '', eta: 'x' } })).toThrow(/orderNumber/);
    expect(() => renderTemplateParams(t, { data: { orderNumber: null, eta: 'x' } })).toThrow(/orderNumber/);
    expect(renderTemplateParams(t, { data: { orderNumber: 7, eta: 'x' } })).toEqual(['7', 'x']);
  });
});
