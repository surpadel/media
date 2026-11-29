// pez — el "TinyFish" propio de Nico, sobre Cloudflare.
// Funciones: leer páginas (fetch), buscar (Bing), agente web que navega y hace clics,
// monitores con aviso de cambios, datasets (tablas de muchas páginas) e investigación profunda.
// Se usa por la cola `pez-tareas` (estado en D1, tabla `tareas`) o por HTTP con token.

import puppeteer from "@cloudflare/puppeteer";

const MODELO = "@cf/zai-org/glm-5.3";          // decide pasos, redacta informes
const MODELO_RESPALDO = "@cf/openai/gpt-oss-120b";
const MODELO_RAPIDO = "@cf/meta/llama-3.3-70b-instruct-fp8-fast"; // extracción simple
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const ahora = () => new Date().toISOString();
const diaAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const nuevoId = (p = "t") => `${p}-${diaAR()}-${crypto.randomUUID().slice(0, 8)}`;
const json = (d, s = 200) => new Response(JSON.stringify(d, null, 2), { status: s, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" } });

// ---------- topes y uso ----------
async function cfg(env) {
  const r = await env.DB.prepare("SELECT valor FROM config WHERE clave='topes'").first().catch(() => null);
  return { navegador_seg_dia: 7200, llamadas_ia_dia: 3000, ...(r ? JSON.parse(r.valor) : {}) };
}
async function sumarUso(env, campo, n) {
  await env.DB.prepare(`INSERT INTO uso (dia, ${campo}) VALUES (?1, ?2) ON CONFLICT(dia) DO UPDATE SET ${campo} = ${campo} + ?2`).bind(diaAR(), n).run();
}
async function controlarTope(env) {
  const t = await cfg(env);
  const u = await env.DB.prepare("SELECT * FROM uso WHERE dia=?").bind(diaAR()).first();
  if (u && (u.navegador_seg > t.navegador_seg_dia || u.llamadas_ia > t.llamadas_ia_dia))
    throw new Error(`tope diario alcanzado (navegador ${Math.round(u.navegador_seg)}s / ${t.navegador_seg_dia}s, IA ${u.llamadas_ia} / ${t.llamadas_ia_dia})`);
}

// ---------- IA ----------
async function ia(env, mensajes, { modelo = MODELO, max = 2000 } = {}) {
  await sumarUso(env, "llamadas_ia", 1);
  const r = await env.AI.run(modelo, { messages: mensajes, max_tokens: max, temperature: 0.2 });
  let c = r?.choices?.[0]?.message?.content ?? r?.response ?? "";
  if (typeof c !== "string") c = JSON.stringify(c);
  if (!c.trim() && modelo === MODELO) {
    // GLM a veces gasta todo en razonar: un reintento con más margen y, si no, el modelo de respaldo
    return ia(env, mensajes, { modelo: max < 12000 ? MODELO : MODELO_RESPALDO, max: Math.max(max * 2, 12000) });
  }
  return c;
}
function sacarJSON(txt) {
  if (typeof txt !== "string") return txt;
  const limpio = txt.replace(/```(?:json)?/g, "");
  for (const [a, b] of [["{", "}"], ["[", "]"]]) {
    const i = limpio.indexOf(a), j = limpio.lastIndexOf(b);
    if (i >= 0 && j > i) { try { return JSON.parse(limpio.slice(i, j + 1)); } catch {} }
  }
  throw new Error("la IA no devolvió JSON válido: " + txt.slice(0, 200));
}
async function iaJSON(env, mensajes, opc) {
  let txt = await ia(env, mensajes, opc);
  try { return sacarJSON(txt); }
  catch { txt = await ia(env, [...mensajes, { role: "assistant", content: txt }, { role: "user", content: "Respondé SOLO con el JSON válido, sin texto extra." }], opc); return sacarJSON(txt); }
}

// ---------- navegador ----------
async function conNavegador(env, fn, { nueva = false } = {}) {
  await controlarTope(env);
  const t0 = Date.now();
  let browser;
  if (!nueva) try {
    const libres = (await puppeteer.sessions(env.BROWSER)).filter(s => !s.connectionId);
    for (const s of libres) { try { browser = await puppeteer.connect(env.BROWSER, s.sessionId); break; } catch {} }
  } catch {}
  if (!browser) browser = await puppeteer.launch(env.BROWSER, { keep_alive: 120000 });
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1366, height: 900 });
    await page.setExtraHTTPHeaders({ "accept-language": "es-AR,es;q=0.9,en;q=0.8" });
    return await fn(page, browser);
  } finally {
    try { await page.close(); } catch {}
    try { browser.disconnect(); } catch {}
    await sumarUso(env, "navegador_seg", (Date.now() - t0) / 1000);
  }
}
async function ir(page, url) {
  try { await page.goto(url, { waitUntil: "networkidle2", timeout: 30000 }); }
  catch { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {}); }
  await new Promise(r => setTimeout(r, 800));
}
async function evalSeguro(page, fn, ...args) {
  for (let i = 0; ; i++) {
    try { return await page.evaluate(fn, ...args); }
    catch (e) {
      if (i >= 3 || !/context was destroyed|Cannot find context|detached|navigat/i.test(String(e.message || e))) throw e;
      await page.waitForNavigation({ timeout: 5000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 1500));
    }
  }
}
async function textoDePagina(page, max = 15000) {
  return evalSeguro(page, (max) => {
    const sacar = el => { el.querySelectorAll("script,style,noscript,svg,iframe").forEach(n => n.remove()); return el; };
    const raiz = sacar((document.querySelector("main, article, [role=main]") || document.body).cloneNode(true));
    const texto = (raiz.innerText || "").split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
    const links = [...document.querySelectorAll("a[href]")].map(a => ({ t: (a.innerText || "").trim().slice(0, 80), u: a.href }))
      .filter(l => l.t && l.u.startsWith("http")).slice(0, 80);
    return { titulo: document.title, url: location.href, texto: texto.slice(0, max), largo: texto.length, links };
  }, max);
}

async function leer(env, { url, max = 15000, captura = false, esperar_seg = 0 }) {
  return conNavegador(env, async (page) => {
    await ir(page, url);
    if (esperar_seg) await new Promise(r => setTimeout(r, esperar_seg * 1000));
    const d = await textoDePagina(page, max);
    if (captura) d.captura = await guardarCaptura(env, page, `pez/capturas/${diaAR()}/${crypto.randomUUID().slice(0, 8)}.png`);
    return d;
  });
}
async function guardarCaptura(env, page, ruta) {
  try {
    const img = await page.screenshot({ type: "png" });
    await env.MEDIA.put(ruta, img, { httpMetadata: { contentType: "image/png" } });
    return `${env.BASE_PUBLICA}/f/${ruta}`;
  } catch { return null; }
}

// ---------- búsqueda (Bing) ----------
function decodificarBing(u) {
  try {
    const x = new URL(u);
    if (x.hostname.endsWith("bing.com") && x.pathname.startsWith("/ck/")) {
      const p = x.searchParams.get("u");
      if (p && p.startsWith("a1")) return atob(p.slice(2).replace(/-/g, "+").replace(/_/g, "/"));
    }
  } catch {}
  return u;
}
function decodificarYahoo(u) {
  const m = /\/RU=([^/]+)\/RK=/.exec(u || "");
  if (m) { try { return decodeURIComponent(m[1]); } catch {} }
  return u;
}
const sinTildes = t => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const VACIAS = new Set("para como cual cuales donde sobre entre desde hasta este esta estos estas that with from what which precio precios 2024 2025 2026 2027".split(" "));
function relevante(x, q) {
  const claves = sinTildes(q).split(/[^a-z0-9ñ]+/).filter(w => w.length > 3 && !VACIAS.has(w));
  if (!claves.length) return true;
  const t = sinTildes(`${x.titulo} ${x.resumen} ${x.url}`);
  const hits = claves.filter(w => t.includes(w.slice(0, Math.max(4, w.length - 2)))).length;
  return hits >= Math.min(2, claves.length);
}
async function buscarEn(page, q, n = 10, pais = "AR") {
  const vistos = new Set();
  const limpiar = arr => arr.filter(x => x.url && x.titulo && /^https?:/.test(x.url) && !/(yahoo|bing|microsoft)\.com\//.test(x.url) && relevante(x, q) && !vistos.has(x.url) && vistos.add(x.url));
  // Yahoo (resultados limpios desde Cloudflare)
  const sub = pais && pais.toUpperCase() === "AR" ? "espanol." : "";
  await ir(page, `https://${sub}search.yahoo.com/search?p=${encodeURIComponent(q)}&n=${Math.min(n + 5, 30)}`);
  let r = await evalSeguro(page, () => [...document.querySelectorAll("#web li .algo, #web .algo, div.algo")].map(d => {
    const a = d.querySelector("h3 a, .compTitle a");
    return { titulo: (d.querySelector("h3")?.innerText || a?.innerText || "").trim().split("\n").pop().trim(), url: a?.href, resumen: (d.querySelector(".compText, p")?.innerText || "").trim() };
  }));
  r = limpiar(r.map(x => ({ ...x, url: decodificarYahoo(x.url) })));
  if (r.length >= Math.min(3, n)) return r.slice(0, n);
  if (sub) {
    await ir(page, `https://search.yahoo.com/search?p=${encodeURIComponent(q)}&n=${Math.min(n + 5, 30)}`);
    const r2 = await evalSeguro(page, () => [...document.querySelectorAll("div.algo")].map(d => {
      const a = d.querySelector("h3 a, .compTitle a");
      return { titulo: (d.querySelector("h3")?.innerText || "").trim().split("\n").pop().trim(), url: a?.href, resumen: (d.querySelector(".compText, p")?.innerText || "").trim() };
    }));
    r = [...r, ...limpiar(r2.map(x => ({ ...x, url: decodificarYahoo(x.url) })))];
    if (r.length >= Math.min(3, n)) return r.slice(0, n);
  }
  // Respaldo: Bing
  await ir(page, `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=es&count=${Math.min(n + 5, 30)}`);
  const b = await evalSeguro(page, () => [...document.querySelectorAll("li.b_algo")].map(li => ({
    titulo: li.querySelector("h2")?.innerText?.trim(), url: li.querySelector("h2 a")?.href,
    resumen: (li.querySelector(".b_caption p, p")?.innerText || "").trim(),
  })));
  return [...r, ...limpiar(b.map(x => ({ ...x, url: decodificarBing(x.url) })))].slice(0, n);
}
async function buscar(env, { q, n = 10, pais = "AR", depurar = false }) {
  return conNavegador(env, async page => {
    const r = await buscarEn(page, q, n, pais);
    if (!depurar) return r;
    const d = await textoDePagina(page, 800).catch(e => ({ error: String(e) }));
    return { resultados: r, ultima_pagina: { url: d.url, titulo: d.titulo, texto: d.texto } };
  }, { nueva: depurar });
}

// ---------- agente web ----------
async function fotoInteractiva(page) {
  return evalSeguro(page, () => {
    document.querySelectorAll("[data-pez]").forEach(e => e.removeAttribute("data-pez"));
    const sel = "a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=option],[role=menuitem],[role=checkbox],[onclick],summary,label[for]";
    const out = []; let i = 0;
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect(), st = getComputedStyle(el);
      if (r.width < 2 || r.height < 2 || st.visibility === "hidden" || st.display === "none") continue;
      if (r.bottom < -200 || r.top > innerHeight * 3) continue;
      el.setAttribute("data-pez", String(i));
      const tag = el.tagName.toLowerCase();
      const txt = (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "").trim().replace(/\s+/g, " ").slice(0, 70);
      let extra = "";
      if (tag === "input") extra = ` type=${el.type}${el.value ? ` valor="${String(el.value).slice(0, 30)}"` : ""}${el.placeholder ? ` placeholder="${el.placeholder}"` : ""}`;
      if (tag === "select") extra = ` opciones=[${[...el.options].slice(0, 15).map(o => o.text.trim()).join(" | ")}]`;
      if (tag === "a") extra = ` -> ${(el.getAttribute("href") || "").slice(0, 60)}`;
      out.push(`[${i}] <${tag}${extra}> ${txt}`); i++;
      if (i >= 150) break;
    }
    const txt = (document.body.innerText || "").split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, 5000);
    return { url: location.href, titulo: document.title, elementos: out.join("\n"), texto: txt };
  });
}

const SISTEMA_AGENTE = `Sos "pez", un agente que maneja un navegador web para cumplir el objetivo del usuario.
En cada turno ves la URL, el texto visible y la lista de elementos interactivos numerados [n].
Respondé SOLO con un JSON con esta forma:
{"pensamiento":"breve","accion":"ir|click|escribir|tecla|seleccionar|scroll|esperar|volver|terminar","indice":n,"texto":"...","url":"...","enter":true,"resultado":...}
- ir: abre "url".  click: clic en el elemento "indice".  escribir: escribe "texto" en el campo "indice" (enter:true para enviar).
- tecla: presiona "texto" (Enter, Escape, Tab...).  seleccionar: elige la opción "texto" del select "indice".
- scroll: baja una pantalla ("texto":"arriba" para subir).  esperar: espera 2 s.  volver: atrás.
- terminar: cuando cumpliste el objetivo o es imposible. Poné en "resultado" lo que se pidió (si pidieron datos, un objeto/array JSON con los datos; si falló, {"error":"motivo"}).
Reglas: nunca inventes datos que no viste en la página; no ingreses contraseñas, tarjetas ni datos personales que no estén en el objetivo; no hagas compras ni pagos; si aparece un captcha o login que no podés resolver, terminá explicando eso; no repitas la misma acción fallida más de 2 veces.`;

async function agenteWeb(env, tarea) {
  const { objetivo, url, max_pasos = 25, captura = true } = tarea.entrada;
  const pasos = [];
  return conNavegador(env, async (page) => {
    await ir(page, url || "https://www.bing.com");
    const historial = [];
    for (let n = 1; n <= max_pasos; n++) {
      const f = await fotoInteractiva(page);
      const msj = [
        { role: "system", content: SISTEMA_AGENTE },
        { role: "user", content: `OBJETIVO: ${objetivo}\n\nPasos anteriores:\n${historial.slice(-12).join("\n") || "(ninguno)"}\n\nPaso ${n} de ${max_pasos}.\nURL: ${f.url}\nTÍTULO: ${f.titulo}\n\nTEXTO VISIBLE:\n${f.texto}\n\nELEMENTOS:\n${f.elementos}` },
      ];
      let a;
      try { a = await iaJSON(env, msj, { max: 1500 }); } catch (e) { a = { accion: "esperar", pensamiento: "respuesta inválida" }; }
      let res = "ok";
      try {
        const el = a.indice !== undefined ? await page.$(`[data-pez="${a.indice}"]`) : null;
        switch (a.accion) {
          case "terminar": {
            pasos.push({ n, ...a });
            const out = { resultado: a.resultado ?? null, url_final: page.url(), pasos: n };
            if (captura) out.captura = await guardarCaptura(env, page, `pez/capturas/${tarea.id}.png`);
            await guardarPasos(env, tarea.id, pasos);
            return out;
          }
          case "ir": await ir(page, a.url); break;
          case "click":
            if (!el) { res = "no existe ese índice"; break; }
            await el.evaluate(e => e.scrollIntoView({ block: "center" }));
            await Promise.all([page.waitForNavigation({ timeout: 8000 }).catch(() => {}), el.click()]);
            break;
          case "escribir":
            if (!el) { res = "no existe ese índice"; break; }
            await el.click({ clickCount: 3 }).catch(() => {});
            await el.type(String(a.texto ?? ""), { delay: 20 });
            if (a.enter) await Promise.all([page.waitForNavigation({ timeout: 8000 }).catch(() => {}), page.keyboard.press("Enter")]);
            break;
          case "tecla": await page.keyboard.press(a.texto || "Enter"); break;
          case "seleccionar":
            if (!el) { res = "no existe ese índice"; break; }
            res = await el.evaluate((s, t) => { const o = [...s.options].find(o => o.text.trim().toLowerCase().includes(String(t).toLowerCase())); if (!o) return "opción no encontrada"; s.value = o.value; s.dispatchEvent(new Event("change", { bubbles: true })); return "ok"; }, a.texto);
            break;
          case "scroll": await page.evaluate(d => window.scrollBy(0, d === "arriba" ? -innerHeight * 0.8 : innerHeight * 0.8), a.texto); break;
          case "volver": await page.goBack({ timeout: 10000 }).catch(() => {}); break;
          default: await new Promise(r => setTimeout(r, 2000));
        }
        await new Promise(r => setTimeout(r, 900));
      } catch (e) { res = "error: " + String(e.message || e).slice(0, 120); }
      historial.push(`${n}. ${a.accion}${a.indice !== undefined ? ` [${a.indice}]` : ""}${a.texto ? ` "${String(a.texto).slice(0, 40)}"` : ""}${a.url ? ` ${a.url}` : ""} → ${res} (${(a.pensamiento || "").slice(0, 80)})`);
      pasos.push({ n, accion: a.accion, indice: a.indice, texto: a.texto, url: a.url, pensamiento: a.pensamiento, res });
      if (n % 3 === 0) await guardarPasos(env, tarea.id, pasos);
    }
    const f = await textoDePagina(page, 6000);
    const cierre = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON." }, { role: "user", content: `Se acabaron los pasos. OBJETIVO: ${objetivo}\nCon el texto de la página actual, devolvé {"resultado": <lo que se pueda responder, o {"error":"no se completó"}>}.\n\n${f.texto}` }]);
    await guardarPasos(env, tarea.id, pasos);
    return { resultado: cierre.resultado ?? null, incompleto: true, url_final: page.url(), pasos: max_pasos, captura: captura ? await guardarCaptura(env, page, `pez/capturas/${tarea.id}.png`) : null };
  });
}
async function guardarPasos(env, id, pasos) {
  await env.DB.prepare("UPDATE tareas SET pasos=?, actualizada=? WHERE id=?").bind(JSON.stringify(pasos), ahora(), id).run();
}

// ---------- investigación profunda ----------
async function investigar(env, tarea) {
  const { pregunta, max_fuentes = 8, pais = "AR" } = tarea.entrada;
  const plan = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON." }, { role: "user", content: `Armá entre 3 y 5 búsquedas web distintas y cortas (en el idioma que mejor sirva) para investigar a fondo: "${pregunta}". Fecha de hoy: ${diaAR()}. Devolvé {"busquedas":["..."]}` }], { modelo: MODELO_RAPIDO });
  const fuentes = [];
  await conNavegador(env, async (page) => {
    const vistos = new Set();
    for (const q of (plan.busquedas || [pregunta]).slice(0, 5)) {
      for (const r of await buscarEn(page, q, 6, pais)) {
        const dom = (() => { try { return new URL(r.url).hostname; } catch { return r.url; } })();
        if (vistos.has(r.url) || [...vistos].filter(v => v.includes(dom)).length >= 2) continue;
        vistos.add(r.url); fuentes.push(r);
      }
    }
    const elegidas = fuentes.slice(0, max_fuentes * 2);
    let leidas = 0;
    for (const f of elegidas) {
      if (leidas >= max_fuentes) break;
      try { await ir(page, f.url); const d = await textoDePagina(page, 7000); if (d.texto.length > 300) { f.texto = d.texto; leidas++; } } catch {}
    }
  });
  const usadas = fuentes.filter(f => f.texto);
  const contexto = usadas.map((f, i) => `[${i + 1}] ${f.titulo} — ${f.url}\n${f.texto}`).join("\n\n---\n\n").slice(0, 60000);
  const informe = await ia(env, [
    { role: "system", content: "Sos un investigador riguroso. Escribí en español rioplatense neutro, claro y directo. Usá SOLO la información de las fuentes; citá con [n]. Si algo no está en las fuentes, decilo. Si las fuentes se contradicen, mostralo." },
    { role: "user", content: `PREGUNTA: ${pregunta}\n\nFUENTES:\n${contexto}\n\nEscribí un informe en Markdown: resumen de 3-5 líneas, desarrollo con títulos, y al final la lista de fuentes usadas con su número y URL.` },
  ], { max: 10000 });
  return { informe, fuentes: usadas.map((f, i) => ({ n: i + 1, titulo: f.titulo, url: f.url })), busquedas: plan.busquedas };
}

// ---------- datasets ----------
async function dataset(env, tarea) {
  const e = tarea.entrada;
  const id = e.dataset_id || tarea.id;
  let columnas = e.columnas;
  if (!columnas?.length) {
    const p = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON." }, { role: "user", content: `Diseñá las columnas de una tabla para: "${e.descripcion}". Máximo 10 columnas, la primera es la clave única (ej. nombre). Nombres cortos en snake_case. Devolvé {"columnas":["..."]}` }], { modelo: MODELO_RAPIDO });
    columnas = p.columnas.slice(0, 10);
  }
  await env.DB.prepare("INSERT INTO datasets (id,nombre,descripcion,columnas,estado,creado) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET estado='armando'")
    .bind(id, e.nombre || e.descripcion.slice(0, 60), e.descripcion, JSON.stringify(columnas), "armando", ahora()).run();
  const max = e.max_filas || 30;
  let urls = e.urls || [];
  await conNavegador(env, async (page) => {
    if (!urls.length) {
      const plan = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON." }, { role: "user", content: `Para armar una tabla de "${e.descripcion}", dame 3 o 4 búsquedas web cortas que lleven a páginas con listados o fichas de esos elementos. Devolvé {"busquedas":["..."]}` }], { modelo: MODELO_RAPIDO });
      const v = new Set();
      for (const q of plan.busquedas.slice(0, 4)) for (const r of await buscarEn(page, q, 6, e.pais || "AR")) if (!v.has(r.url)) { v.add(r.url); urls.push(r.url); }
    }
    let total = 0;
    for (const u of urls.slice(0, e.max_paginas || 12)) {
      if (total >= max) break;
      try {
        await ir(page, u);
        const d = await textoDePagina(page, 12000);
        if (d.texto.length < 200) continue;
        const r = await iaJSON(env, [{ role: "system", content: "Extraés datos de páginas web. Respondé SOLO JSON. Nunca inventes: si un dato no está, null." }, { role: "user", content: `Tabla: "${e.descripcion}". Columnas: ${JSON.stringify(columnas)}.\nExtraé de esta página todas las filas que correspondan (máximo ${max - total}). Devolvé {"filas":[{...}]}\n\nPÁGINA (${d.url}):\n${d.texto}` }], { max: 3000 });
        for (const f of (r.filas || [])) {
          const clave = String(f[columnas[0]] ?? "").trim().toLowerCase();
          if (!clave) continue;
          const ins = await env.DB.prepare("INSERT OR IGNORE INTO filas (dataset_id,clave,datos,fuente,creada) VALUES (?,?,?,?,?)").bind(id, clave, JSON.stringify(f), d.url, ahora()).run();
          if (ins.meta.changes) total++;
          if (total >= max) break;
        }
        await guardarPasos(env, tarea.id, [{ filas: total, ultima_pagina: u }]);
      } catch {}
    }
  });
  await env.DB.prepare("UPDATE datasets SET estado='listo' WHERE id=?").bind(id).run();
  const filas = await env.DB.prepare("SELECT datos, fuente FROM filas WHERE dataset_id=? ORDER BY id").bind(id).all();
  return { dataset_id: id, columnas, total: filas.results.length, filas: filas.results.map(r => ({ ...JSON.parse(r.datos), _fuente: r.fuente })) };
}

// ---------- monitores ----------
async function hash(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
async function revisarMonitor(env, id) {
  const m = await env.DB.prepare("SELECT * FROM monitores WHERE id=?").bind(id).first();
  if (!m) throw new Error("monitor inexistente");
  const d = await leer(env, { url: m.url, max: 20000 });
  let valor;
  if (m.objetivo) {
    const r = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON. No inventes." }, { role: "user", content: `De esta página extraé exactamente: "${m.objetivo}". Devolvé {"valor": <texto corto, número u objeto; null si no está>}.\n\n${d.texto}` }], { modelo: MODELO_RAPIDO });
    valor = JSON.stringify(r.valor ?? null);
  } else valor = d.texto.slice(0, 20000);
  const h = await hash(valor);
  const cambio = m.ultimo_hash && h !== m.ultimo_hash;
  const prox = new Date(Date.now() + (m.cada_min || 60) * 60e3).toISOString();
  await env.DB.prepare("UPDATE monitores SET ultimo_valor=?, ultimo_hash=?, ultima_revision=?, proxima=? WHERE id=?").bind(valor.slice(0, 20000), h, ahora(), prox, id).run();
  let resumen = null;
  if (cambio) {
    resumen = m.objetivo ? `${m.nombre}: ${m.ultimo_valor} → ${valor}` :
      await ia(env, [{ role: "user", content: `Resumí en 1-3 líneas en español qué cambió en la página "${m.nombre}".\nANTES:\n${(m.ultimo_valor || "").slice(0, 6000)}\n\nAHORA:\n${valor.slice(0, 6000)}` }], { modelo: MODELO_RAPIDO, max: 300 });
    await env.DB.prepare("INSERT INTO cambios (monitor_id,fecha,antes,despues,resumen) VALUES (?,?,?,?,?)").bind(id, ahora(), (m.ultimo_valor || "").slice(0, 20000), valor.slice(0, 20000), resumen).run();
    if (m.aviso_url) await fetch(m.aviso_url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ monitor: m.nombre, url: m.url, resumen, antes: m.ultimo_valor?.slice(0, 2000), despues: valor.slice(0, 2000) }) }).catch(() => {});
  }
  return { monitor: m.nombre, cambio: !!cambio, primera_vez: !m.ultimo_hash, valor: m.objetivo ? valor : `(${valor.length} caracteres)`, resumen };
}
async function crearMonitor(env, e) {
  const id = e.id || nuevoId("m");
  await env.DB.prepare("INSERT OR REPLACE INTO monitores (id,nombre,url,objetivo,cada_min,activo,aviso_url,creado,proxima) VALUES (?,?,?,?,?,1,?,?,?)")
    .bind(id, e.nombre || e.url, e.url, e.objetivo || null, Math.max(15, e.cada_min || 60), e.aviso_url || null, ahora(), ahora()).run();
  return { monitor_id: id };
}

