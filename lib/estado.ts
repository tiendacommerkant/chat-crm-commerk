// ============================================
// ESTADO DE LA CONVERSACIÓN CON EL BOT
// ============================================
//
// El paso en que va el cliente (awaiting) y su carrito (pending_*) se leían
// del último mensaje del bot. Cualquier mensaje intermedio lo borraba: la
// respuesta de un asesor, un recordatorio automático de pago o el acuse de un
// sticker dejaban "awaiting" vacío y el bot olvidaba el carrito. Ahora el
// estado vive en su propia tabla y solo lo cambian las respuestas del bot.
// Si la tabla aún no existe, todo funciona como antes.

import { supabaseAdmin } from './supabase';

export interface EstadoGuardado {
  datos: Record<string, any>;
  updated_at: string;
}

// Lo que es del mensaje y no del estado de la conversación
const NO_ES_ESTADO = new Set(['tipo_wa', 'whatsapp_message_id', 'imagenes', 'estado_wa', 'error_wa', 'transferido_a_asesor', 'fuera_de_horario']);

export function extraerEstado(metadata: Record<string, any> | null | undefined): Record<string, any> {
  const estado: Record<string, any> = {};
  for (const [k, v] of Object.entries(metadata || {})) if (!NO_ES_ESTADO.has(k)) estado[k] = v;
  if (!('awaiting' in estado)) estado.awaiting = '';
  return estado;
}

export async function leerEstadoConversacion(conversacionId: string): Promise<EstadoGuardado | null> {
  const { data, error } = await supabaseAdmin
    .from('estado_conversacion').select('estado, updated_at').eq('conversacion_id', conversacionId).maybeSingle();
  if (error || !data) return null;
  return { datos: (data as any).estado || {}, updated_at: (data as any).updated_at };
}

/** Reemplaza el estado con el de la respuesta del bot. */
export async function guardarEstadoConversacion(conversacionId: string, metadata: Record<string, any> | null | undefined): Promise<void> {
  const { error } = await supabaseAdmin.from('estado_conversacion').upsert({
    conversacion_id: conversacionId,
    estado: extraerEstado(metadata),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'conversacion_id' });
  if (error && !/estado_conversacion/.test(error.message)) console.warn('[Estado]', error.message);
}

interface ItemCarrito { shopify_id: string; titulo: string; cantidad: number; [k: string]: unknown }
export interface LineaPagada { producto_shopify_id: string | null; producto_nombre: string | null; cantidad: number }

/**
 * El estado sin lo que el cliente ya pagó. Antes el carrito seguía guardado
 * después del pago: Yine pagó un kit y unas papas en noviembre (#2698), volvió
 * el 18 dic, Sofi le dijo que "la estaban esperando" y las papas, ya
 * descontinuadas, terminaron cobradas otra vez en el #3055. Lo que agregó
 * aparte del pago se conserva. null si no hay nada que cambiar.
 */
export function estadoSinLoPagado(datos: Record<string, any> | null | undefined, pagado: LineaPagada[]): Record<string, any> | null {
  const cart: ItemCarrito[] = datos?.pending_cart || [];
  if (!datos || !pagado.length) return null;
  const porDescontar = pagado.map((l) => ({ ...l, cantidad: Number(l.cantidad) || 0 }));
  let cambio = false;
  const queda: ItemCarrito[] = [];
  for (const item of cart) {
    let cantidad = item.cantidad;
    for (const l of porDescontar) {
      // El título lleva la botella del kit: distingue dos variantes del mismo producto
      if (String(l.producto_shopify_id) !== String(item.shopify_id) || l.producto_nombre !== item.titulo) continue;
      const resta = Math.min(cantidad, l.cantidad);
      cantidad -= resta;
      l.cantidad -= resta;
    }
    if (cantidad !== item.cantidad) cambio = true;
    if (cantidad > 0) queda.push({ ...item, cantidad });
  }
  // Con el pago se desactivan los links anteriores (lib/links-pago.ts): si queda
  // algo en el carrito va con un link nuevo, no con "el que ya tienes arriba"
  if (!cambio && datos.awaiting !== 'link_enviado') return null;
  // Los totales del resumen eran del carrito anterior
  const { pending_total, pending_subtotal, pending_costo_envio, ...resto } = datos;
  const cerrando = ['link_enviado', 'confirmacion', 'datos_envio', 'carrito'].includes(datos.awaiting);
  return { ...resto, pending_cart: queda, awaiting: !queda.length && cerrando ? '' : cerrando ? 'carrito' : datos.awaiting || '' };
}

/** Quita del carrito guardado lo que se acaba de pagar (lib/pagos-bot.ts). */
export async function quitarLoPagadoDelCarrito(conversacionId: string, pagado: LineaPagada[]): Promise<void> {
  const actual = await leerEstadoConversacion(conversacionId);
  const nuevo = estadoSinLoPagado(actual?.datos, pagado);
  if (nuevo) await guardarEstadoConversacion(conversacionId, nuevo);
}

/** Cambia solo algunas claves (ej. la encuesta) sin perder el carrito. */
export async function fusionarEstadoConversacion(conversacionId: string, cambios: Record<string, any>): Promise<void> {
  const actual = await leerEstadoConversacion(conversacionId);
  await guardarEstadoConversacion(conversacionId, { ...(actual?.datos || {}), ...cambios });
}
