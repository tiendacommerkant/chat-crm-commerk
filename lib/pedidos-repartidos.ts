// ============================================
// PEDIDOS REPARTIDOS — una gorra por cliente y límite de Black Week
// ============================================
// Algunos clientes parten la compra en varios pedidos (a veces cambiando la
// cédula) para llevar más de 6 unidades en Black Week o dos gorras de regalo.
// Decisión del equipo (27 nov): la gorra es UNA POR CLIENTE en toda la
// promoción, y es el mismo cliente si coincide el celular, el correo, la
// cédula o la dirección de envío.
//
// Cada 10 minutos (cron recuperar-carritos) se revisan los pedidos recién
// llegados:
//  - gorra repetida → se quita del pedido (vuelve al inventario; el cobro no
//    cambia porque va en $0), etiqueta gorra-repetida y nota para bodega;
//  - más de 6 unidades el mismo día en Black Week → etiqueta
//    excede-limite-diario, nota y aviso en Estado del sistema (el equipo
//    decide si llama al cliente o cancela).
// Solo se tocan pedidos de las últimas horas sin despachar: uno viejo puede
// haber salido ya aunque Shopify no lo tenga marcado.
import { registrarEvento } from './eventos';
import { LIMITE_DIARIO, REGALO, diaColombia } from './temporada';

const ESTADOS_COMPRA = ['paid', 'partially_paid', 'partially_refunded', 'pending', 'authorized'];
/** Solo se corrigen pedidos creados en esta ventana (el cron corre cada 10 min). */
export const VENTANA_REVISION_MS = 2 * 3_600_000;
export const ETIQUETA_GORRA = 'gorra-repetida';
export const ETIQUETA_LIMITE = 'excede-limite-diario';

// Datos de la propia tienda que no identifican a un cliente
const TELEFONOS_TIENDA = new Set(['3174644945', '6044803140']);
const CORREO_TIENDA = /@(commerk|tiendacommerk)/i;

interface Direccion { name?: string | null; address1?: string | null; address2?: string | null; city?: string | null; phone?: string | null; company?: string | null }
export interface LineaPedido { id: number; product_id?: number | null; title: string; variant_title?: string | null; quantity: number; current_quantity?: number | null; price: string | number }
export interface PedidoTienda {
  id: number; name: string; created_at: string; cancelled_at?: string | null;
  financial_status?: string | null; fulfillment_status?: string | null;
  email?: string | null; phone?: string | null; note?: string | null; tags?: string | null;
  customer?: { id?: number | null; phone?: string | null } | null;
  shipping_address?: Direccion | null; billing_address?: Direccion | null;
  note_attributes?: Array<{ name: string; value: string | null }> | null;
  line_items: LineaPedido[];
  admin_graphql_api_id?: string;
}

// ── Funciones puras ─────────────────────────────────────────────────────────

const cantidad = (l: LineaPedido) => Number(l.current_quantity ?? l.quantity) || 0;
const esGorra = (l: LineaPedido) => String(l.product_id || '') === REGALO.productoShopifyId;

export function unidadesPagas(o: PedidoTienda): number {
  return o.line_items.filter((l) => Number(l.price) > 0).reduce((s, l) => s + cantidad(l), 0);
}
export function gorrasDelPedido(o: PedidoTienda): number {
  return o.line_items.filter(esGorra).reduce((s, l) => s + cantidad(l), 0);
}
export function pedidoVigente(o: PedidoTienda): boolean {
  return !o.cancelled_at && ESTADOS_COMPRA.includes(String(o.financial_status || ''));
}
const tieneEtiqueta = (o: PedidoTienda, e: string) => String(o.tags || '').split(',').map((t) => t.trim()).includes(e);

const sinTildes = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const SECUENCIAS = ['01234567890', '09876543210'];
/** Números inventados ("9", "000000", "123456") no sirven para reconocer a nadie. */
function numeroUtil(d: string, min: number): boolean {
  return d.length >= min && !/^(\d)\1+$/.test(d) && !SECUENCIAS.some((s) => s.includes(d));
}
function celular10(t?: string | null): string {
  const d = String(t || '').replace(/\D/g, '');
  const c = d.length >= 10 ? d.slice(-10) : '';
  return c && numeroUtil(c.slice(3), 7) && !TELEFONOS_TIENDA.has(c) ? c : '';
}
function documento(v?: string | null): string {
  // "901101253-1" (NIT con dígito de verificación) cuenta como 901101253
  const d = String(v || '').split('-')[0].replace(/\D/g, '');
  return numeroUtil(d, 6) && d.length <= 11 ? d : '';
}

