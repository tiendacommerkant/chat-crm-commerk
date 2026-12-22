// ============================================
// PAGOS DEL BOT — qué pasa cuando Wompi aprueba (o rechaza) un pago
// ============================================
// Marca las ventas, crea el pedido en Shopify y confirma al cliente por
// WhatsApp. Una recogida en tienda queda en Estado del sistema (ya no se le
// escribe a la sede: lo coordina el equipo). Lo llama el webhook de Wompi y
// también el bot cuando el cliente dice "ya pagué" y el pago aparece aprobado
// al consultar Wompi (red de seguridad si el webhook falló).

import { supabaseAdmin, actualizarEstadoVenta } from './supabase';
import { crearPedidoShopifyMultiItem, formatearPrecioCOP, stockEnVivo } from './shopify';
import { enviarMensajeWhatsApp } from './whatsapp';
import { esIdUsuarioWhatsApp } from './whatsapp-id';
import { enviarConfirmacionPago, PLANTILLA_CONFIRMACION_PAGO } from './whatsapp-templates';
import { esRecogidaEnTienda, nombreSedeDesdeDireccion } from './sedes';
import { registrarEvento } from './eventos';
import { quitarLoPagadoDelCarrito } from './estado';
import { cerrarLinks, linksDeEstePago } from './links-pago';
import { REGALO, regaloAplica, varianteRegaloDisponible } from './temporada';
import { SEPARADOR_VARIANTE } from './variantes';
import { primerNombre } from './nombre';
import { TIEMPO_ENTREGA } from './cobertura';
import { revisarLimiteDespuesDePago } from './limite-diario';
import { gorraYaEntregada } from './pedidos-repartidos';
import { CORREO_VALIDO, type DatosEnvio } from './bot/datos-envio';
import type { WompiWebhookEvent } from '@/types';

export type TransaccionWompi = WompiWebhookEvent['data']['transaction'];

// Mismas constantes/regla de envío que en bot-logic.ts y ai-sofi.ts — necesarias
// aquí para recalcular el total real cobrado (ver comentario más abajo).
const COSTO_ENVIO        = parseInt(process.env.SHIPPING_COST || '8000');
const ENVIO_GRATIS_DESDE = parseInt(process.env.FREE_SHIPPING_THRESHOLD || '149000');

const CAMPOS_VENTA = 'id, estado, referencia_pago, link_pago, producto_shopify_id, producto_nombre, producto_precio, cantidad, total, direccion_envio, conversacion_id, cliente:clientes(id, nombre, telefono, email)';

/**
 * Ventas del bot que paga esta transacción (un carrito tiene una fila por producto).
 * Los links de pago del bot no llevan la referencia WA-: Wompi les pone la suya
 * ("<link>_<hora>_<azar>") y manda el id del link en payment_link_id. Antes solo
 * se buscaba por WA- y ningún pago hecho con el link se reconocía.
 */
async function ventasDeTransaccion(transaction: TransaccionWompi) {
  if (transaction.reference?.startsWith('WA-')) {
    const { data } = await supabaseAdmin.from('ventas').select(CAMPOS_VENTA).eq('referencia_pago', transaction.reference);
    if (data?.length) return data;
  }
  if (!transaction.payment_link_id) return [];
  const { data } = await supabaseAdmin.from('ventas').select(CAMPOS_VENTA)
    .like('link_pago', `%/l/${transaction.payment_link_id}`);
  return data || [];
}

/**
 * Datos del domicilio que el cliente dio en el chat. Viajan en el mensaje del
 * link de pago (metadata.datos_envio, con la misma referencia), así no hace
 * falta una columna nueva en ventas.
 */
async function datosEnvioDeLaVenta(conversacionId: string | null, reference: string): Promise<DatosEnvio | null> {
  if (!conversacionId) return null;
  const { data } = await supabaseAdmin.from('mensajes').select('metadata')
    .eq('conversacion_id', conversacionId)
    .eq('metadata->>referencia_pago', reference)
    .order('created_at', { ascending: false })
    .limit(5);
  return ((data as any[]) || []).map((m) => m?.metadata?.datos_envio).find(Boolean) || null;
}

