// ============================================
// LÓGICA DEL BOT - Máquina de estados completa
// ============================================
// Estados (guardados en metadata del último mensaje bot):
//   awaiting: 'compra'           → mostró producto, esperando si compra
//   awaiting: 'variante'         → kit "Arma tu kit", esperando con qué botella
//   awaiting: 'cantidad'         → esperando cuántas unidades
//   awaiting: 'carrito'          → ítem agregado, esperando agregar más o pagar
//   awaiting: 'datos_envio'      → esperando los datos del domicilio (plantilla del equipo:
//                                  nombre, cédula, correo, teléfono, dirección, barrio, factura)
//   awaiting: 'direccion'        → (anterior) esperando solo la dirección; hoy lo atiende datos_envio
//   awaiting: 'confirmacion'     → resumen mostrado, esperando confirmar/cancelar
//   awaiting: 'link_enviado'     → link de pago Wompi ya enviado en el chat
//   awaiting: 'mayorista_sede'   → (anterior) mayorista esperando sede; hoy pasa a una persona
//   awaiting: 'empresa_correo'   → (anterior) compra empresarial esperando el correo; hoy pasa a una persona
// NOTA: El método de pago lo elige el cliente directamente en el link de Wompi
//       (Tarjeta, PSE, Nequi, Daviplata) — no se pregunta en el chat.
// ============================================

import type { BotContext, BotResponse, Producto } from '@/types';
import { obtenerProductosCache, actualizarCliente, supabaseAdmin, obtenerPedidosClienteShopify } from './supabase';
import { formatearPrecioCOP, asignarEmojiProducto, obtenerPedidoShopifyPorId, obtenerPedidoShopifyPorNumero, buscarPedidosShopifyPorCliente, stockEnVivo } from './shopify';
import { procesarMensajeSofi } from './ai-sofi';
import { asegurarPreguntaCantidad, quitarUltimaPregunta } from './sofi-texto';
import {
  variantesDe, varianteDe, resolverVariante, preguntaVariante, tituloConVariante,
  decodificarPendiente, type Variante,
} from './variantes';
import { enviarMensajeWhatsApp } from './whatsapp';
import { recogerEnTiendaActivo, PIDE_RECOGER, SEDES_FISICAS, PREFIJO_RECOGIDA, MENU_SEDES, sedeDeRegistroPorNumero, esRecogidaEnTienda, nombreSedeDesdeDireccion, encontrarSede, extraerNumeroOpcion } from './sedes';
import { matchProductoDistintivo } from './matching';
import { evaluarCobertura, TIEMPO_ENTREGA } from './cobertura';
import {
  extraerDatosEnvio, camposFaltantes, direccionCompleta, resumenDatosEnvio, lineasCampos,
  telefonoDeWhatsApp, CAMPOS_PEDIDOS, type DatosEnvio,
} from './bot/datos-envio';
import { parsearCalificacion } from './encuesta';
import { asegurarOportunidad } from './oportunidades';
import { esPedidoDeBaja } from './difusiones';
import { avisoFueraDeHorario, obtenerHorario } from './horario';
import { lineaRegalo, pedidoConGorraRegistrado } from './temporada';
import { limiteActivo, unidadesCompradasHoy, unidadesCarrito, textoLimite, LIMITE_UNIDADES } from './limite-diario';
import { primerNombre } from './nombre';
import { recordatorioPendiente, respuestaRecordatorioCarrito } from './bot/carrito-tienda';
import {
  esSaludo,
  esIntencionCompra,
  esIntencionPago,
  esProblemaDePago,
  esFrustracion,
  esAvisoHoraRoja,
  esConsultaEnvio,
  esConsultaPedido,
  numeroDePedidoEn,
  esAgradecimiento,
  esConfirmacion,
  esNegacion,
  esCancelacion,
  cancelarEsPagar,
  extraerCantidades,
  quitarNumerosDeProducto,
  quitarAcentos,
  incluyeTermino,
  esPedidoPorCaja,
  unidadesPedidas,
  pareceCompraEmpresarial,
  UNIDADES_MAYORISTA,
} from './bot/intenciones';
// Se siguen exportando desde aquí para quien ya los usa
export { esProblemaDePago, esFrustracion } from './bot/intenciones';


const USE_AI = !!process.env.ANTHROPIC_API_KEY;

const COSTO_ENVIO = parseInt(process.env.SHIPPING_COST || '8000');
const ENVIO_GRATIS_DESDE = parseInt(process.env.FREE_SHIPPING_THRESHOLD || '149000');
const COBERTURA_ENVIOS = (process.env.SHIPPING_COVERAGE || '').split(',').map((c) => c.trim());

// Banco de términos por producto (brief)
const ALIASES_PRODUCTO: Array<{ palabrasClave: string[]; tituloContiene: string }> = [
  { palabrasClave: ['esencial', 'caldas esencial', 'licor caldas', 'licor de ron'], tituloContiene: 'esencial' },
  { palabrasClave: ['3 años', 'tres años', 'tradicional', 'ron viejo tradicional', 'caldas tradicional'], tituloContiene: 'tradicional' },
  { palabrasClave: ['oscuro', 'caldas oscuro', 'ron oscuro', 'nuevo ron oscuro'], tituloContiene: 'oscuro' },
  { palabrasClave: ['juan de la cruz', '5 años', 'cinco años', 'juan cruz', 'caldas 5 años', 'caldas juan'], tituloContiene: 'juan' },
  { palabrasClave: ['carta de oro', '8 años', 'ocho años', 'caldas 8 años', 'caldas carta'], tituloContiene: 'carta de oro' },
  { palabrasClave: ['gran reserva', '15 años', 'quince años', 'gre', 'gran reserva especial', 'caldas gran reserva'], tituloContiene: 'gran reserva' },
  { palabrasClave: ['leon dormido', 'léon dormido', '21 años', 'veintiun años', 'doble roble'], tituloContiene: 'dormido' },
  { palabrasClave: ['molendero', 'licor de caña', 'caña molendero'], tituloContiene: 'molendero' },
  { palabrasClave: ['cheers', 'crema ron', 'crema caldas', 'crema de ron'], tituloContiene: 'cheers' },
  { palabrasClave: ['roble blanco', 'ron blanco', 'caldas blanco', 'cocteleria', 'cocteleria'], tituloContiene: 'roble blanco' },
  { palabrasClave: ['amarillo', 'manzanares', 'aguardiente amarillo', 'amarillo de manzanares', 'aguardiente caldas'], tituloContiene: 'amarillo' },
];

export interface CartItem {
  shopify_id: string;
  // Botella elegida en un "Arma tu kit" (el título ya la incluye y el precio es el suyo)
  variant_id?: string | null;
  titulo: string;
  precio: number;
  cantidad: number;
}

export interface PedidoPendiente {
  items: CartItem[];
  direccion: string;
  subtotal: number;
  costo_envio: number;
  total: number;
}

/** Aviso de la primera respuesta: seguir el chat es aceptar la política. No se bloquea a nadie. */
export const AVISO_POLITICAS = '🔒 _Al continuar esta conversación aceptas nuestras políticas de privacidad y tratamiento de datos: https://tiendacommerkant.com.co/policies/privacy-policy_';

const esAceptacionPoliticas = (t: string) => /\b(acept|asept|aceto\b|aseto\b|autorizo|de acuerdo)/i.test(t);
// "Acepto" a secas (con sus variantes y errores de escritura), sin otra pregunta
const esSoloAceptacion = (t: string) =>
  /^(ok|s[ií]|si|dale|listo|claro|obvio( que)?|pues|yo|ya)?[\s,.!]*(acepto|aceptar|aceptado|asepto|aceto|aseto|autorizo|de acuerdo|acept[oa] (las|la) pol[ií]ticas?|acepto todo|s[ií] acepto|ok acepto)[\s.!]*$/i.test(t.trim());
const esRechazoPoliticas = (t: string) => /\bno (acepto|autorizo|quiero (aceptar|compartir|dar mis datos))\b/i.test(t);

/**
 * Políticas de privacidad sin muro: antes el bot no respondía nada hasta que el
 * cliente escribiera exactamente "acepto", y quien preguntaba el precio, saludaba
 * o escribía "Asepto" recibía el mismo aviso una y otra vez (20 casos en 3 días).
 * Ahora se responde desde el primer mensaje con el aviso al final; si el cliente
 * sigue escribiendo, queda aceptada. Decir que no acepta sí frena la atención.
 */
export async function procesarMensajeBot(mensaje: string, contexto: BotContext): Promise<BotResponse> {
  return conservarDatosEnvio(await procesarMensajeBotBase(mensaje, contexto), contexto);
}

/** Estado con el que llegó el mensaje: el guardado en su tabla o el del último mensaje del bot. */
function estadoPrevio(context: BotContext): { datos?: Record<string, any> | null; updated_at?: string } | undefined {
  if (context.estado) return { datos: context.estado.datos, updated_at: context.estado.updated_at };
  const b = [...context.mensajes_previos].reverse().find((m) => m.tipo === 'bot');
  return b ? { datos: b.metadata, updated_at: b.created_at } : undefined;
}

const soloConValor = (d: Record<string, any> | null | undefined): DatosEnvio =>
  Object.fromEntries(Object.entries(d || {}).filter(([, v]) => v != null && String(v).trim() !== '')) as DatosEnvio;

/**
 * Datos del domicilio que el cliente ya dio en esta conversación (últimas 48 h).
 * 16 dic (carrusel de Navidad): cuando Sofi contestaba o ajustaba el carrito en
 * medio de los datos, el paso se perdía y el cliente recibía la plantilla en
 * blanco otra vez ("Ya los envié"); dos ventas se fueron a un asesor o se perdieron.
 */
export function datosEnvioGuardados(context: BotContext): DatosEnvio {
  const prev = estadoPrevio(context);
  if (!prev?.datos) return {};
  const horas = prev.updated_at ? (Date.now() - new Date(prev.updated_at).getTime()) / 3_600_000 : 0;
  if (horas > 48) return {};
  return { ...soloConValor(prev.datos.datos_envio_guardados), ...soloConValor(prev.datos.pending_datos_envio) };
}

/**
 * Cada respuesta reemplaza el estado guardado: aquí los datos del domicilio
 * pasan de un paso al siguiente aunque la respuesta no los traiga. Si la
 * respuesta sí trae pending_datos_envio, esos mandan (ej. una dirección fuera
 * de la zona que se descartó).
 */
function conservarDatosEnvio(r: BotResponse, context: BotContext): BotResponse {
  if (!r.metadata) return r;
  const datos = r.metadata.pending_datos_envio ? soloConValor(r.metadata.pending_datos_envio) : datosEnvioGuardados(context);
  if (!Object.keys(datos).some((k) => k !== 'telefono')) return r;
  return { ...r, metadata: { ...r.metadata, datos_envio_guardados: datos } };
}

async function procesarMensajeBotBase(mensaje: string, contexto: BotContext): Promise<BotResponse> {
  const context = await conGorraRecibida(contexto);
  if (context.cliente.politicas_aceptadas) return procesarMensajeBotInterno(mensaje, context);

  const texto = mensaje.trim();
  if (esRechazoPoliticas(texto)) {
    return {
      texto: 'Entiendo 🙏 Sin tu autorización no podemos seguir atendiéndote por este chat. Si cambias de opinión, escribe *acepto* y seguimos. También puedes comprar directamente en https://tiendacommerkant.com.co',
      metadata: { awaiting: '' },
    };
  }
  // Ya vio el aviso (o el muro anterior de "Responde ACEPTO"): seguir escribiendo es aceptar.
  // El recordatorio de carrito de la tienda no cuenta como aviso.
  const yaAvisado = context.mensajes_previos.some((m) => m.tipo === 'bot' && !String(m.metadata?.evento || '').startsWith('carrito'));
  if (yaAvisado || esAceptacionPoliticas(texto)) {
    await actualizarCliente(context.cliente.id, { politicas_aceptadas: true });
    const aceptado: BotContext = { ...context, cliente: { ...context.cliente, politicas_aceptadas: true } };
    if (esSoloAceptacion(texto)) {
      // "Acepto" a secas: se responde lo que había escrito antes del muro, o se saluda
      const inicial = mensajeInicialPendiente(context);
      if (inicial) {
        const r = await procesarMensajeBotInterno(inicial, { ...aceptado, mensajes_previos: [] });
        return { ...r, texto: `✅ ¡Gracias por aceptar!\n\n${r.texto}` };
      }
      const nombre = primerNombre(context.cliente.nombre) ? ` ${primerNombre(context.cliente.nombre)}` : '';
      return {
        texto:
          `✅ ¡Gracias${nombre}! Soy Sofi, tu asesora de ventas 24/7 ✨\n\n` +
          `Cuéntame, ¿en qué te puedo ayudar hoy? Puedes preguntarme por cualquier producto, presupuesto de regalo, envíos o lo que necesites. 😊`,
        metadata: { awaiting: '' },
      };
    }
    return procesarMensajeBotInterno(mensaje, aceptado);
  }
  // Primer mensaje: se responde normal y al final va el aviso
  const r = await procesarMensajeBotInterno(mensaje, context);
  return { ...r, texto: `${r.texto}\n\n${AVISO_POLITICAS}`, metadata: { ...(r.metadata || {}), aviso_politicas: true } };
}

/**
 * La gorra de regalo es una por cliente (27 nov): si ya la recibió en un pedido
 * (tienda o chat), el bot no se la vuelve a prometer en los resúmenes. El
 * pedido del bot lo revisa de nuevo con Shopify al crearse (lib/pagos-bot.ts).
 */
async function conGorraRecibida(context: BotContext): Promise<BotContext> {
  if (context.gorra_recibida_en !== undefined) return context;
  try {
    const pedidos = await obtenerPedidosClienteShopify(context.cliente.telefono, context.cliente.id);
    return { ...context, gorra_recibida_en: pedidoConGorraRegistrado(pedidos || []) };
  } catch {
    return { ...context, gorra_recibida_en: null };
  }
}

/**
 * El carrito guardado se cobra al precio de HOY. Cada producto entra al carrito
 * con el precio de ese momento y antes se quedaba así para siempre: Ximena lo
 * armó el 30 nov en Black Week, volvió el 2 dic, preguntó si los valores
 * cambiaron, Sofi le dijo que no y pagó $157.684 con precios de oferta (#2885;
 * normal eran $174.800). Ahora, antes de responder, el carrito se compara con
 * el catálogo vigente (el mismo de la tienda, ver lib/precios-mercado.ts) y se
 * le avisa al cliente qué cambió.
 */
async function procesarMensajeBotInterno(mensaje: string, contexto: BotContext): Promise<BotResponse> {
  const context = sinCarritoViejo(mensaje, contexto);
  const vigente = await carritoAlPrecioDeHoy(mensaje, context);
  if (vigente.respuesta) return vigente.respuesta;
  const r = await procesarMensajeBotPaso(mensaje, vigente.context);
  // Si con esta respuesta el carrito se vació (canceló, o pasó a otro tema), no hay nada que avisar
  // (salvo que se vaciara porque lo que tenía ya no se vende: eso sí se le dice)
  const sigueElCarrito = vigente.sinProductos || (r.metadata?.pending_cart || []).length > 0;
  return vigente.aviso && sigueElCarrito ? { ...r, texto: `${vigente.aviso}\n\n${r.texto}` } : r;
}

/**
 * Tocó un producto de una difusión ("Pedir a Sofi: …") o de la tienda ("Me
 * interesa: …"): un carrito armado hace más de 6 horas no se mezcla con el
 * pedido nuevo. 16 dic: un set de copas de otro día apareció en el pedido del
 * estuche, con el aviso de "terminó la promoción", y la clienta pidió un asesor.
 */
function sinCarritoViejo(mensaje: string, context: BotContext): BotContext {
  if (!/^(pedir a sofi|me interesa)\s*:/i.test(mensaje.trim())) return context;
  const ultimoBot = context.estado ? null : [...context.mensajes_previos].reverse().find((m) => m.tipo === 'bot');
  const datos: Record<string, any> | null | undefined = context.estado ? context.estado.datos : ultimoBot?.metadata;
  if (!datos || !(datos.pending_cart || []).length) return context;
  const desde = context.estado ? context.estado.updated_at : ultimoBot?.created_at;
  const horas = desde ? (Date.now() - new Date(desde).getTime()) / 3_600_000 : Infinity;
  if (horas <= 6) return context;
  const limpio = { ...datos, awaiting: '', pending_cart: [] };
  return context.estado
    ? { ...context, estado: { ...context.estado, datos: limpio } }
    : { ...context, mensajes_previos: context.mensajes_previos.map((m) => (m === ultimoBot ? { ...m, metadata: limpio } : m)) };
}

export interface CambioDePrecio { titulo: string; antes: number; ahora: number }

