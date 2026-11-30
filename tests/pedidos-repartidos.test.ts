// Pedidos repartidos (27 nov): clientes que parten la compra en varios pedidos
// (a veces cambiando la cédula) para llevar dos gorras o pasar el límite de
// Black Week. La gorra es UNA POR CLIENTE y se reconoce al mismo cliente por
// celular, correo, cédula o dirección (lib/pedidos-repartidos.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/supabase', () => ({ supabaseAdmin: {} }));
vi.mock('@/lib/eventos', () => ({ registrarEvento: vi.fn(async () => {}) }));

import {
  clavesCliente, llaveDireccion, agruparPorCliente, revisarPedido, pedidoConGorraDe,
  revisarPedidosRepartidos, unidadesPagas, gorrasDelPedido, type PedidoTienda,
} from '@/lib/pedidos-repartidos';
import { pedidoConGorraRegistrado, lineaRegalo, textoTemporadaSofi, regaloAplica, REGALO } from '@/lib/temporada';
import { registrarEvento } from '@/lib/eventos';

const GORRA = 8965998510217;
const linea = (id: number, cantidad: number, precio: number, gorra = false) => ({
  id, product_id: gorra ? GORRA : 111, title: gorra ? 'Gorra edición especial Ron Viejo de Caldas · Regalo' : 'Ron Viejo de Caldas Oscuro 700ml',
  quantity: cantidad, price: String(precio),
});
const pedido = (o: Partial<PedidoTienda> & { id: number; name: string; created_at: string }): PedidoTienda => ({
  financial_status: 'paid', fulfillment_status: null, cancelled_at: null, tags: '', note: null,
  email: null, phone: null, customer: null, shipping_address: null, billing_address: null, note_attributes: [],
  line_items: [], admin_graphql_api_id: `gid://shopify/Order/${o.id}`, ...o,
});
const dir = (address1: string, city: string, extra: Record<string, string> = {}) => ({ name: 'Johana Zuleta', address1, city, ...extra });

describe('Reconocer al mismo cliente', () => {
  it('direcciones escritas distinto dan la misma llave', () => {
    expect(llaveDireccion({ address1: 'CRA 54a #30b26. Bello', city: 'Bello' })).toBe(llaveDireccion({ address1: 'Cra54a#30b26', city: 'Bello' }));
    expect(llaveDireccion({ address1: 'Carrera 80a 32 ee 72', address2: 'Oficina 1215', city: 'Medellín' }))
      .toBe(llaveDireccion({ address1: 'Cra 80A # 32EE-72', address2: 'of 1215', city: 'Medellin' }));
    // Otra oficina del mismo edificio es otro cliente
    expect(llaveDireccion({ address1: 'Carrera 80a 32 ee 72', address2: 'Oficina 1215', city: 'Medellín' }))
      .not.toBe(llaveDireccion({ address1: 'Carrera 80a 32 ee 72', address2: 'Oficina 301', city: 'Medellín' }));
  });

  it('no usa cédulas inventadas ni los datos de la propia tienda', () => {
    const claves = clavesCliente({
      email: 'ventas@commerk.com.co', phone: '+57 317 464 4945',
      shipping_address: { company: '9' }, note_attributes: [{ name: 'Numero de documento', value: '123456' }],
    });
    expect(claves).toEqual([]);
    // NIT con dígito de verificación = el mismo NIT
    expect(clavesCliente({ shipping_address: { company: '901101253-1' } })).toEqual(['doc:901101253']);
  });

  it('junta los pedidos aunque cambie celular, correo y cédula si repite la dirección (caso Johana, 25 nov)', () => {
    const a = pedido({ id: 1, name: '#2782', created_at: '2026-11-25T23:58:00Z', phone: '3016366081', email: 'abrahamcorream@gmail.com',
      shipping_address: dir('Calle 77 Sur #34-82 edificio echo apto 901', 'Sabaneta', { company: '1128481855' }) });
    const b = pedido({ id: 2, name: '#2783', created_at: '2026-11-26T00:03:00Z', phone: '3007190007', email: 'johana.zuleta17@gmail.com',
      shipping_address: dir('Calle 77 Sur # 34-82 Edificio Echo Apto 901', 'Sabaneta', { company: '1017154817' }) });
    const otra = pedido({ id: 3, name: '#2784', created_at: '2026-11-26T00:10:00Z', phone: '3105276824', shipping_address: dir('Av 47 # 68-04', 'Bello', { company: '9' }) });
    const grupos = agruparPorCliente([a, b, otra]);
    expect(grupos.get(2)!.map((p) => p.name)).toEqual(['#2782', '#2783']);
    expect(grupos.get(3)!.map((p) => p.name)).toEqual(['#2784']);
  });
});

