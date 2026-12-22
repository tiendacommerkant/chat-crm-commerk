import { describe, it, expect, vi, beforeEach } from 'vitest';

// 22 dic 2026: el Estuche Esencial se dejó en 0 en Shopify y el aviso
// products/update (versión 2026-04, sin inventory_management en las variantes)
// lo volvió a poner con 9999 en la copia de Sofi.
const escrito: { upsert: any[]; update: any[] } = { upsert: [], update: [] };
vi.mock('@/lib/supabase', () => ({
  supabaseAdmin: {
    from: () => ({
      upsert: async (fila: any) => { escrito.upsert.push(fila); return { error: null }; },
      update: (fila: any) => ({ eq: async () => { escrito.update.push(fila); return { error: null }; } }),
    }),
  },
}));
vi.mock('@/lib/eventos', () => ({ registrarEvento: async () => {} }));
vi.mock('@/lib/precios-mercado', async (original) => ({
  ...(await original<typeof import('@/lib/precios-mercado')>()),
  preciosColombia: async () => { throw new Error('sin red'); },
}));

const { actualizarProductoDesdeAviso } = await import('@/lib/catalogo');
const { mapearProductoParaBot } = await import('@/lib/shopify');

const estuche = (variante: Record<string, unknown>) => ({
  id: 8957694902409, title: 'Estuche Licor De Ron Viejo De Caldas Esencial 750 ml –– Edición Especial',
  body_html: '', product_type: 'Ron', tags: '', status: 'active', image: null,
  variants: [{ id: 48881815552137, title: 'Default Title', price: '46200.00', inventory_policy: 'deny', inventory_quantity: 0, ...variante }],
}) as any;

// Como llega el aviso: sin inventory_management
const aviso = estuche({});
// Como lo devuelve la API: rastreado y en 0
const enShopify = estuche({ inventory_management: 'shopify' });

beforeEach(() => { escrito.upsert = []; escrito.update = []; });

describe('Aviso de producto de Shopify y el inventario de Sofi', () => {
  it('el aviso solo no sirve: sin inventory_management parece ilimitado', () => {
    expect(mapearProductoParaBot(aviso).inventario).toBe(9999);
  });

  it('se lee el producto en la API y el agotado queda en 0', async () => {
    const leer = vi.fn(async () => enShopify);
    expect(await actualizarProductoDesdeAviso(aviso, leer)).toBe('actualizado');
    expect(leer).toHaveBeenCalledWith('8957694902409');
    expect(escrito.upsert).toHaveLength(1);
    expect(escrito.upsert[0]).toMatchObject({ shopify_id: '8957694902409', inventario: 0, activo: true, precio: 46200 });
  });

  it('si la API no responde no se inventa inventario', async () => {
    expect(await actualizarProductoDesdeAviso(aviso, async () => null)).toBe('sin-datos');
    expect(await actualizarProductoDesdeAviso(aviso, async () => { throw new Error('429'); })).toBe('sin-datos');
    expect(escrito.upsert).toHaveLength(0);
  });

  it('si la API no responde pero el producto dejó de estar activo, se apaga igual', async () => {
    expect(await actualizarProductoDesdeAviso({ ...aviso, status: 'draft' }, async () => null)).toBe('desactivado');
    expect(escrito.update).toEqual([expect.objectContaining({ activo: false })]);
    expect(escrito.upsert).toHaveLength(0);
  });

  it('un aviso sin id no toca nada', async () => {
    const leer = vi.fn(async () => enShopify);
    expect(await actualizarProductoDesdeAviso({}, leer)).toBe('sin-datos');
    expect(leer).not.toHaveBeenCalled();
  });
});
