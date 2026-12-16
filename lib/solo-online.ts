// Productos que se venden SOLO por la tienda online y por este chat (a
// domicilio, salen de bodega): NO están en las tiendas físicas.
//
// 16 dic 2026: el Estuche Ron Viejo de Caldas Oscuro 700 ml Edición Especial
// (incluye vaso) se maneja solo desde Gran Manzana para los pedidos de la
// página. Sofi le dijo a clientes que lo conseguían en las sedes ("el Oscuro
// suele estar en todas", "en CC Fabricato puedes comprarlo directo en tienda")
// y un cliente llegó molesto a una tienda donde no se lo podían vender.
// Para agregar otro producto, poner aquí su id de Shopify.
export const SOLO_ONLINE_IDS: ReadonlySet<string> = new Set([
  '8950583328905', // Ron Viejo de Caldas Oscuro 700ml - Edición Especial (estuche con vaso)
]);

export const esSoloOnline = (shopifyId: string | number | null | undefined): boolean =>
  shopifyId != null && SOLO_ONLINE_IDS.has(String(shopifyId));
