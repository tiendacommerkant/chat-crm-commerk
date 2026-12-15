// Difusión programada (Black Week: 23 nov, 8:00 a. m.): sale sola a su hora,
// una sola vez, y nadie recibe el mensaje dos veces.
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Base de datos en memoria con lo que usa lib/difusiones.ts
const db = vi.hoisted(() => {
  const tablas: Record<string, any[]> = {};
  const consulta = (tabla: string) => {
    let op: 'select' | 'insert' | 'update' = 'select';
    let valores: any = null;
    let unico = false;
    let conteo = false;
    const filtros: Array<(f: any) => boolean> = [];
    const q: any = {
      select: (_c?: string, o?: any) => { if (o?.head) conteo = true; return q; },
      insert: (v: any) => { op = 'insert'; valores = v; return q; },
      update: (v: any) => { op = 'update'; valores = v; return q; },
      eq: (k: string, v: any) => { filtros.push((f) => (k.includes('->>') ? true : f[k] === v)); return q; },
      neq: (k: string, v: any) => { filtros.push((f) => f[k] !== v); return q; },
      in: (k: string, v: any[]) => { filtros.push((f) => v.includes(f[k])); return q; },
      or: (expr: string) => { if (expr.startsWith('enviado_en.is.null')) filtros.push((f) => !f.enviado_en); return q; },
      gte: (k: string, v: any) => { filtros.push((f) => f[k] === undefined || String(f[k]) >= String(v)); return q; },
      not: () => q, is: () => q, lt: () => q, order: () => q, limit: () => q,
      single: () => { unico = true; return q; }, maybeSingle: () => { unico = true; return q; },
      then: (ok: any, mal: any) => {
        const filas = (tablas[tabla] ||= []);
        let data: any;
        if (op === 'insert') {
          const nuevas = (Array.isArray(valores) ? valores : [valores]).map((v: any, i: number) => ({ id: `${tabla}-${filas.length + i + 1}`, estado: 'pendiente', ...v }));
          filas.push(...nuevas); data = nuevas;
        } else {
          const elegidas = filas.filter((f) => filtros.every((fn) => fn(f)));
          if (op === 'update') elegidas.forEach((f) => Object.assign(f, valores));
          data = unico ? elegidas[0] ?? null : elegidas;
        }
        return Promise.resolve({ data, error: null, count: conteo ? (Array.isArray(data) ? data.length : 0) : null }).then(ok, mal);
      },
    };
    return q;
  };
  return { tablas, supabase: { from: consulta } };
});

const wa = vi.hoisted(() => ({ enviar: vi.fn(async () => ({ success: true, messageId: 'wamid.x' })) }));

vi.mock('@/lib/supabase', () => ({
  supabaseAdmin: db.supabase,
  obtenerConversacionActiva: async (id: string) => ({ id: `conv-${id}` }),
}));
vi.mock('@/lib/whatsapp', () => ({ enviarPlantillaWhatsApp: wa.enviar, esIdUsuarioWhatsApp: () => false }));
vi.mock('@/lib/costos', () => ({ registrarEnvioPlantilla: vi.fn(async () => {}), TARIFA_WA_MARKETING: 0.0125, TARIFA_WA_UTILITY: 0.0012, USD_A_COP: 4000 }));
vi.mock('@/lib/eventos', () => ({ registrarEvento: vi.fn(async () => {}) }));
vi.mock('@/lib/carritos', () => ({ celularColombiano: (t: string) => (/^573\d{9}$/.test(t) ? t : null) }));
// Precios de Shopify para las tarjetas del carrusel: tres botellas, una agotada
const shop = vi.hoisted(() => ({ producto: vi.fn(async (_id: string) => ({ variants: [
  { price: '153400.00', inventory_policy: 'deny', inventory_management: 'shopify', inventory_quantity: 3 },
  { price: '79700.00', inventory_policy: 'deny', inventory_management: 'shopify', inventory_quantity: 5 },
  { price: '50000.00', inventory_policy: 'deny', inventory_management: 'shopify', inventory_quantity: 0 },
] })) }));
vi.mock('@/lib/shopify', () => ({ obtenerProductoShopify: shop.producto, formatearPrecioCOP: (n: number) => `$${n.toLocaleString('es-CO')}` }));

