// ============================================
// PEDIDOS DE LA TIENDA EN $0 — no se cobró ningún producto
// ============================================
// La tienda agrega sola la Caja Cartón ($0) a cada carrito. El 5 dic 2026
// entró el pedido #2900 solo con la caja: la clienta tenía el Ron Oscuro 700 ml
// Edición Especial, el producto pasó a borrador con el carrito abierto, Shopify
// lo sacó y, como el total quedó en $0, cerró el pedido sin pedir pago. Pasa
// igual con cualquier producto que deje de estar disponible (o con la gorra de
// regalo). El equipo tiene que verlo antes de despacharlo.

import { formatearPrecioCOP } from './shopify';

interface LineaPedido { title?: string | null; quantity?: number | null; price?: string | number | null }
interface PedidoTienda {
  order_number?: number | string | null;
  total_price?: string | number | null;
  source_name?: string | null;
  line_items?: LineaPedido[] | null;
}

/**
 * Pedido de la tienda online sin nada cobrado: total $0 y todas sus líneas
 * valen $0 (la caja, el regalo). Un pedido con cupón del 100 % no cuenta (sus
 * líneas conservan el precio), ni los creados desde el admin, el POS o la API.
 */
export function esPedidoSinCobro(pedido: PedidoTienda): boolean {
  const lineas = pedido.line_items || [];
  return String(pedido.source_name || '') === 'web' &&
    lineas.length > 0 &&
    Number(pedido.total_price) === 0 &&
    lineas.every((l) => Number(l.price) === 0);
}

/** Texto de la alerta para Estado del sistema. */
export function textoPedidoSinCobro(pedido: PedidoTienda, cliente: string, telefono?: string | null): string {
  const lineas = (pedido.line_items || []).map((l) => `${l.title} ×${l.quantity ?? 1}`).join(', ');
  return `Pedido #${pedido.order_number} de la tienda en ${formatearPrecioCOP(0)}: solo trae ${lineas} y no se cobró ningún producto ` +
    `(${cliente}${telefono ? `, ${telefono}` : ''}). Pasa cuando el producto que tenía en el carrito deja de estar disponible. ` +
    `No lo despachen: cancélenlo en Shopify y contacten al cliente para ofrecerle otro producto.`;
}
