// ============================================
// SHOPIFY API CLIENT
// ============================================

import type { ShopifyProduct } from '@/types';
import { SEPARADOR_VARIANTE, type Variante } from './variantes';
import { CORREO_VALIDO, type DatosEnvio } from './bot/datos-envio';
import { PREFIJO_RECOGIDA } from './sedes';

const SHOPIFY_STORE = process.env.SHOPIFY_STORE!;
const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN!;
const SHOPIFY_API_VERSION = '2024-01';

const SHOPIFY_API_URL = `https://${SHOPIFY_STORE}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}`;

/**
 * Obtener todos los productos de Shopify
 */
export async function obtenerProductosShopify(limite: number = 250): Promise<ShopifyProduct[]> {
  try {
    const response = await fetch(
      `${SHOPIFY_API_URL}/products.json?limit=${limite}&status=active`,
      {
        headers: {
          'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
          'Content-Type': 'application/json',
        },
        next: { revalidate: 300 }, // Cache por 5 minutos
      }
    );

    if (!response.ok) {
      throw new Error(`Error de Shopify: ${response.status}`);
    }

    const data = await response.json();
    return data.products || [];
  } catch (error) {
    console.error('Error obteniendo productos de Shopify:', error);
    return [];
  }
}

/**
 * Todos los productos activos, recorriendo todas las páginas y sin caché.
 * A diferencia de obtenerProductosShopify, lanza error si Shopify falla: la
 * sincronización usa esta lista para desactivar lo que falta, y una lista
 * incompleta apagaría productos que sí se venden.
 */
