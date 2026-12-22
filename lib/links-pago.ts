// ============================================
// LINKS DE PAGO — cerrar los que un pago aprobado deja sin sentido
// ============================================
// Wompi no apaga los links: siguen activos y sin vencimiento. 9 dic 2026: José
// pagó 10 estuches (#2922) y le quedaron abiertos otros dos links, uno por los
// mismos 10 ($507.000), con recordatorio de pago incluido. Pedido del equipo
// (22 dic): cuando se aprueba un pago, se desactivan.

import { supabaseAdmin } from './supabase';
import { desactivarLinkWompi } from './wompi';
import { registrarEvento } from './eventos';

export interface VentaConLink {
  id: string;
  estado: string;
  referencia_pago: string | null;
  link_pago: string | null;
  conversacion_id: string | null;
  producto_shopify_id: string | null;
  producto_nombre: string | null;
  cantidad: number;
  created_at: string;
}
type Linea = Pick<VentaConLink, 'producto_shopify_id' | 'producto_nombre' | 'cantidad'>;

const CAMPOS = 'id, estado, referencia_pago, link_pago, conversacion_id, producto_shopify_id, producto_nombre, cantidad, created_at';

/** Links sin pagar del cliente: cada uno con todas sus líneas. */
function porLink(ventas: VentaConLink[]): VentaConLink[][] {
  const grupos = new Map<string, VentaConLink[]>();
  for (const v of ventas) {
    if (!v.link_pago || !['pendiente', 'cancelado'].includes(v.estado)) continue;
    grupos.set(v.link_pago, [...(grupos.get(v.link_pago) || []), v]);
  }
  return Array.from(grupos.values());
}

const huella = (lineas: Linea[]) =>
  lineas.map((l) => `${l.producto_shopify_id}|${l.producto_nombre}|${Number(l.cantidad)}`).sort().join('\n');

/**
 * Qué links se cierran con un pago del bot: todos los que tenía antes de
 * empezar a pagar (el nuevo los reemplazó) y, de los posteriores, el que cobra
 * exactamente lo mismo. Uno posterior por otra cosa es una compra nueva: con
 * PSE el pago tarda minutos y el cliente alcanza a pedir más mientras tanto.
 */
export function linksPorCerrar(ventas: VentaConLink[], pago: { referencia: string; inicio: string | null; lineas: Linea[] }) {
  const inicio = pago.inicio ? new Date(pago.inicio).getTime() : NaN;
  const pagado = huella(pago.lineas);
  const cerrar: VentaConLink[][] = [];
  const quedan: VentaConLink[][] = [];
  for (const g of porLink(ventas)) {
    if (g[0].referencia_pago === pago.referencia) continue;
    const anterior = !(new Date(g[0].created_at).getTime() > inicio);
    if (anterior || huella(g) === pagado) cerrar.push(g);
    // Uno rechazado no cuenta como compra en curso
    else if (g.some((v) => v.estado === 'pendiente')) quedan.push(g);
  }
  return { cerrar, quedan };
}

async function linksDelCliente(clienteId: string): Promise<VentaConLink[]> {
  const { data, error } = await supabaseAdmin.from('ventas').select(CAMPOS)
    .eq('cliente_id', clienteId).in('estado', ['pendiente', 'cancelado'])
    .order('created_at', { ascending: false }).limit(100);
  if (error) throw error;
  return (data as VentaConLink[]) || [];
}

/**
 * Desactiva los links en Wompi y deja sus ventas como canceladas, para que ni
 * el bot ni los recordatorios los vuelvan a mandar. Si Wompi no responde queda
 * la alerta con el link, para apagarlo a mano. Nunca lanza error.
 */
export async function cerrarLinks(grupos: VentaConLink[][], motivo: string, pagado?: string | null): Promise<void> {
  try {
    const pendientes = grupos.flat().filter((v) => v.estado === 'pendiente').map((v) => v.id);
    if (pendientes.length) {
      const { error } = await supabaseAdmin.from('ventas')
        .update({ estado: 'cancelado', updated_at: new Date().toISOString() })
        .in('id', pendientes).eq('estado', 'pendiente');
      if (error) await registrarEvento('error', 'wompi', `No se pudieron cancelar las ventas de los links viejos (${motivo}): ${error.message}`);
    }
    const otros = grupos.map((g) => g[0].link_pago!);
    const links = Array.from(new Set([...(pagado ? [pagado] : []), ...otros]));
    const ok = await Promise.all(links.map((l) => desactivarLinkWompi(l)));
    const fallaron = links.filter((_, i) => !ok[i]);
    if (fallaron.length) await registrarEvento('error', 'wompi', `No se pudo desactivar en Wompi (${motivo}): ${fallaron.join(', ')}. Desactivarlo a mano para que no se pague dos veces.`);
    const cerrados = otros.filter((l) => !fallaron.includes(l));
    if (cerrados.length) await registrarEvento('info', 'wompi', `Links sin pagar desactivados (${motivo}): ${cerrados.join(', ')}`);
  } catch (e: any) {
    console.error('[links-pago] No se pudieron cerrar los links:', e?.message);
  }
}

/** Links que cierra este pago del bot. Si no se pueden leer, solo el pagado. */
export async function linksDeEstePago(clienteId: string | null, pago: Parameters<typeof linksPorCerrar>[1]) {
  if (!clienteId) return { cerrar: [], quedan: [] };
  return linksPorCerrar(await linksDelCliente(clienteId), pago);
}

/**
 * Compró en la página: se cierran sus links del chat que cobran algo de lo que
 * ya compró allá. Los de otros productos siguen. Devuelve, por conversación, lo
 * que hay que sacar del carrito guardado.
 */
export function linksPorCompraWeb(ventas: VentaConLink[], productos: string[], hasta: string) {
  const comprados = new Set(productos);
  const limite = new Date(hasta).getTime();
  const repetida = (v: VentaConLink) => comprados.has(String(v.producto_shopify_id));
  const cerrar = porLink(ventas).filter((g) => g.some((v) => v.estado === 'pendiente') && g.some(repetida) && !(new Date(g[0].created_at).getTime() > limite));
  const repetidas = cerrar.length ? cerrar[0].filter(repetida) : [];
  return { cerrar, repetidas };
}

export async function cerrarLinksPorCompraWeb(clienteId: string, pedido: { numero: string; productos: string[]; creado: string }): Promise<void> {
  const { cerrar, repetidas } = linksPorCompraWeb(await linksDelCliente(clienteId), pedido.productos, pedido.creado);
  if (!cerrar.length) return;
  const conversacionId = cerrar[0][0].conversacion_id;
  if (conversacionId) {
    const { quitarLoPagadoDelCarrito } = await import('./estado');
    await quitarLoPagadoDelCarrito(conversacionId, repetidas).catch(() => {});
  }
  await cerrarLinks(cerrar, `compró lo mismo en la página, pedido #${pedido.numero}`);
}
