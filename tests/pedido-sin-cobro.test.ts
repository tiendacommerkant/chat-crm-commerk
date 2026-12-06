// Pedido de la tienda en $0 solo con la Caja Cartón (#2900, 5 dic 2026)
import { describe, it, expect } from 'vitest';
import { esPedidoSinCobro, textoPedidoSinCobro } from '@/lib/pedido-sin-cobro';

const caja = { title: 'Caja Cartón', quantity: 1, price: '0.00' };
const ron = { title: 'Ron Viejo de Caldas Oscuro 700ml', quantity: 1, price: '50700.00' };
const p2900 = { order_number: 2900, total_price: '0.00', source_name: 'web', line_items: [caja] };

describe('Pedido de la tienda sin nada cobrado', () => {
  it('solo la caja (o la caja y la gorra) en $0 desde la tienda', () => {
    expect(esPedidoSinCobro(p2900)).toBe(true);
    expect(esPedidoSinCobro({ ...p2900, line_items: [caja, { title: 'Gorra · Regalo', quantity: 1, price: '0.00' }] })).toBe(true);
  });

  it('un pedido normal con la caja no es alerta', () => {
    expect(esPedidoSinCobro({ ...p2900, total_price: '50700.00', line_items: [ron, caja] })).toBe(false);
  });

  it('un cupón del 100 % no es alerta (las líneas conservan su precio)', () => {
    expect(esPedidoSinCobro({ ...p2900, line_items: [ron] })).toBe(false);
  });

  it('los pedidos del admin, del POS o del bot no cuentan', () => {
    for (const source_name of ['shopify_draft_order', 'pos', '123456']) expect(esPedidoSinCobro({ ...p2900, source_name })).toBe(false);
    expect(esPedidoSinCobro({ ...p2900, line_items: [] })).toBe(false);
  });

  it('la alerta dice qué trae, de quién es y qué hacer', () => {
    const t = textoPedidoSinCobro(p2900, 'Natalia Lopera', '573002872852');
    expect(t).toMatch(/^Pedido #2900 de la tienda en \$\s?0: solo trae Caja Cartón ×1/);
    expect(t).toMatch(/Natalia Lopera, 573002872852/);
    expect(t).toMatch(/No lo despachen: cancélenlo en Shopify/);
  });
});