// ---------- tareas ----------
async function ejecutar(env, tarea) {
  const e = tarea.entrada;
  switch (tarea.tipo) {
    case "fetch": case "leer": return leer(env, e);
    case "buscar": return buscar(env, e);
    case "web": case "automatizar": return agenteWeb(env, tarea);
    case "investigar": return investigar(env, tarea);
    case "dataset": return dataset(env, tarea);
    case "monitor_crear": { const r = await crearMonitor(env, e); return { ...r, primera_revision: await revisarMonitor(env, r.monitor_id) }; }
    case "monitor_revisar": return revisarMonitor(env, e.monitor_id);
    default: throw new Error("tipo desconocido: " + tarea.tipo);
  }
}
async function correrTarea(env, msg) {
  const id = msg.id || nuevoId();
  const ya = await env.DB.prepare("SELECT estado FROM tareas WHERE id=?").bind(id).first();
  if (ya && ["listo", "corriendo"].includes(ya.estado) && !msg.repetir) return;
  const { tipo, id: _i, repetir, ...entrada } = msg;
  const tarea = { id, tipo, entrada: msg.entrada || entrada };
  await env.DB.prepare("INSERT OR REPLACE INTO tareas (id,tipo,estado,entrada,creada,actualizada) VALUES (?,?,?,?,?,?)").bind(id, tipo, "corriendo", JSON.stringify(tarea.entrada), ahora(), ahora()).run();
  await sumarUso(env, "tareas", 1);
  try {
    const r = await ejecutar(env, tarea);
    await env.DB.prepare("UPDATE tareas SET estado='listo', resultado=?, actualizada=? WHERE id=?").bind(JSON.stringify(r), ahora(), id).run();
  } catch (err) {
    await env.DB.prepare("UPDATE tareas SET estado='fallido', error=?, actualizada=? WHERE id=?").bind(String(err?.message || err).slice(0, 2000), ahora(), id).run();
  }
}