describe('Gorra una por cliente y límite del día', () => {
  const base = { phone: '3006148748', email: 'ambientoxsas@gmail.com' };

  it('el segundo pedido con gorra la pierde; el primero la conserva (caso Ambientox, #2790 y #2793)', () => {
    const p1 = pedido({ id: 10, name: '#2790', created_at: '2026-11-26T22:36:00Z', ...base, line_items: [linea(1, 3, 45612), linea(2, 1, 0, true)] });
    const p2 = pedido({ id: 11, name: '#2793', created_at: '2026-11-27T00:13:00Z', ...base, line_items: [linea(3, 6, 45612), linea(4, 1, 0, true)] });
    const g = agruparPorCliente([p1, p2]).get(11)!;
    expect(revisarPedido(p1, g).gorraYaEn).toBeUndefined();
    expect(revisarPedido(p2, g).gorraYaEn).toBe('#2790');
    // 22:36 y 00:13 UTC son el mismo 26 nov en Colombia: 3 + 6 = 9
    expect(revisarPedido(p2, g).excede).toEqual({ unidades: 9, pedidos: ['#2790'], dia: '2026-11-26' });
    expect(unidadesPagas(p2)).toBe(6);
  });

  it('un pedido cancelado o una gorra ya quitada no cuentan', () => {
    const cancelado = pedido({ id: 20, name: '#1', created_at: '2026-11-20T15:00:00Z', ...base, cancelled_at: '2026-11-20T16:00:00Z', line_items: [linea(1, 1, 0, true)] });
    const quitada = pedido({ id: 21, name: '#2', created_at: '2026-11-21T15:00:00Z', ...base, line_items: [{ ...linea(2, 1, 0, true), current_quantity: 0 }] });
    const nuevo = pedido({ id: 22, name: '#3', created_at: '2026-11-22T15:00:00Z', ...base, line_items: [linea(3, 4, 60000), linea(4, 1, 0, true)] });
    expect(gorrasDelPedido(quitada)).toBe(0);
    const g = agruparPorCliente([cancelado, quitada, nuevo]).get(22)!;
    expect(revisarPedido(nuevo, g).gorraYaEn).toBeUndefined();
  });

  it('el límite solo suma pedidos del mismo día de Black Week', () => {
    const ayer = pedido({ id: 30, name: '#2778', created_at: '2026-11-25T21:01:00Z', ...base, line_items: [linea(1, 5, 62183)] });
    const hoy = pedido({ id: 31, name: '#2787', created_at: '2026-11-26T15:01:00Z', ...base, line_items: [linea(2, 7, 63647)] });
    const g = agruparPorCliente([ayer, hoy]).get(31)!;
    // 7 en un solo pedido no es "repartido": el tope de 6 por pedido lo pone el carrito
    expect(revisarPedido(hoy, g).excede).toBeUndefined();
    const antes = pedido({ id: 32, name: '#5', created_at: '2026-11-15T15:00:00Z', ...base, line_items: [linea(3, 6, 50000)] });
    const despues = pedido({ id: 33, name: '#6', created_at: '2026-11-15T18:00:00Z', ...base, line_items: [linea(4, 6, 50000)] });
    expect(revisarPedido(despues, agruparPorCliente([antes, despues]).get(33)!).excede).toBeUndefined(); // 15 nov: sin límite
  });

  it('el bot sabe si el cliente ya recibió la gorra (por celular, cédula o dirección)', () => {
    const conGorra = pedido({ id: 40, name: '#2790', created_at: '2026-11-26T22:36:00Z', ...base,
      shipping_address: { address1: 'Carrera 80a 32 ee 72', address2: 'Oficina 1215', city: 'Medellín', company: '901101253' }, line_items: [linea(1, 1, 0, true)] });
    expect(pedidoConGorraDe(['tel:3006148748'], [conGorra])).toBe('#2790');
    expect(pedidoConGorraDe(['doc:901101253'], [conGorra])).toBe('#2790');
    expect(pedidoConGorraDe(clavesCliente({ shipping_address: { address1: 'Cra 80A # 32EE-72', address2: 'of 1215', city: 'Medellin' } }), [conGorra])).toBe('#2790');
    expect(pedidoConGorraDe(['tel:3001112233'], [conGorra])).toBeNull();
  });

  it('Sofi y los resúmenes del bot: una por cliente y no se promete a quien ya la recibió', () => {
    const registro = [
      { shopify_order_number: '2793', estado_financiero: 'paid', items: [{ title: 'Ron Viejo de Caldas Oscuro 700ml', quantity: 6 }] },
      { shopify_order_number: '2790', estado_financiero: 'paid', items: [{ title: 'Gorra edición especial Ron Viejo de Caldas · Regalo', quantity: 1 }] },
    ];
    expect(pedidoConGorraRegistrado(registro)).toBe('#2790');
    expect(pedidoConGorraRegistrado([{ ...registro[1], estado_financiero: 'refunded' }])).toBeNull();
    const nov27 = new Date('2026-11-27T15:00:00Z');
    REGALO.activo = true; // como estaba hasta el 30 nov
    try {
      expect(lineaRegalo(250000, null, nov27)).toContain('una por cliente');
      expect(lineaRegalo(250000, '#2790', nov27)).toBe('');
      expect(lineaRegalo(150000, null, nov27)).toBe('');
      expect(textoTemporadaSofi(nov27)).toContain('UNA POR CLIENTE');
      expect(textoTemporadaSofi(nov27)).not.toContain('una por pedido');
    } finally { REGALO.activo = false; }
  });
});

