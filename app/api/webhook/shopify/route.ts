// ============================================
// SHOPIFY WEBHOOK HANDLER — Todos los eventos
// ============================================
// Topics manejados:
//   orders/paid        → sync pedido + WhatsApp cliente
//   orders/cancelled   → actualizar estado + WhatsApp
//   orders/fulfilled   → notificar envío por WhatsApp
//   checkouts/create   → registrar carrito en progreso
//   checkouts/update   → actualizar carrito
//   products/update    → sync inventario
//   products/delete    → desactivar producto
// ============================================

import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { clavesWebhookShopify, firmaShopifyValida } from '@/lib/firma-shopify';
import { extraerTelefonoPedido } from '@/lib/shopify';
import { actualizarProductoDesdeAviso } from '@/lib/catalogo';
import { formatearNumeroWhatsApp } from '@/lib/whatsapp';
import {
  notificarPedidoConfirmado,
  notificarPedidoCancelado,
  notificarPedidoEnviado,
} from '@/lib/notificaciones';
import type { ShopifyOrder, ShopifyCheckout } from '@/types';
import { guardarCheckout } from '@/lib/carritos';
import { registrarEvento } from '@/lib/eventos';
import { cerrarLinksPorCompraWeb } from '@/lib/links-pago';
import { esPedidoSinCobro, textoPedidoSinCobro } from '@/lib/pedido-sin-cobro';

// Hora del último aviso recibido por tema: los checkouts registrados en
// Shopify no dejaban filas y no había forma de saber si llegaban.
async function registrarAviso(topic: string) {
  const { data } = await supabaseAdmin.from('configuracion').select('valor').eq('clave', 'shopify_avisos').maybeSingle();
  await supabaseAdmin.from('configuracion').upsert({
    clave: 'shopify_avisos',
    valor: { ...((data as any)?.valor || {}), [topic]: new Date().toISOString() },
    actualizado_por: 'shopify',
    updated_at: new Date().toISOString(),
  }, { onConflict: 'clave' });
}