// La abreviatura puede venir pegada al número ("Carrera43A", "apto901")
const ABREVIATURAS: Array<[RegExp, string]> = [
  [/\b(carrera|carrer|cra|crr|cr|kra|kr|k)(?=\d|\b)/g, 'cra'],
  [/\b(calle|cll|cl|call)(?=\d|\b)/g, 'cl'],
  [/\b(avenida|avda|av)(?=\d|\b)/g, 'av'],
  [/\b(diagonal|diag|dg)(?=\d|\b)/g, 'dg'],
  [/\b(transversal|transv|trans|trv|tv|tr)(?=\d|\b)/g, 'tv'],
  [/\b(circular|circ|cq)(?=\d|\b)/g, 'cq'],
  [/\b(apartamento|apto|apt|ap)(?=\d|\b)/g, 'apto'],
  [/\b(oficina|ofic|of)(?=\d|\b)/g, 'of'],
  [/\b(numero|nro|no|n)(?=\d|\b)/g, ''],
  [/\b(colombia|antioquia|ant)\b/g, ''],
];
/** "CRA 54a #30b26. Bello" y "Cra54a#30b26" (Bello) dan la misma llave. */
export function llaveDireccion(a?: Direccion | null): string {
  if (!a?.address1) return '';
  const ciudad = sinTildes(String(a.city || '')).replace(/[^a-z0-9 ]/g, ' ').trim();
  let texto = sinTildes(`${a.address1} ${a.address2 || ''}`).replace(/[^a-z0-9]+/g, ' ');
  if (ciudad) texto = texto.split(ciudad).join(' ');
  for (const [re, rem] of ABREVIATURAS) texto = texto.replace(re, rem);
  const base = texto.replace(/[^a-z0-9]/g, '');
  return base.length >= 6 ? `${base}|${ciudad.replace(/[^a-z0-9]/g, '')}` : '';
}

/** Datos con los que se reconoce a la misma persona en otro pedido. */
export function clavesCliente(o: Pick<PedidoTienda, 'email' | 'phone' | 'customer' | 'shipping_address' | 'billing_address' | 'note_attributes'>): string[] {
  const claves = new Set<string>();
  for (const t of [o.phone, o.customer?.phone, o.shipping_address?.phone, o.billing_address?.phone]) {
    const c = celular10(t);
    if (c) claves.add(`tel:${c}`);
  }
  const correo = String(o.email || '').trim().toLowerCase();
  if (correo.includes('@') && !CORREO_TIENDA.test(correo)) claves.add(`correo:${correo}`);
  for (const n of o.note_attributes || []) {
    if (/documento|c[eé]dula|nit/i.test(n.name)) { const d = documento(n.value); if (d) claves.add(`doc:${d}`); }
  }
  const empresa = documento(o.shipping_address?.company);
  if (empresa) claves.add(`doc:${empresa}`);
  const dir = llaveDireccion(o.shipping_address);
  if (dir) claves.add(`dir:${dir}`);
  return [...claves];
}

/** Agrupa los pedidos de la misma persona (comparten alguna clave, aunque sea por cadena). */
export function agruparPorCliente(pedidos: PedidoTienda[]): Map<number, PedidoTienda[]> {
  const padre = new Map<number, number>();
  const raiz = (x: number): number => { let r = x; while (padre.get(r) !== r) r = padre.get(r)!; padre.set(x, r); return r; };
  const dueño = new Map<string, number>();
  for (const o of pedidos) padre.set(o.id, o.id);
  for (const o of pedidos) {
    for (const k of clavesCliente(o)) {
      const otro = dueño.get(k);
      if (otro === undefined) dueño.set(k, o.id);
      else { const a = raiz(o.id), b = raiz(otro); if (a !== b) padre.set(a, b); }
    }
  }
  const grupos = new Map<number, PedidoTienda[]>();
  for (const o of pedidos) {
    const r = raiz(o.id);
    if (!grupos.has(r)) grupos.set(r, []);
    grupos.get(r)!.push(o);
  }
  const porPedido = new Map<number, PedidoTienda[]>();
  for (const g of grupos.values()) {
    g.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
    for (const o of g) porPedido.set(o.id, g);
  }
  return porPedido;
}

export interface RevisionPedido {
  /** La gorra ya va en este pedido anterior del mismo cliente. */
  gorraYaEn?: string;
  /** Unidades del día (Black Week) con los pedidos que se suman. */
  excede?: { unidades: number; pedidos: string[]; dia: string };
}

