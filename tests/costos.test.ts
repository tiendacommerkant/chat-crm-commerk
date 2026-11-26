import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({ supabaseAdmin: {} }));

import { calcularCostoClaude } from '@/lib/costos';

// Opus 5: entrada $5, salida $25, caché leído $0,50, escrito 5 min $6,25, escrito 1 h $10 (por millón)
describe('costo de Claude', () => {
  it('sin desglose, la escritura de caché se cobra como de 5 minutos', () => {
    const c = calcularCostoClaude('claude-opus-5', { input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 });
    expect(c).toBeCloseTo(5 + 6.25);
  });

  it('la escritura de caché de 1 hora se cobra a su tarifa (26 nov)', () => {
    const c = calcularCostoClaude('claude-opus-5', {
      output_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_500_000,
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 500_000 },
    });
    expect(c).toBeCloseTo(25 + 0.5 + 10 + 3.125);
  });
});