import { enviarDifusionesProgramadas, enviarLote, difusionLista, prepararParametros, obtenerAudiencia } from '@/lib/difusiones';
import { registrarEvento } from '@/lib/eventos';

const BLACK_WEEK = {
  id: 'bw', nombre: 'Black Week 2026 · inicio', plantilla: 'black_week_inicio', idioma: 'es', estado: 'borrador',
  parametros: { cuerpo: ['{nombre}'], boton: '?utm_source=whatsapp&utm_campaign=black_week_2026', texto: 'Hola {nombre}, ¡ya empezó Black Week!', programada_para: '2026-11-23T13:00:00.000Z' },
  segmento: {}, total: 0, enviados: 0, fallidos: 0,
};

beforeEach(() => {
  for (const k of Object.keys(db.tablas)) delete db.tablas[k];
  wa.enviar.mockClear();
  (registrarEvento as any).mockClear();
  db.tablas.difusiones = [{ ...BLACK_WEEK, parametros: { ...BLACK_WEEK.parametros } }];
  db.tablas.clientes = [
    { id: 'c1', telefono: '573001234567', nombre: 'Laura 😘', politicas_aceptadas: true, no_publicidad: false },
    { id: 'c2', telefono: '573119998888', nombre: '🤍', politicas_aceptadas: true, no_publicidad: false },
  ];
});