/** Qué está mal en un pedido mirando los pedidos anteriores del mismo cliente. */
export function revisarPedido(o: PedidoTienda, grupo: PedidoTienda[]): RevisionPedido {
  const anteriores = grupo.filter((p) => p.id !== o.id && pedidoVigente(p) && (p.created_at < o.created_at || (p.created_at === o.created_at && p.id < o.id)));
  const r: RevisionPedido = {};
  if (gorrasDelPedido(o) > 0) {
    const conGorra = anteriores.find((p) => gorrasDelPedido(p) > 0);
    if (conGorra) r.gorraYaEn = conGorra.name;
  }
  const dia = diaColombia(new Date(o.created_at));
  if (dia >= LIMITE_DIARIO.desde && dia <= LIMITE_DIARIO.hasta) {
    const delDia = anteriores.filter((p) => diaColombia(new Date(p.created_at)) === dia);
    const unidades = unidadesPagas(o) + delDia.reduce((s, p) => s + unidadesPagas(p), 0);
    if (unidades > LIMITE_DIARIO.unidades && delDia.length) r.excede = { unidades, pedidos: delDia.map((p) => p.name), dia };
  }
  return r;
}

/** El cliente ya recibió la gorra en un pedido de la promoción (para el bot antes de crear el pedido). */
export function pedidoConGorraDe(claves: string[], pedidos: PedidoTienda[]): string | null {
  if (!claves.length) return null;
  const buscadas = new Set(claves);
  const grupos = agruparPorCliente(pedidos);
  for (const o of pedidos) {
    if (!clavesCliente(o).some((k) => buscadas.has(k))) continue;
    const conGorra = (grupos.get(o.id) || [o]).find((p) => pedidoVigente(p) && gorrasDelPedido(p) > 0);
    if (conGorra) return conGorra.name;
  }
  return null;
}

const fechaCorta = (dia: string) => {
  const [, m, d] = dia.split('-');
  return `${Number(d)} ${['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'][Number(m) - 1]}`;
};
export function notaGorra(pedido: string): string {
  return `[CRM] Gorra quitada: este cliente ya la recibió en ${pedido} (es una por cliente).`;
}
export function notaLimite(e: NonNullable<RevisionPedido['excede']>): string {
  return `[CRM] Límite Black Week: con ${e.pedidos.join(', ')} suma ${e.unidades} unidades el ${fechaCorta(e.dia)} (máximo ${LIMITE_DIARIO.unidades} por día).`;
}

// ── Shopify ─────────────────────────────────────────────────────────────────

function shopify() {
  const tienda = String(process.env.SHOPIFY_STORE || '');
  const dominio = tienda.includes('.') ? tienda : `${tienda}.myshopify.com`;
  return { base: `https://${dominio}/admin/api/2025-10`, headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN || '', 'Content-Type': 'application/json' } };
}

const CAMPOS = 'id,name,created_at,cancelled_at,financial_status,fulfillment_status,email,phone,note,tags,customer,shipping_address,billing_address,note_attributes,line_items,admin_graphql_api_id';

/** Pedidos de la promoción de la gorra (desde REGALO.desde). */
export async function pedidosDeLaPromocion(): Promise<PedidoTienda[]> {
  const { base, headers } = shopify();
  const desde = `${REGALO.desde}T00:00:00-05:00`;
  let url: string | null = `${base}/orders.json?status=any&limit=250&created_at_min=${encodeURIComponent(desde)}&fields=${CAMPOS}`;
  const pedidos: PedidoTienda[] = [];
  for (let pagina = 0; url && pagina < 20; pagina++) {
    const r: Response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000), cache: 'no-store' });
    if (!r.ok) throw new Error(`Shopify respondió HTTP ${r.status} al listar pedidos`);
    pedidos.push(...(((await r.json())?.orders || []) as PedidoTienda[]));
    url = (r.headers.get('link') || '').match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
  }
  return pedidos;
}

async function gql(query: string, variables: Record<string, unknown>): Promise<any> {
  const { base, headers } = shopify();
  const r = await fetch(`${base}/graphql.json`, { method: 'POST', headers, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(15_000) });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 200));
  return j.data;
}

/** Quita la gorra del pedido con una edición (vuelve al inventario, no se avisa al cliente). */
async function quitarGorra(o: PedidoTienda, yaEn: string): Promise<void> {
  const id = o.admin_graphql_api_id || `gid://shopify/Order/${o.id}`;
  const inicio = await gql(`mutation($id: ID!) { orderEditBegin(id: $id) { calculatedOrder { id lineItems(first: 50) { nodes { id quantity variant { product { id } } } } } userErrors { message } } }`, { id });
  const calc = inicio.orderEditBegin?.calculatedOrder;
  if (!calc) throw new Error(inicio.orderEditBegin?.userErrors?.[0]?.message || 'no se pudo editar el pedido');
  const lineas = (calc.lineItems?.nodes || []).filter((l: any) => l.quantity > 0 && l.variant?.product?.id === `gid://shopify/Product/${REGALO.productoShopifyId}`);
  if (!lineas.length) return;
  for (const l of lineas) {
    const r = await gql(`mutation($id: ID!, $linea: ID!) { orderEditSetQuantity(id: $id, lineItemId: $linea, quantity: 0, restock: true) { userErrors { message } } }`, { id: calc.id, linea: l.id });
    const err = r.orderEditSetQuantity?.userErrors?.[0]?.message;
    if (err) throw new Error(err);
  }
  const fin = await gql(`mutation($id: ID!, $nota: String) { orderEditCommit(id: $id, notifyCustomer: false, staffNote: $nota) { userErrors { message } } }`, { id: calc.id, nota: `Gorra repetida: ya va en ${yaEn} (una por cliente)` });
  const err = fin.orderEditCommit?.userErrors?.[0]?.message;
  if (err) throw new Error(err);
}