/**
 * Lo pagado que hoy no se puede vender (en borrador, archivado o agotado). Un
 * link viejo se puede pagar días después: el pedido se crea igual, porque el
 * cliente ya pagó, pero el equipo se entera antes de despachar. [] si Shopify
 * no responde.
 */
async function pagadoFueraDeVenta(ventas: any[]): Promise<string[]> {
  const stock = await stockEnVivo(ventas.map((v) => String(v.producto_shopify_id || ''))).catch(() => null);
  if (!stock) return [];
  return ventas.filter((v) => {
    const id = String(v.producto_shopify_id || '');
    // En un kit basta con que alguna botella se pueda vender
    const unidades = Array.from(stock.entries()).filter(([k]) => k === id || k.startsWith(`${id}:`)).map(([, n]) => n);
    return unidades.length > 0 && Math.max(...unidades) <= 0;
  }).map((v) => String(v.producto_nombre));
}

// Procesamiento en background — no bloquea la respuesta al webhook
export async function procesarTransaccionBot(transaction: TransaccionWompi) {

  const ventas = await ventasDeTransaccion(transaction);
  if (!ventas.length) return;
  // Referencia del bot (WA-…): es la que conocen el CRM, el pedido de Shopify y los mensajes
  const reference: string = (ventas[0] as any).referencia_pago || transaction.reference;

  // Idempotencia: Wompi puede reintentar la entrega del mismo evento (timeout,
  // respuesta lenta, etc.). Sin esto, cada reintento de "APPROVED" creaba OTRO
  // pedido en Shopify y reenviaba los mensajes de confirmación al cliente y a
  // la sede. Si ya se procesó, no repetir nada. Un intento rechazado deja la
  // venta "cancelada", pero el cliente puede volver a intentar con el mismo
  // link: un pago aprobado posterior sí se procesa.
  const yaProcesado = transaction.status === 'APPROVED'
    ? ventas.every((v) => v.estado === 'pagado')
    : ventas.every((v) => v.estado !== 'pendiente');
  if (yaProcesado) {
    console.log(`[Wompi] Referencia ${reference} ya procesada (estado actual: ${ventas[0].estado}) — evento repetido, se ignora.`);
    return;
  }

  const cliente = ventas[0].cliente as any;
  const telefono: string = cliente?.telefono || '';
  const conversacionId: string | null = ventas[0].conversacion_id || null;
  // Nombre, cédula, correo, barrio y factura que el cliente dio en el chat
  const datosEnvio = await datosEnvioDeLaVenta(conversacionId, reference);
  const nombreCliente: string = datosEnvio?.nombre || cliente?.nombre || '';
  const correoCliente: string | null = datosEnvio?.correo && CORREO_VALIDO.test(datosEnvio.correo)
    ? datosEnvio.correo
    : cliente?.email || null;
  const direccionEnvio: string = (ventas[0] as any).direccion_envio || 'Sin especificar';

  // ¿El cliente eligió recoger en tienda?
  const recogida = esRecogidaEnTienda(direccionEnvio);
  const nombreSede = nombreSedeDesdeDireccion(direccionEnvio);

  // El total real cobrado incluye el envío (si aplica), pero cada fila de
  // "ventas" guarda solo el subtotal de SU ítem (sin envío). Sumarlas da el
  // subtotal del carrito; hay que sumar el envío con la MISMA regla usada al
  // generar el link de pago para que el mensaje de confirmación no le diga al
  // cliente un total menor al que realmente se le cobró.
  const subtotalPedido = ventas.reduce((s, v) => s + Number(v.total), 0);
  const envioAplicado = recogida ? 0 : (subtotalPedido >= ENVIO_GRATIS_DESDE ? 0 : COSTO_ENVIO);
  // El monto que Wompi realmente cobró es la verdad: si la regla de envío
  // cambió entre que se generó el link y se pagó, recalcular daría otro total.
  const montoCobrado = Number((transaction as any).amount_in_cents) / 100;
  const totalPedido = montoCobrado > 0 ? Math.round(montoCobrado) : subtotalPedido + envioAplicado;

  if (transaction.status === 'APPROVED') {
    // 1. Marcar TODAS las ventas como pagadas (lo más crítico). Solo el primer
    // aviso que las encuentre pendientes sigue: Wompi puede repetir el evento y
    // dos avisos casi simultáneos creaban dos pedidos.
    // (ventas no tiene columna de método de pago: va en la nota del pedido de Shopify)
    const { data: reclamadas, error: errReclamo } = await supabaseAdmin
      .from('ventas')
      .update({ estado: 'pagado', updated_at: new Date().toISOString() })
      .in('id', ventas.map((v) => v.id))
      .in('estado', ['pendiente', 'cancelado'])
      .select('id');
    if (errReclamo) {
      await registrarEvento('error', 'wompi', `Pago aprobado de ${reference} pero no se pudo marcar la venta: ${errReclamo.message}`);
      return;
    }
    if (!reclamadas?.length) return;
    await registrarEvento('info', 'wompi', `Pago del bot aprobado: ${reference} (${formatearPrecioCOP(totalPedido)})`);
    // Se apagan el link pagado y los que tenía abiertos: nadie paga dos veces
    const links = await linksDeEstePago(cliente?.id || null, { referencia: reference, inicio: (transaction as any).created_at || null, lineas: ventas as any[] })
      .catch(async (e) => {
        await registrarEvento('error', 'wompi', `Pago de ${reference}: no se pudo revisar si el cliente tenía otros links abiertos (${e?.message})`);
        return { cerrar: [], quedan: [] };
      });
    // Va a la par del pedido, sin demorarlo
    const cierreDeLinks = cerrarLinks(links.cerrar, `pago de ${reference}`, (ventas[0] as any).link_pago);
    // Lo pagado ya no está "pendiente": si no se quita, Sofi se lo vuelve a
    // ofrecer y a cobrar. (Con otro link en curso, el carrito es de esa compra.)
    if (conversacionId && !links.quedan.length) {
      await quitarLoPagadoDelCarrito(conversacionId, ventas as any[])
        .catch((e) => console.error('[pagos-bot] No se pudo vaciar el carrito pagado:', e?.message));
    }

    // Antes de crear el pedido, que descuenta el inventario
    const fueraDeVenta = await pagadoFueraDeVenta(ventas as any[]);

    // 2. Crear UN solo pedido Shopify con todos los productos + notificar WhatsApp
    // Gorra de regalo por compras desde $199.000, igual que en la tienda online
    // (va a $0 con el primer color que tenga unidades). Es UNA POR CLIENTE: si ya
    // la recibió en otro pedido (mismo celular, correo, cédula o dirección), no va.
    const aplicaRegalo = regaloAplica(subtotalPedido);
    const gorraYaEn = aplicaRegalo
      ? await gorraYaEntregada({
          telefono: esIdUsuarioWhatsApp(telefono) ? null : telefono,
          email: correoCliente,
          cedula: datosEnvio?.cedula || null,
          direccion: datosEnvio?.direccion && !recogida
            ? { address1: datosEnvio.direccion, address2: datosEnvio.barrio ? `Barrio ${datosEnvio.barrio}` : null, city: datosEnvio.municipio || null }
            : null,
        }).catch(() => null)
      : null;
    const regalo = aplicaRegalo && !gorraYaEn ? await varianteRegaloDisponible().catch(() => null) : null;
    const itemsPedido = ventas.map((v) => ({
      productoShopifyId: v.producto_shopify_id, cantidad: v.cantidad, productoNombre: v.producto_nombre,
      precioUnitario: Number(v.producto_precio) || (v.cantidad ? Number(v.total) / v.cantidad : null),
    }));
    if (regalo) itemsPedido.push({ productoShopifyId: REGALO.productoShopifyId, cantidad: 1, productoNombre: `${REGALO.nombre}${SEPARADOR_VARIANTE}${regalo.title}`, precioUnitario: 0 });
    const resumenProductos = ventas.map((v) => `${v.producto_nombre} × ${v.cantidad}`).join(', ') + (regalo ? ` + ${REGALO.nombreCorto} (regalo)` : '');
    // Línea de entrega de la confirmación (una sola línea: WhatsApp no acepta saltos en un campo)
    const entregaConfirmacion = recogida
      ? `queda listo para recoger en ${nombreSede}; te avisamos por aquí`
      : `llega en ${TIEMPO_ENTREGA}; te avisamos por aquí cuando salga`;
    const [shopifyResult] = await Promise.allSettled([
      crearPedidoShopifyMultiItem({
        items: itemsPedido,
        clienteNombre: nombreCliente || null,
        // Un cliente con nombre de usuario no tiene número: Shopify rechaza
        // un "teléfono" con formato de ID de usuario y el pedido no se crearía.
        clienteTelefono: esIdUsuarioWhatsApp(telefono) ? '' : telefono,
        clienteEmail: correoCliente,
        direccionEnvio,
        datosEnvio: recogida ? null : datosEnvio,
        referenciaPago: reference,
        metodoPago: transaction.payment_method_type,
      }),
      telefono ? enviarConfirmacionPago(telefono, nombreCliente, resumenProductos, formatearPrecioCOP(totalPedido), entregaConfirmacion) : Promise.resolve(),
    ]);

    const orderNumber = shopifyResult.status === 'fulfilled' ? (shopifyResult.value as any)?.orderNumber : null;
    const shopifyOrderNum = orderNumber ? `#${orderNumber}` : '';
    if (fueraDeVenta.length) {
      await registrarEvento('error', 'pedidos',
        `Pedido ${shopifyOrderNum || reference}: se pagó ${fueraDeVenta.join(', ')}, que está agotado o fuera de venta. Hablar con el cliente antes de despachar.`);
    }
    if (!orderNumber) {
      const motivo = shopifyResult.status === 'fulfilled' ? (shopifyResult.value as any)?.error : (shopifyResult as any).reason?.message;
      await registrarEvento('error', 'wompi', `Pago confirmado de ${reference} pero NO se creó el pedido en Shopify: ${motivo || 'sin detalle'}`);
    } else {
      // La ficha del cliente y el panel leen pedidos_shopify: se registra aquí
      // mismo, sin esperar el aviso de Shopify (un pedido creado por API ya
      // pagado no dispara orders/paid y la compra no aparecía en la ficha).
      const ahora = new Date().toISOString();
      const { error: errPedido } = await supabaseAdmin.from('pedidos_shopify').upsert({
        shopify_order_id: (shopifyResult as any).value?.orderId,
        shopify_order_number: String(orderNumber),
        cliente_id: cliente?.id || null,
        email: correoCliente,
        telefono: telefono || null,
        nombre_cliente: nombreCliente || 'Cliente WhatsApp',
        total: totalPedido,
        subtotal: subtotalPedido,
        total_descuentos: 0,
        moneda: 'COP',
        estado_financiero: 'paid',
        estado_fulfillment: null,
        items: [
          ...ventas.map((v) => ({ title: v.producto_nombre, quantity: v.cantidad, price: Number(v.producto_precio) || 0 })),
          ...(regalo ? [{ title: `${REGALO.nombre}${SEPARADOR_VARIANTE}${regalo.title}`, quantity: 1, price: 0 }] : []),
        ],
        // origen y referencia: Ventas y el panel saben que es la misma compra que la fila de `ventas`
        direccion_envio: {
          address1: datosEnvio?.direccion && !recogida ? datosEnvio.direccion : direccionEnvio,
          ...(datosEnvio && !recogida ? {
            address2: datosEnvio.barrio ? `Barrio ${datosEnvio.barrio}` : undefined,
            city: datosEnvio.municipio,
            phone: datosEnvio.telefono,
            cedula: datosEnvio.cedula,
            factura_electronica: datosEnvio.factura === 'SI',
          } : {}),
          origen: 'bot',
          referencia_pago: reference,
        },
        shopify_created_at: ahora,
        notificado_whatsapp: true,
        updated_at: ahora,
      }, { onConflict: 'shopify_order_id' });
      if (errPedido) console.error('[pagos-bot] No se pudo registrar el pedido en pedidos_shopify:', errPedido.message);
    }

    // Black Week: si con este pago pasó el límite de unidades del día, se avisa al equipo
    const orderId = shopifyResult.status === 'fulfilled' ? (shopifyResult.value as any)?.orderId : null;
    await revisarLimiteDespuesDePago(
      { id: cliente?.id || null, telefono, email: correoCliente, nombre: nombreCliente },
      shopifyOrderNum || reference,
      orderId ? `gid://shopify/Order/${orderId}` : null
    ).catch((e) => console.error('[pagos-bot] No se pudo revisar el límite diario:', e?.message));

    // 3. Guardar mensaje de confirmación en conversación (no bloquea)
    if (telefono && conversacionId) {
      const lineasProductos = ventas
        .map((v) => `📦 *${v.producto_nombre}* × ${v.cantidad}`)
        .join('\n') + (regalo ? `\n🎁 *${REGALO.nombreCorto}* × 1 (regalo)` : '') +
        // Sin número de pedido: la coincidencia puede ser solo la dirección
        (gorraYaEn ? `\n🎁 La gorra de regalo es una por cliente y ya va en una compra anterior.` : '');
      const cierre = recogida
        ? `\n🏪 Tu pedido quedará *listo para recoger en ${nombreSede}*. Te avisamos apenas puedas pasar. ¡Gracias! 🎉`
        : `\n🚚 Tu pedido llega en ${TIEMPO_ENTREGA}. Te avisamos por aquí cuando salga. ¡Gracias! 🎉`;
      const msgConfirmacion =
        `✅ *¡Pago confirmado!*\n\n` +
        `Hola ${primerNombre(nombreCliente) || 'amigo'}, recibimos tu pago correctamente.\n\n` +
        `${lineasProductos}\n` +
        `💵 Total pagado: *${formatearPrecioCOP(totalPedido)}*\n` +
        (shopifyOrderNum ? `🔢 Pedido Shopify: *${shopifyOrderNum}*\n` : '') +
        cierre;

      await Promise.allSettled([
        supabaseAdmin.from('mensajes').insert({
          conversacion_id: conversacionId,
          tipo: 'bot',
          contenido: msgConfirmacion,
          metadata: {
            tipo_wa: 'template',
            plantilla: PLANTILLA_CONFIRMACION_PAGO,
            evento: 'pago_confirmado',
            referencia_pago: reference,
            shopify_order_number: orderNumber || null,
            awaiting: '',
          },
        }),
        supabaseAdmin
          .from('conversaciones')
          .update({ updated_at: new Date().toISOString() })
          .eq('id', conversacionId),
        supabaseAdmin.from('notificaciones_wa').insert({
          telefono,
          tipo: 'pedido_confirmado',
          referencia_id: ventas[0].id,
          mensaje: `Pago confirmado. Pedido ${shopifyOrderNum}`,
          estado: 'enviado',
        }).then(),
      ]);
    }

    // 4. Recogida en tienda: ya NO se le escribe a la sede por WhatsApp
    // (decisión del equipo, 17 nov: el chat no se pasa a las tiendas). El
    // equipo de ecommerce la ve en Estado del sistema y en Shopify (etiqueta
    // recoger-en-tienda) y coordina la entrega con la sede.
    if (recogida && nombreSede) {
      await registrarEvento('info', 'pedidos',
        `Pedido ${shopifyOrderNum || reference} para recoger en ${nombreSede}: ${nombreCliente || 'Cliente'} · ${formatearPrecioCOP(totalPedido)}. Coordinar la entrega con la sede.`,
        { referencia: reference, sede: nombreSede });
    }
    await cierreDeLinks;

  } else if (transaction.status === 'DECLINED' || transaction.status === 'VOIDED') {
    await Promise.allSettled(ventas.map((v) => actualizarEstadoVenta(v.id, 'cancelado')));

    if (telefono) {
      const msgDeclinado =
        `⚠️ *Pago no procesado*\n\n` +
        `Tu pago no fue aprobado.\n\n` +
        `Puedes intentarlo de nuevo o contactar a tu banco. 😊`;

      await Promise.allSettled([
        enviarMensajeWhatsApp(telefono, msgDeclinado),
        conversacionId
          ? supabaseAdmin.from('mensajes').insert({
              conversacion_id: conversacionId,
              tipo: 'bot',
              contenido: msgDeclinado,
              metadata: { tipo_wa: 'text', evento: 'pago_fallido', awaiting: '' },
            })
          : Promise.resolve(),
      ]);
    }
  }
}
