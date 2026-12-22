// Pedido del equipo (22 dic 2026): al aprobarse un pago se desactivan los links
// de ese cliente. José pagó 10 estuches el 9 dic (#2922) y le quedaron abiertos
// dos links más, uno por los mismos 10 ($507.000).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sim = vi.hoisted(() => ({ datos: {} as Record<string, any>, registro: [] as any[] }));
vi.mock('@/lib/supabase', async () => {
  const { crearSupabaseFalso } = await import('./apoyo/simulador');
  return { get supabaseAdmin() { return crearSupabaseFalso(sim.registro, sim.datos); }, actualizarEstadoVenta: vi.fn(async () => {}) };
});
vi.mock('@/lib/eventos', () => ({ registrarEvento: vi.fn(async () => {}) }));
vi.mock('@/lib/whatsapp', async (o) => ({ ...(await o<typeof import('@/lib/whatsapp')>()), enviarMensajeWhatsApp: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/whatsapp-templates', () => ({ enviarConfirmacionPago: vi.fn(async () => true), PLANTILLA_CONFIRMACION_PAGO: 'confirmacion_pago' }));
vi.mock('@/lib/limite-diario', async (o) => ({ ...(await o<typeof import('@/lib/limite-diario')>()), revisarLimiteDespuesDePago: vi.fn(async () => {}) }));
vi.mock('@/lib/pedidos-repartidos', async (o) => ({ ...(await o<typeof import('@/lib/pedidos-repartidos')>()), gorraYaEntregada: vi.fn(async () => null) }));
vi.mock('@/lib/shopify', async (o) => ({ ...(await o<typeof import('@/lib/shopify')>()), crearPedidoShopifyMultiItem: vi.fn(async () => ({ orderId: 1, orderNumber: 2922 })) }));

import { linksPorCerrar, linksPorCompraWeb, cerrarLinks } from '@/lib/links-pago';
import { desactivarLinkWompi } from '@/lib/wompi';
import { estadoSinLoPagado } from '@/lib/estado';
import { procesarTransaccionBot } from '@/lib/pagos-bot';
import { registrarEvento } from '@/lib/eventos';

const url = (id: string) => `https://checkout.wompi.co/l/${id}`;
const venta = (link: string, hora: string, cantidad: number, extra: Record<string, any> = {}) => ({
  id: `v-${link}`, estado: 'pendiente', referencia_pago: `WA-${link}`, link_pago: url(link), conversacion_id: 'conv-1',
  producto_shopify_id: '100', producto_nombre: 'Estuche Oscuro', cantidad, created_at: `2026-12-09T${hora}:00+00:00`, ...extra,
}) as any;
const ids = (gs: any[][]) => gs.map((g) => g[0].link_pago.split('/l/')[1]);
const alertas = (nivel: string) => vi.mocked(registrarEvento).mock.calls.filter((c) => c[0] === nivel && c[1] === 'wompi').map((c) => c[2]);

let patch: string[] = [];
const conWompi = (responde: (id: string) => number = () => 200) => {
  vi.stubEnv('WOMPI_PRIVATE_KEY', 'llave-de-prueba');
  vi.stubGlobal('fetch', vi.fn(async (u: string, o: any = {}) => {
    const id = String(u).split('/payment_links/')[1];
    if (o.method !== 'PATCH' || !id) return new Response('{}');
    expect(JSON.parse(o.body)).toEqual({ active: false });
    patch.push(id);
    return new Response('{}', { status: responde(id) });
  }));
};

beforeEach(() => { sim.datos = {}; sim.registro.length = 0; patch = []; vi.mocked(registrarEvento).mockClear(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Qué links se cierran con un pago', () => {
  const pago = { referencia: 'WA-pagado', inicio: '2026-12-09T13:05:00.000Z', lineas: [venta('pagado', '13:00', 10)] };

  it('los de antes y el que cobra lo mismo, aunque sea posterior (José)', () => {
    const r = linksPorCerrar([venta('pagado', '13:00', 10), venta('nueve', '12:48', 9), venta('repetido', '13:11', 10)], pago);
    expect(ids(r.cerrar)).toEqual(['nueve', 'repetido']);
    expect(r.quedan).toEqual([]);
  });

  it('una compra distinta hecha mientras el PSE se aprobaba sigue abierta', () => {
    const r = linksPorCerrar([venta('otra', '13:09', 2), venta('kit', '13:10', 1, { producto_shopify_id: '200', producto_nombre: 'Kit' })], pago);
    expect(r.cerrar).toEqual([]);
    expect(ids(r.quedan)).toEqual(['otra', 'kit']);
  });

  it('también el de un pago rechazado antes: el link se podía reintentar', () => {
    expect(ids(linksPorCerrar([venta('rechazado', '12:50', 1, { estado: 'cancelado' })], pago).cerrar)).toEqual(['rechazado']);
  });

  it('un carrito de varias líneas es un solo link, y sin hora de pago se cierran todos', () => {
    const r = linksPorCerrar([venta('a', '14:00', 1), venta('a', '14:00', 2, { id: 'v2', producto_shopify_id: '200' }), venta('b', '15:00', 1)], { ...pago, inicio: null });
    expect(ids(r.cerrar)).toEqual(['a', 'b']);
    expect(r.cerrar[0]).toHaveLength(2);
  });

  it('compra en la página: solo los links con algo de lo que compró', () => {
    const kit = venta('kit', '11:00', 1, { producto_shopify_id: '200', producto_nombre: 'Kit' });
    const r = linksPorCompraWeb([venta('mismo', '12:00', 1), kit, venta('luego', '20:00', 1)], ['100'], '2026-12-09T13:00:00-00:00');
    expect(ids(r.cerrar)).toEqual(['mismo']);
    expect(r.repetidas.map((v) => v.producto_shopify_id)).toEqual(['100']);
  });
});

describe('Desactivar en Wompi', () => {
  it('reintenta una vez; sin llave o sin link válido no llama a Wompi', async () => {
    let n = 0;
    conWompi(() => (++n === 1 ? 500 : 200));
    expect(await desactivarLinkWompi(url('abc'))).toBe(true);
    expect(patch).toEqual(['abc', 'abc']);
    expect(await desactivarLinkWompi('https://otra.com/x')).toBe(false);
    vi.stubEnv('WOMPI_PRIVATE_KEY', '');
    expect(await desactivarLinkWompi(url('abc'))).toBe(false);
    expect(patch).toHaveLength(2);
  });

  it('si Wompi no lo apaga, el equipo recibe el link para hacerlo a mano', async () => {
    conWompi((id) => (id === 'malo' ? 500 : 200));
    await cerrarLinks([[venta('malo', '12:00', 1)], [venta('bueno', '12:00', 1)]], 'pago de WA-1', url('pagado'));
    expect(alertas('error')).toEqual([expect.stringMatching(/No se pudo desactivar.*\/l\/malo\. /)]);
    expect(alertas('info')).toEqual([expect.stringMatching(/desactivados.*\/l\/bueno$/)]);
    const cambio = sim.registro.find((r) => r.tabla === 'ventas' && r.op === 'update');
    expect(cambio?.args[0]).toMatchObject({ estado: 'cancelado' });
  });

  it('si queda algo en el carrito, va con un link nuevo', () => {
    const item = { shopify_id: '200', titulo: 'Kit', cantidad: 1 };
    expect(estadoSinLoPagado({ awaiting: 'link_enviado', pending_cart: [item] }, [venta('x', '12:00', 1)])).toMatchObject({ awaiting: 'carrito', pending_cart: [item] });
  });
});

describe('Pago del bot de punta a punta', () => {
  const pagar = async (status: string) => {
    conWompi();
    const cliente = { id: 'cliente-1', nombre: 'José', telefono: '573001112233' };
    sim.datos = { ventas: [venta('pagado', '13:00', 10), venta('viejo', '12:48', 9)].map((v) => ({ ...v, producto_precio: 50700, total: 50700 * v.cantidad, direccion_envio: 'Calle 1 # 2-3, Medellín', cliente })) };
    await procesarTransaccionBot({ id: 't', status, reference: 'WA-pagado', created_at: '2026-12-09T13:05:00.000Z', amount_in_cents: 50_700_000, payment_method_type: 'PSE' } as any);
  };

  it('aprobado: se apagan el link pagado y el viejo', async () => {
    await pagar('APPROVED');
    expect(patch.sort()).toEqual(['pagado', 'viejo']);
  });

  it('rechazado: no se apaga nada, el cliente puede reintentar', async () => {
    await pagar('DECLINED');
    expect(patch).toEqual([]);
  });
});