async function marcar(o: PedidoTienda, etiquetas: string[], notas: string[]): Promise<void> {
  const id = o.admin_graphql_api_id || `gid://shopify/Order/${o.id}`;
  if (etiquetas.length) await gql(`mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`, { id, tags: etiquetas });
  if (notas.length) {
    const nota = [o.note?.trim(), ...notas].filter(Boolean).join('\n');
    await gql(`mutation($input: OrderInput!) { orderUpdate(input: $input) { userErrors { message } } }`, { input: { id, note: nota } });
  }
}

/**
 * Revisa los pedidos de las últimas horas sin despachar: quita la gorra
 * repetida y marca los que pasan el límite del día. Se puede correr varias
 * veces: lo ya corregido (gorra en 0, etiqueta puesta) no se vuelve a tocar.
 */
export async function revisarPedidosRepartidos(ahora = new Date()): Promise<{ revisados: number; gorras: string[]; excedidos: string[] }> {
  const pedidos = await pedidosDeLaPromocion();
  const grupos = agruparPorCliente(pedidos);
  const desde = new Date(ahora.getTime() - VENTANA_REVISION_MS).toISOString();
  const recientes = pedidos.filter((o) => new Date(o.created_at).toISOString() >= desde && !o.fulfillment_status && pedidoVigente(o));
  const gorras: string[] = [], excedidos: string[] = [];
  for (const o of recientes) {
    const r = revisarPedido(o, grupos.get(o.id) || [o]);
    const etiquetas: string[] = [], notas: string[] = [];
    if (r.gorraYaEn) {
      try {
        await quitarGorra(o, r.gorraYaEn);
        etiquetas.push(ETIQUETA_GORRA);
        notas.push(notaGorra(r.gorraYaEn));
        gorras.push(o.name);
      } catch (e: any) {
        await registrarEvento('aviso', 'regalo', `No se pudo quitar la gorra repetida de ${o.name} (ya va en ${r.gorraYaEn}): ${e.message}. Quítenla a mano antes de despachar.`, { pedido: o.name });
      }
    }
    if (r.excede && !tieneEtiqueta(o, ETIQUETA_LIMITE)) {
      etiquetas.push(ETIQUETA_LIMITE);
      notas.push(notaLimite(r.excede));
      excedidos.push(o.name);
      const nombre = o.shipping_address?.name || 'Un cliente';
      await registrarEvento('aviso', 'limite',
        `${nombre} lleva ${r.excede.unidades} unidades compradas el ${fechaCorta(r.excede.dia)} (el límite de Black Week es ${LIMITE_DIARIO.unidades} por día). Pedidos ${[...r.excede.pedidos, o.name].join(', ')}: revisa si hay que contactarlo o cancelar.`,
        { pedido: o.name, pedidos: r.excede.pedidos, unidades: r.excede.unidades });
    }
    if (etiquetas.length || notas.length) await marcar(o, etiquetas, notas);
    if (r.gorraYaEn && gorras.includes(o.name)) {
      await registrarEvento('info', 'regalo', `Gorra quitada de ${o.name}: el cliente ya la recibió en ${r.gorraYaEn} (una por cliente).`, { pedido: o.name, gorra_en: r.gorraYaEn });
    }
  }
  return { revisados: recientes.length, gorras, excedidos };
}

// El bot pregunta lo mismo antes de crear su pedido: con pocos segundos de
// caché basta (un pago aprobado no se repite al instante).
let cache: { hasta: number; pedidos: PedidoTienda[] } | null = null;
/** ¿Este cliente ya tiene una gorra en un pedido de la promoción? Devuelve el pedido. */
export async function gorraYaEntregada(cliente: { telefono?: string | null; email?: string | null; cedula?: string | null; direccion?: Direccion | null }): Promise<string | null> {
  if (!cache || cache.hasta < Date.now()) cache = { hasta: Date.now() + 30_000, pedidos: await pedidosDeLaPromocion() };
  const claves = clavesCliente({
    phone: cliente.telefono, email: cliente.email, shipping_address: cliente.direccion || null,
    note_attributes: cliente.cedula ? [{ name: 'Cédula', value: cliente.cedula }] : [],
  });
  return pedidoConGorraDe(claves, cache.pedidos);
}