export async function obtenerProductosActivosShopify(): Promise<ShopifyProduct[]> {
  const productos: ShopifyProduct[] = [];
  let url: string | null = `${SHOPIFY_API_URL}/products.json?limit=250&status=active`;

  for (let pagina = 0; url && pagina < 40; pagina++) {
    const response: Response = await fetch(url, {
      headers: { 'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN },
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Error de Shopify: ${response.status}`);
    const data = await response.json();
    productos.push(...(data.products || []));
    // Paginación por cursor: <...page_info=...>; rel="next"
    const siguiente = (response.headers.get('link') || '').match(/<([^>]+)>;\s*rel="next"/);
    url = siguiente ? siguiente[1] : null;
  }
  if (url) throw new Error('Shopify devolvió demasiadas páginas de productos');

  return productos;
}

/**
 * Obtener un producto específico por ID
 */
export async function obtenerProductoShopify(productoId: string): Promise<ShopifyProduct | null> {
  try {
    const response = await fetch(
      `${SHOPIFY_API_URL}/products/${productoId}.json`,
      {
        headers: {
          'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
          'Content-Type': 'application/json',
        },
        next: { revalidate: 300 },
      }
    );

    if (!response.ok) {
      return null;
    }

    const data = await response.json();
    return data.product || null;
  } catch (error) {
    console.error('Error obteniendo producto de Shopify:', error);
    return null;
  }
}

/**
 * El producto como está YA en Shopify (sin la caché de 5 minutos de
 * obtenerProductoShopify), con inventory_management en cada variante. null si
 * no existe o Shopify no responde.
 */
export async function obtenerProductoAlDia(productoId: string): Promise<ShopifyProduct | null> {
  try {
    const response = await fetch(`${SHOPIFY_API_URL}/products/${productoId}.json`, {
      headers: { 'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN },
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data.product || null;
  } catch (error) {
    console.error('Error leyendo producto al día:', error);
    return null;
  }
}

/**
 * Verificar inventario disponible de un producto
 */
export async function verificarInventarioShopify(
  productoId: string
): Promise<{ disponible: boolean; cantidad: number }> {
  try {
    const producto = await obtenerProductoShopify(productoId);
    
    if (!producto || !producto.variants || producto.variants.length === 0) {
      return { disponible: false, cantidad: 0 };
    }

    const variant = producto.variants[0];
    const cantidad = variant.inventory_quantity || 0;

    return {
      disponible: cantidad > 0,
      cantidad,
    };
  } catch (error) {
    console.error('Error verificando inventario:', error);
    return { disponible: false, cantidad: 0 };
  }
}

/**
 * Unidades que se pueden vender YA de cada producto, leídas en vivo en Shopify
 * (la caché de Sofi depende de los avisos y puede ir atrás). Llave "producto"
 * = su primera variante; "producto:variante" = esa variante; 9999 = sin
 * límite. null si Shopify no responde: en ese caso no se frena la venta.
 * Un producto en borrador, archivado o borrado cuenta como 0 aunque tenga
 * inventario: 21 dic 2026, las Papas MonteRojo (en borrador desde noviembre,
 * con 49 unidades) se vendieron en el #3055.
 */
export async function stockEnVivo(productIds: string[]): Promise<Map<string, number> | null> {
  const tienda = process.env.SHOPIFY_STORE;
  const token = process.env.SHOPIFY_ACCESS_TOKEN;
  const ids = Array.from(new Set(productIds.filter(Boolean)));
  if (!tienda || !token || !ids.length) return null;
  try {
    const r = await fetch(
      `https://${tienda}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/products.json?ids=${ids.join(',')}&fields=id,status,variants&limit=250`,
      { headers: { 'X-Shopify-Access-Token': token }, cache: 'no-store', signal: AbortSignal.timeout(6000) }
    );
    if (!r.ok) return null;
    const { products } = await r.json();
    if (!Array.isArray(products)) return null;
    const stock = new Map<string, number>(ids.map((id) => [id, 0]));
    for (const p of products) {
      const seVende = !p.status || p.status === 'active';
      (p.variants || []).forEach((v: ShopifyProduct['variants'][number], i: number) => {
        const n = seVende ? inventarioVariante(v) : 0;
        if (i === 0) stock.set(String(p.id), n);
        stock.set(`${p.id}:${v.id}`, n);
      });
    }
    return stock;
  } catch (error) {
    console.error('Error leyendo stock en vivo:', error);
    return null;
  }
}

/**
 * Buscar productos por título o keywords
 */
export async function buscarProductosShopify(query: string): Promise<ShopifyProduct[]> {
  try {
    const productos = await obtenerProductosShopify();
    
    const queryLower = query.toLowerCase();
    
    return productos.filter((producto) => {
      const titulo = producto.title.toLowerCase();
      const tags = producto.tags.toLowerCase();
      const tipo = producto.product_type.toLowerCase();
      
      return (
        titulo.includes(queryLower) ||
        tags.includes(queryLower) ||
        tipo.includes(queryLower)
      );
    });
  } catch (error) {
    console.error('Error buscando productos:', error);
    return [];
  }
}

/**
 * Mapear producto de Shopify a formato simple para el bot
 */
// Inventario ilimitado si Shopify no rastrea stock o permite vender sin stock
function inventarioVariante(variant: ShopifyProduct['variants'][number]): number {
  const noRastreo = !variant.inventory_management || (variant.inventory_management as any) === null;
  const politicaContinue = variant.inventory_policy === 'continue';
  if (noRastreo || politicaContinue) return 9999; // ilimitado
  return Math.max(0, variant.inventory_quantity || 0);
}

/**
 * Frase de la descripción que dice qué trae el producto además de la botella
 * ("Incluye vaso gratis - Edición especial…"). La caché guarda solo los
 * primeros 200 caracteres de la descripción y esa frase suele ir al final: sin
 * ella Sofi no distingue el estuche de la botella sola (caso estuche Oscuro,
 * 24 nov). Solo frases que empiezan con "Incluye"; las secciones "¿Qué incluye
 * el kit?" no cuentan (el nombre del kit ya dice qué es).
 */
export function fraseIncluye(html?: string | null): string | null {
  const texto = (html || '').replace(/<[^>]*>/g, '\n').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ');
  const m = texto.match(/(?:^|[.!?\n]\s*)(Incluye\s+(?!el\b|la\b|los\b|las\b|este\b|esta\b|tu\b)[^.!?¿\n]{3,90})/);
  return m ? m[1].trim().replace(/[\s\-–:,]+$/, '') : null;
}

export function mapearProductoParaBot(producto: ShopifyProduct) {
  const variant = producto.variants?.[0];

  // Productos "Arma tu kit": una variante por botella, cada una con su precio.
  // Antes solo se guardaba la primera (la más cara) y el bot cobraba ese
  // precio con cualquier botella. Se guardan todas en metadata.variantes y el
  // precio del producto pasa a ser el "desde".
  const variantes: Variante[] = (producto.variants?.length || 0) > 1
    ? producto.variants.map((v) => ({
        id: v.id.toString(),
        titulo: v.title,
        precio: parseFloat(v.price),
        inventario: inventarioVariante(v),
      }))
    : [];
  const incluye = fraseIncluye(producto.body_html);
  const metadata: Record<string, any> = { ...(variantes.length ? { variantes } : {}), ...(incluye ? { incluye } : {}) };

  return {
    shopify_id: producto.id.toString(),
    titulo: producto.title,
    descripcion: producto.body_html?.replace(/<[^>]*>/g, '').substring(0, 200) || '',
    precio: variantes.length
      ? Math.min(...variantes.map((v) => v.precio))
      : variant ? parseFloat(variant.price) : 0,
    inventario: variantes.length
      ? Math.max(...variantes.map((v) => v.inventario))
      : variant ? inventarioVariante(variant) : 0,
    imagen_url: producto.image?.src || null,
    categoria: producto.product_type || 'General',
    tags: producto.tags ? producto.tags.split(', ') : [],
    activo: producto.status === 'active',
    metadata: Object.keys(metadata).length ? metadata : null,
  };
}

/**
 * Asignar emoji basado en el nombre del producto (para mensajes de WhatsApp)
 */
export function asignarEmojiProducto(titulo: string): string {
  const tituloLower = titulo.toLowerCase();
  
  if (tituloLower.includes('carta de oro')) return '🍾';
  if (tituloLower.includes('gran reserva')) return '👑';
  if (tituloLower.includes('león dormido') || tituloLower.includes('leon dormido')) return '🦁';
  if (tituloLower.includes('manzanares')) return '🥃';
  if (tituloLower.includes('aguardiente')) return '🥃';
  if (tituloLower.includes('tradicional')) return '🍾';
  if (tituloLower.includes('oscuro')) return '🌑';
  if (tituloLower.includes('esencial')) return '✨';
  if (tituloLower.includes('cheers')) return '🥂';
  if (tituloLower.includes('kit') || tituloLower.includes('ancheta')) return '🎁';
  if (tituloLower.includes('gin')) return '🍸';
  
  return '🍾'; // Default
}

/**
 * Obtener pedidos de Shopify
 */
export async function obtenerPedidosShopify(limite: number = 50, status: string = 'any'): Promise<import('@/types').ShopifyOrder[]> {
  try {
    const response = await fetch(
      `${SHOPIFY_API_URL}/orders.json?limit=${limite}&status=${status}&order=created_at+desc`,
      {
        headers: {
          'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }
    );
    if (!response.ok) throw new Error(`Shopify orders error: ${response.status}`);
    const data = await response.json();
    return data.orders || [];
  } catch (error) {
    console.error('Error obteniendo pedidos de Shopify:', error);
    return [];
  }
}

/**
 * Obtener un pedido de Shopify por su ID — estado en TIEMPO REAL
 * (incluye financial_status, fulfillment_status y fulfillments con tracking)
 */
export async function obtenerPedidoShopifyPorId(orderId: number | string): Promise<any | null> {
  try {
    const response = await fetch(
      `${SHOPIFY_API_URL}/orders/${orderId}.json`,
      {
        headers: {
          'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }
    );
    if (!response.ok) return null;
    const data = await response.json();
    return data.order || null;
  } catch (error) {
    console.error('Error obteniendo pedido Shopify por ID:', error);
    return null;
  }
}

/**
 * Registrar webhooks en Shopify (elimina los existentes primero)
 */
export async function registrarWebhooksShopify(baseUrl: string): Promise<{ topic: string; success: boolean; error?: string }[]> {
  const topics = [
    'orders/paid',
    'orders/cancelled',
    'orders/fulfilled',
    'checkouts/create',
    'checkouts/update',
    'products/update',
    'products/delete',
  ];
  const address = `${baseUrl}/api/webhook/shopify`;

  // 1. Eliminar webhooks existentes para no duplicar
  const existentes = await listarWebhooksShopify();
  await Promise.all(
    existentes
      .filter((w: any) => topics.includes(w.topic))
      .map(async (w: any) => {
        await fetch(`${SHOPIFY_API_URL}/webhooks/${w.id}.json`, {
          method: 'DELETE',
          headers: { 'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN },
        });
      })
  );

  // 2. Registrar con la URL actual
  const resultados = await Promise.all(
    topics.map(async (topic) => {
      try {
        const response = await fetch(`${SHOPIFY_API_URL}/webhooks.json`, {
          method: 'POST',
          headers: {
            'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            webhook: { topic, address, format: 'json' },
          }),
        });
        const data = await response.json();
        if (!response.ok) {
          const msg = data.errors ? JSON.stringify(data.errors) : `HTTP ${response.status}`;
          return { topic, success: false, error: msg };
        }
        return { topic, success: true };
      } catch (err: any) {
        return { topic, success: false, error: err.message };
      }
    })
  );

  return resultados;
}

/**
 * Listar webhooks registrados en Shopify
 */
export async function listarWebhooksShopify() {
  try {
    const response = await fetch(
      `${SHOPIFY_API_URL}/webhooks.json`,
      {
        headers: {
          'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return data.webhooks || [];
  } catch (error) {
    console.error('Error listando webhooks:', error);
    return [];
  }
}

/**
 * Extraer teléfono de un pedido Shopify (prueba múltiples fuentes)
 */
export function extraerTelefonoPedido(order: import('@/types').ShopifyOrder): string | null {
  return (
    order.customer?.phone ||
    order.phone ||
    order.billing_address?.phone ||
    order.shipping_address?.phone ||
    null
  );
}

/**
 * Extraer teléfono de un checkout Shopify
 */
export function extraerTelefonoCheckout(checkout: import('@/types').ShopifyCheckout): string | null {
  return (
    checkout.customer?.phone ||
    checkout.phone ||
    checkout.billing_address?.phone ||
    checkout.shipping_address?.phone ||
    null
  );
}

/**
 * Crear pedido draft en Shopify a partir de una venta por WhatsApp
 */
export async function crearPedidoShopify(params: {
  productoShopifyId: string;
  cantidad: number;
  clienteNombre?: string | null;
  clienteTelefono: string;
  clienteEmail?: string | null;
  direccionEnvio: string;
  referenciaPago: string;
  metodoPago?: string;
}): Promise<{ success: boolean; orderId?: number; orderNumber?: number; error?: string }> {
  try {
    // Obtener producto para conseguir el variant_id
    const producto = await obtenerProductoShopify(params.productoShopifyId);
    if (!producto || !producto.variants?.length) {
      return { success: false, error: 'Producto no encontrado en Shopify' };
    }
    const variantId = producto.variants[0].id;

    // Parsear dirección simple (ciudad del texto)
    const nombreParts = (params.clienteNombre || 'Cliente WhatsApp').split(' ');
    const firstName = nombreParts[0] || 'Cliente';
    const lastName = nombreParts.slice(1).join(' ') || 'WhatsApp';

    const orderPayload = {
      order: {
        line_items: [{ variant_id: variantId, quantity: params.cantidad }],
        customer: {
          first_name: firstName,
          last_name: lastName,
          phone: params.clienteTelefono || undefined,
          email: params.clienteEmail || undefined,
        },
        shipping_address: {
          first_name: firstName,
          last_name: lastName,
          address1: params.direccionEnvio,
          phone: params.clienteTelefono || undefined,
          country: 'CO',
          country_code: 'CO',
        },
        financial_status: 'paid',
        // Descuenta el inventario (por defecto la API no lo hace); sin bloquear si
        // el stock quedó en cero: el cliente ya pagó y el pedido debe existir
        inventory_behaviour: 'decrement_ignoring_policy',
        tags: `whatsapp,bot,ref:${params.referenciaPago}`,
        note: `Venta por WhatsApp Bot | Pago: ${params.metodoPago || 'Wompi'} | Ref: ${params.referenciaPago}`,
        send_receipt: false,
        send_fulfillment_receipt: false,
      },
    };

    const response = await fetch(`${SHOPIFY_API_URL}/orders.json`, {
      method: 'POST',
      headers: {
        'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(orderPayload),
    });

    const data = await response.json();

    if (!response.ok) {
      const errMsg = data.errors ? JSON.stringify(data.errors) : `HTTP ${response.status}`;
      console.error('Error creando pedido en Shopify:', errMsg);
      return { success: false, error: errMsg };
    }

    return {
      success: true,
      orderId: data.order?.id,
      orderNumber: data.order?.order_number,
    };
  } catch (error) {
    console.error('Error en crearPedidoShopify:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Error desconocido' };
  }
}

/** Shopify rechazó el pedido porque el celular ya es de otro cliente. */
export function telefonoRepetido(errores: unknown): boolean {
  // {"customer.phone_number":["has already been taken"]}
  return /phone[^\]]*already been taken/i.test(JSON.stringify(errores ?? ''));
}

/**
 * Crear UN pedido en Shopify con MÚLTIPLES productos (carrito multi-ítem)
 */
export async function crearPedidoShopifyMultiItem(params: {
  // productoNombre lleva la variante elegida ("Kit Decantador — Carta de Oro")
  // precioUnitario: lo que pagó el cliente; sin él Shopify pone el precio base
  // de la variante, que en Black Friday no es el del catálogo de oferta
  items: Array<{ productoShopifyId: string; cantidad: number; productoNombre?: string; precioUnitario?: number | null }>;
  clienteNombre?: string | null;
  clienteTelefono: string;
  clienteEmail?: string | null;
  direccionEnvio: string;
  /** Datos del domicilio que el cliente dio en el chat (cédula, barrio, factura…) */
  datosEnvio?: DatosEnvio | null;
  referenciaPago: string;
  metodoPago?: string;
}): Promise<{ success: boolean; orderId?: number; orderNumber?: number; error?: string }> {
  try {
    // Resolver variant_id de cada producto
    const lineItems: Array<{ variant_id: number; quantity: number; price?: string }> = [];
    for (const item of params.items) {
      const producto = await obtenerProductoShopify(item.productoShopifyId);
      if (!producto || !producto.variants?.length) {
        console.error('Producto no encontrado en Shopify:', item.productoShopifyId);
        continue;
      }
      // La botella elegida viaja en el nombre del ítem, igual que se guardó en
      // ventas. Antes siempre salía la primera variante (Gran Reserva).
      const variante = producto.variants.length > 1 && item.productoNombre
        ? producto.variants.find((v) => item.productoNombre!.endsWith(`${SEPARADOR_VARIANTE}${v.title}`))
        : undefined;
      if (producto.variants.length > 1 && !variante) {
        console.error('[Shopify] No se identificó la variante, se usa la primera:', item.productoNombre);
      }
      const precio = Number(item.precioUnitario);
      lineItems.push({
        variant_id: (variante || producto.variants[0]).id,
        quantity: item.cantidad,
        ...(precio > 0 && { price: precio.toFixed(2) }),
      });
    }

    if (lineItems.length === 0) {
      return { success: false, error: 'Ningún producto válido para el pedido' };
    }

    const d = params.datosEnvio || null;
    const nombreParts = (d?.nombre || params.clienteNombre || 'Cliente WhatsApp').split(' ');
    const firstName = nombreParts[0] || 'Cliente';
    const lastName = nombreParts.slice(1).join(' ') || 'WhatsApp';
    // Un correo mal escrito hace que Shopify rechace el pedido completo
    const correo = [d?.correo, params.clienteEmail].find((c) => !!c && CORREO_VALIDO.test(c)) || undefined;
    const telefonoEntrega = d?.telefono || params.clienteTelefono || undefined;
    // Lo que el equipo necesita para despachar y facturar, visible en el pedido
    const detalles = d ? [
      d.cedula && { name: 'Cédula', value: d.cedula },
      d.factura && { name: 'Factura electrónica', value: d.factura === 'SI' ? 'SÍ' : 'NO' },
      d.correo && { name: 'Correo', value: d.correo },
      d.telefono && { name: 'Teléfono de contacto', value: d.telefono },
      d.barrio && { name: 'Barrio', value: d.barrio },
    ].filter(Boolean) as Array<{ name: string; value: string }> : [];

    const orderPayload = {
      order: {
        line_items: lineItems,
        customer: {
          first_name: firstName,
          last_name: lastName,
          phone: params.clienteTelefono || undefined,
          email: correo,
        },
        shipping_address: {
          first_name: firstName,
          last_name: lastName,
          // El checkout web pide la cédula en este campo ("NIT o cédula"): así
          // queda en el mismo lugar del pedido venga de la página o de WhatsApp
          ...(d?.cedula ? { company: d.cedula } : {}),
          address1: d?.direccion || params.direccionEnvio,
          ...(d?.barrio ? { address2: `Barrio ${d.barrio}` } : {}),
          ...(d?.municipio ? { city: d.municipio, province: 'Antioquia' } : {}),
          phone: telefonoEntrega,
          country: 'CO',
          country_code: 'CO',
        },
        ...(correo ? { email: correo } : {}),
        ...(detalles.length ? { note_attributes: detalles } : {}),
        financial_status: 'paid',
        // Descuenta el inventario (por defecto la API no lo hace); sin bloquear si
        // el stock quedó en cero: el cliente ya pagó y el pedido debe existir
        inventory_behaviour: 'decrement_ignoring_policy',
        tags: `whatsapp,bot,ref:${params.referenciaPago}${d?.factura === 'SI' ? ',factura-electronica' : ''}${params.direccionEnvio.startsWith(PREFIJO_RECOGIDA) ? ',recoger-en-tienda' : ''}`,
        note: `Venta por WhatsApp Bot | Pago: ${params.metodoPago || 'Wompi'} | Ref: ${params.referenciaPago}` +
          (d ? ` | CC: ${d.cedula || '—'} | Factura electrónica: ${d.factura === 'SI' ? 'SÍ' : 'NO'}` : ''),
        send_receipt: false,
        send_fulfillment_receipt: false,
      },
    };

    const enviar = (payload: typeof orderPayload) => fetch(`${SHOPIFY_API_URL}/orders.json`, {
      method: 'POST',
      headers: {
        'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    let response = await enviar(orderPayload);
    let data = await response.json();

    // 13 y 14 dic: el celular del WhatsApp ya era de otro cliente de Shopify
    // (creado en un checkout de la web con otro correo) y Shopify rechazó el
    // pedido YA PAGADO: "customer.phone_number has already been taken". Se
    // reintenta sin el celular en la ficha del cliente: el pedido queda a
    // nombre de quien compró y el teléfono de contacto va en la dirección de
    // envío (de ahí lo leen el despacho y el aviso de envío).
    if (!response.ok && telefonoRepetido(data.errors)) {
      console.warn('[Shopify] Celular ya usado por otro cliente; se reintenta sin él en la ficha:', params.referenciaPago);
      const { phone: _sinTelefono, ...clienteSinTelefono } = orderPayload.order.customer;
      response = await enviar({ order: { ...orderPayload.order, customer: clienteSinTelefono as typeof orderPayload.order.customer } });
      data = await response.json();
    }

    if (!response.ok) {
      const errMsg = data.errors ? JSON.stringify(data.errors) : `HTTP ${response.status}`;
      console.error('Error creando pedido multi-ítem en Shopify:', errMsg);
      return { success: false, error: errMsg };
    }

    return {
      success: true,
      orderId: data.order?.id,
      orderNumber: data.order?.order_number,
    };
  } catch (error) {
    console.error('Error en crearPedidoShopifyMultiItem:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Error desconocido' };
  }
}

/**
 * Formatear precio en pesos colombianos
 */
export function formatearPrecioCOP(precio: number): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    minimumFractionDigits: 0,
  }).format(precio);
}

/**
 * Obtener checkouts abandonados de Shopify (carritos que no completaron la compra)
 */
export async function obtenerCheckoutsAbandonadosShopify(limite: number = 250): Promise<any[]> {
  try {
    const response = await fetch(
      `${SHOPIFY_API_URL}/checkouts.json?limit=${limite}&status=open`,
      {
        headers: {
          'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }
    );
    if (!response.ok) throw new Error(`Shopify checkouts error: ${response.status}`);
    const data = await response.json();
    return data.checkouts || [];
  } catch (error) {
    console.error('Error obteniendo checkouts abandonados de Shopify:', error);
    return [];
  }
}

/** Pedido por su número visible para el cliente (#2692). */
export async function obtenerPedidoShopifyPorNumero(numero: string | number): Promise<any | null> {
  try {
    const nombre = encodeURIComponent('#' + String(numero).replace(/\D/g, ''));
    const r = await fetch(`${SHOPIFY_API_URL}/orders.json?name=${nombre}&status=any&limit=1`, {
      headers: { 'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN, 'Content-Type': 'application/json' }, cache: 'no-store',
    });
    if (!r.ok) return null;
    return (await r.json()).orders?.[0] || null;
  } catch (error) {
    console.error('Error buscando pedido por número:', error);
    return null;
  }
}

/**
 * Pedidos del cliente buscándolo en Shopify por teléfono o correo, para los
 * pedidos de la tienda web que no quedaron en el CRM (ej. los avisos
 * rechazados entre el 30 de octubre y el 6 de noviembre).
 */
export async function buscarPedidosShopifyPorCliente(telefono?: string | null, email?: string | null): Promise<any[]> {
  const digitos = String(telefono || '').replace(/\D/g, '');
  const consultas = [digitos.length >= 10 ? `phone:+${digitos}` : '', email ? `email:${email}` : ''].filter(Boolean);
  const headers = { 'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN, 'Content-Type': 'application/json' };
  for (const q of consultas) {
    try {
      const r = await fetch(`https://${SHOPIFY_STORE}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST', headers, cache: 'no-store',
        body: JSON.stringify({ query: 'query($q: String!) { customers(first: 3, query: $q) { nodes { legacyResourceId } } }', variables: { q } }),
      });
      if (!r.ok) continue;
      const j = await r.json();
      for (const c of j.data?.customers?.nodes || []) {
        const o = await fetch(`${SHOPIFY_API_URL}/orders.json?customer_id=${c.legacyResourceId}&status=any&limit=5`, { headers, cache: 'no-store' });
        if (!o.ok) continue;
        const pedidos: any[] = (await o.json()).orders || [];
        if (pedidos.length) return pedidos.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      }
    } catch (error) {
      console.error('Error buscando pedidos por cliente:', error);
    }
  }
  return [];
}