// ─── Handler orders/paid ─────────────────────────────────────────────────────
async function handleOrderPaid(order: ShopifyOrder) {
  const telefono = extraerTelefonoPedido(order);
  const nombreCliente = [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' ') || 'Cliente';
  const telefonoFormateado = telefono ? formatearNumeroWhatsApp(telefono) : null;

  // Pedidos creados por el bot tienen el tag "bot" — no re-notificar por WA
  const esPedidoBot = String((order as any).tags || '').includes('bot');

  // 1. Buscar o crear cliente en CRM
  // IMPORTANTE: usar maybeSingle() — .single() lanza error si el cliente no existe
  let clienteId: string | null = null;
  if (telefonoFormateado) {
    const { data: clienteExistente } = await supabaseAdmin
      .from('clientes')
      .select('id')
      .eq('telefono', telefonoFormateado)
      .maybeSingle();

    if (clienteExistente) {
      clienteId = clienteExistente.id;
    } else {
      const { data: nuevoCliente } = await supabaseAdmin
        .from('clientes')
        .insert({ telefono: telefonoFormateado, nombre: nombreCliente, email: order.email || null })
        .select('id')
        .maybeSingle();
      clienteId = nuevoCliente?.id || null;
    }
  }

  // 2. Guardar en pedidos_shopify — SIEMPRE primero, antes de cualquier notificación
  const items = (order.line_items || []).map((i) => ({
    title: i.title,
    quantity: i.quantity,
    price: parseFloat(i.price),
  }));

  const { error: upsertError } = await supabaseAdmin.from('pedidos_shopify').upsert({
    shopify_order_id: order.id,
    shopify_order_number: order.order_number.toString(),
    cliente_id: clienteId,
    email: order.email || null,
    telefono: telefonoFormateado,
    nombre_cliente: nombreCliente,
    total: parseFloat(order.total_price),
    subtotal: parseFloat(order.subtotal_price),
    total_descuentos: parseFloat(order.total_discounts || '0'),
    moneda: order.currency,
    estado_financiero: order.financial_status,
    estado_fulfillment: order.fulfillment_status,
    items,
    // Un pedido que nació en el bot lleva su referencia dentro de la dirección
    // (sin columna nueva): así Ventas y el panel no lo cuentan dos veces.
    direccion_envio: esPedidoBot
      ? { ...(order.shipping_address || {}), origen: 'bot', referencia_pago: String((order as any).tags || '').match(/ref:(WA-[\w-]+)/)?.[1] || null }
      : order.shipping_address || null,
    shopify_created_at: order.created_at,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'shopify_order_id' });

  if (upsertError) {
    // Error grave: el pedido no se guardó — lanzar para que quede en logs
    throw new Error(`[pedidos_shopify upsert] ${upsertError.message}`);
  }

  // 3. Marcar carrito como convertido — por email Y por teléfono
  const ts = new Date().toISOString();
  if (order.email) {
    await supabaseAdmin
      .from('carritos_abandonados')
      .update({ estado: 'convertido', updated_at: ts })
      .eq('email', order.email)
      .in('estado', ['en_progreso', 'abandonado', 'notificado']);
  }
  if (telefonoFormateado) {
    await supabaseAdmin
      .from('carritos_abandonados')
      .update({ estado: 'convertido', updated_at: ts })
      .eq('telefono', telefonoFormateado)
      .in('estado', ['en_progreso', 'abandonado', 'notificado']);
  }

  // Compró en la página lo que tenía con link de pago en el chat: se desactiva
  if (clienteId && !esPedidoBot) {
    await cerrarLinksPorCompraWeb(clienteId, {
      numero: String(order.order_number),
      productos: (order.line_items || []).map((i: any) => String(i.product_id || '')).filter(Boolean),
      creado: order.created_at,
    }).catch((e) => registrarEvento('error', 'wompi', `Pedido #${order.order_number}: no se pudieron revisar los links del chat (${e?.message})`));
  }

  // El límite de Black Week y la gorra repetida de los pedidos de la tienda los
  // revisa la tarea de cada 10 minutos (lib/pedidos-repartidos.ts): reconoce al
  // cliente también por cédula y dirección, y aquí Shopify manda este aviso dos
  // veces casi al mismo tiempo (salían dos alertas por pedido).

  // Pedido en $0 sin ningún producto cobrado (#2900, 5 dic: solo la Caja
  // Cartón): alerta al equipo y NO se le confirma al cliente un pedido vacío.
  // Se reclama igual que la confirmación porque este aviso llega dos veces.
  if (esPedidoSinCobro(order as any)) {
    const { data: reclamado } = await supabaseAdmin
      .from('pedidos_shopify')
      .update({ notificado_whatsapp: true })
      .eq('shopify_order_id', order.id)
      .eq('notificado_whatsapp', false)
      .select('shopify_order_id');
    if (reclamado?.length) {
      await registrarEvento('error', 'pedidos', textoPedidoSinCobro(order as any, nombreCliente, telefonoFormateado), { shopify_order_id: order.id });
    }
    return;
  }

  // 4. Notificar por WhatsApp SOLO para pedidos del sitio web
  // Los pedidos del bot (tag "bot") ya recibieron notificación en el webhook de Wompi
  if (telefonoFormateado && !esPedidoBot) {
    // La tienda tiene dos suscripciones a orders/paid (la de la app y la del
    // admin) y llegan casi al mismo tiempo: solo la primera que marque el
    // pedido como notificado envía el mensaje.
    const { data: reclamado } = await supabaseAdmin
      .from('pedidos_shopify')
      .update({ notificado_whatsapp: true })
      .eq('shopify_order_id', order.id)
      .eq('notificado_whatsapp', false)
      .select('shopify_order_id');
    if (!reclamado?.length) return;

    const r = await notificarPedidoConfirmado({
      shopify_order_id: order.id.toString(),
      shopify_order_number: order.order_number.toString(),
      nombre_cliente: nombreCliente,
      telefono: telefonoFormateado,
      total: parseFloat(order.total_price),
      items: (order.line_items || []).map((i) => ({ title: i.title, quantity: i.quantity, price: i.price })),
    }).catch((err) => {
      console.error('[handleOrderPaid] Error WA notification:', err?.message);
      return { success: false };
    });
    // Si no salió, se libera para que un reintento de Shopify lo vuelva a intentar
    if (!r?.success) {
      await supabaseAdmin.from('pedidos_shopify').update({ notificado_whatsapp: false }).eq('shopify_order_id', order.id);
    }
  }
}

// ─── Handler orders/cancelled ────────────────────────────────────────────────
async function handleOrderCancelled(order: ShopifyOrder) {
  await supabaseAdmin
    .from('pedidos_shopify')
    .update({ estado_financiero: 'cancelled', updated_at: new Date().toISOString() })
    .eq('shopify_order_id', order.id);

  const telefono = extraerTelefonoPedido(order);
  const telefonoFormateado = telefono ? formatearNumeroWhatsApp(telefono) : null;
  const nombreCliente = [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' ') || 'Cliente';

  if (telefonoFormateado) {
    await notificarPedidoCancelado({
      shopify_order_id: order.id.toString(),
      shopify_order_number: order.order_number.toString(),
      nombre_cliente: nombreCliente,
      telefono: telefonoFormateado,
      total: parseFloat(order.total_price),
    });
  }
}