/** El carrito con el precio vigente de cada producto (o de su botella, en los kits). */
export function carritoConPreciosVigentes(cart: CartItem[], productos: Producto[]): { cart: CartItem[]; cambios: CambioDePrecio[] } {
  const cambios: CambioDePrecio[] = [];
  const nuevo = cart.map((item) => {
    const producto = productos.find((p) => p.shopify_id === item.shopify_id);
    if (!producto) return item;
    const variante = varianteDe(producto, item.variant_id);
    // Un kit sin la botella identificada no tiene un precio cierto: se deja como está
    if (variantesDe(producto).length > 0 && !variante) return item;
    const precio = Number(variante ? variante.precio : producto.precio);
    if (!(precio > 0) || Math.abs(precio - item.precio) < 1) return item;
    cambios.push({ titulo: item.titulo, antes: item.precio, ahora: precio });
    return { ...item, precio };
  });
  return { cart: nuevo, cambios };
}

/**
 * Separa lo que ya no está en el catálogo (en borrador, archivado o borrado).
 * Las Papas MonteRojo salieron de la venta el 14 nov y siguieron en carritos
 * guardados: se cobraron el 21 dic en el #3055. Con el catálogo vacío (falló la
 * consulta) no se quita nada.
 */
export function carritoSinRetirados(cart: CartItem[], productos: Producto[]): { cart: CartItem[]; retirados: CartItem[] } {
  if (!productos.length) return { cart, retirados: [] };
  const activos = new Set(productos.map((p) => String(p.shopify_id)));
  return {
    cart: cart.filter((i) => activos.has(String(i.shopify_id))),
    retirados: cart.filter((i) => !activos.has(String(i.shopify_id))),
  };
}

/** "Precios actualizados en tu carrito": qué cambió y el total nuevo. */
export function avisoCambioDePrecios(cambios: CambioDePrecio[], cart: CartItem[]): string {
  const subieron = cambios.every((c) => c.ahora > c.antes);
  const { total, costoEnvio } = calcularTotalesCarrito(cart);
  return (
    `📢 *Precios actualizados en tu carrito*\n` +
    (subieron
      ? `Desde que lo armaste terminó la promoción y ${cambios.length > 1 ? 'estos productos volvieron' : 'este producto volvió'} a su precio normal:\n`
      : `Desde que lo armaste cambiaron algunos precios:\n`) +
    cambios.map((c) => `• ${c.titulo}: antes ${formatearPrecioCOP(c.antes)} → ahora *${formatearPrecioCOP(c.ahora)}*`).join('\n') +
    `\n*Nuevo total: ${formatearPrecioCOP(total)}*${costoEnvio === 0 ? ' (envío gratis)' : ` (con envío de ${formatearPrecioCOP(costoEnvio)})`}`
  );
}

async function carritoAlPrecioDeHoy(mensaje: string, context: BotContext): Promise<{ context: BotContext; aviso: string; respuesta?: BotResponse; sinProductos?: boolean }> {
  const ultimoBot = context.estado ? null : [...context.mensajes_previos].reverse().find((m) => m.tipo === 'bot');
  const datos: Record<string, any> | null | undefined = context.estado ? context.estado.datos : ultimoBot?.metadata;
  const cart: CartItem[] = datos?.pending_cart || [];
  if (!datos || cart.length === 0) return { context, aviso: '' };
  // Con un link de pago recién enviado el precio ya quedó fijado en Wompi: no se toca.
  // (Pasadas 6 h el paso vence, ver procesarMensajeBotPaso, y un pedido nuevo va al precio de hoy.)
  const desde = context.estado ? context.estado.updated_at : ultimoBot?.created_at;
  const horas = desde ? (Date.now() - new Date(desde).getTime()) / 3_600_000 : Infinity;
  if (datos.awaiting === 'link_enviado' && horas <= 6) return { context, aviso: '' };

  const catalogo = await obtenerProductosCache();
  const { cart: vendibles, retirados } = carritoSinRetirados(cart, catalogo);
  const { cart: nuevo, cambios } = carritoConPreciosVigentes(vendibles, catalogo);
  if (cambios.length === 0 && retirados.length === 0) return { context, aviso: '' };

  const { subtotal } = calcularTotalesCarrito(nuevo);
  const recoge = esRecogidaEnTienda(datos.pending_direccion);
  const costoEnvio = recoge || subtotal >= ENVIO_GRATIS_DESDE ? 0 : COSTO_ENVIO;
  const nuevosDatos: Record<string, any> = {
    ...datos,
    pending_cart: nuevo,
    ...(nuevo.length ? {} : { awaiting: '' }),
    // El resumen ya mostrado guardó sus totales: se recalculan con los precios nuevos
    ...(datos.pending_total ? { pending_subtotal: subtotal, pending_costo_envio: costoEnvio, pending_total: subtotal + costoEnvio } : {}),
  };
  const contexto: BotContext = context.estado
    ? { ...context, estado: { ...context.estado, datos: nuevosDatos } }
    : { ...context, mensajes_previos: context.mensajes_previos.map((m) => (m === ultimoBot ? { ...m, metadata: nuevosDatos } : m)) };
  const varios = retirados.length > 1;
  const avisoRetirados = retirados.length
    ? `😔 ${conY(retirados.map((i) => `*${i.titulo}*`))} ya no ${varios ? 'están disponibles' : 'está disponible'}, así que ${varios ? 'los' : 'lo'} quité de tu carrito.`
    : '';
  const aviso = [avisoRetirados, cambios.length ? avisoCambioDePrecios(cambios, nuevo) : ''].filter(Boolean).join('\n\n');
  // No quedó nada: si el carrito es de otro día no hace falta contárselo
  if (!nuevo.length) return { context: contexto, aviso: horas <= 6 ? aviso : '', sinProductos: true };

  // Iba a confirmar el resumen con los precios viejos: no se genera el link
  // con otro total sin que lo vea. Se muestra el resumen nuevo y se pregunta otra vez.
  if (datos.awaiting === 'confirmacion' && horas <= 6 && esConfirmacion(mensaje.trim().toLowerCase())) {
    return {
      context: contexto,
      aviso,
      respuesta: {
        texto: `${aviso}\n\n${textoCarritoResumen(nuevo, contexto)}\n\n¿Confirmamos el pedido ${cambios.length ? 'con estos precios' : 'así'}?\n*SI* para pagar | *NO* para cancelar`,
        metadata: { ...nuevosDatos, awaiting: 'confirmacion' },
      },
    };
  }
  return { context: contexto, aviso };
}

async function procesarMensajeBotPaso(
  mensaje: string,
  context: BotContext
): Promise<BotResponse> {
  const texto = mensaje.trim();
  const textoLower = texto.toLowerCase();

  // Leer estado actual del último mensaje bot
  // Estado de la conversación: el guardado en su tabla o, si no existe, el del
  // último mensaje del bot (los mensajes de asesores o recordatorios ya no lo borran)
  const ultimoBot = context.estado
    ? { metadata: context.estado.datos, created_at: context.estado.updated_at }
    : [...context.mensajes_previos].reverse().find((m) => m.tipo === 'bot');
  let awaiting: string = ultimoBot?.metadata?.awaiting || '';

  // Expirar flujos de checkout abandonados: si el último mensaje del bot es
  // viejo, no dejamos al cliente "atascado" en un menú. Entra fresco y lo
  // atiende Sofi de forma conversacional (el carrito se conserva para retomarlo).
  const ESTADOS_CHECKOUT = ['compra', 'variante', 'cantidad', 'carrito', 'tipo_entrega', 'recoger_sede', 'direccion', 'datos_envio', 'confirmacion', 'link_enviado', 'mayorista_sede', 'empresa_correo'];
  if (awaiting && ESTADOS_CHECKOUT.includes(awaiting) && ultimoBot?.created_at) {
    const horasInactivo = (Date.now() - new Date(ultimoBot.created_at).getTime()) / 3_600_000;
    if (horasInactivo > 6) awaiting = '';
  }

  const pendingProductId: string = ultimoBot?.metadata?.pending_product_id || '';
  // Botella ya elegida del producto pendiente (kits "Arma tu kit")
  const pendingVariantId: string | null = ultimoBot?.metadata?.pending_variant_id || null;
  // Cola de productos cuando el cliente pide varios a la vez ("una botella y una garrafa")
  const pendingQueue: string[] = ultimoBot?.metadata?.pending_queue || [];
  const pendingCantidad: number = ultimoBot?.metadata?.pending_cantidad || 1;
  const pendingDireccion: string = ultimoBot?.metadata?.pending_direccion || '';
  const pendingCart: CartItem[] = ultimoBot?.metadata?.pending_cart || [];
  const pendingTotal: number = ultimoBot?.metadata?.pending_total || 0;
  const pendingSubtotal: number = ultimoBot?.metadata?.pending_subtotal || 0;
  const pendingCostoEnvio: number = ultimoBot?.metadata?.pending_costo_envio || 0;

  // ── RESPUESTA AL RECORDATORIO DE CARRITO DE LA TIENDA ONLINE ─────
  // Antes de las políticas: solo le devolvemos el link de su propio carrito
  // (o su baja de publicidad), sin pedirle datos.
  if (recordatorioPendiente(context)) {
    if (esPedidoDeBaja(textoLower)) {
      await supabaseAdmin.from('clientes').update({ no_publicidad: true }).eq('id', context.cliente.id);
      return {
        texto: 'Listo ✅ No te enviaremos más mensajes promocionales. Si necesitas algo, escríbenos cuando quieras: aquí seguimos para ayudarte. 😊',
        metadata: { ...(context.estado?.datos || {}) },
      };
    }
    const r = respuestaRecordatorioCarrito(texto, context);
    if (r) return r;
  }

  // ── AVÍSAME DE LA HORA ROJA (botón de la tienda en Black Week) ─────
  // La conversación queda con la etiqueta "Hora Roja" para enviarle la
  // plantilla hora_roja_destapada solo a quien la pidió (CRM › Difusiones).
  // (La política de privacidad la maneja procesarMensajeBot: el aviso va en la primera respuesta.)
  if (esAvisoHoraRoja(texto)) {
    await etiquetarHoraRoja(context);
    // Pedir el aviso es aceptar ese mensaje, aunque antes hubiera pedido la baja
    await supabaseAdmin.from('clientes').update({ no_publicidad: false }).eq('id', context.cliente.id);
    return {
      texto: '¡Listo! 🔔 Te escribimos por aquí apenas se destape la oferta de La Hora Roja.\n\nMientras tanto, todas las ofertas de Black Week están en tiendacommerkant.com.co 🔥',
      metadata: { awaiting: '', pending_cart: pendingCart },
    };
  }

  // ── SEDE (solo conversaciones anteriores que quedaron en el menú de sedes) ──
  // Ya no se pregunta la sede al registrarse: bloqueaba a quien escribía desde
  // otra ciudad o preguntaba otra cosa (15 veces en 3 días). Si responde una
  // sede se guarda; si escribe otra cosa, se atiende normal.
  if (awaiting === 'sede') {
    // Por número (siempre, tolerando "3.", "3)" como responde la gente en
    // WhatsApp — antes exigía el dígito pelado) o, cuando el menú de sedes
    // está en pantalla, también por nombre hablado ("tesoro", "la de
    // Itagüí", "virtual"). En pruebas reales un usuario escribió "3." y el
    // bot no lo reconoció ni como número ni como nombre.
    const numeroSede = extraerNumeroOpcion(texto);
    let sedeElegida: string | undefined = numeroSede ? sedeDeRegistroPorNumero(numeroSede) : undefined;
    if (!sedeElegida && awaiting === 'sede') {
      if (/\b(virtual|domicilio|a domicilio|online|en l[ií]nea|a mi casa)\b/i.test(textoLower)) {
        sedeElegida = 'Virtual';
      } else {
        sedeElegida = encontrarSede(texto, SEDES_FISICAS)?.nombre;
      }
    }
    if (sedeElegida) {
      await actualizarCliente(context.cliente.id, { sede_preferida: sedeElegida });
      const nombre = primerNombre(context.cliente.nombre) ? ` ${primerNombre(context.cliente.nombre)}` : '';

      // Lo que escribió antes de aceptar las políticas (ej. una empresa que
      // cuenta de entrada qué necesita) se responde ya: antes se perdía y el
      // cliente tenía que volver a escribirlo todo.
      const inicial = mensajeInicialPendiente(context);
      if (inicial && USE_AI) {
        try {
          const r = await atenderConSofi(
            inicial,
            { ...context, cliente: { ...context.cliente, sede_preferida: sedeElegida }, mensajes_previos: [] },
            []
          );
          return { ...r, texto: `🏪 *Sede ${sedeElegida}* seleccionada. ¡Perfecto${nombre}! Soy Sofi ✨\n\n${r.texto}` };
        } catch (e: any) {
          console.error('[Bot] No se pudo responder el mensaje inicial:', e?.message);
        }
      }

      return {
        texto:
          `🏪 *Sede ${sedeElegida}* seleccionada. ¡Perfecto${nombre}!\n\n` +
          `Soy Sofi, tu asesora de ventas 24/7 ✨\n\n` +
          `Cuéntame, ¿en qué te puedo ayudar hoy? Puedes preguntarme por cualquier producto, presupuesto de regalo, envíos o lo que necesites. 😊`,
        metadata: { awaiting: '' },
      };
    }
  }

  // ── ENCUESTA DE SATISFACCIÓN (la envía el CRM al resolver un caso) ──
  if (awaiting === 'encuesta' || awaiting === 'encuesta_comentario') {
    const r = await responderEncuesta(texto, awaiting, context, ultimoBot?.metadata || {}, pendingCart);
    if (r) return r;
    awaiting = ''; // no era una respuesta a la encuesta: se atiende normal
  }

  // ── BAJA DE PUBLICIDAD: queda fuera de todas las difusiones ───────
  if (esPedidoDeBaja(textoLower)) {
    await supabaseAdmin.from('clientes').update({ no_publicidad: true }).eq('id', context.cliente.id);
    return {
      texto: 'Listo ✅ No te enviaremos más mensajes promocionales. Si necesitas algo, escríbenos cuando quieras: aquí seguimos para ayudarte. 😊',
      metadata: { awaiting: '', pending_cart: pendingCart },
    };
  }

  // ── CLIENTE MOLESTO: una persona lo atiende de inmediato ──────────
  // Insistir con el bot a alguien frustrado empeora la experiencia.
  if (esFrustracion(textoLower, context)) {
    return {
      texto: 'Lamento mucho la experiencia 🙏 Te paso ya mismo con una persona de nuestro equipo para ayudarte.',
      accion: 'transferir_a_asesor',
      metadata: { awaiting: '', pending_cart: pendingCart, motivo_transferencia: 'frustracion' },
    };
  }

  // ── CANCELAR siempre disponible ───────────────────────────────────
  // Frases claras de cancelación total. La cancelación conversacional más
  // suelta ("no quiero ese", "quítalo") la maneja cada estado de menú.
  // OJO: en 'carrito' preguntamos "¿algo más?", así que "no gracias"/"no quiero"
  // ahí significan "nada más" (finalizar), no cancelar el pedido. Igual en
  // 'cantidad' y 'compra': ahí "no gracias" es declinar ESE producto puntual
  // (sus propios manejadores ya preservan el resto del carrito) — antes este
  // check corría primero y borraba el carrito COMPLETO por error.
  const ESTADOS_NEGACION_LOCAL = ['carrito', 'cantidad', 'compra'];
  const cancelarAmbiguo = ESTADOS_NEGACION_LOCAL.includes(awaiting)
    ? /^(cancelar|cancel|salir|stop)$/i
    : /^(cancelar|cancel|no quiero|no gracias|salir|stop)$/i;
  if (cancelarAmbiguo.test(textoLower) ||
      (/cancela(r)?\s+(el\s+|mi\s+|la\s+)?(pedido|carrito|compra|todo|orden)/i.test(textoLower) && !cancelarEsPagar(textoLower))) {
    return {
      texto: '✅ Pedido cancelado. Cuando quieras, cuéntame qué necesitas y te ayudo. 😊',
      metadata: { awaiting: '', pending_cart: [] },
    };
  }

  // ── VER CARRITO: comando disponible en cualquier momento ──────────
  if (/^(carrito|mi carrito|ver carrito|ver pedido)$/i.test(textoLower)) {
    // Si estamos esperando cantidad, pedir primero el número
    if ((awaiting === 'cantidad' || awaiting === 'compra') && pendingProductId) {
      const productos = await obtenerProductosCache();
      const prod = productos.find((p) => p.shopify_id === pendingProductId);
      if (prod) {
        const titulo = tituloConVariante(prod.titulo, varianteDe(prod, pendingVariantId));
        return {
          texto: `¿Cuántas unidades de *${titulo}* quieres agregar? Escribe el número y luego puedes ver el carrito. 😊`,
          metadata: { awaiting: 'cantidad', pending_product_id: pendingProductId, pending_variant_id: pendingVariantId, pending_queue: pendingQueue, pending_cart: pendingCart },
        };
      }
    }
    if (pendingCart.length === 0) {
      return {
        texto: '🛒 Tu carrito está vacío. Cuéntame qué producto te interesa y te ayudo. 😊',
        metadata: { awaiting: '' },
      };
    }
    return respuestaCarrito(pendingCart, context);
  }

  // ── ESTADO DE PEDIDO: consulta Shopify en tiempo real ─────────────
  // Solo sin carrito activo (con carrito, "finalizar mi pedido" es pago, no consulta).
  // Si el bot le pidió el número de pedido y responde solo con dígitos, es ese número
  const pidioNumero = !!ultimoBot?.metadata?.pidio_numero_pedido && /^\s*#?\s*\d{3,6}\s*$/.test(texto);
  if (awaiting === '' && pendingCart.length === 0 && (esConsultaPedido(textoLower) || numeroDePedidoEn(texto) || pidioNumero)) {
    return await respuestaEstadoPedido(context, texto, pidioNumero);
  }

  // ── POR CAJA / POR MAYOR: nunca un precio unitario multiplicado ────
  // "¿En cuánto sale la caja x12 de 750?" → Sofi multiplicaba $55.360 × 12 y
  // cotizaba $664.320 cuando la caja vale $589.099. Los precios por caja y por
  // volumen los da el equipo de ventas: pasa a una persona sin cotizar.
  if (awaiting === '' && (esPedidoPorCaja(texto) || unidadesPedidas(texto) >= UNIDADES_MAYORISTA)) {
    return await respuestaPorVolumen(context, texto, pendingCart);
  }

  // ── PAGO CON CARRITO ACTIVO: interceptar ANTES de Sofi ────────────
  // IMPORTANTE: solo cuando awaiting === '' (sin estado activo).
  // Si hay un estado activo (compra/confirmacion/cantidad), la máquina de estados
  // lo maneja abajo. Sin esta condición, "SI" en confirmación se intercepta aqui.
  if (awaiting === '' && pendingCart.length > 0 && esIntencionPago(textoLower)) {
    return await iniciarEntrega(context, pendingCart);
  }

  // ── COMPRA DIRECTA: solo cuando hay alias ESPECÍFICO del banco de términos
  // No activar con búsquedas genéricas como "ron viejo" que pueden cogerse mal
  if (USE_AI && awaiting === '' && esIntencionCompra(textoLower)) {
    const tieneAliasEspecifico = ALIASES_PRODUCTO.some((a) =>
      a.palabrasClave.some((k) => incluyeTermino(textoLower, k))
    );
    if (tieneAliasEspecifico) {
      const productoDirecto = await detectarProducto(textoLower);
      if (productoDirecto && productoDirecto.inventario > 0) {
        const yaEnCarrito = pendingCart.find((i) => i.shopify_id === productoDirecto.shopify_id)?.cantidad || 0;
        return {
          texto: yaEnCarrito
            ? asegurarPreguntaCantidad('¡Perfecto!', productoDirecto.titulo, yaEnCarrito)
            : `¡Perfecto! ¿Cuántas unidades de *${productoDirecto.titulo}* quieres?\n\nEscribe el número (ej: *1*, *2*, *3*).`,
          metadata: {
            awaiting: 'cantidad',
            pending_product_id: productoDirecto.shopify_id,
            pending_cart: pendingCart,
          },
        };
      }
    }
    // Sin alias específico → Sofi pregunta cuál exactamente
  }

  // Un paso sin flujo (el menú de sedes o el muro de políticas de conversaciones
  // viejas, una encuesta que no respondió) no debe silenciar a Sofi: en la
  // auditoría "Precio" y "Estoy en Cali" recibían "Disculpa, no entendí bien".
  if (awaiting && !FLUJOS[awaiting]) awaiting = '';

  // ── SOFI IA: maneja toda conversación libre (sin estado de checkout activo)
  if (USE_AI && awaiting === '') {
    return await atenderConSofi(texto, context, pendingCart, pendingProductId, pendingCantidad, pendingVariantId);
  }

  // ── MÁQUINA DE ESTADOS: cada paso del cliente tiene su flujo (ver FLUJOS) ──
  const flujo = FLUJOS[awaiting];
  if (flujo) {
    const r = await flujo({
      texto, textoLower, awaiting, context, ultimoBot, pendingProductId, pendingVariantId, pendingQueue,
      pendingCantidad, pendingDireccion, pendingCart, pendingTotal, pendingSubtotal, pendingCostoEnvio,
    });
    if (r) return r;
  }

  // ── FLUJO NORMAL (sin estado pendiente) ───────────────────────
  if (esSaludo(textoLower)) return respuestaSaludo(context, pendingCart);
  if (esConsultaEnvio(textoLower)) return respuestaEnvio(pendingCart);

  if (/^(tienda|web|sitio|p[aá]gina|website|online|comprar online)$/i.test(textoLower)) {
    return {
      texto: `🌐 *Visita nuestra tienda online:*\nhttps://tiendacommerkant.com.co\n\nEncuentra todos nuestros productos, promociones y más. 🛍️`,
      metadata: { awaiting: '', pending_cart: pendingCart },
    };
  }

  if (esAgradecimiento(textoLower)) return respuestaAgradecimiento(pendingCart);

  // Detección de producto por nombre o alias del banco de términos
  const productoMatch = await detectarProducto(textoLower);
  if (productoMatch) return respuestaProducto(productoMatch, pendingCart);

  if (esIntencionCompra(textoLower)) {
    if (USE_AI) return await procesarMensajeSofi(texto, context, pendingCart);
    return {
      texto: '¿Qué producto te gustaría comprar? Cuéntame el nombre o para qué ocasión es y te recomiendo. 😊',
      metadata: { awaiting: '', pending_cart: pendingCart },
    };
  }

  return respuestaDefault(pendingCart);
}

