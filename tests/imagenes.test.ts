// Sofi ve las fotos que manda el cliente. Caso Nora (16 nov): mandó el
// pantallazo de la publicación que Sofi misma le pidió y recibió un mensaje
// fijo; Sofi nunca la vio y terminó diciendo "no logro ver bien la foto".
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sim = vi.hoisted(() => ({ crear: vi.fn() }));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: sim.crear };
  },
}));
vi.mock('@/lib/supabase', async () => {
  const { productos } = await import('./apoyo/simulador');
  return { obtenerProductosCache: async () => productos, obtenerPedidosClienteShopify: async () => [] };
});
vi.mock('@/lib/costos', () => ({ registrarUsoClaude: vi.fn(async () => {}) }));
vi.mock('@/lib/eventos', () => ({ registrarEvento: vi.fn(async () => {}) }));

import { descargarImagenWhatsApp, fotoAnteriorDelCliente } from '@/lib/imagenes-whatsapp';
import { procesarMensajeSofi } from '@/lib/ai-sofi';
import { contexto, bot } from './apoyo/simulador';

const FOTO = { media_type: 'image/jpeg' as const, data: Buffer.from('foto-de-prueba').toString('base64') };
const haceMin = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const mensajeCliente = (contenido: string, minutos: number, metadata: Record<string, any> = {}) =>
  ({ id: `m-${contenido}-${minutos}`, conversacion_id: 'conv-1', tipo: 'user', contenido, metadata, created_at: haceMin(minutos) }) as any;

describe('Descargar la foto de WhatsApp', () => {
  const fetchOriginal = globalThis.fetch;
  beforeEach(() => { process.env.WHATSAPP_ACCESS_TOKEN = 'token-prueba'; });
  afterEach(() => { globalThis.fetch = fetchOriginal; });

  const responder = (info: Record<string, any>, archivo: Buffer | null = Buffer.from('jpeg')) => {
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).includes('graph.facebook.com')) return new Response(JSON.stringify(info), { status: 200 });
      return archivo ? new Response(new Uint8Array(archivo), { status: 200 }) : new Response('', { status: 404 });
    }) as any;
  };

  it('devuelve la imagen en base64 con su tipo', async () => {
    responder({ url: 'https://lookaside.fbsbx.com/x', mime_type: 'image/jpeg', file_size: 4 });
    expect(await descargarImagenWhatsApp('1036481479463270')).toEqual({ media_type: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') });
  });

  it('no sirve si no es una imagen que la IA lea o es muy pesada', async () => {
    responder({ url: 'https://x', mime_type: 'video/mp4', file_size: 10 });
    expect(await descargarImagenWhatsApp('1')).toBeNull();
    responder({ url: 'https://x', mime_type: 'image/jpeg', file_size: 9_000_000 });
    expect(await descargarImagenWhatsApp('1')).toBeNull();
  });

  it('si WhatsApp no la entrega, null (el bot responde como antes)', async () => {
    responder({ url: 'https://x', mime_type: 'image/png', file_size: 10 }, null);
    expect(await descargarImagenWhatsApp('1')).toBeNull();
  });
});

describe('Foto + pregunta en dos mensajes', () => {
  it('"¿cuánto vale?" justo después de la foto la usa', () => {
    const historial = [mensajeCliente('📷 Imagen', 2, { media_id: 'foto-1', media_mime_type: 'image/jpeg' }), mensajeCliente('Ese mismo', 0)];
    expect(fotoAnteriorDelCliente(historial)).toBe('foto-1');
  });

  it('no si la foto es vieja, si no es foto o si en medio hubo otro mensaje del cliente', () => {
    expect(fotoAnteriorDelCliente([mensajeCliente('📷 Imagen', 30, { media_id: 'f', media_mime_type: 'image/jpeg' }), mensajeCliente('hola', 0)])).toBeNull();
    expect(fotoAnteriorDelCliente([mensajeCliente('🎤 Nota de voz', 1, { media_id: 'a', media_mime_type: 'audio/ogg' }), mensajeCliente('hola', 0)])).toBeNull();
    expect(fotoAnteriorDelCliente([
      mensajeCliente('📷 Imagen', 3, { media_id: 'f', media_mime_type: 'image/jpeg' }), mensajeCliente('hola', 2), mensajeCliente('?', 0),
    ])).toBeNull();
  });
});