// ─── Handler orders/fulfilled ────────────────────────────────────────────────
async function handleOrderFulfilled(order: ShopifyOrder) {
  await supabaseAdmin
    .from('pedidos_shopify')
    .update({ estado_fulfillment: 'fulfilled', updated_at: new Date().toISOString() })
    .eq('shopify_order_id', order.id);

  const telefono = extraerTelefonoPedido(order);
  const telefonoFormateado = telefono ? formatearNumeroWhatsApp(telefono) : null;
  const nombreCliente = [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' ') || 'Cliente';

  if (telefonoFormateado) {
    const fulfillment = (order as any).fulfillments?.[0];
    // Envío real (Estándar, Local Delivery…); sin método de envío o de recogida, no
    const envio = (order as any).shipping_lines?.[0];
    const conEnvio = !!envio && !/recog|pickup|retiro|tienda/i.test(`${envio.title || ''} ${envio.code || ''}`);
    await notificarPedidoEnviado({
      con_envio: conEnvio,
      shopify_order_id: order.id.toString(),
      shopify_order_number: order.order_number.toString(),
      nombre_cliente: nombreCliente,
      telefono: telefonoFormateado,
      tracking_number: fulfillment?.tracking_number,
      tracking_company: fulfillment?.tracking_company,
    });
  }
}

// ─── Handler checkouts/create + checkouts/update ─────────────────────────────
// Solo guarda: el recordatorio lo envía /api/cron/recuperar-carritos con
// todas las reglas (horario, plantilla, un mensaje por semana…)
async function handleCheckout(checkout: ShopifyCheckout) {
  await guardarCheckout(checkout);
}

// ─── Handler products/update ─────────────────────────────────────────────────
// El aviso no trae inventory_management: el producto se lee en la API (lib/catalogo.ts)
async function handleProductUpdate(payload: any) {
  await actualizarProductoDesdeAviso(payload);
}

// ─── Handler products/delete ─────────────────────────────────────────────────
// Un producto borrado en Shopify no puede seguir ofreciéndose en el bot
async function handleProductDelete(payload: any) {
  if (!payload.id) return;
  await supabaseAdmin
    .from('productos')
    .update({ activo: false, updated_at: new Date().toISOString() })
    .eq('shopify_id', String(payload.id));
}

// ─── POST ─────────────────────────────────────────────────────────────────────
export async function POST(req: Request) {
  let topic = 'unknown';
  try {
    const body = await req.text();
    const hmac = req.headers.get('x-shopify-hmac-sha256');
    topic = req.headers.get('x-shopify-topic') || '';
    const claves = clavesWebhookShopify();
    if (!claves.length) {
      // Sin clave no hay forma de saber si el evento viene de Shopify: se rechaza
      console.error('[Shopify webhook] SHOPIFY_WEBHOOK_SECRET / SHOPIFY_CLIENT_SECRET no configurados — rechazando webhook por seguridad');
    }

    if (!firmaShopifyValida(body, hmac, claves)) {
      await registrarEvento('aviso', 'shopify-webhook', `Aviso de Shopify rechazado (firma inválida): ${topic || 'sin tema'}`);
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    await registrarAviso(topic).catch(() => {});

    const payload = JSON.parse(body);

    // Procesar en try/catch individual para siempre retornar 200
    // (Shopify deja de reintentar solo con 200; los 500 causan reintentos infinitos)
    try {
      switch (topic) {
        case 'orders/paid':
          await handleOrderPaid(payload as ShopifyOrder);
          break;
        case 'orders/cancelled':
          await handleOrderCancelled(payload as ShopifyOrder);
          break;
        case 'orders/fulfilled':
          await handleOrderFulfilled(payload as ShopifyOrder);
          break;
        case 'checkouts/create':
        case 'checkouts/update':
          await handleCheckout(payload as ShopifyCheckout);
          break;
        case 'products/update':
        case 'products/create':
          await handleProductUpdate(payload);
          break;
        case 'products/delete':
          await handleProductDelete(payload);
          break;
        default:
          console.log(`Shopify webhook topic no manejado: ${topic}`);
      }
    } catch (handlerError: any) {
      // Log detallado para diagnóstico pero siempre 200 para evitar reintentos
      console.error(`[Shopify webhook] Error en handler "${topic}":`, handlerError?.message, handlerError?.stack);
      await registrarEvento('error', 'shopify-webhook', `Error procesando ${topic}: ${handlerError?.message || handlerError}`);
    }

    return NextResponse.json({ success: true, topic }, { status: 200 });
  } catch (error: any) {
    console.error(`[Shopify webhook] Error crítico (topic=${topic}):`, error?.message);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
