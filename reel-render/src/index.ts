import { Container, getContainer } from "@cloudflare/containers";

interface Env {
  RENDER: DurableObjectNamespace<Render>;
  ESTADO: KVNamespace; // mismo KV del media-gateway
  MEDIA: R2Bucket; // mismo R2 del media-gateway
  BASE_PUBLICA: string; // https://media-gateway.nicolas-f-gallo.workers.dev/f/
  MAIL: SendEmail; // envío de mail de Cloudflare (solo a direcciones verificadas)
  ALERTA_PARA: string; // secreto: a quién avisar
  ALERTA_DE: string; // remitente en un dominio con Email Routing
  ALERTA_MINUTOS: string; // minutos máximos prendida
}

// Pedido especial a la cola: revisa la alarma ya (para probarla con otro límite).
interface PedidoAlarma {
  tipo: "revisar-alarma";
  limite_min?: number;
}

// Registro de cada instancia prendida en el KV, clave `instancia:<id del DO>`.
interface Instancia {
  nombre: string; // nombre con que se pidió el container (= id del trabajo)
  inicio: string; // ISO
}

interface Receta {
  id: string;
  destino: string; // ruta en R2, ej. surpadel/reels/2026-11-mundial/reel.mp4
  entradas?: Record<string, string>;
  pasos: string[][];
  salida?: string;
  nota?: string;
}

export class Render extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "3m";

  // Al vencer sleepAfter: SIGKILL directo. El SIGTERM por defecto lo ignoró el
  // contenedor y quedó prendido del 10 al 14/11 (~US$2,70 por día).
  override async onActivityExpired() {
    if (this.ctx.container?.running) await this.destroy();
  }

  // Registro para la alarma de 15 minutos (cron cada 5 min en el Worker).
  override async onStart() {
    const datos: Instancia = { nombre: this.ctx.id.name ?? this.ctx.id.toString(), inicio: new Date().toISOString() };
    await this.env.ESTADO.put(claveInstancia(this.ctx.id.toString()), JSON.stringify(datos));
  }

  override async onStop() {
    await this.env.ESTADO.delete(claveInstancia(this.ctx.id.toString()));
  }

  // Lo llama la alarma: dice si sigue prendida y, si se pide, la apaga.
  async revisarYApagar(apagar: boolean): Promise<boolean> {
    const prendida = !!this.ctx.container?.running;
    if (prendida && apagar) await this.destroy();
    return prendida;
  }
}

const claveInstancia = (hex: string) => `instancia:${hex}`;

const clave = (id: string) => `render:${id}`;

async function guardar(env: Env, id: string, datos: Record<string, unknown>) {
  await env.ESTADO.put(clave(id), JSON.stringify({ ...datos, actualizado: new Date().toISOString() }));
}

async function procesar(r: Receta, env: Env) {
  if (!r.id || !r.destino || !Array.isArray(r.pasos) || !r.pasos.length) {
    await guardar(env, r.id || "sin-id", { estado: "rechazado", motivo: "faltan id, destino o pasos" });
    return;
  }
  const previo = await env.ESTADO.get(clave(r.id), "json") as { estado?: string } | null;
  if (previo?.estado === "listo") return; // mismo id no se vuelve a renderizar
  const inicio = Date.now();
  await guardar(env, r.id, { estado: "renderizando", destino: r.destino, nota: r.nota });
  try {
    const c = getContainer(env.RENDER, r.id);
    const resp = await c.fetch(new Request("http://render/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(r),
    }));
    if (!resp.ok) {
      const txt = await resp.text();
      await guardar(env, r.id, { estado: "fallido", motivo: txt.slice(-3000), destino: r.destino });
      return;
    }
    const datos = await resp.arrayBuffer();
    await env.MEDIA.put(r.destino, datos, {
      httpMetadata: { contentType: resp.headers.get("Content-Type") || "video/mp4" },
    });
    await guardar(env, r.id, {
      estado: "listo",
      destino: r.destino,
      url_publica: env.BASE_PUBLICA + r.destino,
      kb: Math.round(datos.byteLength / 1024),
      segundos: Math.round((Date.now() - inicio) / 1000),
      nota: r.nota,
    });
  } catch (e) {
    await guardar(env, r.id, { estado: "fallido", motivo: String(e).slice(-3000), destino: r.destino });
  }
}