describe('Sofi recibe la foto en el mensaje del cliente', () => {
  beforeEach(() => {
    sim.crear.mockReset();
    sim.crear.mockResolvedValue({
      content: [{ type: 'text', text: '{"texto":"¡Es una ancheta! La armas a tu gusto en https://tiendacommerkant.com.co/pages/arma-tu-ancheta","accion":"continuar"}' }],
      usage: {},
    });
  });

  it('foto sin texto: va como imagen + "Te envío esta imagen."', async () => {
    const historial = [bot('Mándame la foto de la publicación y te digo el precio exacto.'), mensajeCliente('📷 Imagen', 0, { media_id: 'f' })];
    const r = await procesarMensajeSofi('📷 Imagen', { ...contexto({ historial }), imagenes: [FOTO] });
    const pedido = sim.crear.mock.calls[0][0];
    const ultimo = pedido.messages[pedido.messages.length - 1];
    expect(ultimo.role).toBe('user');
    expect(ultimo.content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: FOTO.data } });
    expect(ultimo.content[1]).toEqual({ type: 'text', text: 'Te envío esta imagen.' });
    // El "📷 Imagen" del historial no se repite justo antes
    expect(pedido.messages[pedido.messages.length - 2].role).toBe('assistant');
    // Con foto tiene más tiempo para responder
    expect(sim.crear.mock.calls[0][1]).toEqual({ timeout: 25_000 });
    expect(pedido.system[0].text).toMatch(/IMÁGENES QUE MANDA EL CLIENTE/);
    expect(r.texto).toMatch(/arma-tu-ancheta/);
  });

  it('foto con texto: la pregunta del cliente va junto a la foto', async () => {
    await procesarMensajeSofi('¿cuánto vale este kit?', { ...contexto(), imagenes: [FOTO] });
    const ultimo = sim.crear.mock.calls[0][0].messages.at(-1);
    expect(ultimo.content[1]).toEqual({ type: 'text', text: '¿cuánto vale este kit?' });
  });

  it('Black Friday: el catálogo de Sofi marca 🔥 BLACK con el precio de antes', async () => {
    const { productos } = await import('./apoyo/simulador');
    const simple = productos.find((p: any) => !p.metadata?.variantes?.length && p.precio > 0 && p.inventario > 0)!;
    const original = simple.metadata;
    simple.metadata = { ...(simple.metadata || {}), precio_antes: simple.precio + 7000 };
    try {
      await procesarMensajeSofi('hola', contexto());
      const sistema: string = sim.crear.mock.calls[0][0].system[0].text;
      expect(sistema).toContain(`${simple.titulo} | 🔥 BLACK`);
      expect(sistema).toMatch(/\(antes \$\s?[\d.]+\)/);
    } finally {
      simple.metadata = original;
    }
  });

  it('sin foto, todo sigue igual: texto simple', async () => {
    await procesarMensajeSofi('hola', contexto());
    const ultimo = sim.crear.mock.calls[0][0].messages.at(-1);
    expect(ultimo).toEqual({ role: 'user', content: 'hola' });
    expect(sim.crear.mock.calls[0][1]).toBeUndefined();
  });
});