// ═══════════════════════════════════════════════════════════════════
// FLUJOS: un paso de la conversación por función
// ═══════════════════════════════════════════════════════════════════

/** Lo que cada flujo sabe del mensaje y del estado de la conversación. */
interface PasoBot {
  texto: string;
  textoLower: string;
  awaiting: string;
  context: BotContext;
  ultimoBot: { metadata?: Record<string, any> | null; created_at?: string } | undefined;
  pendingProductId: string;
  pendingVariantId: string | null;
  pendingQueue: string[];
  pendingCantidad: number;
  pendingDireccion: string;
  pendingCart: CartItem[];
  pendingTotal: number;
  pendingSubtotal: number;
  pendingCostoEnvio: number;
}

/**
 * Estado de conversaciones anteriores al cambio, que quedaron esperando el
 * correo: ahora cualquier respuesta las pasa a una persona del equipo.
 */
async function flujoEmpresaCorreo(e: PasoBot): Promise<BotResponse | null> {
  return await respuestaEmpresarial(e.context, e.texto, e.pendingCart);
}

/**
 * Estado: kit "Arma tu kit" esperando con cuál botella lo quiere
 */
async function flujoVariante(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, awaiting, context, pendingProductId, pendingQueue, pendingCart } = e;
  const productos = await obtenerProductosCache();
  const producto = productos.find((p) => p.shopify_id === pendingProductId);
  if (!producto) return respuestaDefault(pendingCart);
  const metaVariante = { awaiting: 'variante', pending_product_id: pendingProductId, pending_queue: pendingQueue, pending_cart: pendingCart };
  const pregunta = preguntaVariante(producto, formatearPrecioCOP);

  const variante = resolverVariante(producto, texto, { permitirNumero: true });
  if (variante) {
    if (variante.inventario <= 0) {
      return { texto: `La botella *${variante.titulo}* está agotada para este kit 😕\n\n${pregunta}`, metadata: metaVariante };
    }
    return pedirCantidad(producto, variante, pendingQueue, pendingCart, '¡Buena elección! 🙌');
  }

  if (esNegacion(textoLower) || /cancelar|otro producto|no quiero ese|cambiar/i.test(textoLower)) {
    return {
      texto: '¡Sin problema! Cuéntame qué producto te interesa. 😊',
      metadata: { awaiting: '', pending_cart: pendingCart },
    };
  }

  // No eligió botella (hizo una pregunta, pidió la foto, cambió de producto):
  // Sofi responde y, si sigue con el mismo kit, se le vuelve a preguntar.
  if (USE_AI) {
    try {
      const r = await procesarMensajeSofi(texto, context, pendingCart);
      const accion = (r as any).accion;
      if (accion === 'transferir_a_asesor') return r;
      const volumen = await derivacionVolumen(r, context, texto, pendingCart);
      if (volumen) return volumen;
      const ajuste = await aplicarAjusteCarrito(r, pendingCart, context);
      if (ajuste) return ajuste;
      const cierre = await checkoutDesdeSofi(r, pendingCart, '', 1, null, context);
      if (cierre) return cierre;
      // Eligió la botella con otras palabras u otro producto: ese flujo ya quedó armado
      if (r.metadata?.awaiting === 'cantidad' || r.metadata?.awaiting === 'variante') return r;
      if (accion === 'enviar_foto') {
        return { ...r, texto: `${r.texto}\n\n${pregunta}`, metadata: { ...r.metadata, ...metaVariante } };
      }
      if (r.texto?.trim()) return { texto: `${r.texto}\n\n${pregunta}`, metadata: metaVariante };
    } catch (e: any) {
      console.error('[Bot] Sofi falló en estado variante, uso respuesta fija:', e?.message);
    }
  }
  return { texto: pregunta, metadata: metaVariante };
  return null;
}

/**
 * Estado de conversaciones anteriores al cambio, que quedaron esperando la sede
 * mayorista: ahora pasan a una persona por esta misma línea.
 */
async function flujoMayoristaSede(e: PasoBot): Promise<BotResponse | null> {
  return await respuestaMayorista(e.context, e.ultimoBot?.metadata?.pending_mayorista_mensaje || e.texto, e.pendingCart);
}

/**
 * Estado: esperando confirmación de compra (sí/no)
 * Sofi ahora va directo a 'cantidad', pero 'compra' sigue como fallback
 */
async function flujoCompra(e: PasoBot): Promise<BotResponse | null> {
  const { textoLower, pendingProductId, pendingCart } = e;
  if (esNegacion(textoLower)) {
    return {
      texto: pendingCart.length > 0
        ? `¡Sin problema! 😊\n\n${textoCarritoResumen(pendingCart, e.context)}\n\nEscribe *pagar* para finalizar o cuéntame qué más necesitas.`
        : '¡Sin problema! 😊 Cuéntame qué más necesitas o pregúntame por otro producto.',
      metadata: { awaiting: pendingCart.length > 0 ? 'carrito' : '', pending_cart: pendingCart },
    };
  }
  // Cualquier respuesta afirmativa o número → ir directo a cantidad
  const productos = await obtenerProductosCache();
  const producto = productos.find((p) => p.shopify_id === pendingProductId);
  if (!producto) return respuestaDefault(pendingCart);
  return {
    texto: `¿Cuántas unidades de *${producto.titulo}* quieres?\n\nEscribe el número (ej: *1*, *2*, *3*).`,
    metadata: {
      awaiting: 'cantidad',
      pending_product_id: producto.shopify_id,
      pending_cart: pendingCart,
    },
  };
  return null;
}

/**
 * Estado: esperando cantidad
 */
async function flujoCantidad(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, awaiting, context, pendingProductId, pendingVariantId, pendingQueue, pendingCart } = e;
  // "una y una" → [1,1]: si pidió varios productos, aplica cantidades en orden
  const cantidades = extraerCantidades(texto);
  // "un/una/uno" también son artículos, no solo números ("un asesor", "una
  // pregunta"). Sin este filtro, "quiero hablar con un asesor humano" se leía
  // como cantidad=1 y el producto pendiente se agregaba solo al carrito, sin
  // que el cliente lo confirmara, en vez de transferir a un asesor.
  const noEsCantidad = /\b(asesor(a)?|humano|humana|persona|agente|representante|encargado|alguien|pregunta|duda|momento|descuento|problema|foto|fotos|imagen|imagenes|imágenes|catalogo|catálogo)\b/i.test(texto);
  // Una dirección o un texto largo con números no es una cantidad: en la
  // auditoría "Calle 45 F # 77-68 oficina 202" en este paso leyó 45 unidades y
  // pasó al cliente a ventas al por mayor.
  const pareceDireccion = /(\bcalle\b|\bcll\b|\bcarrera\b|\bcra\b|\bcr\b|\bcl\b|\bavenida\b|\bav\b|\btransversal\b|\bdiagonal\b|\bcircular\b|#|n[°º]|\bno\.\s*\d|\boficina\b|\bofic\b|\bapto\b|\bapartamento\b|\btorre\b|\bpiso\b|\bbarrio\b|\bkm\b|\bmanzana\b|\bmz\b|\bcasa\b|\blocal\b|\bbloque\b|\binterior\b)/i.test(texto);
  const textoCorto = texto.trim().split(/\s+/).length <= 6 && cantidades.length === 1;
  const cantidad = noEsCantidad || pareceDireccion || !textoCorto ? null : (cantidades[0] ?? null);
  if (pareceDireccion && !noEsCantidad) {
    return {
      texto: `📍 Esa dirección la usamos al final para el envío. Primero dime: ¿cuántas unidades quieres? Escribe el número (ej: *1*, *2*, *3*).`,
      metadata: { awaiting: 'cantidad', pending_product_id: pendingProductId, pending_variant_id: pendingVariantId, pending_queue: pendingQueue, pending_cart: pendingCart },
    };
  }

  // "Una caja" o 12 unidades en adelante: precio por mayor, lo da el equipo
  // (empresarial si la conversación ya lo es, si no mayorista)
  if (esPedidoPorCaja(texto)) return await respuestaPorVolumen(context, texto, pendingCart);
  if (cantidad && cantidad >= UNIDADES_MAYORISTA) {
    return await respuestaPorVolumen(context, `Quiero ${cantidad} unidades`, pendingCart);
  }

  if (cantidad && cantidad > 0 && cantidad <= 12) {
    const productos = await obtenerProductosCache();
    const producto = productos.find((p) => p.shopify_id === pendingProductId);
    if (!producto) return respuestaDefault(pendingCart);

    // Un kit sin botella elegida no tiene precio cierto: primero la botella
    const variante = varianteDe(producto, pendingVariantId);
    if (variantesDe(producto).length > 0 && !variante) {
      return {
        texto: preguntaVariante(producto, formatearPrecioCOP),
        metadata: { awaiting: 'variante', pending_product_id: pendingProductId, pending_queue: pendingQueue, pending_cart: pendingCart },
      };
    }

    const disponible = variante ? variante.inventario : producto.inventario;
    if (disponible < cantidad) {
      return {
        texto: `⚠️ Solo tenemos *${disponible}* unidades disponibles.\n\n¿Cuántas quieres? (máximo ${disponible})`,
        metadata: { awaiting: 'cantidad', pending_product_id: pendingProductId, pending_variant_id: pendingVariantId, pending_queue: pendingQueue, pending_cart: pendingCart },
      };
    }

    // Black Week: hasta LIMITE_UNIDADES al día por cliente (lib/limite-diario.ts).
    // Si pide más de lo que le queda hoy, se le deja lo permitido y se le explica.
    let cantidadFinal = cantidad;
    let avisoLimite = '';
    if (limiteActivo()) {
      const compradas = await unidadesCompradasHoy({ id: context.cliente.id, telefono: context.cliente.telefono, email: context.cliente.email }).catch(() => 0);
      const otros = unidadesCarrito(pendingCart.filter((i) => !mismoItem(i, producto.shopify_id, variante?.id)));
      const permitidas = Math.max(0, LIMITE_UNIDADES - compradas - otros);
      if (permitidas === 0) {
        return { texto: textoLimite(compradas, otros), metadata: { awaiting: pendingCart.length ? 'carrito' : '', pending_cart: pendingCart } };
      }
      if (cantidad > permitidas) {
        cantidadFinal = permitidas;
        avisoLimite = `🛑 En Black Week cada cliente puede comprar hasta *${LIMITE_UNIDADES} unidades al día*, así que te dejé *${permitidas}*.\n\n`;
      }
    }
    const conAviso = (r: BotResponse): BotResponse => (avisoLimite ? { ...r, texto: avisoLimite + r.texto } : r);

    let updatedCart = ponerEnCarrito(pendingCart, producto, cantidadFinal, variante);

    // Quedan productos en cola (el cliente pidió varios a la vez)
    if (pendingQueue.length > 0) {
      const sig = decodificarPendiente(pendingQueue[0]);
      const restoCola = pendingQueue.slice(1);
      const siguiente = productos.find((p) => p.shopify_id === sig.productoId);

      if (siguiente) {
        // Si ya dio todas las cantidades de una ("una y una"), aplicarlas sin
        // volver a preguntar (salvo que el siguiente sea un kit sin botella)
        const varSiguiente = varianteDe(siguiente, sig.varianteId);
        const faltaBotella = variantesDe(siguiente).length > 0 && !varSiguiente;
        const dispSiguiente = varSiguiente ? varSiguiente.inventario : siguiente.inventario;
        const cantSiguiente = cantidades[1];
        if (!faltaBotella && cantSiguiente && cantSiguiente > 0 && cantSiguiente <= 12 && dispSiguiente >= cantSiguiente) {
          updatedCart = ponerEnCarrito(updatedCart, siguiente, cantSiguiente, varSiguiente);
          // Continuar con el resto de la cola, si queda
          const resto = pedirSiguienteDeCola(productos, restoCola, updatedCart, '¡Listo!');
          return conAviso(resto || respuestaCarrito(updatedCart, context));
        }

        const intro = `¡Listo! Agregué *${tituloConVariante(producto.titulo, variante)}* ×${cantidadFinal}.`;
        const resto = pedirSiguienteDeCola(productos, pendingQueue, updatedCart, intro);
        if (resto) return conAviso(resto);
      }
    }

    return conAviso(respuestaCarrito(updatedCart, context));
  }

  // No es un número — si quiere cancelar o cambiar, resetear
  if (esNegacion(textoLower) || /cancelar|otro producto|no quiero ese|cambiar/i.test(textoLower)) {
    return {
      texto: '¡Sin problema! Cuéntame qué producto te interesa. 😊',
      metadata: { awaiting: '', pending_cart: pendingCart },
    };
  }

  const productos2 = await obtenerProductosCache();
  const prod2 = productos2.find((p) => p.shopify_id === pendingProductId);
  const nombreProd = prod2 ? tituloConVariante(prod2.titulo, varianteDe(prod2, pendingVariantId)) : 'ese producto';
  const yaEnCarritoPend = pendingCart.find((i) => mismoItem(i, pendingProductId, pendingVariantId))?.cantidad || 0;
  const metaCantidad = { awaiting: 'cantidad', pending_product_id: pendingProductId, pending_variant_id: pendingVariantId, pending_queue: pendingQueue, pending_cart: pendingCart };

  // No es un número: el cliente hizo una pregunta ("¿tengo descuento?", "¿hacen envío?").
  // Repetir el mismo "escribe solo el número" en bucle lo dejaba sin respuesta
  // (hallazgo QA), así que Sofi contesta la duda y la cantidad sigue pendiente.
  if (USE_AI) {
    try {
      const r = await procesarMensajeSofi(texto, context, pendingCart);
      const accion = (r as any).accion;
      const volumen = await derivacionVolumen(r, context, texto, pendingCart);
      if (volumen) return volumen;
      if (accion === 'transferir_a_asesor') return r;
      const ajuste = await aplicarAjusteCarrito(r, pendingCart, context);
      if (ajuste) return ajuste;
      // Pidió foto del producto: se manda la imagen real y se sigue pidiendo
      // la cantidad del MISMO producto pendiente (no el que Sofi haya resuelto,
      // por si el cliente solo preguntó por la foto sin cambiar de producto).
      if (accion === 'enviar_foto') {
        return {
          ...r,
          texto: asegurarPreguntaCantidad(r.texto, nombreProd, yaEnCarritoPend),
          metadata: { ...r.metadata, ...metaCantidad },
        };
      }
      // Con carrito armado, "quiero pagar" cierra la compra (sin sumar el producto pendiente)
      const cierre = await checkoutDesdeSofi(r, pendingCart, '', 1, null, context);
      if (cierre) return cierre;
      // Cambió de producto ("mejor el de 375ml"): Sofi ya dejó la cantidad (o
      // la botella, si es un kit) de ESE producto pendiente
      if ((r.metadata?.awaiting === 'cantidad' || r.metadata?.awaiting === 'variante') && r.metadata?.pending_product_id) {
        return { ...r, metadata: { ...r.metadata, pending_cart: r.metadata.pending_cart ?? pendingCart } };
      }
      // Solo aclaró una duda: se conserva el producto y se vuelve a pedir la cantidad
      if (r.texto?.trim()) {
        return { texto: asegurarPreguntaCantidad(r.texto, nombreProd, yaEnCarritoPend), metadata: metaCantidad };
      }
    } catch (e: any) {
      console.error('[Bot] Sofi falló en estado cantidad, uso respuesta fija:', e?.message);
    }
  }
  return {
    texto: `¿Cuántas unidades de *${nombreProd}* quieres?\n\nEscribe solo el número (ej: *1*, *2*, *3*). Si quieres otro producto escribe *cancelar*.`,
    metadata: metaCantidad,
  };
  return null;
}

