// El carrito guardado se cobra al precio de hoy (caso #2885, 2 dic 2026): el
// carrito armado en Black Week conservaba los precios de oferta y el link de
// pago salió con ellos dos días después de terminada la promoción.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sim = vi.hoisted(() => ({ datos: {} as Record<string, any>, registro: [] as any[] }));

vi.mock('@/lib/supabase', async () => {
  const { crearSupabaseFalso, productos } = await import('./apoyo/simulador');
  return {
    get supabaseAdmin() { return crearSupabaseFalso(sim.registro, sim.datos); },
    obtenerProductosCache: async () => productos,
    actualizarCliente: vi.fn(async () => {}),
    obtenerPedidosClienteShopify: async () => [],
  };
});
// Sofi conserva el carrito que recibe, como la real
vi.mock('@/lib/ai-sofi', () => ({
  procesarMensajeSofi: vi.fn(async (_t: string, _c: any, cart: any[] = []) => ({ texto: 'Siguen igual 🙂', metadata: { awaiting: '', pending_cart: cart } })),
}));
vi.mock('@/lib/whatsapp', async (o) => ({ ...(await o<typeof import('@/lib/whatsapp')>()), enviarMensajeWhatsApp: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/whatsapp-templates', () => ({ enviarLeadMayorista: vi.fn(async () => true) }));
vi.mock('@/lib/eventos', () => ({ registrarEvento: vi.fn(async () => {}) }));

import { procesarMensajeBot, carritoConPreciosVigentes, avisoCambioDePrecios } from '@/lib/bot-logic';
import { procesarMensajeSofi } from '@/lib/ai-sofi';
import { contexto, bot, productos, producto } from './apoyo/simulador';

const oscuro = producto('Ron Viejo de Caldas Oscuro 700ml'); // $50.700 hoy
const dispensador = producto('Dispensador 4 Copas');           // kit: Oscuro 700 ml $249.700
const varOscuro = dispensador.metadata.variantes.find((v: any) => /Oscuro/.test(v.titulo));

// Carrito armado en Black Week: precios de oferta
const carritoBlack = () => [
  { shopify_id: oscuro.shopify_id, variant_id: null, titulo: oscuro.titulo, precio: 45612, cantidad: 2 },
  { shopify_id: dispensador.shopify_id, variant_id: varOscuro.id, titulo: `${dispensador.titulo} — ${varOscuro.titulo}`, precio: 230000, cantidad: 1 },
];
const TOTAL_HOY = 50700 * 2 + varOscuro.precio; // envío gratis (pasa de $149.000)
const datosEnvio = { nombre: 'Ximena Franco', cedula: '43874407', correo: 'x@correo.com', telefono: '3015442091', direccion: 'Transversal 32 C Sur # 33-24', barrio: 'La Magnolia', municipio: 'Envigado', factura: 'SI' };

beforeEach(() => { sim.datos = {}; sim.registro.length = 0; vi.mocked(procesarMensajeSofi).mockClear(); });

describe('Precios vigentes del carrito', () => {
  it('toma el precio de hoy del producto y de la botella del kit', () => {
    const { cart, cambios } = carritoConPreciosVigentes(carritoBlack(), productos);
    expect(cart.map((i) => i.precio)).toEqual([50700, varOscuro.precio]);
    expect(cambios).toEqual([
      { titulo: oscuro.titulo, antes: 45612, ahora: 50700 },
      { titulo: `${dispensador.titulo} — ${varOscuro.titulo}`, antes: 230000, ahora: varOscuro.precio },
    ]);
  });

  it('no toca lo que ya está al día, lo que no está en el catálogo ni un kit sin botella', () => {
    const cart = [
      { shopify_id: oscuro.shopify_id, titulo: oscuro.titulo, precio: 50700, cantidad: 1 },
      { shopify_id: 'no-existe', titulo: 'Producto retirado', precio: 1000, cantidad: 1 },
      { shopify_id: dispensador.shopify_id, variant_id: null, titulo: dispensador.titulo, precio: 1, cantidad: 1 },
    ];
    expect(carritoConPreciosVigentes(cart, productos).cambios).toEqual([]);
  });

  it('el aviso dice qué cambió y el total nuevo', () => {
    const { cart, cambios } = carritoConPreciosVigentes(carritoBlack(), productos);
    const aviso = avisoCambioDePrecios(cambios, cart);
    expect(aviso).toMatch(/terminó la promoción/);
    expect(aviso).toMatch(/antes \$\s?45\.612 → ahora \*\$\s?50\.700\*/);
    expect(aviso).toMatch(new RegExp(`Nuevo total: \\$\\s?${TOTAL_HOY.toLocaleString('es-CO').replace(/\./g, '\\.')}`));
  });
});

describe('Cliente que vuelve con un carrito de Black Week', () => {
  it('Sofi ya ve el carrito al precio de hoy y el cliente recibe el aviso', async () => {
    const historial = [bot('Para enviarte el pedido indícame estos datos', { awaiting: 'datos_envio', pending_cart: carritoBlack() }, 46)];
    const r = await procesarMensajeBot('¿Estos aún serían los valores o cambiaron?', contexto({ historial }));
    expect(vi.mocked(procesarMensajeSofi).mock.calls[0][2]?.map((i: any) => i.precio)).toEqual([50700, varOscuro.precio]);
    expect(r.texto).toMatch(/^📢 \*Precios actualizados en tu carrito\*/);
    expect(r.metadata?.pending_cart.map((i: any) => i.precio)).toEqual([50700, varOscuro.precio]);
  });

  it('un "SI" al resumen con precios viejos no genera el link: muestra el total nuevo y pregunta otra vez', async () => {
    const viejo = carritoBlack();
    const subtotalViejo = viejo.reduce((s, i) => s + i.precio * i.cantidad, 0);
    const resumen = bot('RESUMEN DE TU PEDIDO', { awaiting: 'confirmacion', pending_cart: viejo, pending_direccion: 'Transversal 32 C Sur # 33-24, Envigado', pending_datos_envio: datosEnvio, pending_subtotal: subtotalViejo, pending_costo_envio: 0, pending_total: subtotalViejo });
    const r = await procesarMensajeBot('SI', contexto({ historial: [resumen] }));
    expect(r.accion).toBeUndefined();
    expect(r.texto).toMatch(/Precios actualizados/);
    expect(r.texto).toMatch(/¿Confirmamos el pedido con estos precios\?/);
    expect(r.metadata).toMatchObject({ awaiting: 'confirmacion', pending_total: TOTAL_HOY, pending_subtotal: TOTAL_HOY, pending_costo_envio: 0, pending_datos_envio: datosEnvio });

    // Ya vio el total nuevo: el segundo "SI" genera el link con ese total
    const r2 = await procesarMensajeBot('SI', contexto({ historial: [resumen, bot(r.texto, r.metadata!)] }));
    expect(r2.accion).toBe('generar_link_pago');
    expect(r2.metadata?.pending_total).toBe(TOTAL_HOY);
    expect(r2.texto).not.toMatch(/Precios actualizados/);
  });

  it('con el estado guardado en su tabla también se actualiza', async () => {
    const ctx = { ...contexto({ historial: [] }), estado: { datos: { awaiting: 'carrito', pending_cart: carritoBlack() }, updated_at: new Date(Date.now() - 48 * 3_600_000).toISOString() } };
    const r = await procesarMensajeBot('hola', ctx);
    expect(r.texto).toMatch(/Precios actualizados/);
    expect(r.metadata?.pending_cart.map((i: any) => i.precio)).toEqual([50700, varOscuro.precio]);
  });

  it('con un link de pago recién enviado no se toca (el monto ya está en Wompi)', async () => {
    const historial = [bot('Tu link de pago está listo', { awaiting: 'link_enviado', pending_cart: carritoBlack() }, 1)];
    const r = await procesarMensajeBot('¿Cuánto se demora en llegar?', contexto({ historial }));
    expect(r.texto).not.toMatch(/Precios actualizados/);
    expect(vi.mocked(procesarMensajeSofi).mock.calls[0][2]?.[0].precio).toBe(45612);
  });

  it('si cancela, no se le avisa de precios', async () => {
    const historial = [bot('Tu carrito', { awaiting: 'carrito', pending_cart: carritoBlack() }, 30)];
    const r = await procesarMensajeBot('cancelar pedido', contexto({ historial }));
    expect(r.texto).not.toMatch(/Precios actualizados/);
    expect(r.texto).toMatch(/cancelado/i);
  });

  it('un carrito al día no recibe aviso', async () => {
    const alDia = [{ shopify_id: oscuro.shopify_id, variant_id: null, titulo: oscuro.titulo, precio: 50700, cantidad: 1 }];
    const r = await procesarMensajeBot('hola', contexto({ historial: [bot('Tu carrito', { awaiting: 'carrito', pending_cart: alDia }, 30)] }));
    expect(r.texto).not.toMatch(/Precios actualizados/);
  });
});