// Estuche Oscuro (24 nov): con la foto del estuche (botella + vaso) Sofi ofrecía
// la botella sola y bodega despachaba botella. El catálogo ahora muestra lo que
// trae cada producto y Sofi tiene la regla de no cambiar una presentación por otra.
describe('Estuche Oscuro (24 nov)', () => {
  beforeEach(() => {
    sim.crear.mockReset();
    sim.crear.mockResolvedValue({ content: [{ type: 'text', text: '{"texto":"¿Es el estuche con vaso?","accion":"continuar"}' }], usage: {} });
  });

  it('el catálogo de Sofi muestra lo que trae el producto junto a su nombre', async () => {
    const { productos } = await import('./apoyo/simulador');
    const simple = productos.find((p: any) => !p.metadata?.variantes?.length && p.precio > 0 && p.inventario > 0)!;
    const original = simple.metadata;
    simple.metadata = { ...(simple.metadata || {}), incluye: 'Incluye vaso gratis - Edición especial' };
    try {
      await procesarMensajeSofi('📷 Imagen', { ...contexto(), imagenes: [FOTO] });
      const sistema: string = sim.crear.mock.calls[0][0].system[0].text;
      expect(sistema).toContain(`${simple.titulo} (Incluye vaso gratis - Edición especial) | `);
    } finally {
      simple.metadata = original;
    }
  });

  it('caché (26 nov): la parte fija es idéntica entre clientes y los datos del cliente van aparte', async () => {
    const carrito: any[] = [{ producto_id: '1', titulo: 'Ron de prueba', cantidad: 2, precio: 50000 }];
    await procesarMensajeSofi('hola', contexto({ nombre: 'Laura Gómez', sede: 'CC Tesoro' }), carrito);
    await procesarMensajeSofi('buenas', contexto({ nombre: 'Pedro Pérez', sede: null }));
    const [a, b] = sim.crear.mock.calls.map((c: any[]) => c[0].system);
    // La parte fija (con caché de 1 h) no cambia de un cliente a otro
    expect(a[0].text).toBe(b[0].text);
    expect(a[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(a[0].text).not.toMatch(/Laura|Pedro|Ron de prueba/);
    expect(a[0].text).toMatch(/CATÁLOGO/);
    // Los datos del cliente van en la segunda parte, sin caché
    expect(a[1].cache_control).toBeUndefined();
    expect(a[1].text).toMatch(/Cliente: Laura\./);
    expect(a[1].text).toMatch(/Sede: CC Tesoro\./);
    expect(a[1].text).toMatch(/CARRITO ACTUAL: Ron de prueba ×2/);
    expect(b[1].text).toMatch(/Cliente: Pedro\./);
    expect(b[1].text).toMatch(/CARRITO ACTUAL: vacío/);
    expect(b[1].text).not.toMatch(/Sede:/);
  });

  it('Sofi tiene la regla: estuche, kit y botella sola son productos distintos', async () => {
    await procesarMensajeSofi('quiero el de la publicación con el vaso', contexto());
    const sistema: string = sim.crear.mock.calls[0][0].system[0].text;
    expect(sistema).toMatch(/ESTUCHE, KIT O BOTELLA SOLA/);
    expect(sistema).toMatch(/NUNCA le digas que la botella sola "es" el de la foto/);
    expect(sistema).toMatch(/va SOLA, sin estuche ni vaso/);
  });
});

// Estuche Oscuro SOLO ONLINE (16 dic): Sofi dijo "el Oscuro suele estar en
// todas" y "en CC Fabricato puedes comprarlo directo en tienda"; el estuche solo
// se vende por la página y este chat, y un cliente llegó molesto a una tienda.
describe('Estuche Oscuro solo online (16 dic)', () => {
  beforeEach(() => {
    sim.crear.mockReset();
    sim.crear.mockResolvedValue({ content: [{ type: 'text', text: '{"texto":"Ese es exclusivo de la tienda online","accion":"continuar"}' }], usage: {} });
  });

  it('el catálogo lo marca SOLO ONLINE (solo a él) y Sofi tiene la regla de las tiendas físicas', async () => {
    const { productos } = await import('./apoyo/simulador');
    const p = productos.find((x: any) => !x.metadata?.variantes?.length && x.precio > 0 && x.inventario > 0)!;
    const original = p.shopify_id;
    p.shopify_id = '8950583328905';
    try {
      await procesarMensajeSofi('¿lo consigo en la tienda de Fabricato?', contexto());
      const sistema: string = sim.crear.mock.calls[0][0].system[0].text;
      const linea = sistema.split('\n').find((l) => l.includes('[ID:8950583328905]'))!;
      expect(linea).toContain(`${p.titulo} · SOLO ONLINE | `);
      expect(sistema.match(/ · SOLO ONLINE \| /g)).toHaveLength(1);
      expect(sistema).toMatch(/NUNCA digas que un producto está, "suele estar", se consigue o se puede comprar en una sede/);
      expect(sistema).toMatch(/"SOLO ONLINE" en el CATÁLOGO se venden ÚNICAMENTE por la página web y por este chat/);
      expect(sistema).toMatch(/los SOLO ONLINE no están en las tiendas/);
    } finally {
      p.shopify_id = original;
    }
  });
});