describe('Gorra agotada y fin de Black Week (30 nov)', () => {
  it('con la gorra apagada no se ofrece ni se agrega en el chat', () => {
    expect(REGALO.activo).toBe(false);
    const hoy = new Date('2026-11-30T17:00:00Z');
    expect(regaloAplica(450000, hoy)).toBe(false);
    expect(lineaRegalo(450000, null, hoy)).toBe('');
    const texto = textoTemporadaSofi(hoy);
    expect(texto).toContain('SE AGOTÓ');
    expect(texto).not.toContain('va de regalo una gorra');
  });

  it('desde el 1 dic Sofi dice que Black Week ya terminó (no que "todavía no empieza")', () => {
    const ultimoDia = textoTemporadaSofi(new Date('2026-12-01T04:30:00Z')); // 30 nov 11:30 p. m. en Colombia
    expect(ultimoDia).toContain('ESTAMOS EN BLACK WEEK');
    const dic1 = textoTemporadaSofi(new Date('2026-12-01T13:00:00Z'));
    expect(dic1).toContain('YA TERMINÓ');
    expect(dic1).not.toContain('Todavía no empieza');
    expect(textoTemporadaSofi(new Date('2026-11-20T13:00:00Z'))).toContain('Todavía no empieza');
  });
});

describe('Revisión cada 10 minutos en Shopify', () => {
  const AHORA = new Date('2026-11-26T20:00:00Z'); // 3 p. m. en Colombia
  const cli = { phone: '3006148748', email: 'ambientoxsas@gmail.com' };
  let pedidos: PedidoTienda[];
  let llamadas: Array<{ query: string; variables: any }>;

  beforeEach(() => {
    llamadas = [];
    pedidos = [
      pedido({ id: 100, name: '#100', created_at: '2026-11-26T14:00:00Z', ...cli, line_items: [linea(1, 3, 45612), linea(2, 1, 0, true)] }),
      // 4 h antes: fuera de la ventana (puede haber salido ya), no se toca
      pedido({ id: 102, name: '#102', created_at: '2026-11-26T16:00:00Z', ...cli, line_items: [linea(3, 1, 45612), linea(4, 1, 0, true)] }),
      pedido({ id: 101, name: '#101', created_at: '2026-11-26T19:40:00Z', ...cli, note: 'Dejar en portería', line_items: [linea(5, 5, 45612), linea(6, 1, 0, true)] }),
      // Reciente pero ya despachado: no se toca
      pedido({ id: 103, name: '#103', created_at: '2026-11-26T19:50:00Z', ...cli, fulfillment_status: 'fulfilled', line_items: [linea(7, 1, 0, true)] }),
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
      if (String(url).includes('/orders.json')) return new Response(JSON.stringify({ orders: pedidos }), { status: 200 });
      const { query, variables } = JSON.parse(init.body);
      llamadas.push({ query, variables });
      const datos = query.includes('orderEditBegin')
        ? { orderEditBegin: { calculatedOrder: { id: 'gid://shopify/CalculatedOrder/9', lineItems: { nodes: [
            { id: 'gid://shopify/CalculatedLineItem/5', quantity: 5, variant: { product: { id: 'gid://shopify/Product/111' } } },
            { id: 'gid://shopify/CalculatedLineItem/6', quantity: 1, variant: { product: { id: `gid://shopify/Product/${GORRA}` } } },
          ] } }, userErrors: [] } }
        : { x: { userErrors: [] } };
      return new Response(JSON.stringify({ data: datos }), { status: 200 });
    }));
    vi.mocked(registrarEvento).mockClear();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('quita la gorra repetida, marca el pedido y deja la nota para bodega', async () => {
    const r = await revisarPedidosRepartidos(AHORA);
    // Solo #101 es reciente y sin despachar (#102 es de hace 4 h, #103 ya salió)
    expect(r).toEqual({ revisados: 1, gorras: ['#101'], excedidos: ['#101'] });

    const cantidad = llamadas.filter((l) => l.query.includes('orderEditSetQuantity'));
    expect(cantidad).toHaveLength(1);
    expect(cantidad[0].variables.linea).toBe('gid://shopify/CalculatedLineItem/6');
    expect(cantidad[0].query).toContain('restock: true');
    expect(llamadas.find((l) => l.query.includes('orderEditCommit'))!.query).toContain('notifyCustomer: false');

    const etiquetas = llamadas.find((l) => l.query.includes('tagsAdd'))!;
    expect(etiquetas.variables).toEqual({ id: 'gid://shopify/Order/101', tags: ['gorra-repetida', 'excede-limite-diario'] });
    const nota = llamadas.find((l) => l.query.includes('orderUpdate'))!.variables.input.note as string;
    expect(nota.startsWith('Dejar en portería\n')).toBe(true);
    expect(nota).toContain('ya la recibió en #100');
    expect(nota).toContain('suma 9 unidades el 26 nov');
    expect(registrarEvento).toHaveBeenCalledWith('aviso', 'limite', expect.stringContaining('#100, #102, #101'), expect.anything());
  });

  it('no vuelve a tocar lo ya corregido', async () => {
    const p = pedidos.find((x) => x.id === 101)!;
    p.tags = 'gorra-repetida, excede-limite-diario';
    p.line_items = p.line_items.map((l) => (l.product_id === GORRA ? { ...l, current_quantity: 0 } : l));
    const r = await revisarPedidosRepartidos(AHORA);
    expect(r.gorras).toEqual([]);
    expect(r.excedidos).toEqual([]);
    expect(llamadas).toHaveLength(0);
    expect(registrarEvento).not.toHaveBeenCalled();
  });
});