/**
 * Estado: carrito mostrado — atención conversacional (sin menús de opciones)
 */
async function flujoCarrito(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, context, pendingProductId, pendingCantidad, pendingCart } = e;
  // 1) "Nada más" → finalizar. Va PRIMERO porque aquí preguntamos "¿algo más?",
  //    así que "no", "no gracias" o "no quiero nada" significan cerrar el pedido.
  const nadaMas = /^(no|nop|no gracias|no quiero( nada)?( m[aá]s)?|nada m[aá]s|ya no|eso es todo|es todo|as[ií] est[aá] bien|ya est[aá]|listo as[ií])$/i.test(texto.trim());
  if (
    nadaMas ||
    esConfirmacion(textoLower) ||
    /(pagar|pago|finalizar|finalicemos|finaliza|proceder|checkout|cerrar|terminar|termina|nada m[aá]s|eso es todo)/i.test(textoLower)
  ) {
    return await iniciarEntrega(context, pendingCart);
  }
  // 2) Se arrepintió / quiere quitar algo
  if (esCancelacion(textoLower)) {
    // "cancela todo" / "todo" → vaciar sin preguntar
    const quiereTodo = /(todo|el pedido completo|la compra|el carrito)/i.test(textoLower);
    if (quiereTodo) {
      return {
        texto: 'Listo, cancelé el pedido completo 😊\n\nCuando quieras retomamos, cuéntame qué necesitas.',
        metadata: { awaiting: '', pending_cart: [] },
      };
    }

    // ¿Nombró un producto puntual del carrito? → quitar solo ese
    const prodMencionado = await detectarProducto(textoLower);
    if (prodMencionado && pendingCart.some((i) => i.shopify_id === prodMencionado.shopify_id)) {
      const nuevoCart = pendingCart.filter((i) => i.shopify_id !== prodMencionado.shopify_id);
      if (nuevoCart.length === 0) {
        return {
          texto: `Listo, quité *${prodMencionado.titulo}* 👌\n\nCuéntame qué estás buscando y te ayudo a encontrar algo que te guste. 😊`,
          metadata: { awaiting: '', pending_cart: [] },
        };
      }
      const r = respuestaCarrito(nuevoCart, context);
      return { ...r, texto: `Listo, quité *${prodMencionado.titulo}* 👌\n\n${r.texto}` };
    }

    // Varios productos y no dijo cuál → preguntamos en vez de borrar todo
    if (pendingCart.length > 1) {
      return {
        texto: `Claro 😊 ¿Quieres que quite algún producto en particular o prefieres que cancelemos todo el pedido?`,
        metadata: { awaiting: 'carrito', pending_cart: pendingCart },
      };
    }

    return {
      texto: 'Listo, sin problema 😊 Te quité el pedido.\n\nCuéntame qué estás buscando y con gusto te ayudo a encontrar algo que te guste.',
      metadata: { awaiting: '', pending_cart: [] },
    };
  }
  // 3) Quiere añadir algo más
  if (/(agregar|agrego|añadir|a[ñn]ado|sumar|seguir|otro|otra|algo m[aá]s|una cosa m[aá]s|tambi[eé]n quiero|ver m[aá]s)/i.test(textoLower)) {
    return {
      texto: '¡Claro! Cuéntame qué más te gustaría llevar. 😊',
      metadata: { awaiting: '', pending_cart: pendingCart },
    };
  }
  // 4) Cualquier otra cosa (una pregunta, otro producto...) → que la atienda Sofi.
  //    Si Sofi entiende que quiere cerrar, arranca el checkout de verdad.
  if (USE_AI) {
    const r = await procesarMensajeSofi(texto, context, pendingCart);
    const cierre = await checkoutDesdeSofi(r, pendingCart, pendingProductId, pendingCantidad, null, context);
    if (cierre) return cierre;
    const ajuste = await aplicarAjusteCarrito(r, pendingCart, context);
    if (ajuste) return ajuste;
    const volumen = await derivacionVolumen(r, context, texto, pendingCart);
    if (volumen) return volumen;
    return r;
  }
  return respuestaCarrito(pendingCart, context);
  return null;
}

/**
 * Estado: elegir tipo de entrega (domicilio o recoger en tienda)
 */
async function flujoTipoEntrega(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, awaiting, context, pendingCart } = e;
  if (esCancelacion(textoLower)) {
    return {
      texto: '✅ Listo, cancelé tu pedido. Cuando quieras seguimos. 😊',
      metadata: { awaiting: '', pending_cart: [] },
    };
  }
  // Número de opción tolerando puntuación ("1.", "2)") — igual que en sedes
  const numeroEntrega = extraerNumeroOpcion(texto);
  const soloDomicilio = !recogerEnTiendaActivo();
  // Recoger en tienda (se evalúa primero: "paso por él" es más específico)
  if (numeroEntrega === '2' || /(recoger|recojo|recoge|recogerlo|paso por|pasar por|paso a|retiro|retirar|en tienda|en la tienda|tienda f[ií]sica|f[ií]sica|recogida|voy por)/i.test(textoLower)) {
    return soloDomicilio ? avisoSoloDomicilio(context, pendingCart) : preguntarSedeRecogida(pendingCart);
  }
  // "¿Puedo pagar contra entrega?" es una pregunta de pago, no la elección del
  // domicilio (antes "entrega" le mandaba la plantilla de datos). Como con el
  // link de pago: la atiende un asesor, que puede darle otra opción.
  if (/(contra ?entrega|pag(ar|o) al recibir|en efectivo|efectivo|transferencia|consignaci[oó]n|consignar|dat[aá]fono)/i.test(textoLower)) {
    return {
      texto: 'Entiendo 🙌 Te paso con un asesor de Tienda Commerk para ayudarte con el pago y ver la mejor opción para ti. Te escribe por aquí mismo.',
      accion: 'transferir_a_asesor',
      metadata: { awaiting: '', pending_cart: pendingCart, motivo_transferencia: 'pago' },
    };
  }
  // Domicilio: se piden los datos de envío con la plantilla del equipo
  if (numeroEntrega === '1' || /(domicilio|env[ií]o|env[ií]en|env[ií]ar|env[ií]amelo|mandar|m[aá]ndamelo|a mi casa|a casa|entrega|que llegue)/i.test(textoLower)) {
    return pedirDatosEnvio(context, pendingCart);
  }
  // No quedó claro (ej. "¿cuánto vale el envío?") → Sofi resuelve la duda,
  // pero seguimos esperando la elección de entrega.
  if (USE_AI) {
    const r = await procesarMensajeSofi(texto, context, pendingCart);
    const ajuste = await aplicarAjusteCarrito(r, pendingCart, context);
    if (ajuste) return ajuste;
    if (!r.accion && !r.metadata?.awaiting) {
      if (soloDomicilio) {
        const datos = await pedirDatosEnvio(context, pendingCart);
        return { ...datos, texto: `${r.texto}\n\n${datos.texto}` };
      }
      return {
        texto: `${r.texto}\n\n¿Entonces te lo enviamos a domicilio o lo recoges en tienda?`,
        metadata: { awaiting: 'tipo_entrega', pending_cart: pendingCart },
      };
    }
    return r;
  }
  return soloDomicilio ? pedirDatosEnvio(context, pendingCart) : preguntarTipoEntrega(pendingCart);
}

/**
 * Estado: elegir sede para recoger en tienda
 */
async function flujoRecogerSede(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, pendingProductId, pendingVariantId, pendingCantidad, pendingCart } = e;
  if (esCancelacion(textoLower)) {
    return {
      texto: '✅ Listo, cancelé tu pedido. Cuando quieras seguimos. 😊',
      metadata: { awaiting: '', pending_cart: [] },
    };
  }
  if (!recogerEnTiendaActivo()) return avisoSoloDomicilio(e.context, pendingCart);
  const sede = encontrarSede(texto, SEDES_FISICAS);
  if (!sede) {
    return preguntarSedeRecogida(pendingCart);
  }

  let cart = pendingCart;
  if (cart.length === 0) cart = await carritoDesdePendiente(pendingProductId, pendingVariantId, pendingCantidad);
  if (cart.length === 0) return respuestaDefault();

  // Recoger en tienda = SIN costo de envío
  const subtotal = cart.reduce((s, item) => s + item.precio * item.cantidad, 0);
  const costoEnvio = 0;
  const total = subtotal;

  let resumen = `🛒 *RESUMEN DE TU PEDIDO*\n\n`;
  cart.forEach((item) => {
    resumen += `${asignarEmojiProducto(item.titulo)} *${item.titulo}*\n`;
    resumen += `  ${item.cantidad} ud × ${formatearPrecioCOP(item.precio)} = *${formatearPrecioCOP(item.precio * item.cantidad)}*\n\n`;
  });
  resumen += `─────────────────────\n`;
  resumen += `Subtotal: ${formatearPrecioCOP(subtotal)}\n`;
  const regalo = lineaRegalo(subtotal, e.context.gorra_recibida_en);
  if (regalo) resumen += `${regalo}\n`;
  resumen += `Entrega: 🏪 *Recoges en ${sede.nombre}*\n`;
  resumen += `*TOTAL: ${formatearPrecioCOP(total)}*\n\n`;
  resumen += `¿Confirmamos el pedido?\n*SI* para pagar | *NO* para cancelar`;

  return {
    texto: resumen,
    metadata: {
      awaiting: 'confirmacion',
      pending_cart: cart,
      pending_direccion: `${PREFIJO_RECOGIDA}${sede.nombre}`,
      pending_subtotal: subtotal,
      pending_costo_envio: costoEnvio,
      pending_total: total,
    },
  };
  return null;
}

/**
 * Plantilla de datos del domicilio: la misma que el equipo mandaba a mano.
 * El teléfono se deja con el del WhatsApp; si el cliente da otro, se usa ese.
 */
async function pedirDatosEnvio(context: BotContext, cart: CartItem[], previos: DatosEnvio = {}): Promise<BotResponse> {
  // Lo que ya dio en esta conversación no se vuelve a pedir
  const datos: DatosEnvio = { ...datosEnvioGuardados(context), ...soloConValor(previos) };
  const telefono = telefonoDeWhatsApp(context.cliente.telefono);
  if (!datos.telefono && telefono) datos.telefono = telefono;
  if (Object.keys(datos).some((k) => k !== 'telefono')) {
    if (!camposFaltantes(datos).length) {
      // Ya están todos: directo al resumen para confirmar (ahí puede corregir un dato)
      const r = await completarDatosEnvio(datos, pasoDeEntrega(context, cart));
      return { ...r, texto: `📦 ¡Perfecto! Ya tengo tus datos de envío 🙌\n\n${r.texto}` };
    }
    return {
      texto: `📦 ¡Perfecto! Ya tengo parte de tus datos 🙌 ${textoFaltantes(datos)}\n\n🚚 Hacemos domicilio en: ${COBERTURA_ENVIOS.join(', ')}. Llega en ${TIEMPO_ENTREGA}.`,
      metadata: { awaiting: 'datos_envio', pending_cart: cart, pending_datos_envio: datos },
    };
  }
  return {
    texto:
      `📦 ¡Perfecto! Para enviarte el pedido, por favor indícame estos datos 🥃\n\n` +
      `${lineasCampos(CAMPOS_PEDIDOS)}\n\n` +
      `_Puedes copiar este mensaje y llenarlo._\n` +
      `🚚 Hacemos domicilio en: ${COBERTURA_ENVIOS.join(', ')}. Llega en ${TIEMPO_ENTREGA}.`,
    metadata: { awaiting: 'datos_envio', pending_cart: cart, pending_datos_envio: datos },
  };
}

/** Paso mínimo para completarDatosEnvio cuando se llega desde el carrito (no desde datos_envio). */
function pasoDeEntrega(context: BotContext, cart: CartItem[]): PasoBot {
  return {
    texto: '', textoLower: '', awaiting: 'datos_envio', context, ultimoBot: undefined,
    pendingProductId: '', pendingVariantId: null, pendingQueue: [], pendingCantidad: 1, pendingDireccion: '',
    pendingCart: cart, pendingTotal: 0, pendingSubtotal: 0, pendingCostoEnvio: 0,
  };
}

