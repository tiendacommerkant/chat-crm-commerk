// ============================================
// TEMPORADA NOV-DIC 2026 — Black Week y gorra de regalo
// ============================================
// Lo mismo que anuncia la tienda online (barra superior, contador y página de
// la gorra). Sofi lo cuenta igual y los pedidos del bot también llevan la gorra.

import { obtenerProductoShopify } from './shopify';

export const BLACK_WEEK = { inicio: '2026-11-23', fin: '2026-11-30' };

/**
 * Máximo de unidades que un cliente puede comprar por día durante Black Week
 * (pedido del equipo, 19 nov), sumando la tienda online y el chat. El regalo
 * no cuenta. Lo usan Sofi, el carrito del bot, la alerta de pedidos y el
 * carrito de la tienda (tema Black Friday). Ver lib/limite-diario.ts
 */
export const LIMITE_DIARIO = { unidades: 6, desde: BLACK_WEEK.inicio, hasta: BLACK_WEEK.fin };

export const REGALO = {
  /**
   * Apagada el 30 nov 2026: quedaban 5 gorras (Jakeline) y la tienda también la
   * apagó (turbo_regalo_activo=false en los dos temas). En true vuelve a salir
   * en Sofi, en los resúmenes del bot y en los pedidos del chat.
   */
  activo: false,
  productoShopifyId: '8965998510217',
  nombre: 'Gorra edición especial Ron Viejo de Caldas · Regalo',
  nombreCorto: 'Gorra Ron Viejo de Caldas',
  umbral: 199000, // COP, sin envío
  desde: '2026-11-01',
  hasta: '2026-12-31',
};

/** Fecha AAAA-MM-DD en Colombia (UTC-5). */
export function diaColombia(fecha = new Date()): string {
  return new Date(fecha.getTime() - 5 * 3_600_000).toISOString().slice(0, 10);
}

export function enBlackWeek(fecha = new Date()): boolean {
  const d = diaColombia(fecha);
  return d >= BLACK_WEEK.inicio && d <= BLACK_WEEK.fin;
}

/** La gorra va de regalo con este subtotal (sin envío) en esta fecha. */
export function regaloAplica(subtotal: number, fecha = new Date()): boolean {
  if (!REGALO.activo) return false;
  const d = diaColombia(fecha);
  return subtotal >= REGALO.umbral && d >= REGALO.desde && d <= REGALO.hasta;
}

/**
 * La gorra es UNA POR CLIENTE en toda la promoción (decisión del equipo, 27
 * nov): pedido del registro del CRM en el que ya la recibió, o null. Los pedidos
 * cancelados o devueltos no cuentan. Ver lib/pedidos-repartidos.ts
 */
export function pedidoConGorraRegistrado(pedidos: Array<{ shopify_order_number?: string | number | null; estado_financiero?: string | null; items?: Array<{ title?: string | null; quantity?: number | null }> | null }>): string | null {
  const p = pedidos.find((x) => !['voided', 'refunded'].includes(String(x.estado_financiero || '')) &&
    (x.items || []).some((i) => /gorra/i.test(String(i.title || '')) && /regalo/i.test(String(i.title || '')) && Number(i.quantity ?? 1) > 0));
  return p ? `#${p.shopify_order_number}` : null;
}

/** Línea del regalo en los resúmenes del bot ('' si no aplica o el cliente ya lo recibió). */
export function lineaRegalo(subtotal: number, gorraRecibidaEn?: string | null, fecha = new Date()): string {
  if (!regaloAplica(subtotal, fecha) || gorraRecibidaEn) return '';
  return `🎁 Incluye *${REGALO.nombreCorto}* de regalo (una por cliente)`;
}

/** Primer color de la gorra con unidades (o null si se agotaron todas). */
export async function varianteRegaloDisponible(): Promise<{ id: number; title: string } | null> {
  const producto = await obtenerProductoShopify(REGALO.productoShopifyId);
  const v = (producto?.variants || []).find((x) => x.inventory_policy === 'continue' || !x.inventory_management || (x.inventory_quantity || 0) > 0);
  return v ? { id: v.id, title: v.title } : null;
}

/**
 * Navidad 2026 (difusiones del 16 y 22 dic). Regla de Operaciones (Mateo, 15 dic
 * 1:05 p. m.): lo que se pide y paga hasta el martes 22 se entrega a más tardar
 * el 24 en la tarde; lo del 23 y el 24 no se asegura. Antes fueron el jueves 17
 * (entrega normal de 3 a 5 días hábiles) y el domingo 20.
 */
export const NAVIDAD = { corte: '2026-12-22', nochebuena: '2026-12-24' };