describe('Difusión programada', () => {
  it('sale cuando llega su hora, no antes', () => {
    expect(difusionLista(db.tablas.difusiones[0], Date.parse('2026-11-23T12:59:00Z'))).toBe(false);
    expect(difusionLista(db.tablas.difusiones[0], Date.parse('2026-11-23T13:00:00Z'))).toBe(true);
    expect(difusionLista({ estado: 'enviando', parametros: BLACK_WEEK.parametros }, Date.parse('2026-12-01T00:00:00Z'))).toBe(false);
  });

  it('el nombre del saludo va sin emojis', () => {
    expect(prepararParametros(['{nombre}'], 'Laura 😘')).toEqual(['Laura']);
    expect(prepararParametros(['{nombre}'], '🤍')).toEqual(['cliente']);
  });

  it('a la hora: arma la lista, envía a todos una sola vez y queda completada', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-23T13:00:30Z'));
    try {
      const r = await enviarDifusionesProgramadas();
      expect(r[0]).toMatchObject({ estado: 'completada', enviados: 2, total: 2 });
      expect(wa.enviar).toHaveBeenCalledTimes(2);
      const [tel, plantilla, , components] = wa.enviar.mock.calls[0] as any[];
      expect(tel).toBe('573001234567');
      expect(plantilla).toBe('black_week_inicio');
      expect(components[0].parameters[0].text).toBe('Laura');
      expect(components[1]).toMatchObject({ type: 'button', sub_type: 'url', parameters: [{ type: 'text', text: BLACK_WEEK.parametros.boton }] });
      expect((registrarEvento as any).mock.calls.map((c: any[]) => c[2]).join(' | ')).toMatch(/Empezó la difusión programada .* a 2 clientes/);

      // La siguiente vuelta de la tarea no la repite
      wa.enviar.mockClear();
      await enviarDifusionesProgramadas();
      expect(wa.enviar).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('antes de la hora no envía nada', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T20:00:00Z'));
    try {
      await enviarDifusionesProgramadas();
      expect(wa.enviar).not.toHaveBeenCalled();
      expect(db.tablas.difusiones[0].estado).toBe('borrador');
    } finally {
      vi.useRealTimers();
    }
  });

  it('un envío ya reservado por otro proceso no se manda dos veces', async () => {
    db.tablas.difusiones[0].estado = 'enviando';
    db.tablas.difusion_envios = [
      { id: 'e1', difusion_id: 'bw', cliente_id: 'c1', telefono: '573001234567', nombre: 'Laura', estado: 'pendiente', enviado_en: new Date().toISOString() },
      { id: 'e2', difusion_id: 'bw', cliente_id: 'c2', telefono: '573119998888', nombre: null, estado: 'pendiente', enviado_en: null },
    ];
    const r = await enviarLote('bw', 20, 5);
    expect(wa.enviar).toHaveBeenCalledTimes(1);
    expect((wa.enviar.mock.calls[0] as any[])[0]).toBe('573119998888');
    expect(r.procesados).toBe(1);
  });
});

describe('Difusión con carrusel (Navidad 2026)', () => {
  const NAVIDAD = {
    id: 'nav', nombre: 'Navidad 2026 · carrusel', plantilla: 'navidad_carrusel_regalos', idioma: 'es', estado: 'enviando',
    parametros: {
      cuerpo: ['{nombre}'], texto: 'Hola {nombre} 🎄 ¡Arrancó la Novena de Aguinaldos!',
      tarjetas: [
        { producto_id: '111', nombre: 'Kit Ejecutivo Ron Viejo de Caldas', imagen_id: 'media-1', boton: 'products/kit-ejecutivo?utm_campaign=navidad', precio: '$153.400' },
        { producto_id: '222', nombre: 'Kit Cooler Tienda Commerk', imagen_id: 'media-2', boton: 'products/kit-cooler?utm_campaign=navidad', precio: '$124.360' },
      ],
    },
    segmento: {}, total: 1, enviados: 0, fallidos: 0,
  };

  it('manda cada tarjeta con su foto, el precio de hoy, "Comprar" y "Pedir a Sofi" con el producto', async () => {
    db.tablas.difusiones = [{ ...NAVIDAD }];
    db.tablas.difusion_envios = [{ id: 'e1', difusion_id: 'nav', cliente_id: 'c1', telefono: '573001234567', nombre: 'Laura 😘', estado: 'pendiente', enviado_en: null }];
    await enviarLote('nav');

    expect(wa.enviar).toHaveBeenCalledTimes(1);
    const [tel, plantilla, idioma, components] = (wa.enviar.mock.calls[0] as unknown) as [string, string, string, any[]];
    expect([tel, plantilla, idioma]).toEqual(['573001234567', 'navidad_carrusel_regalos', 'es']);
    expect(components[0]).toEqual({ type: 'body', parameters: [{ type: 'text', text: 'Laura' }] });
    const carrusel = components.find((c) => c.type === 'carousel');
    expect(carrusel.cards).toHaveLength(2);
    expect(carrusel.cards[0]).toEqual({
      card_index: 0,
      components: [
        { type: 'header', parameters: [{ type: 'image', image: { id: 'media-1' } }] },
        // El más barato con unidades ($79.700), no la botella agotada de $50.000
        { type: 'body', parameters: [{ type: 'text', text: '$79.700' }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'products/kit-ejecutivo?utm_campaign=navidad' }] },
        { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'producto:Kit Ejecutivo Ron Viejo de Caldas' }] },
      ],
    });
    expect(carrusel.cards[1].card_index).toBe(1);
    // Sin el botón suelto de las plantillas de texto
    expect(components.some((c) => c.type === 'button')).toBe(false);

    // En el chat queda el mensaje con los productos y sus precios
    const msg = db.tablas.mensajes?.[0];
    expect(msg.contenido).toContain('Hola Laura 🎄');
    expect(msg.contenido).toContain('• Kit Ejecutivo Ron Viejo de Caldas — $79.700');
    expect(db.tablas.difusiones[0].estado).toBe('completada');
  });

  it('el recordatorio del 17 no le llega a quien ya compró desde el 16 (tienda o chat)', async () => {
    db.tablas.clientes.push({ id: 'c3', telefono: '573155554444', nombre: 'Ana', politicas_aceptadas: true, no_publicidad: false });
    db.tablas.pedidos_shopify = [
      { cliente_id: null, telefono: '573001234567', estado_financiero: 'paid', shopify_created_at: '2026-12-16T15:00:00' }, // Laura compró en la tienda el 16
      { cliente_id: 'c2', telefono: '573119998888', estado_financiero: 'paid', shopify_created_at: '2026-12-02T10:00:00' }, // compra vieja: sí lo recibe
    ];
    db.tablas.ventas = [{ cliente_id: 'c3', estado: 'pagado', created_at: '2026-12-16T20:00:00Z' }]; // Ana compró por Sofi el 16
    const lista = await obtenerAudiencia({ sin_compra_desde: '2026-12-16' });
    expect(lista.map((d) => d.cliente_id)).toEqual(['c2']);
    // Sin el filtro le llega a los tres
    expect((await obtenerAudiencia({})).length).toBe(3);
  });
});
