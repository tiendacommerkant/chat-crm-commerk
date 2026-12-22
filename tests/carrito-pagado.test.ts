// Pedido #3055 (21 dic 2026): Yine pagó en noviembre un kit y unas Papas
// MonteRojo (#2698). El carrito siguió guardado después del pago, las papas
// pasaron a borrador el 14 nov y en diciembre Sofi se las volvió a cobrar junto
// con el Kit Ejecutivo que sí quería, aunque ella dijo "ese no es mi pedido".
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sim = vi.hoisted(() => ({ datos: {} as Record<string, any>, registro: [] as any[], sofi: vi.fn() }));

vi.mock('@/lib/supabase', async () => {
  const { crearSupabaseFalso, productos } = await import('./apoyo/simulador');
  return {
    get supabaseAdmin() { return crearSupabaseFalso(sim.registro, sim.datos); },
    // El catálogo de prueba es de antes del 14 nov y todavía trae las papas
    obtenerProductosCache: async () => productos.filter((p) => !/papas/i.test(p.titulo)),
    actualizarCliente: vi.fn(async () => {}),
    actualizarEstadoVenta: vi.fn(async () => {}),
    obtenerPedidosClienteShopify: async () => [],
  };
});
vi.mock('@/lib/ai-sofi', async (o) => ({ ...(await o<typeof import('@/lib/ai-sofi')>()), procesarMensajeSofi: sim.sofi }));
vi.mock('@/lib/whatsapp', async (o) => ({ ...(await o<typeof import('@/lib/whatsapp')>()), enviarMensajeWhatsApp: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/whatsapp-templates', () => ({ enviarLeadMayorista: vi.fn(async () => true), enviarConfirmacionPago: vi.fn(async () => true), PLANTILLA_CONFIRMACION_PAGO: 'confirmacion_pago' }));
vi.mock('@/lib/eventos', () => ({ registrarEvento: vi.fn(async () => {}) }));
vi.mock('@/lib/limite-diario', async (o) => ({ ...(await o<typeof import('@/lib/limite-diario')>()), revisarLimiteDespuesDePago: vi.fn(async () => {}) }));
vi.mock('@/lib/pedidos-repartidos', async (o) => ({ ...(await o<typeof import('@/lib/pedidos-repartidos')>()), gorraYaEntregada: vi.fn(async () => null) }));
vi.mock('@/lib/shopify', async (o) => ({ ...(await o<typeof import('@/lib/shopify')>()), crearPedidoShopifyMultiItem: vi.fn(async () => ({ orderId: 1, orderNumber: 3055 })) }));

import { estadoSinLoPagado } from '@/lib/estado';
import { procesarTransaccionBot } from '@/lib/pagos-bot';
import { registrarEvento } from '@/lib/eventos';
import { procesarMensajeBot, carritoSinRetirados } from '@/lib/bot-logic';
import { ajustesDelCarrito } from '@/lib/ai-sofi';
import { stockEnVivo } from '@/lib/shopify';
import { extraerDatosEnvio } from '@/lib/bot/datos-envio';
import { contexto, bot, productos as deAntes, producto } from './apoyo/simulador';

const productos = deAntes.filter((p) => !/papas/i.test(p.titulo));

// El Kit Ejecutivo no está en el catálogo de prueba: hace de él otro kit con botella Oscuro
const ejecutivo = producto('Dispensador 4 Copas');
const oscuro = ejecutivo.metadata.variantes.find((v: any) => /Oscuro/.test(v.titulo)) || ejecutivo.metadata.variantes[0];
const ron = producto('Ron Viejo de Caldas Oscuro 700ml');
const papas = { shopify_id: '8266916823177', titulo: 'Papas MonteRojo de Ron Viejo de Caldas BBQ (100 g)', precio: 9542, cantidad: 1 };
const kit = { shopify_id: ejecutivo.shopify_id, variant_id: oscuro.id, titulo: `${ejecutivo.titulo} — ${oscuro.titulo}`, precio: oscuro.precio, cantidad: 1 };
const botella = (cantidad: number) => ({ shopify_id: ron.shopify_id, variant_id: null, titulo: ron.titulo, precio: ron.precio, cantidad });
const pagado = (i: any) => ({ producto_shopify_id: i.shopify_id, producto_nombre: i.titulo, cantidad: i.cantidad });

beforeEach(() => {
  sim.datos = {}; sim.registro.length = 0; sim.sofi.mockReset(); sim.sofi.mockImplementation(async (_t: string, _c: any, cart: any[] = []) => ({ texto: '¡Hola!', metadata: { awaiting: '', pending_cart: cart } }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('El carrito se vacía al pagar', () => {
  it('lo pagado sale y el cliente queda sin link pendiente', () => {
    const r = estadoSinLoPagado({ awaiting: 'link_enviado', pending_cart: [papas, kit], pending_total: 89242 }, [pagado(papas), pagado(kit)]);
    expect(r).toMatchObject({ awaiting: '', pending_cart: [] });
    expect(r).not.toHaveProperty('pending_total');
  });

  it('conserva lo que agregó aparte y resta las unidades pagadas', () => {
    expect(estadoSinLoPagado({ awaiting: 'link_enviado', pending_cart: [botella(3), kit] }, [pagado(botella(1))]))
      .toMatchObject({ awaiting: 'carrito', pending_cart: [botella(2), kit] });
  });

  it('otra botella del mismo kit no es lo pagado, y sin cambios no se escribe nada', () => {
    expect(estadoSinLoPagado({ awaiting: '', pending_cart: [kit] }, [{ ...pagado(kit), producto_nombre: `${ejecutivo.titulo} — Otra` }])).toBeNull();
    expect(estadoSinLoPagado({ awaiting: '', pending_cart: [] }, [pagado(kit)])).toBeNull();
    expect(estadoSinLoPagado(null, [pagado(kit)])).toBeNull();
  });

  const pagar = async () => {
    sim.datos = {
      ventas: [papas, kit].map((i, n) => ({ id: `v${n}`, estado: 'pendiente', referencia_pago: 'WA-1', ...pagado(i), producto_precio: i.precio, total: i.precio, direccion_envio: 'Cra 57 # 51-32, Medellín', conversacion_id: 'conv-1', cliente: { id: 'cliente-1', nombre: 'Yine', telefono: '573104977032' } })),
      estado_conversacion: { estado: { awaiting: 'link_enviado', pending_cart: [papas, kit] }, updated_at: new Date().toISOString() },
    };
    vi.mocked(registrarEvento).mockClear();
    await procesarTransaccionBot({ id: 't1', status: 'APPROVED', reference: 'WA-1', amount_in_cents: 8_924_200, payment_method_type: 'NEQUI' } as any);
  };
  const alertas = () => vi.mocked(registrarEvento).mock.calls.filter(([nivel, origen]) => nivel === 'error' && origen === 'pedidos').map((c) => c[2]);

  it('pagar un link viejo con algo fuera de venta le avisa al equipo, solo de ese producto', async () => {
    vi.stubEnv('SHOPIFY_STORE', 'tienda-prueba');
    vi.stubEnv('SHOPIFY_ACCESS_TOKEN', 'token-prueba');
    const v = (id: number, n: number) => ({ id, inventory_quantity: n, inventory_management: 'shopify', inventory_policy: 'deny' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ products: [
      { id: Number(papas.shopify_id), status: 'draft', variants: [v(1, 48)] },
      { id: Number(kit.shopify_id), status: 'active', variants: [v(2, 0), v(Number(kit.variant_id), 3)] },
    ] }))));
    await pagar();
    expect(alertas()).toEqual([expect.stringMatching(/#3055.*Papas MonteRojo.*fuera de venta/)]);
    expect(alertas()[0]).not.toContain(kit.titulo);
  });

  it('un pago aprobado de Wompi vacía el carrito guardado', async () => {
    await pagar();
    expect(alertas()).toEqual([]);
    const guardado = sim.registro.find((r) => r.tabla === 'estado_conversacion' && r.op === 'upsert');
    expect(guardado?.args[0]).toMatchObject({ conversacion_id: 'conv-1', estado: { awaiting: '', pending_cart: [] } });
  });
});

describe('Lo que ya no se vende no se cobra', () => {
  const conProductos = (products: any[]) => {
    vi.stubEnv('SHOPIFY_STORE', 'tienda-prueba');
    vi.stubEnv('SHOPIFY_ACCESS_TOKEN', 'token-prueba');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ products }))));
  };
  const variante = { id: 7, inventory_quantity: 48, inventory_management: 'shopify', inventory_policy: 'deny' };

  it('en borrador, archivado o borrado cuenta como 0 aunque tenga inventario', async () => {
    conProductos([{ id: 1, status: 'draft', variants: [variante] }, { id: 2, status: 'archived', variants: [variante] }, { id: 3, status: 'active', variants: [variante] }]);
    const s = await stockEnVivo(['1', '2', '3', '4']);
    expect([s?.get('1'), s?.get('1:7'), s?.get('2'), s?.get('3'), s?.get('4')]).toEqual([0, 0, 0, 48, 0]);
  });

  it('con el catálogo caído no se quita nada del carrito', () => {
    expect(carritoSinRetirados([papas, kit], [])).toEqual({ cart: [papas, kit], retirados: [] });
    expect(carritoSinRetirados([papas, kit], productos)).toEqual({ cart: [kit], retirados: [papas] });
  });

  it('al volver, las papas descontinuadas salen y se le avisa', async () => {
    const r = await procesarMensajeBot('Hola', contexto({ historial: [bot('…', { awaiting: '', pending_cart: [papas, kit] }, 72)] }));
    expect(r.metadata?.pending_cart).toEqual([kit]);
    expect(r.texto).toMatch(/Papas MonteRojo.*ya no está disponible, así que lo quité/);
  });

  it('un "sí" al resumen con las papas no genera el link: muestra el total sin ellas', async () => {
    const datos = { awaiting: 'confirmacion', pending_cart: [papas, kit], pending_total: 9542 + kit.precio, pending_direccion: 'Cra 57 # 51-32, barrio San Benito, Medellín' };
    const r = await procesarMensajeBot('si', contexto({ historial: [bot('¿Confirmamos?', datos)] }));
    expect(r.accion).toBeUndefined();
    expect(r.texto).toMatch(/¿Confirmamos el pedido así\?/);
    expect(r.metadata).toMatchObject({ awaiting: 'confirmacion', pending_cart: [kit] });
  });

  it('si solo quedaban las papas de otro día, se vacía sin contarle nada', async () => {
    const r = await procesarMensajeBot('Hola', contexto({ historial: [bot('…', { awaiting: 'carrito', pending_cart: [papas] }, 72)] }));
    expect(r.metadata?.pending_cart).toEqual([]);
    expect(r.texto).not.toMatch(/Papas/);
  });
});

describe('"Solo el Ejecutivo, quita lo demás"', () => {
  it('cada producto se quita, y la cantidad mayor queda al final', () => {
    const r = ajustesDelCarrito([{ producto_id: ejecutivo.shopify_id, cantidad: 1 }, { producto_id: ron.shopify_id, cantidad: 0 }, { producto_id: '999', producto_nombre: 'xyz', cantidad: 0 }], [botella(2), kit], productos);
    expect(r).toEqual([{ shopify_id: ron.shopify_id, variant_id: null, cantidad: 0 }, { shopify_id: kit.shopify_id, variant_id: kit.variant_id, cantidad: 1 }]);
  });

  it('se aplican todos los cambios, no solo el primero', async () => {
    const otro = productos.find((p: any) => p.inventario > 0 && !p.metadata?.variantes && p.shopify_id !== ron.shopify_id);
    const extra = { shopify_id: otro.shopify_id, variant_id: null, titulo: otro.titulo, precio: otro.precio, cantidad: 1 };
    const cart = [botella(1), extra, kit];
    sim.sofi.mockResolvedValueOnce({ texto: 'Dejo solo el Ejecutivo', accion: 'ajustar_carrito', metadata: { awaiting: '', pending_cart: cart,
      ajuste_carrito: { shopify_id: ron.shopify_id, variant_id: null, cantidad: 0 }, ajustes_carrito: [{ shopify_id: otro.shopify_id, variant_id: null, cantidad: 0 }] } });
    const r = await procesarMensajeBot('ese no es mi pedido, solo el ejecutivo', contexto({ historial: [bot('…', { awaiting: '', pending_cart: cart })] }));
    expect(r.metadata?.pending_cart).toEqual([kit]);
  });
});

describe('Datos del domicilio del #3055', () => {
  const cobertura = ['Medellín', 'Bello', 'Itagüí', 'Envigado'];
  const mensaje = 'Yine Paola David osorno\n\n1017164733\n\nYinepao20-nat@hotmail.com\n\n3104977032\n\nCra 57 # 51-32 al frente del seña de la minorista \n\nMedellín Barrio san Benito \n\nNo';
  const bien = { nombre: 'Yine Paola David osorno', cedula: '1017164733', telefono: '3104977032', barrio: 'san Benito', municipio: 'Medellín', factura: 'NO' };

  it('"No me ha llegado" no es un nombre', () => {
    expect(extraerDatosEnvio('No me ha llegado', {}, cobertura).datos.nombre).toBeUndefined();
  });

  it('lee nombre, barrio y municipio, también si ya había un nombre mal guardado', () => {
    expect(extraerDatosEnvio(mensaje, {}, cobertura).datos).toMatchObject(bien);
    expect(extraerDatosEnvio(mensaje, { nombre: 'Este mal' }, cobertura).datos).toMatchObject(bien);
  });

  it('si solo falta el barrio, un nombre de barrio no cambia el nombre', () => {
    expect(extraerDatosEnvio('San Benito', { nombre: 'Yine David', direccion: 'Cra 57 # 51-32' }, cobertura).datos).toMatchObject({ nombre: 'Yine David', barrio: 'San Benito' });
  });
});
