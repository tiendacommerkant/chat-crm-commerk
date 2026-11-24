import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({ supabaseAdmin: {} }));

const { conPreciosDeMercado, preciosActualizados } = await import('@/lib/precios-mercado');
const { mapearProductoParaBot, fraseIncluye } = await import('@/lib/shopify');

const precios = (porProducto: Record<string, Record<string, number>>) =>
  new Map(Object.entries(porProducto).map(([p, vs]) => [p, new Map(Object.entries(vs))]));

const producto = (id: number, variantes: Array<[number, string, string]>) => ({
  id, title: 'Producto', body_html: '', product_type: 'Ron', tags: '', status: 'active', image: null,
  variants: variantes.map(([vid, title, price]) => ({ id: vid, title, price, inventory_management: null, inventory_policy: 'deny', inventory_quantity: 5 })),
}) as any;

describe('Precio vigente en Colombia (catálogo de Black Friday)', () => {
  it('el bot cotiza el precio del catálogo activo y no el precio base', () => {
    const ron = producto(1, [[11, 'Default Title', '55600.00']]);
    const mapeado = mapearProductoParaBot(conPreciosDeMercado(ron, precios({ 1: { 11: 44480 } })));
    expect(mapeado.precio).toBe(44480);
  });

  it('en un kit cada botella toma su precio y el "desde" es el menor', () => {
    const kit = producto(2, [[21, 'Carta de Oro', '313400.00'], [22, 'Esencial', '235200.00']]);
    const mapeado = mapearProductoParaBot(conPreciosDeMercado(kit, precios({ 2: { 21: 250000, 22: 190000 } })));
    expect(mapeado.metadata?.variantes.map((v: any) => v.precio)).toEqual([250000, 190000]);
    expect(mapeado.precio).toBe(190000);
  });

  it('sin precio de Colombia (o si falló la consulta) queda el precio base', () => {
    const ron = producto(1, [[11, 'Default Title', '55600.00']]);
    expect(mapearProductoParaBot(conPreciosDeMercado(ron, null)).precio).toBe(55600);
    expect(mapearProductoParaBot(conPreciosDeMercado(ron, precios({ 9: { 99: 1 } }))).precio).toBe(55600);
  });

  it('la revisión de cada 10 minutos solo cambia lo que cambió', () => {
    const fila = { id: 'a', shopify_id: '1', precio: 55600, metadata: null };
    expect(preciosActualizados(fila, new Map([['11', 55600]]))).toBeNull();
    expect(preciosActualizados(fila, new Map([['11', 44480]]))).toEqual({ precio: 44480 });
    // Al terminar el evento vuelve al precio normal
    expect(preciosActualizados({ ...fila, precio: 44480 }, new Map([['11', 55600]]))).toEqual({ precio: 55600 });
  });

  it('en un kit actualiza cada botella y conserva el resto de sus datos', () => {
    const fila = {
      id: 'k', shopify_id: '2', precio: 235200,
      metadata: { variantes: [{ id: '21', titulo: 'Carta de Oro', precio: 313400, inventario: 3 }, { id: '22', titulo: 'Esencial', precio: 235200, inventario: 9 }] },
    };
    const r = preciosActualizados(fila, new Map([['21', 250000], ['22', 190000]]));
    expect(r?.precio).toBe(190000);
    expect(r?.metadata?.variantes).toEqual([
      { id: '21', titulo: 'Carta de Oro', precio: 250000, inventario: 3 },
      { id: '22', titulo: 'Esencial', precio: 190000, inventario: 9 },
    ]);
    expect(preciosActualizados(fila, new Map([['21', 313400], ['22', 235200]]))).toBeNull();
  });
});

// Estuche Oscuro (24 nov): el estuche y la botella tenían el mismo nombre base y
// los primeros 200 caracteres de la descripción iguales; "Incluye vaso gratis"
// iba al final y Sofi nunca lo veía.
describe('Lo que trae el producto (estuche vs. botella sola)', () => {
  const ESTUCHE_HTML = '<p>Ron Viejo de Caldas Oscuro 700 ml</p><p>' + 'Sabor profundo. '.repeat(20) + 'Incluye vaso gratis - Edición especial Ron Viejo de Caldas Oscuro. Una mezcla de tradición.</p>';

  it('toma la frase "Incluye…" aunque esté al final de la descripción', () => {
    expect(fraseIncluye(ESTUCHE_HTML)).toBe('Incluye vaso gratis - Edición especial Ron Viejo de Caldas Oscuro');
  });

  it('no toma las secciones "¿Qué incluye el kit?" ni un "incluye" en medio de la frase', () => {
    expect(fraseIncluye('<h3>¿Qué incluye el Kit Ron Casino?</h3><ul><li>1 botella</li></ul>')).toBeNull();
    expect(fraseIncluye('<p>Una licorera que incluye cuatro copitas listas.</p>')).toBeNull();
    expect(fraseIncluye('<p>Incluye el Kit: barril y copas</p>')).toBeNull();
    expect(fraseIncluye('')).toBeNull();
    expect(fraseIncluye(null)).toBeNull();
  });

  it('queda en la caché del bot junto a las variantes', () => {
    const estuche = { ...producto(5, [[51, 'Default Title', '50700.00']]), body_html: ESTUCHE_HTML };
    expect(mapearProductoParaBot(estuche).metadata).toEqual({ incluye: 'Incluye vaso gratis - Edición especial Ron Viejo de Caldas Oscuro' });
    const kit = { ...producto(6, [[61, 'Oscuro', '149700.00'], [62, 'Tradicional', '154600.00']]), body_html: '<p>Incluye 2 vasos tallados.</p>' };
    const md = mapearProductoParaBot(kit).metadata!;
    expect(md.incluye).toBe('Incluye 2 vasos tallados');
    expect(md.variantes).toHaveLength(2);
    expect(mapearProductoParaBot(producto(7, [[71, 'Default Title', '55600.00']])).metadata).toBeNull();
  });
});