/** "Me falta: …" con solo los campos que no ha dado. */
function textoFaltantes(datos: DatosEnvio): string {
  const faltan = camposFaltantes(datos);
  return `Para enviarte el pedido me falta${faltan.length > 1 ? 'n estos datos' : ' este dato'}:\n\n${lineasCampos(faltan)}`;
}

/**
 * Con los datos que hay: pide lo que falte, valida la zona y, si todo está,
 * muestra el resumen para confirmar. También lo usa la corrección de un dato
 * desde el resumen.
 */
async function completarDatosEnvio(datosIniciales: DatosEnvio, e: PasoBot): Promise<BotResponse> {
  const { pendingProductId, pendingVariantId, pendingCantidad, pendingCart } = e;
  let datos = datosIniciales;
  const metaDatos = { awaiting: 'datos_envio', pending_cart: pendingCart, pending_datos_envio: datos };

  // Validar la zona ANTES del resumen y del link de pago. Antes cualquier
  // dirección pasaba (ej. Guarne): se generaba el link, el cliente pagaba y
  // solo después, si preguntaba, se le decía que no llegamos hasta allá. Se
  // revisa apenas llega la dirección, sin esperar a que dé los demás datos.
  const zona = COBERTURA_ENVIOS.join(', ');
  const cobertura = datos.direccion ? evaluarCobertura(direccionCompleta(datos), COBERTURA_ENVIOS) : { estado: 'desconocido' as const };
  if (cobertura.estado !== 'fuera' && camposFaltantes(datos).length) {
    const nombre = primerNombre(datos.nombre);
    return { texto: `¡Gracias${nombre ? `, ${nombre}` : ''}! 🙌 ${textoFaltantes(datos)}`, metadata: metaDatos };
  }
  if (cobertura.estado === 'fuera') {
    const { direccion: _d, barrio: _b, municipio: _m, ...sinDireccion } = datos;
    return {
      texto:
        `😕 Por ahora no hacemos domicilio a *${cobertura.municipio}*.\n\n` +
        `El domicilio llega a: ${zona}.\n\n` +
        (recogerEnTiendaActivo()
          ? `Puedes escribirme una dirección dentro de esa zona con su barrio, o recoger tu pedido en una de nuestras tiendas — escribe *recoger*. 🏪`
          : `Si tienes una dirección dentro de esa zona, escríbemela con su barrio y te lo enviamos gratis. 🛵`),
      metadata: { ...metaDatos, pending_datos_envio: sinDireccion },
    };
  }
  if (cobertura.estado === 'desconocido') {
    return {
      texto: `📍 ¿En qué municipio queda *${direccionCompleta(datos)}*? Hacemos domicilio en ${zona}.`,
      metadata: { ...metaDatos, pending_pide_municipio: true },
    };
  }
  if (!datos.municipio) datos = { ...datos, municipio: cobertura.municipio };
  const direccion = direccionCompleta(datos);

  let cart = pendingCart;
  if (cart.length === 0) cart = await carritoDesdePendiente(pendingProductId, pendingVariantId, pendingCantidad);
  if (cart.length === 0) return respuestaDefault();

  const subtotal = cart.reduce((s, item) => s + item.precio * item.cantidad, 0);
  const costoEnvio = subtotal >= ENVIO_GRATIS_DESDE ? 0 : COSTO_ENVIO;
  const total = subtotal + costoEnvio;

  let resumen = `🛒 *RESUMEN DE TU PEDIDO*\n\n`;
  cart.forEach((item) => {
    resumen += `${asignarEmojiProducto(item.titulo)} *${item.titulo}*\n`;
    resumen += `  ${item.cantidad} ud × ${formatearPrecioCOP(item.precio)} = *${formatearPrecioCOP(item.precio * item.cantidad)}*\n\n`;
  });
  resumen += `─────────────────────\n`;
  resumen += `Subtotal: ${formatearPrecioCOP(subtotal)}\n`;
  const regalo = lineaRegalo(subtotal, e.context.gorra_recibida_en);
  if (regalo) resumen += `${regalo}\n`;
  resumen += costoEnvio === 0
    ? `Envío: 🎁 *GRATIS*\n`
    : `Envío: ${formatearPrecioCOP(costoEnvio)} _(gratis desde ${formatearPrecioCOP(ENVIO_GRATIS_DESDE)})_\n`;
  resumen += `*TOTAL: ${formatearPrecioCOP(total)}*\n\n`;
  resumen += `${resumenDatosEnvio(datos)}\n`;
  resumen += `🚚 Llega en ${TIEMPO_ENTREGA} después de confirmar el pago.\n\n`;
  resumen += `¿Confirmamos el pedido?\n*SI* para pagar | *NO* para cancelar\n`;
  resumen += `_Si algún dato está mal, escríbeme el correcto._`;

  return {
    texto: resumen,
    metadata: {
      awaiting: 'confirmacion',
      pending_cart: cart,
      pending_direccion: direccion,
      pending_datos_envio: datos,
      pending_subtotal: subtotal,
      pending_costo_envio: costoEnvio,
      pending_total: total,
    },
  };
}

/**
 * Estado: esperando los datos del domicilio (también atiende los chats que
 * quedaron esperando solo la dirección antes del cambio)
 */
async function flujoDatosEnvio(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, ultimoBot, context, pendingCart } = e;
  if (esCancelacion(textoLower)) {
    return { texto: '✅ Listo, cancelé tu pedido. Cuando quieras seguimos. 😊', metadata: { awaiting: '', pending_cart: [] } };
  }
  const md = ultimoBot?.metadata || {};
  let previos: DatosEnvio = { ...(md.pending_datos_envio || {}) };
  // Quiere recoger o pagar en tienda. Encendido: cambia a recogida. Apagado
  // (por ahora todo va a domicilio): se le explica y se le recuerda qué falta,
  // sin perder los datos que ya dio.
  if (recogerEnTiendaActivo()) {
    if (/(recoger|recojo|recogerlo|en tienda|en la tienda|paso por|pasar por|voy por|retiro|retirar)/i.test(textoLower)) return preguntarSedeRecogida(pendingCart);
  } else if (PIDE_RECOGER.test(textoLower) && !/\d/.test(texto)) {
    return avisoSoloDomicilio(context, pendingCart, previos);
  }
  // Chat que quedó en "¿en qué municipio queda?" con el paso anterior
  if (md.pending_direccion_sin_municipio && !previos.direccion) previos.direccion = md.pending_direccion_sin_municipio;
  const pideMunicipio = !!(md.pending_pide_municipio || md.pending_direccion_sin_municipio);
  const telefono = telefonoDeWhatsApp(context.cliente.telefono);
  if (!previos.telefono && telefono) previos = { ...previos, telefono };

  let { datos, nuevos } = extraerDatosEnvio(texto, previos, COBERTURA_ENVIOS);
  // Respuesta a "¿en qué municipio queda?": "Envigado", "es en Bello"
  if (pideMunicipio && datos.municipio === previos.municipio && texto.trim().length <= 40 && /\p{L}{3,}/u.test(texto)) {
    datos = { ...datos, municipio: texto.trim().replace(/^(es |queda )?(en )?/i, '') };
    nuevos = [...nuevos, 'municipio'];
  }

  if (!nuevos.length) {
    // No mandó datos: una pregunta o un comentario. Sofi responde y se le
    // recuerda lo que falta, sin perder lo que ya dio.
    const metaDatos = { awaiting: 'datos_envio', pending_cart: pendingCart, pending_datos_envio: previos, ...(pideMunicipio ? { pending_pide_municipio: true } : {}) };
    const recordatorio = pideMunicipio
      ? `📍 ¿En qué municipio queda la dirección? Hacemos domicilio en ${COBERTURA_ENVIOS.join(', ')}.`
      : textoFaltantes(previos);
    if (USE_AI) {
      const r = await procesarMensajeSofi(texto, context, pendingCart);
      if ((r as any).accion === 'transferir_a_asesor') return r;
      const ajuste = await aplicarAjusteCarrito(r, pendingCart, context);
      if (ajuste) return ajuste;
      // "Para pagar", "envíame el link", "ya te los envié": Sofi lo lee como
      // cerrar la compra, pero YA estamos cerrándola. Antes eso sacaba al cliente
      // de este paso, se perdían sus datos y le llegaba la plantilla en blanco (16 dic).
      if (r.accion === 'iniciar_checkout' || (!r.accion && !r.metadata?.awaiting)) {
        if (!camposFaltantes(previos).length && !pideMunicipio) return await completarDatosEnvio(previos, e);
        return { texto: `${r.texto}\n\n${recordatorio}`, metadata: metaDatos };
      }
      return r;
    }
    return { texto: recordatorio, metadata: metaDatos };
  }
  return await completarDatosEnvio(datos, e);
}

/**
 * Estado: esperando confirmación final del pedido
 */
async function flujoConfirmacion(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, context, ultimoBot, pendingProductId, pendingVariantId, pendingCantidad, pendingDireccion, pendingCart, pendingTotal, pendingSubtotal, pendingCostoEnvio } = e;
  // Datos del domicilio (nombre, cédula, correo…): viajan hasta el link de pago y el pedido
  const datosEnvio: DatosEnvio | undefined = ultimoBot?.metadata?.pending_datos_envio || undefined;
  if (esConfirmacion(textoLower)) {
    let cart = pendingCart;
    if (cart.length === 0) cart = await carritoDesdePendiente(pendingProductId, pendingVariantId, pendingCantidad);
    if (cart.length === 0) return respuestaDefault();

    const subtotal = pendingSubtotal || cart.reduce((s, i) => s + i.precio * i.cantidad, 0);
    const costoEnvio = pendingCostoEnvio !== undefined ? pendingCostoEnvio : (subtotal >= ENVIO_GRATIS_DESDE ? 0 : COSTO_ENVIO);
    const total = pendingTotal || subtotal + costoEnvio;

    // Última revisión del límite del día antes del link (pudo comprar en la
    // tienda mientras tanto)
    const limite = await excedeLimiteDiario(context, cart);
    if (limite) return limite;
    // Y del stock: otro cliente pudo llevarse lo último mientras daba sus datos
    const sinStock = await faltaStock(context, cart);
    if (sinStock) return sinStock;

    // ✅ Generar link directo en el chat — el cliente elige método de pago en Wompi
    return {
      texto: '⏳ *Generando tu link de pago...*\n\nEn unos segundos te envío el enlace para que pagues de forma segura con Nequi, Daviplata, PSE o Tarjeta. 🔐',
      accion: 'generar_link_pago',
      metadata: {
        awaiting: 'link_enviado',
        pending_cart: cart,
        pending_direccion: pendingDireccion,
        ...(datosEnvio ? { pending_datos_envio: datosEnvio } : {}),
        pending_subtotal: subtotal,
        pending_costo_envio: costoEnvio,
        pending_total: total,
      },
    };
  }
  // Corrige un dato desde el resumen ("la cédula es 43567890", otro correo,
  // otra dirección): se actualiza y se vuelve a mostrar el resumen. Va antes
  // del "no" para que "no, mi cédula es…" no cancele el pedido.
  if (datosEnvio) {
    const { datos, nuevos } = extraerDatosEnvio(texto, datosEnvio, COBERTURA_ENVIOS);
    if (nuevos.length) return await completarDatosEnvio(datos, e);
  }
  if (esNegacion(textoLower) || esCancelacion(textoLower)) {
    return {
      texto: '❌ Pedido cancelado. Cuando quieras, cuéntame qué necesitas y te ayudo. 😊',
      metadata: { awaiting: '', pending_cart: [] },
    };
  }
  // Dijo otra cosa (una duda): Sofi responde y CONSERVAMOS el pedido armado,
  // si no se perderían dirección y totales y habría que empezar de cero.
  const metaConfirmacion = {
    awaiting: 'confirmacion',
    pending_cart: pendingCart,
    pending_direccion: pendingDireccion,
    ...(datosEnvio ? { pending_datos_envio: datosEnvio } : {}),
    pending_subtotal: pendingSubtotal,
    pending_costo_envio: pendingCostoEnvio,
    pending_total: pendingTotal,
  };
  if (USE_AI) {
    const r = await procesarMensajeSofi(texto, context, pendingCart);
    // Si pidió un asesor humano, NO lo ignoramos empujándolo de vuelta a
    // "¿confirmamos?" — se respeta la transferencia tal cual.
    if ((r as any).accion === 'transferir_a_asesor') return r;
    // Cambió la cantidad: el resumen con dirección/total ya no vale, se
    // vuelve al carrito actualizado y de ahí sigue el cierre normal.
    const ajuste = await aplicarAjusteCarrito(r, pendingCart, context);
    if (ajuste) return ajuste;
    // Pidió foto del producto: se manda la imagen real sin perder el pedido
    // ya armado (dirección, totales) que se tiene listo para confirmar.
    if ((r as any).accion === 'enviar_foto') {
      return {
        ...r,
        texto: `${r.texto}\n\n¿Confirmamos entonces tu pedido? Responde *SI* para pagar.`,
        metadata: { ...r.metadata, ...metaConfirmacion },
      };
    }
    return {
      texto: `${r.texto}\n\n¿Confirmamos entonces tu pedido? Responde *SI* para pagar.`,
      metadata: metaConfirmacion,
    };
  }
  return {
    texto: '¿Confirmamos tu pedido? Responde *SI* para pagar o *NO* para cancelar.',
    metadata: metaConfirmacion,
  };
  return null;
}

/**
 * Estado: link ya enviado — el cliente debe usar el link que recibió en el chat
 */
async function flujoLinkEnviado(e: PasoBot): Promise<BotResponse | null> {
  const { texto, textoLower, context, pendingCart } = e;
  // Dice que ya pagó o pide que le confirmen el pago: se verifica con Wompi al instante
  if (/(pagu[eé]|\bya (lo )?pag|hice el pago|realic[eé] el pago|qued[oó] el pago|transfer[ií]|consign[eé]|comprobante|confirm\w*.{0,15}pago|pago.{0,15}confirm|ya (lo )?cancel[eé])/i.test(textoLower)) {
    return await respuestaPagoReportado(context, pendingCart);
  }
  // Problema con el pago u otro medio (contra entrega, efectivo, transferencia):
  // en octubre a estos clientes se les repetía el link y ninguno pagó. Ahora
  // pasan a un asesor, que puede darles otra opción.
  if (esProblemaDePago(textoLower)) {
    return {
      texto: 'Entiendo 🙌 Te paso con un asesor de Tienda Commerk para ayudarte con el pago y ver la mejor opción para ti. Te escribe por aquí mismo.',
      accion: 'transferir_a_asesor',
      metadata: { awaiting: '', pending_cart: pendingCart, motivo_transferencia: 'pago' },
    };
  }
  // Pide el link otra vez (solo si lo pide de verdad: antes cualquier mensaje con
  // "pago" recibía "el link ya fue enviado", incluso "me confirman el pago")
  if (/((m[aá]nda|env[ií]a|p[aá]sa|da|necesito|quiero|no (me )?(lleg[oó]|aparece|veo|sale)).{0,25}(link|enlace)|^(el )?(link|enlace)\??$|d[oó]nde (pago|est[aá] el (link|enlace))|c[oó]mo (pago|hago el pago)|otra vez el (link|enlace))/i.test(textoLower)) {
    return {
      texto: '🔗 El link de pago ya fue enviado arriba en esta misma conversación. ¡Solo haz clic en él para pagar con Nequi, Daviplata, PSE o Tarjeta! 💳\n\n_Si no lo ves, desplázate hacia arriba._',
      metadata: { awaiting: 'link_enviado', pending_cart: pendingCart },
    };
  }
  // Cualquier otra duda: la responde Sofi sin sacar al cliente del proceso de pago
  if (USE_AI) {
    const r = await procesarMensajeSofi(texto, context, pendingCart);
    // Pidió un asesor: se respeta, no se le insiste con el link.
    if ((r as any).accion === 'transferir_a_asesor') return r;
    // Cambió la cantidad después del link: se arma el carrito nuevo y al
    // finalizar se genera un link nuevo con el total correcto.
    const ajuste = await aplicarAjusteCarrito(r, pendingCart, context);
    if (ajuste) return ajuste;
    // Sofi cree que quiere cerrar/pagar: ya tiene un link activo, no se
    // reinicia el checkout (duplicaría el link de Wompi) — se le recuerda
    // que ya puede pagar con el que tiene. Antes esta señal se devolvía
    // cruda sin pasar por checkoutDesdeSofi y el flujo quedaba huérfano.
    if ((r as any).accion === 'iniciar_checkout') {
      return {
        texto: `${r.texto}\n\n🔗 Ya tienes tu link de pago activo arriba en este chat. ¡Solo haz clic para pagar! 💳`,
        metadata: { awaiting: 'link_enviado', pending_cart: pendingCart },
      };
    }
    if (!r.accion && !r.metadata?.awaiting) {
      return { texto: r.texto, metadata: { awaiting: 'link_enviado', pending_cart: pendingCart } };
    }
    return r;
  }
  return null;
}