function textoNavidad(dia: string): string {
  if (dia > NAVIDAD.nochebuena) return '';
  const entrega = dia <= NAVIDAD.corte
    ? 'Fecha especial de Navidad: lo que se paga hasta el martes 22 de diciembre llega a más tardar el 24 en la tarde. Anímalo a pagar hoy para asegurarlo, sin presionar.'
    : 'Ya pasó la fecha (martes 22 de diciembre) para asegurar la entrega el 24: NO prometas que llega para Nochebuena ni para el 24. Dile con honestidad que los pedidos del 23 y el 24 no tienen entrega asegurada para el 24 (normalmente llegan de 3 a 5 días hábiles desde la confirmación del pago) y que, si lo necesita para el 24, puede ir directamente a una de nuestras tiendas, sin prometer que ese producto esté allí (los SOLO ONLINE no están en las tiendas).';
  return `
- Navidad: ${entrega}
  Si escribe "Ayúdame a elegir", viene de nuestro mensaje de Navidad: pregúntale para quién es el regalo y cuánto quiere invertir (hasta $90.000, de $90.000 a $230.000, o más) y recomiéndale 2 o 3 opciones del CATÁLOGO (los kits y estuches son ideales para regalar). Si escribe "Pedir a Sofi: <producto>", tocó ese producto en el carrusel de Navidad: búscalo en el CATÁLOGO, confírmale el precio (si el kit se arma con varias botellas, pregúntale cuál quiere) y sigue con el pedido.
  Tono navideño (Novena, aguinaldos, Nochebuena, la cena del 24); nada de amor y amistad ni amigo secreto. Un regalo de Navidad para su familia o amigos NO es venta empresarial: solo lo es si compra a nombre de una empresa.`;
}

/** Lo que Sofi debe saber de la temporada (va en su instrucción). LIMITE_DIARIO está arriba. */
export function textoTemporadaSofi(fecha = new Date()): string {
  const limite = `máximo ${LIMITE_DIARIO.unidades} unidades por cliente al día (sumando la tienda online y este chat; el regalo no cuenta)`;
  const dia = diaColombia(fecha);
  const bw = enBlackWeek(fecha)
    ? `ESTAMOS EN BLACK WEEK (hasta el 30 de noviembre a las 11:59 p. m.). En el CATÁLOGO, los productos marcados "🔥 BLACK" tienen precio de oferta y traen su precio de antes: dilo con entusiasmo ("antes $X, hoy $Y"); en los kits el precio de cada botella ya es el de oferta. Los que no tienen la marca van a precio normal: no digas que están en oferta. No inventes porcentajes ni ofertas que no estén en el catálogo. Hasta agotar existencias. Límite: ${limite}; si pide más, explícale el límite con amabilidad (si es para surtir un negocio, accion "mayorista").`
    : dia > BLACK_WEEK.fin
      ? `YA TERMINÓ (el 30 de noviembre a las 11:59 p. m.): los precios volvieron a la normalidad y el límite de unidades por día ya no aplica. Los precios del CATÁLOGO son los vigentes. Si preguntan por Black Week o sus precios, explícalo con amabilidad; no prometas nuevas ofertas ni fechas.`
      : `Todavía no empieza: si preguntan, di que viene del 23 al 30 de noviembre con precios rojos en Ron Viejo de Caldas y Aguardiente Amarillo, que los precios de oferta se verán esos días en la tienda y en este chat, y que durante Black Week habrá un ${limite}. No prometas porcentajes ni productos concretos.`;
  const gorra = REGALO.activo
    ? `- Gorra de regalo: por compras desde $199.000 (sin contar el envío), del 1 de noviembre al 31 de diciembre de 2026, va de regalo una gorra Ron Viejo de Caldas (beige o negra según disponibilidad; la azul ya se agotó), hasta agotar existencias. Es UNA POR CLIENTE en toda la promoción: si ya la recibió en una compra anterior (en la tienda online o en este chat, aunque haya sido otro pedido), no le vuelve a salir; si la pide de nuevo, explícaselo con amabilidad. Aplica en la tienda online y en las compras por este chat; se agrega sola al pedido. No se vende por separado.`
    : `- Gorra de regalo: SE AGOTÓ y la promoción terminó (30 de noviembre). Ya no hay gorra de regalo en ninguna compra: no la ofrezcas, no la menciones como incluida ni la prometas. Si preguntan por ella, di con amabilidad que se agotaron las gorras de la promoción. Los pedidos anteriores que ya la traían no cambian.`;
  return `TEMPORADA (lo que anuncia la tienda; no inventes más):
- Black Week: del 23 al 30 de noviembre de 2026 hay precios de oferta ("precios rojos") en Ron Viejo de Caldas y Aguardiente Amarillo en tiendacommerkant.com.co. ${bw}
${gorra}${textoNavidad(dia)}`;
}