async function avisar(env: Env, asunto: string, texto: string) {
  if (!env.ALERTA_PARA) return "sin destinatario";
  try {
    await env.MAIL.send({
      from: { email: env.ALERTA_DE, name: "reel-render" },
      to: env.ALERTA_PARA,
      subject: asunto,
      text: texto,
    });
    return "enviado";
  } catch (e) {
    return "falló: " + String(e).slice(0, 300);
  }
}

// Alarma: si alguna instancia lleva más de N minutos prendida, la apaga,
// marca como fallido el trabajo y deja registro en el KV + mail.
async function revisarAlarma(env: Env, limiteMin?: number) {
  const limite = limiteMin ?? (Number(env.ALERTA_MINUTOS) || 15);
  const prueba = limiteMin !== undefined;
  const lista = await env.ESTADO.list({ prefix: "instancia:" });
  for (const k of lista.keys) {
    const reg = await env.ESTADO.get(k.name, "json") as Instancia | null;
    if (!reg) continue;
    const minutos = (Date.now() - Date.parse(reg.inicio)) / 60000;
    if (minutos <= limite) continue;
    const hex = k.name.slice("instancia:".length);
    const stub = env.RENDER.get(env.RENDER.idFromString(hex));
    let prendida = false;
    try {
      prendida = await stub.revisarYApagar(true);
    } catch (e) {
      prendida = true; // no se pudo confirmar: se avisa igual
    }
    await env.ESTADO.delete(k.name);
    if (!prendida) continue; // registro viejo de una instancia ya apagada: sin alarma
    const trabajo = await env.ESTADO.get(clave(reg.nombre), "json") as { estado?: string; destino?: string } | null;
    if (trabajo?.estado === "renderizando") {
      await guardar(env, reg.nombre, {
        estado: "fallido",
        motivo: `apagado por la alarma: más de ${limite} min prendida`,
        destino: trabajo.destino,
      });
    }
    const ahora = new Date().toISOString();
    const texto = `La instancia "${reg.nombre}" de reel-render estaba prendida desde ${reg.inicio} ` +
      `(${Math.round(minutos)} min, límite ${limite} min). Se apagó con destroy().` +
      (trabajo?.estado === "renderizando" ? ` El trabajo quedó como fallido.` : "") +
      (prueba ? "\n\n(Prueba de la alarma con límite reducido.)" : "");
    const mail = await avisar(env, `${prueba ? "[prueba] " : ""}reel-render: instancia apagada por la alarma`, texto);
    await env.ESTADO.put(`alarma:${ahora}`, JSON.stringify({
      nombre: reg.nombre, inicio: reg.inicio, minutos: Math.round(minutos), limite, prueba, mail, apagada: ahora,
    }));
  }
}

export default {
  async queue(batch: MessageBatch<Receta | PedidoAlarma>, env: Env) {
    for (const m of batch.messages) {
      const b = m.body as PedidoAlarma;
      if (b && b.tipo === "revisar-alarma") await revisarAlarma(env, b.limite_min);
      else await procesar(m.body as Receta, env);
      m.ack();
    }
  },
  async scheduled(_c: ScheduledController, env: Env) {
    await revisarAlarma(env);
  },
  async fetch(req: Request, env: Env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/estado\/(.+)$/);
    if (m) {
      const v = await env.ESTADO.get(clave(decodeURIComponent(m[1])));
      return new Response(v || '{"estado":"desconocido"}', { headers: { "Content-Type": "application/json" } });
    }
    return new Response("reel-render: mandá recetas a la cola reel-render", { status: 200 });
  },
} satisfies ExportedHandler<Env, Receta | PedidoAlarma>;