/**
 * El cliente dice que ya pagó: se consulta Wompi y, si el pago está aprobado,
 * se procesa de una vez (venta pagada, pedido en Shopify, confirmación). Red
 * de seguridad para cuando el aviso de Wompi no llegó.
 */
async function respuestaPagoReportado(context: BotContext, cart: CartItem[]): Promise<BotResponse> {
  const { data } = await supabaseAdmin.from('ventas').select('id, estado, link_pago, created_at')
    .eq('conversacion_id', context.conversacion.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
  const venta = data as any;
  if (venta?.estado === 'pagado') {
    return { texto: '✅ Tu pago ya quedó confirmado y tu pedido está en proceso. Te avisamos por aquí cuando avance. 🎉', metadata: { awaiting: '', pending_cart: [] } };
  }
  if (venta?.link_pago) {
    const [{ buscarPagoAprobadoDeLink }, { procesarTransaccionBot }] = await Promise.all([import('./wompi'), import('./pagos-bot')]);
    const tx = await buscarPagoAprobadoDeLink(venta.link_pago, venta.created_at).catch(() => null);
    if (tx) {
      await procesarTransaccionBot(tx as any);
      return { texto: '✅ ¡Listo! Verifiqué con Wompi y tu pago quedó confirmado. Te acabo de enviar el detalle de tu pedido. 🎉', metadata: { awaiting: '', pending_cart: [] } };
    }
  }
  return {
    texto: '✅ ¡Perfecto! Todavía no me aparece en Wompi (a veces tarda unos minutos, sobre todo por PSE). En cuanto Wompi confirme el pago, te avisamos aquí mismo y procesamos tu pedido. 🎉',
    metadata: { awaiting: 'link_enviado', pending_cart: cart },
  };
}

/** Paso en que va el cliente → flujo que atiende su mensaje. */
const FLUJOS: Record<string, (e: PasoBot) => Promise<BotResponse | null>> = {
  empresa_correo: flujoEmpresaCorreo,
  variante: flujoVariante,
  mayorista_sede: flujoMayoristaSede,
  compra: flujoCompra,
  cantidad: flujoCantidad,
  carrito: flujoCarrito,
  tipo_entrega: flujoTipoEntrega,
  recoger_sede: flujoRecogerSede,
  direccion: flujoDatosEnvio,
  datos_envio: flujoDatosEnvio,
  confirmacion: flujoConfirmacion,
  link_enviado: flujoLinkEnviado,
};


// ──────────────────────────────────────────
// MAYORISTA
// ──────────────────────────────────────────

// Todo se atiende por esta misma línea (decisión del 2026-11-09): antes el bot
// pedía la sede, le mandaba el lead a esa tienda y le daba al cliente el
// WhatsApp de la tienda. Ahora pasa a una persona del equipo por este chat.
const SEDE_MAYORISTA = 'Ventas por mayor';

async function respuestaMayorista(context: BotContext, mensajeOriginal: string, cart: CartItem[]): Promise<BotResponse> {
  // El lead queda una sola vez en el panel, con el resumen de lo que busca
  const yaRegistrado = context.mensajes_previos.some((m) => m.tipo === 'bot' && m.metadata?.lead_mayorista);
  if (!yaRegistrado) await guardarLead(SEDE_MAYORISTA, '', context, armarConsultaMayorista(context, mensajeOriginal, cart));
  const nombre = primerNombre(context.cliente.nombre);
  return {
    texto:
      `¡Claro que sí${nombre ? `, ${nombre}` : ''}! 🤝 Los precios por caja y al por mayor se manejan aparte (no son el precio por unidad multiplicado) y te los da directamente nuestro equipo de ventas.\n\n` +
      (await textoPaseAlEquipo('ventas al por mayor')),
    accion: 'transferir_a_asesor',
    metadata: { awaiting: '', derivacion: 'mayorista', motivo_transferencia: 'mayorista', lead_mayorista: true, pending_cart: cart },
  };
}

/** Compra por volumen: empresarial si la conversación ya lo es o suena a empresa que regala; si no, mayorista. */
async function respuestaPorVolumen(context: BotContext, texto: string, cart: CartItem[]): Promise<BotResponse> {
  return esConversacionEmpresarial(context) || pareceCompraEmpresarial(texto)
    ? await respuestaEmpresarial(context, texto, cart)
    : await respuestaMayorista(context, texto, cart);
}

/** "Te paso con…": fuera de horario no promete "en un momento" (el webhook agrega cuándo le escriben). */
async function textoPaseAlEquipo(equipo: string): Promise<string> {
  const fueraDeHorario = !!avisoFueraDeHorario(await obtenerHorario());
  return fueraDeHorario
    ? `Te paso con nuestro equipo de *${equipo}*: un agente de Commerk te atenderá por este mismo chat.`
    : `Te paso con nuestro equipo de *${equipo}*: en un momento un agente de Commerk te atenderá por este mismo chat. 🙌`;
}

/**
 * Mensajes con contenido que el cliente escribió antes de que le pidiéramos
 * aceptar las políticas (un saludo suelto no cuenta). Vacío si no hay.
 */
function mensajeInicialPendiente(context: BotContext): string {
  const msgs = context.mensajes_previos;
  const textos: string[] = [];
  msgs.forEach((m, i) => {
    if (m.tipo !== 'user' || (m.contenido || '').trim().length < 25) return;
    // Solo los que el bot contestó con el aviso de políticas
    const respuesta = msgs.slice(i + 1).find((x) => x.tipo === 'bot');
    if (respuesta?.metadata?.awaiting === 'politicas') textos.push(m.contenido.trim());
  });
  return textos.join('\n').slice(0, 1500);
}

// ──────────────────────────────────────────
// VENTAS EMPRESARIALES
// ──────────────────────────────────────────
// Empresas que compran regalos de fin de año para sus colaboradores o
// clientes (anchetas, aguinaldos). No es mayorista (reventa por sedes): todo
// se atiende desde el chat center. Apenas se detecta el interés la
// conversación queda con la etiqueta "Empresa" para que quien revisa la
// filtre, y pasa a una persona del equipo: el bot no la sigue atendiendo.

const SEDE_EMPRESARIAL = 'Ventas Empresariales';

function esConversacionEmpresarial(context: BotContext): boolean {
  return (context.conversacion as any)?.etiqueta === 'empresarial' ||
    context.mensajes_previos.some((m) => m.tipo === 'bot' && m.metadata?.empresarial);
}

// Se mira también leads_sedes porque el bot solo recibe los últimos 15
// mensajes y el del registro puede haber quedado atrás.
async function leadEmpresarialRegistrado(context: BotContext): Promise<boolean> {
  if (context.mensajes_previos.some((m) => m.tipo === 'bot' && m.metadata?.lead_empresarial)) return true;
  if (!context.conversacion?.id) return false;
  const { count } = await supabaseAdmin
    .from('leads_sedes')
    .select('id', { count: 'exact', head: true })
    .eq('conversacion_id', context.conversacion.id)
    .eq('sede', SEDE_EMPRESARIAL);
  return (count || 0) > 0;
}

/**
 * Etiqueta "Empresa" en el chat center desde que se detecta el interés, para
 * que quien revisa las ventas empresariales las filtre. Solo reemplaza la
 * etiqueta automática de mayorista, nunca las que pone el equipo a mano.
 */
async function etiquetarEmpresarial(context: BotContext): Promise<void> {
  const conv = context.conversacion as any;
  if (!conv?.id || conv.etiqueta === 'empresarial') return;
  const { error } = await supabaseAdmin
    .from('conversaciones')
    .update({ etiqueta: 'empresarial' })
    .eq('id', conv.id)
    .or('etiqueta.is.null,etiqueta.eq.mayorista');
  if (error) console.error('[Empresarial] Error etiquetando conversación:', error.message);
}

/** Etiqueta "Hora Roja" sin pisar las que puso el equipo o el embudo (empresa, mayorista…). */
async function etiquetarHoraRoja(context: BotContext): Promise<void> {
  const conv = context.conversacion as any;
  if (!conv?.id || conv.etiqueta === 'hora_roja') return;
  const { error } = await supabaseAdmin
    .from('conversaciones')
    .update({ etiqueta: 'hora_roja' })
    .eq('id', conv.id)
    .or('etiqueta.is.null,etiqueta.eq.notificado');
  if (error) console.error('[Hora Roja] Error etiquetando conversación:', error.message);
}

/**
 * Sofi detectó una compra por volumen: empresarial (regalos de una empresa) o
 * mayorista (reventa → sedes). Si la conversación ya es empresarial, un
 * "mayorista" se trata como empresarial: antes una empresa que pedía 200 kits
 * terminaba en el menú de sedes físicas, repetido en bucle.
 */
async function derivacionVolumen(
  r: BotResponse,
  context: BotContext,
  texto: string,
  cart: CartItem[]
): Promise<BotResponse | null> {
  const accion = (r as any).accion;
  if (accion === 'iniciar_empresarial') return await respuestaEmpresarial(context, texto, cart);
  if (accion === 'iniciar_mayorista') return await respuestaPorVolumen(context, texto, cart);
  return null;
}

/**
 * Venta empresarial: la atiende una persona del equipo, no el bot. Se registra
 * el lead (una vez) y la oportunidad, y la conversación pasa a "Pendientes"
 * con el motivo "Venta empresarial". Antes el bot pedía el correo y seguía
 * atendiendo él mismo.
 */
async function respuestaEmpresarial(
  context: BotContext,
  texto: string,
  cart: CartItem[]
): Promise<BotResponse> {
  const resumen = resumenEmpresarial(context, texto, cart);

  // El equipo lo atiende desde el chat center (etiqueta "Empresa"); el lead
  // queda además en el conteo del panel como "Ventas Empresariales".
  await etiquetarEmpresarial(context);
  if (!(await leadEmpresarialRegistrado(context))) await guardarLead(SEDE_EMPRESARIAL, '', context, resumen);
  await asegurarOportunidad({
    conversacionId: context.conversacion.id,
    clienteId: context.cliente.id,
    contacto: context.cliente.nombre,
    telefono: context.cliente.telefono,
    necesidad: resumen,
  });

  const nombre = primerNombre(context.cliente.nombre);
  return {
    texto:
      `¡Claro que sí${nombre ? `, ${nombre}` : ''}! 🤝 Manejamos *convenio empresarial* para los regalos de tus colaboradores y clientes.\n\n` +
      (await textoPaseAlEquipo('ventas empresariales')),
    accion: 'transferir_a_asesor',
    metadata: { awaiting: '', empresarial: true, lead_empresarial: true, motivo_transferencia: 'empresarial', pending_cart: cart },
  };
}

/**
 * Resumen para el equipo: empieza por el mensaje en que se detectó la compra
 * empresarial (empresa, cantidades, qué busca) y sigue con el resto de lo que dijo.
 */
function resumenEmpresarial(context: BotContext, texto: string, cart: CartItem[]): string {
  const msgs = context.mensajes_previos;
  const idxDeteccion = msgs.findIndex((m) => m.tipo === 'bot' && m.metadata?.empresarial);
  const disparador = (idxDeteccion > 0
    ? [...msgs.slice(0, idxDeteccion)].reverse().find((m) => m.tipo === 'user')?.contenido?.trim()
    : '') || texto.trim();
  // El resto de lo que dijo, sin repetir el disparador
  const otros = armarConsultaMayorista(context, texto, cart)
    .split(' | ')
    .filter((p) => p && p !== 'Compra al por mayor' && !disparador.startsWith(p));
  return [disparador.slice(0, 350), ...otros].join(' | ').replace(/\s+/g, ' ').slice(0, 700);
}

/**
 * Resumen de lo que busca el cliente para el asesor de la sede. Antes viajaba
 * solo el último mensaje ("TODAS", "RON"), sin contexto. Junta lo que dijo en
 * la conversación (sin números de menú ni nombres de sede) y el carrito.
 */
function armarConsultaMayorista(context: BotContext, mensajeDisparador: string, cart: CartItem[]): string {
  const ruido = (t: string) =>
    !t || !!extraerNumeroOpcion(t) || !!encontrarSede(t, SEDES_FISICAS) ||
    /^(acepto|si|sí|ok|hola|buenas|gracias|listo)$/i.test(t);
  const vistos = new Set<string>();
  const dichos: string[] = [];
  const candidatos = [
    ...context.mensajes_previos.filter((m) => m.tipo === 'user').map((m) => m.contenido || ''),
    mensajeDisparador,
  ];
  for (const bruto of candidatos) {
    const t = bruto.replace(/\s+/g, ' ').trim();
    const clave = t.toLowerCase();
    if (ruido(t) || vistos.has(clave)) continue;
    vistos.add(clave);
    dichos.push(t.slice(0, 120));
  }
  const partes = dichos.slice(-4);
  if (cart.length > 0) {
    partes.push('Carrito: ' + cart.map((i) => `${i.cantidad}x ${i.titulo}`).join(', '));
  }
  return (partes.join(' | ') || 'Compra al por mayor').slice(0, 450);
}

/** Registra el lead en leads_sedes (lo cuenta el panel del CRM por sede). */
async function guardarLead(
  sede: string,
  telefonoSede: string,
  context: BotContext,
  mensajeOriginal: string
): Promise<void> {
  const { error } = await supabaseAdmin
    .from('leads_sedes')
    .insert({
      cliente_id: context.cliente.id,
      telefono_cliente: context.cliente.telefono,
      nombre_cliente: context.cliente.nombre || 'Sin nombre',
      sede,
      telefono_sede: telefonoSede,
      mensaje_original: mensajeOriginal || 'compra al por mayor',
      conversacion_id: context.conversacion?.id || null,
    });
  if (error) console.error('[Lead sede] Error guardando:', error.message);
}

// ──────────────────────────────────────────
// DETECTORES
// ──────────────────────────────────────────

/**
 * Respuesta del cliente a la encuesta de satisfacción. Devuelve null si el
 * mensaje no responde la encuesta (ej. hace otra pregunta), para atenderlo normal.
 */
async function responderEncuesta(
  texto: string,
  paso: string,
  context: BotContext,
  metaEncuesta: Record<string, any>,
  cart: CartItem[]
): Promise<BotResponse | null> {
  if (paso === 'encuesta_comentario') {
    // Una pregunta o una nueva compra no es un comentario: se atiende normal
    if (/\?\s*$/.test(texto) || esIntencionCompra(texto.toLowerCase()) || texto.trim().length < 3) return null;
    await supabaseAdmin.from('encuestas').update({ comentario: texto.slice(0, 1000) })
      .eq('conversacion_id', context.conversacion.id).is('comentario', null);
    return {
      texto: 'Gracias por contarnos 🙏 Se lo compartimos al equipo para mejorar. Aquí sigo si necesitas algo más. 😊',
      metadata: { awaiting: '', pending_cart: cart },
    };
  }

  const calificacion = parsearCalificacion(texto);
  if (!calificacion) return null;
  await supabaseAdmin.from('encuestas').insert({
    conversacion_id: context.conversacion.id,
    cliente_id: context.cliente.id,
    asesor: metaEncuesta.encuesta_asesor || null,
    asesor_nombre: metaEncuesta.encuesta_asesor_nombre || null,
    calificacion,
  });
  if (calificacion === 1) {
    return {
      texto: 'Lamentamos que no haya sido una buena experiencia 😔 ¿Qué podemos mejorar? Tu comentario nos ayuda mucho.',
      metadata: { awaiting: 'encuesta_comentario', pending_cart: cart },
    };
  }
  return {
    texto: calificacion === 3
      ? '¡Qué alegría! 🎉 Gracias por calificarnos. Aquí estamos cuando nos necesites.'
      : '¡Gracias por calificarnos! 🙌 Aquí estamos cuando nos necesites.',
    metadata: { awaiting: '', pending_cart: cart },
  };
}

// Traducción de estados de Shopify a español
function estadoPagoEspanol(fin?: string | null): string {
  const m: Record<string, string> = {
    paid: 'Confirmado ✅',
    pending: 'Pendiente ⏳',
    authorized: 'Autorizado',
    partially_paid: 'Pago parcial',
    refunded: 'Reembolsado',
    partially_refunded: 'Reembolso parcial',
    voided: 'Anulado',
    cancelled: 'Cancelado ❌',
  };
  return m[fin || ''] || (fin || 'Por confirmar');
}
function estadoEnvioEspanol(ful?: string | null): string {
  if (!ful || ful === 'null') return 'En preparación 📦';
  const m: Record<string, string> = {
    fulfilled: 'Despachado 🚚',
    partial: 'Despacho parcial 🚚',
    restocked: 'Reintegrado',
    unfulfilled: 'En preparación 📦',
  };
  return m[ful] || ful;
}

/** Últimos 10 dígitos de un teléfono, para comparar "+57 300…" con "57300…". */
const ultimosDigitos = (t?: string | null) => String(t || '').replace(/\D/g, '').slice(-10);

/** El pedido se hizo con el celular o el correo de este cliente (por seguridad no se muestran pedidos ajenos). */
function pedidoEsDelCliente(order: any, cliente: { telefono?: string | null; email?: string | null }): boolean {
  const mio = ultimosDigitos(cliente.telefono);
  const telefonos = [order?.phone, order?.customer?.phone, order?.shipping_address?.phone, order?.billing_address?.phone]
    .map(ultimosDigitos).filter((x) => x.length >= 7);
  if (mio.length >= 7 && telefonos.includes(mio)) return true;
  const correo = String(cliente.email || '').toLowerCase();
  return !!correo && [order?.email, order?.customer?.email].some((e) => String(e || '').toLowerCase() === correo);
}

/** Estado de un pedido en palabras: pago, entrega (o recogida), guía si ya salió. */
function textoEstadoPedido(order: any, fila?: any): string {
  const numero = order?.order_number ?? fila?.shopify_order_number;
  const finStatus = order?.financial_status ?? fila?.estado_financiero;
  const fulStatus = order?.fulfillment_status ?? fila?.estado_fulfillment;
  const total = order ? parseFloat(order.total_price) : Number(fila?.total || 0);
  const items: any[] = order?.line_items ?? fila?.items ?? [];
  const creado = order?.created_at ?? fila?.shopify_created_at;
  const fecha = creado ? new Date(creado).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', timeZone: 'America/Bogota' }) : '';
  const lineas = items.map((i) => `• ${i.title} × ${i.quantity}`).join('\n');

  const cancelado = !!order?.cancelled_at || finStatus === 'voided' || finStatus === 'refunded';
  // Recogida en tienda: el bot la guarda en la dirección; en la web, en el método de envío
  const dir = fila?.direccion_envio;
  const dirTexto: string = typeof dir === 'string' ? dir : dir?.address1 || '';
  const envioLinea = order?.shipping_lines?.[0];
  const esRecoge = (!!dirTexto && esRecogidaEnTienda(dirTexto)) ||
    (!!envioLinea && /recog|pickup|retiro|tienda/i.test(`${envioLinea.title || ''} ${envioLinea.code || ''}`));
  const fulfillment = (order?.fulfillments || []).find((f: any) => f.status !== 'cancelled') || order?.fulfillments?.[0];

  let entrega: string;
  if (cancelado) entrega = '❌ Pedido cancelado';
  else if (esRecoge) entrega = fulStatus === 'fulfilled'
    ? '🏪 Entregado en tienda'
    : `🏪 Para recoger en *${dirTexto ? nombreSedeDesdeDireccion(dirTexto) : 'la sede elegida'}*. Te avisamos por aquí cuando esté listo.`;
  else if (fulStatus === 'fulfilled') entrega = fulfillment?.shipment_status === 'delivered' ? '✅ Entregado' : '🚚 Despachado: va en camino';
  else if (finStatus === 'paid') entrega = `📦 En preparación. Los envíos llegan en ${TIEMPO_ENTREGA} desde la confirmación del pago.`;
  else entrega = '⏳ Pendiente de pago';

  let texto =
    `📦 *Pedido #${numero}*${fecha ? ` · ${fecha}` : ''}\n` +
    `${lineas}\n\n` +
    `💳 Pago: *${estadoPagoEspanol(finStatus)}*\n` +
    `${entrega}\n` +
    `💵 Total: *${formatearPrecioCOP(total)}*\n`;
  if (fulfillment?.tracking_number) {
    texto += `\n📍 Guía: *${fulfillment.tracking_company || 'Transportadora'} ${fulfillment.tracking_number}*\n`;
    const url = fulfillment.tracking_url || fulfillment.tracking_urls?.[0];
    if (url) texto += `${url}\n`;
  }
  return texto;
}

/**
 * "¿Cómo va mi pedido?": estado real del pedido del cliente. Busca en el CRM,
 * si no está lo busca en Shopify por su celular o correo, y si tampoco, mira
 * si tiene una compra por este chat pendiente de pago. Con un número de
 * pedido (#2692) lo consulta directo, solo si es suyo.
 */
async function respuestaEstadoPedido(context: BotContext, texto: string, pidioNumero = false): Promise<BotResponse> {
  const cliente = context.cliente as any;
  const sinEstado = { awaiting: '', pending_cart: [] as CartItem[] };
  const numero = numeroDePedidoEn(texto) || (pidioNumero ? texto.replace(/\D/g, '') : null);

  if (numero) {
    const order = await obtenerPedidoShopifyPorNumero(numero);
    if (!order) {
      return {
        texto: `🔎 No encuentro el pedido *#${numero}* 🤔 Revisa el número en tu correo de confirmación y escríbemelo de nuevo, o cuéntame qué compraste y lo busco.`,
        metadata: { ...sinEstado, pidio_numero_pedido: true },
      };
    }
    if (!pedidoEsDelCliente(order, cliente)) {
      return {
        texto: `Por seguridad solo puedo mostrar los pedidos hechos con este número de WhatsApp o con tu correo 🙏 El pedido *#${numero}* quedó con otros datos: escríbenos desde ese número, o escribe *asesor* y una persona del equipo lo revisa contigo.`,
        metadata: sinEstado,
      };
    }
    return { texto: `${textoEstadoPedido(order)}\n¿Te ayudo con algo más? 😊`, metadata: sinEstado };
  }

  // 1. Pedidos registrados en el CRM (y su estado en Shopify en tiempo real)
  const pedidos = await obtenerPedidosClienteShopify(cliente.telefono, cliente.id);
  let order: any = null;
  let fila: any = null;
  if (pedidos.length) {
    fila = pedidos[0];
    order = await obtenerPedidoShopifyPorId(fila.shopify_order_id);
  } else {
    // 2. Pedidos de la tienda web que no llegaron al CRM
    const vivos = await buscarPedidosShopifyPorCliente(cliente.telefono, cliente.email).catch(() => []);
    if (vivos.length) order = vivos[0];
  }
  if (order || fila) {
    const otros = pedidos.length - 1;
    const nota = otros > 0 ? `\n_(Tienes ${otros} pedido${otros > 1 ? 's' : ''} más; si quieres ver otro, escríbeme su número.)_\n` : '';
    return { texto: `${textoEstadoPedido(order, fila)}${nota}\n¿Te ayudo con algo más? 😊`, metadata: sinEstado };
  }

  // 3. Compra por este chat sin pedido todavía (link pendiente o pago recién confirmado)
  const { data: ventas } = await supabaseAdmin.from('ventas').select('estado, producto_nombre, cantidad, total, link_pago, created_at')
    .eq('cliente_id', cliente.id).gte('created_at', new Date(Date.now() - 3 * 864e5).toISOString())
    .order('created_at', { ascending: false }).limit(5);
  const lista = ((ventas as any[]) || []).filter((v) => v && v.estado);
  if (lista.some((v) => v.estado === 'pagado')) {
    return { texto: '✅ Tu pago ya quedó confirmado y tu pedido está en preparación 📦 Te avisamos por aquí cuando salga. ¿Te ayudo con algo más? 😊', metadata: sinEstado };
  }
  const pendiente = lista.find((v) => v.estado === 'pendiente');
  if (pendiente) {
    return {
      texto: `⏳ Tu pedido de *${pendiente.producto_nombre} × ${pendiente.cantidad}* está pendiente de pago. Puedes pagarlo aquí:\n${pendiente.link_pago}\n\nApenas Wompi confirme, lo preparamos. 😊`,
      metadata: sinEstado,
    };
  }

  return {
    texto:
      `🔎 No encuentro pedidos asociados a tu número 🤔\n\n` +
      `Si compraste hace pocos minutos, dame un momentico y vuelve a preguntar. ` +
      `Si compraste en la tienda web con otro celular, escríbeme el *número de pedido* (está en el correo de confirmación, ej. *#2692*) y lo reviso. 😊`,
    metadata: { ...sinEstado, pidio_numero_pedido: true },
  };
}

// Fija la cantidad TOTAL de un producto en el carrito. La pregunta siempre es
// "¿cuántas unidades quieres?" (y si ya está en el carrito, "¿cuántas en
// total?"), así que la respuesta reemplaza — antes sumaba: con 8 en el
// carrito, "solo una" → "1" dejaba 9 botellas y $861.300 (pasó en producción).
// En un kit, cada botella es un ítem distinto del carrito (con su precio).
function ponerEnCarrito(cart: CartItem[], producto: Producto, cantidad: number, variante: Variante | null = null): CartItem[] {
  const idx = cart.findIndex((i) => mismoItem(i, producto.shopify_id, variante?.id));
  if (idx >= 0) {
    return cart.map((item, i) => (i === idx ? { ...item, cantidad } : item));
  }
  return [...cart, {
    shopify_id: producto.shopify_id,
    variant_id: variante?.id || null,
    titulo: tituloConVariante(producto.titulo, variante),
    precio: variante ? variante.precio : producto.precio,
    cantidad,
  }];
}

function mismoItem(item: CartItem, productoId: string, varianteId?: string | null): boolean {
  return item.shopify_id === productoId && (item.variant_id || null) === (varianteId || null);
}

// Carrito de un ítem desde el producto pendiente (cuando no viene el carrito
// en el estado). Un kit sin botella elegida no se arma: no hay precio cierto.
async function carritoDesdePendiente(productoId: string, varianteId: string | null, cantidad: number): Promise<CartItem[]> {
  if (!productoId) return [];
  const productos = await obtenerProductosCache();
  const producto = productos.find((p) => p.shopify_id === productoId);
  if (!producto) return [];
  const variante = varianteDe(producto, varianteId);
  if (variantesDe(producto).length > 0 && !variante) return [];
  return ponerEnCarrito([], producto, cantidad || 1, variante);
}

function pedirCantidad(producto: Producto, variante: Variante | null, cola: string[], cart: CartItem[], intro: string): BotResponse {
  const titulo = tituloConVariante(producto.titulo, variante);
  const yaEnCarrito = cart.find((i) => mismoItem(i, producto.shopify_id, variante?.id))?.cantidad || 0;
  return {
    texto: asegurarPreguntaCantidad(intro, titulo, yaEnCarrito).trim(),
    metadata: {
      awaiting: 'cantidad',
      pending_product_id: producto.shopify_id,
      pending_variant_id: variante?.id || null,
      pending_queue: cola,
      pending_cart: cart,
    },
  };
}

// Siguiente producto de la cola (pidió varios a la vez): si es un kit sin
// botella elegida se pregunta la botella; si no, la cantidad.
function pedirSiguienteDeCola(productos: Producto[], cola: string[], cart: CartItem[], intro: string): BotResponse | null {
  if (cola.length === 0) return null;
  const { productoId, varianteId } = decodificarPendiente(cola[0]);
  const producto = productos.find((p) => p.shopify_id === productoId);
  if (!producto) return null;
  const variante = varianteDe(producto, varianteId);
  if (variantesDe(producto).length > 0 && !variante) {
    return {
      texto: `${intro}\n\n${preguntaVariante(producto, formatearPrecioCOP)}`,
      metadata: { awaiting: 'variante', pending_product_id: productoId, pending_queue: cola.slice(1), pending_cart: cart },
    };
  }
  return pedirCantidad(producto, variante, cola.slice(1), cart, intro);
}

// Números que describen el PRODUCTO, no cuántas unidades quiere: "¿es el de
// 8 años?", "el de 750 ml", "1 litro", "40%", o un tamaño de botella suelto
// ("el de 750"). Antes "¿ese es el 8 años?" metía 8 botellas al carrito.

// Extrae TODAS las cantidades en orden: "una y una" → [1,1] · "2 y 3" → [2,3]


// Match por palabra completa (evita que "5 años" coincida dentro de "15 años")

async function detectarProducto(texto: string): Promise<Producto | null> {
  const productos = await obtenerProductosCache();

  // Primero: banco de alias del brief
  // OJO: un alias puede abarcar muchos productos (ej. "carta de oro" = 375ml,
  // 750ml y una promo; "amarillo" = botellas, cócteles, kits...). Antes se
  // devolvía el PRIMERO de la lista sin mirar el tamaño ni el resto del
  // mensaje: quien pedía "carta de oro 750ml" recibía la promo de $191.400.
  // Ahora se desempata con el texto completo y, si sigue ambiguo, se devuelve
  // null para que Sofi pregunte cuál en vez de adivinar.
  for (const alias of ALIASES_PRODUCTO) {
    const coincide = alias.palabrasClave.some((k) => incluyeTermino(texto, k));
    if (!coincide) continue;
    const candidatos = productos.filter((p) =>
      quitarAcentos(p.titulo.toLowerCase()).includes(quitarAcentos(alias.tituloContiene))
    );
    if (candidatos.length === 1) return candidatos[0];
    if (candidatos.length > 1) {
      const elegido = matchProductoDistintivo(candidatos, texto);
      if (elegido) return elegido;
    }
  }

  // Última red de seguridad: puntúa por palabras distintivas del título (sin
  // genéricas de marca) y solo responde si un producto gana sin empate. Antes
  // hacía match por cualquier palabra >3 letras, incluidas "caldas"/"viejo"
  // que comparten TODOS los rones de la marca, devolviendo silenciosamente
  // un producto distinto al pedido.
  return matchProductoDistintivo(productos, texto);
}

// ──────────────────────────────────────────
// HELPERS DE CARRITO
// ──────────────────────────────────────────

function calcularTotalesCarrito(cart: CartItem[]) {
  const subtotal = cart.reduce((s, item) => s + item.precio * item.cantidad, 0);
  const costoEnvio = subtotal >= ENVIO_GRATIS_DESDE ? 0 : COSTO_ENVIO;
  const total = subtotal + costoEnvio;
  return { subtotal, costoEnvio, total };
}

function textoCarritoResumen(cart: CartItem[], context?: BotContext): string {
  const { subtotal, costoEnvio, total } = calcularTotalesCarrito(cart);
  let msg = `🛒 *Tu carrito (${cart.length} producto${cart.length !== 1 ? 's' : ''}):*\n`;
  cart.forEach((item, i) => {
    msg += `${i + 1}. ${asignarEmojiProducto(item.titulo)} ${item.titulo} × ${item.cantidad} = ${formatearPrecioCOP(item.precio * item.cantidad)}\n`;
  });
  msg += `\nSubtotal: ${formatearPrecioCOP(subtotal)}`;
  const regalo = lineaRegalo(subtotal, context?.gorra_recibida_en);
  if (regalo) msg += `\n${regalo}`;
  // Cuando se cobra envío, se explica el porqué ahí mismo — sin esto algunos
  // clientes se sorprendían con el cargo pensando que el envío siempre es gratis.
  msg += costoEnvio === 0
    ? `\nEnvío: 🎁 GRATIS`
    : `\nEnvío: ${formatearPrecioCOP(costoEnvio)} _(gratis desde ${formatearPrecioCOP(ENVIO_GRATIS_DESDE)})_`;
  msg += `\n*TOTAL: ${formatearPrecioCOP(total)}*`;
  return msg;
}

function respuestaCarrito(cart: CartItem[], context?: BotContext): BotResponse {
  // Atención humana: preguntamos con naturalidad, sin menú de opciones.
  const msg = textoCarritoResumen(cart, context) +`\n\n¿Finalizamos tu pedido o quieres añadir algo más? 😊`;

  return {
    texto: msg,
    metadata: { awaiting: 'carrito', pending_cart: cart },
  };
}

/**
 * Conversación libre con Sofi. Sofi solo clasifica; el CÓDIGO ejecuta lo que
 * implica cada señal (checkout, ajuste de carrito, mayorista, empresarial).
 */
async function atenderConSofi(
  texto: string,
  context: BotContext,
  pendingCart: CartItem[],
  pendingProductId = '',
  pendingCantidad = 1,
  pendingVariantId: string | null = null
): Promise<BotResponse> {
  const respuestaSofi = await procesarMensajeSofi(texto, context, pendingCart);

  // "Quiero 3 botellas de…": la cantidad venía en el mensaje; no se vuelve a
  // preguntar (en la auditoría el bot preguntaba "¿cuántas?" y el cliente
  // respondía "no", y se perdía la compra).
  const sugerida = Number(respuestaSofi.metadata?.cantidad_sugerida);
  if (respuestaSofi.metadata?.awaiting === 'cantidad' && sugerida >= 1 && sugerida <= 12) {
    const md = respuestaSofi.metadata;
    const r = await flujoCantidad({
      texto: String(sugerida), textoLower: String(sugerida), awaiting: 'cantidad', context,
      ultimoBot: { metadata: md }, pendingProductId: md.pending_product_id || '', pendingVariantId: md.pending_variant_id || null,
      pendingQueue: md.pending_queue || [], pendingCantidad: sugerida, pendingDireccion: '', pendingCart,
      pendingTotal: 0, pendingSubtotal: 0, pendingCostoEnvio: 0,
    });
    if (r) {
      const intro = quitarUltimaPregunta(respuestaSofi.texto || '').trim();
      return intro && !r.texto.startsWith(intro) ? { ...r, texto: `${intro}\n\n${r.texto}` } : r;
    }
  }

  // Sofi detectó que el cliente quiere cerrar → el CÓDIGO toma el control
  // del checkout (entrega → dirección → confirmación → link de Wompi).
  const cierre = await checkoutDesdeSofi(respuestaSofi, pendingCart, pendingProductId, pendingCantidad, pendingVariantId, context);
  if (cierre) return cierre;

  const ajuste = await aplicarAjusteCarrito(respuestaSofi, pendingCart, context);
  if (ajuste) return ajuste;

  // Compra por volumen detectada por Sofi → flujo empresarial (pide el correo
  // para la propuesta) o mayorista (muestra sedes y avisa a la elegida).
  const volumen = await derivacionVolumen(respuestaSofi, context, texto, pendingCart);
  if (volumen) return volumen;

  return respuestaSofi;
}

/**
 * Sofi solo DETECTA que el cliente quiere cerrar; el checkout lo ejecuta el
 * código. Si la señal llegó, devuelve la respuesta del flujo; si no, null.
 */
async function checkoutDesdeSofi(
  respuestaSofi: BotResponse,
  pendingCart: CartItem[],
  pendingProductId: string,
  pendingCantidad: number,
  pendingVariantId: string | null = null,
  context?: BotContext
): Promise<BotResponse | null> {
  if ((respuestaSofi as any).accion !== 'iniciar_checkout') return null;

  // Usar el carrito, o reconstruirlo desde el producto pendiente
  let cart = pendingCart;
  if (cart.length === 0) cart = await carritoDesdePendiente(pendingProductId, pendingVariantId, pendingCantidad);
  if (cart.length === 0) return null;

  // Arrancamos por la entrega (no saltamos pasos del flujo real)
  const entrega = context ? await iniciarEntrega(context, cart) : preguntarTipoEntrega(cart);
  const intro = respuestaSofi.texto?.trim();
  return intro ? { ...entrega, texto: `${intro}\n\n${entrega.texto}` } : entrega;
}

/**
 * Sofi detectó que el cliente quiere cambiar la cantidad de algo que ya está
 * en el carrito ("solo una", "quita el amarillo"). Antes Sofi no tenía cómo
 * hacerlo: decía "un asesor te lo ajusta", el bot se pausaba esperando a esa
 * persona y el cliente se quedaba con 9 botellas en el carrito sin poder pagar.
 * Aquí el CÓDIGO aplica el cambio sobre el carrito real y muestra el total.
 */
async function aplicarAjusteCarrito(
  r: BotResponse,
  cart: CartItem[],
  context: BotContext
): Promise<BotResponse | null> {
  if ((r as any).accion !== 'ajustar_carrito') return null;
  type Ajuste = { shopify_id: string; variant_id?: string | null; cantidad: number };
  const ajuste = r.metadata?.ajuste_carrito as Ajuste | undefined;
  if (!ajuste) return null;

  // "Solo el Ejecutivo, quita lo demás" cambia varios productos: los demás se
  // aplican primero. 18 dic: Sofi dijo "te quito lo demás", se quitó uno solo y
  // las papas que la clienta no quería quedaron en el pedido #3055.
  const [siguiente, ...resto] = (r.metadata?.ajustes_carrito || []) as Ajuste[];
  if (siguiente) {
    const parcial = cart
      .map((i) => (mismoItem(i, ajuste.shopify_id, ajuste.variant_id) ? { ...i, cantidad: ajuste.cantidad } : i))
      .filter((i) => i.cantidad > 0);
    if (parcial.length) {
      return aplicarAjusteCarrito({ ...r, metadata: { ...r.metadata, ajuste_carrito: siguiente, ajustes_carrito: resto } }, parcial, context);
    }
  }

  if (ajuste.cantidad >= UNIDADES_MAYORISTA) {
    return await respuestaPorVolumen(context, `Quiero ${ajuste.cantidad} unidades`, cart);
  }

  const productos = await obtenerProductosCache();
  const prod = productos.find((p) => p.shopify_id === ajuste.shopify_id);
  const variante = varianteDe(prod, ajuste.variant_id);
  const disponible = variante ? variante.inventario : prod?.inventario ?? Infinity;
  if (prod && ajuste.cantidad > disponible) {
    return {
      texto: `⚠️ Solo tenemos *${disponible}* unidades de *${tituloConVariante(prod.titulo, variante)}*. ¿Con cuántas te quedas en total?`,
      metadata: { awaiting: 'cantidad', pending_product_id: ajuste.shopify_id, pending_variant_id: ajuste.variant_id || null, pending_queue: [], pending_cart: cart },
    };
  }

  const nuevoCart = ajuste.cantidad <= 0
    ? cart.filter((i) => !mismoItem(i, ajuste.shopify_id, ajuste.variant_id))
    : cart.map((i) => (mismoItem(i, ajuste.shopify_id, ajuste.variant_id) ? { ...i, cantidad: ajuste.cantidad } : i));

  if (nuevoCart.length === 0) {
    return {
      texto: 'Listo, quité el producto de tu carrito 👌\n\nCuéntame qué te gustaría llevar. 😊',
      metadata: { awaiting: '', pending_cart: [] },
    };
  }

  const resumen = respuestaCarrito(nuevoCart, context);
  const intro = r.texto?.trim();
  return { ...resumen, texto: intro ? `${intro}\n\n${resumen.texto}` : resumen.texto };
}

/**
 * Black Week: el carrito más lo que el cliente ya compró hoy (chat y tienda)
 * no puede pasar del límite diario (lib/limite-diario.ts). Si pasa, se le
 * explica y vuelve al carrito para ajustarlo. null si está dentro del límite.
 */
async function excedeLimiteDiario(context: BotContext, cart: CartItem[]): Promise<BotResponse | null> {
  if (!limiteActivo() || !cart.length) return null;
  const compradas = await unidadesCompradasHoy({ id: context.cliente.id, telefono: context.cliente.telefono, email: context.cliente.email }).catch(() => 0);
  const enCarrito = unidadesCarrito(cart);
  if (compradas + enCarrito <= LIMITE_UNIDADES) return null;
  return { texto: textoLimite(compradas, enCarrito), metadata: { awaiting: 'carrito', pending_cart: cart } };
}

/**
 * Empieza el cierre si el carrito está dentro del límite del día. Por ahora
 * todo va a domicilio: se piden de una los datos del envío. Con la recogida
 * encendida (lib/sedes.ts) se pregunta primero domicilio o tienda.
 */
async function iniciarEntrega(context: BotContext, cart: CartItem[]): Promise<BotResponse> {
  const limite = await excedeLimiteDiario(context, cart);
  if (limite) return limite;
  const sinStock = await faltaStock(context, cart);
  if (sinStock) return sinStock;
  return recogerEnTiendaActivo() ? preguntarTipoEntrega(cart) : pedirDatosEnvio(context, cart);
}

const conY = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}` : xs[0] || '');

/**
 * Stock EN VIVO antes de pedir los datos y antes del link de pago. 17 dic
 * 2026: del Estuche Oscuro quedaban las 2 últimas unidades (no llegan más) y
 * había 6 carritos abiertos con 8; el link se armaba con el carrito guardado
 * y, ya pagado, el pedido se crea aunque no haya stock (el cliente pagó): se
 * vendían estuches que no existen. Lo agotado sale del carrito y lo que no
 * alcanza baja a lo que queda. Si Shopify no responde, la venta sigue.
 */
async function faltaStock(context: BotContext, cart: CartItem[]): Promise<BotResponse | null> {
  if (!cart.length) return null;
  let stock: Map<string, number> | null = null;
  try {
    stock = await stockEnVivo(cart.map((i) => i.shopify_id));
  } catch {
    stock = null;
  }
  if (!stock) return null;

  const agotados: string[] = [];
  const bajados: string[] = [];
  const nuevo: CartItem[] = [];
  for (const item of cart) {
    const delProducto = stock.get(item.shopify_id);
    // Un producto borrado o sin esa botella no trae la llave de la variante
    const quedan = item.variant_id ? stock.get(`${item.shopify_id}:${item.variant_id}`) ?? (delProducto === 0 ? 0 : undefined) : delProducto;
    if (quedan === undefined || quedan >= item.cantidad) { nuevo.push(item); continue; }
    if (quedan <= 0) { agotados.push(`*${item.titulo}*`); continue; }
    bajados.push(`De *${item.titulo}* solo nos ${quedan === 1 ? 'queda *1*' : `quedan *${quedan}*`}, así que te dejé ${quedan}.`);
    nuevo.push({ ...item, cantidad: quedan });
  }
  if (!agotados.length && !bajados.length) return null;

  const varios = agotados.length > 1;
  const aviso = agotados.length ? `😔 Qué pena contigo: ${conY(agotados)} se nos ${varios ? 'agotaron' : 'agotó'} y ya no nos quedan unidades.` : '';
  if (!nuevo.length) {
    return {
      texto: `${aviso}\n\n¿Te ayudo a escoger otro regalo parecido? 🎁 Cuéntame para quién es o cuánto quieres invertir y te recomiendo algo que sí tengamos.`,
      metadata: { awaiting: '', pending_cart: [] },
    };
  }
  const r = respuestaCarrito(nuevo, context);
  const avisos = [aviso && `${aviso} ${varios ? 'Los quité' : 'Lo quité'} de tu pedido.`, ...bajados].filter(Boolean).join('\n');
  return { ...r, texto: `${avisos}\n\n${r.texto}` };
}

/**
 * El cliente pidió recoger o pagar en tienda y por ahora no se puede: se le
 * explica con claridad y se sigue con el domicilio, conservando sus datos.
 */
async function avisoSoloDomicilio(context: BotContext, cart: CartItem[], previos: DatosEnvio = {}): Promise<BotResponse> {
  const aviso =
    `Por ahora los pedidos que hacemos por este chat se entregan *solo a domicilio* 🛵: ${COSTO_ENVIO === 0 ? 'el envío es *gratis*, ' : ''}llega en ${TIEMPO_ENTREGA} y lo pagas en línea de forma segura. No tenemos recogida ni pago en tienda para estos pedidos.`;
  const yaDio = camposFaltantes(previos).length < CAMPOS_PEDIDOS.length && Object.keys(previos).some((k) => k !== 'telefono' && (previos as any)[k]);
  if (yaDio) {
    return { texto: `${aviso}\n\n${textoFaltantes(previos)}`, metadata: { awaiting: 'datos_envio', pending_cart: cart, pending_datos_envio: previos } };
  }
  const datos = await pedirDatosEnvio(context, cart, previos);
  return { ...datos, texto: `${aviso}\n\n${datos.texto.replace('📦 ¡Perfecto! Para enviarte', '📦 Para enviarte')}` };
}

function preguntarTipoEntrega(cart: CartItem[]): BotResponse {
  return {
    texto: `¡Perfecto! ¿Te lo enviamos a domicilio o prefieres recogerlo en una de nuestras tiendas? 🛵🏪`,
    metadata: { awaiting: 'tipo_entrega', pending_cart: cart },
  };
}

function preguntarSedeRecogida(cart: CartItem[]): BotResponse {
  return {
    texto:
      `¡Buenísimo! ¿En cuál de nuestras tiendas te queda mejor recogerlo? 🏪\n\n` +
      `${MENU_SEDES}\n\n` +
      `Dime el nombre o el número de la que prefieras.`,
    metadata: { awaiting: 'recoger_sede', pending_cart: cart },
  };
}

// ──────────────────────────────────────────
// RESPUESTAS
// ──────────────────────────────────────────

function respuestaSaludo(context: BotContext, cart: CartItem[] = []): BotResponse {
  const nombre = primerNombre(context.cliente.nombre) ? ` ${primerNombre(context.cliente.nombre)}` : '';
  const avisoCarrito = cart.length > 0
    ? `\n\n🛒 _Tienes ${cart.length} producto${cart.length !== 1 ? 's' : ''} en tu carrito. Escribe *carrito* para verlo._`
    : '';
  return {
    texto:
      `¡Hola${nombre}! 👋 Bienvenido a *Tienda Commerk Antioquia*.\n\n` +
      `Soy Sofi, tu asesora de ventas 24/7 ✨\n\n` +
      `Cuéntame, ¿en qué te puedo ayudar? Puedes preguntarme por productos, precios, regalos, envíos o lo que necesites. 😊` +
      avisoCarrito,
    metadata: { awaiting: '', pending_cart: cart },
  };
}

function respuestaProducto(producto: Producto, cart: CartItem[] = []): BotResponse {
  const emoji = asignarEmojiProducto(producto.titulo);
  const disponible = producto.inventario > 0;
  let msg = `${emoji} *${producto.titulo}*\n\n`;
  msg += `💵 Precio: *${variantesDe(producto).length > 0 ? 'desde ' : ''}${formatearPrecioCOP(producto.precio)}*\n`;
  msg += disponible ? `✅ Disponible\n` : `❌ Agotado temporalmente\n`;
  if (producto.descripcion) msg += `\n${producto.descripcion.substring(0, 200)}\n`;
  msg += COSTO_ENVIO === 0
    ? `\n📦 Envío gratis en nuestra zona de domicilio\n`
    : `\n📦 Envío gratis comprando más de ${formatearPrecioCOP(ENVIO_GRATIS_DESDE)}\n`;

  if (cart.length > 0) {
    msg += `\n🛒 _Tienes ${cart.length} producto${cart.length !== 1 ? 's' : ''} en tu carrito._\n`;
  }

  if (disponible) {
    msg += cart.length > 0
      ? `\n¿Lo agregas al carrito? Responde *SI* para agregar o *carrito* para ver tu pedido.`
      : `\n¿Lo quieres? Responde *SI* para comprar o pregúntame por otro producto.`;
  }

  return {
    texto: msg,
    metadata: {
      awaiting: disponible ? 'compra' : '',
      pending_product_id: producto.shopify_id,
      pending_cart: cart,
    },
  };
}

function respuestaEnvio(cart: CartItem[] = []): BotResponse {
  const avisoCarrito = cart.length > 0
    ? `\n\n🛒 _Tienes ${cart.length} producto${cart.length !== 1 ? 's' : ''} en tu carrito. Escribe *pagar* para finalizar._`
    : '';
  return {
    texto:
      `🚚 *COBERTURA DE ENVÍOS*\n\n` +
      `Municipios: ${COBERTURA_ENVIOS.join(', ')}\n\n` +
      (COSTO_ENVIO === 0
        ? `🎁 Envío *GRATIS*, sin monto mínimo\n\n`
        : `💵 Costo de envío: ${formatearPrecioCOP(COSTO_ENVIO)}\n` +
          `🎁 *GRATIS* en compras mayores a ${formatearPrecioCOP(ENVIO_GRATIS_DESDE)}\n\n`) +
      `⏰ Entrega en ${TIEMPO_ENTREGA} después de confirmar el pago\n\n` +
      `¿Necesitas algo más? Cuéntame. 😊` + avisoCarrito,
    metadata: { awaiting: cart.length > 0 ? 'carrito' : '', pending_cart: cart },
  };
}

function respuestaAgradecimiento(cart: CartItem[] = []): BotResponse {
  const avisoCarrito = cart.length > 0
    ? `\n\n🛒 _Tienes ${cart.length} producto${cart.length !== 1 ? 's' : ''} en tu carrito. Escribe *carrito* para verlo._`
    : '';
  return {
    texto: '¡De nada! 😊 Aquí estoy 24/7 para lo que necesites.' + avisoCarrito,
    metadata: { awaiting: cart.length > 0 ? 'carrito' : '', pending_cart: cart },
  };
}

function respuestaDefault(cart: CartItem[] = []): BotResponse {
  const avisoCarrito = cart.length > 0
    ? `\n\n🛒 _Tienes ${cart.length} producto${cart.length !== 1 ? 's' : ''} en tu carrito. Escribe *carrito* para verlo._`
    : '';
  return {
    texto:
      `Disculpa, no entendí bien. 🤔\n\n` +
      `Puedes preguntarme por cualquier producto, presupuesto de regalo, envíos o lo que necesites.\n\n` +
      `¿En qué te puedo ayudar?` + avisoCarrito,
    metadata: { awaiting: cart.length > 0 ? 'carrito' : '', pending_cart: cart },
  };
}