// ---------- HTTP ----------
async function http(req, env, ctx) {
  const u = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST,DELETE" } });
  if (u.pathname === "/") return json({ servicio: "pez", rutas: ["POST /leer", "POST /buscar", "POST /tarea {tipo,...}", "GET /tarea/:id", "GET /monitores", "POST /monitores", "GET /monitores/:id/cambios", "DELETE /monitores/:id", "GET /datasets", "GET /datasets/:id", "GET /uso"] });
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") || u.searchParams.get("token");
  if (!env.PEZ_TOKEN || tok !== env.PEZ_TOKEN) return json({ error: "token inválido" }, 401);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const p = u.pathname.split("/").filter(Boolean);
  try {
    if (p[0] === "leer" || p[0] === "fetch") return json(await leer(env, { url: body.url || u.searchParams.get("url"), ...body }));
    if (p[0] === "buscar") return json(await buscar(env, { q: body.q || u.searchParams.get("q"), ...body }));
    if (p[0] === "tarea" && req.method === "POST") {
      const id = body.id || nuevoId(); await env.PEDIDOS.send({ ...body, id }); return json({ id, estado: "en cola" }, 202);
    }
    if (p[0] === "tarea" && p[1]) {
      const t = await env.DB.prepare("SELECT * FROM tareas WHERE id=?").bind(p[1]).first();
      if (!t) return json({ error: "no existe" }, 404);
      for (const k of ["entrada", "resultado", "pasos"]) if (t[k]) t[k] = JSON.parse(t[k]);
      return json(t);
    }
    if (p[0] === "monitores") {
      if (req.method === "POST") return json(await crearMonitor(env, body));
      if (req.method === "DELETE" && p[1]) { await env.DB.prepare("UPDATE monitores SET activo=0 WHERE id=?").bind(p[1]).run(); return json({ ok: true }); }
      if (p[1] && p[2] === "cambios") return json((await env.DB.prepare("SELECT fecha,resumen,antes,despues FROM cambios WHERE monitor_id=? ORDER BY id DESC LIMIT 50").bind(p[1]).all()).results);
      return json((await env.DB.prepare("SELECT id,nombre,url,objetivo,cada_min,activo,ultima_revision,substr(ultimo_valor,1,200) AS ultimo_valor FROM monitores").all()).results);
    }
    if (p[0] === "datasets") {
      if (p[1]) return json((await env.DB.prepare("SELECT datos,fuente FROM filas WHERE dataset_id=? ORDER BY id").bind(p[1]).all()).results.map(r => ({ ...JSON.parse(r.datos), _fuente: r.fuente })));
      return json((await env.DB.prepare("SELECT d.*, (SELECT count(*) FROM filas f WHERE f.dataset_id=d.id) AS filas FROM datasets d").all()).results);
    }
    if (p[0] === "uso") return json({ hoy: await env.DB.prepare("SELECT * FROM uso WHERE dia=?").bind(diaAR()).first(), topes: await cfg(env) });
    return json({ error: "ruta desconocida" }, 404);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
}

export default {
  fetch: http,
  async queue(batch, env) {
    for (const m of batch.messages) { await correrTarea(env, m.body); m.ack(); }
  },
  async scheduled(ev, env, ctx) {
    const due = await env.DB.prepare("SELECT id FROM monitores WHERE activo=1 AND (proxima IS NULL OR proxima <= ?)").bind(ahora()).all();
    for (const m of due.results) await env.PEDIDOS.send({ id: `rev-${m.id}-${Date.now()}`, tipo: "monitor_revisar", monitor_id: m.id });
  },
};
