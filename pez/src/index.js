// pez v2 — el "TinyFish" propio de Nico, sobre Cloudflare.
//
// Tres capas para ser mejor y más barato:
//  1. Recetas: cuando el agente web resuelve algo, guarda los pasos y la próxima vez los repite sin IA
//     (solo una extracción final con el modelo más barato). Si el sitio cambió, vuelve a aprender.
//  2. Enrutador: para leer prueba primero un fetch directo (gratis, con datos ocultos JSON-LD/__NEXT_DATA__),
//     después TinyFish Fetch (gratis, si hay TINYFISH_API_KEY) y recién después el navegador.
//     Para buscar usa TinyFish Search (gratis) y si no, Yahoo con el navegador.
//     Si un sitio bloquea (captcha, anti-bot): pez-casa (la PC de Nico, si está prendida) y después TinyFish Agent (pago).
//  3. IA: escalera de modelos (GLM-4.7-flash → DeepSeek v4.1 flash → GLM-5.3 → Claude por APIMart si hay clave),
//     página compacta (no repite lo que no cambió) y visión con capturas cuando el texto no alcanza.
//
// Uso: cola `pez-tareas` + estado en D1 (`tareas`), o HTTP con token. Ver la skill `pez`.

import puppeteer from "@cloudflare/puppeteer";
import { AsyncLocalStorage } from "node:async_hooks";

// ---------- modelos ----------
const M = {
  flash: "@cf/zai-org/glm-4.7-flash",               // USD 0,06 / 0,40 por M tokens
  ds: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",   // USD 0,30 / 1,20 — también ve imágenes
  glm: "@cf/zai-org/glm-5.3",                       // USD 1,40 / 4,40
  oss: "@cf/openai/gpt-oss-120b",                   // USD 0,35 / 0,75 — respaldo
};
const PRECIOS = { [M.flash]: [0.0605, 0.4], [M.ds]: [0.3, 1.2], [M.glm]: [1.4, 4.4], [M.oss]: [0.35, 0.75], claude: [3, 15] };
const ESCALERA = ["flash", "ds", "glm", "claude"];
const TINYFISH_USD_PASO = 0.016;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MURO = /verify (you are|that you are) (a )?human|checking your browser|unusual traffic|attention required|access denied|are you a robot|no soy un robot|press (&|and) hold|enable javascript and cookies|just a moment|completa(r)? el captcha|account-verification|verificá tu cuenta|confirm(a|á) que sos humano|choose all the|select all (images|squares)/i;

const ahora = () => new Date().toISOString();
const diaAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const nuevoId = (p = "t") => `${p}-${diaAR()}-${crypto.randomUUID().slice(0, 8)}`;
const dormir = ms => new Promise(r => setTimeout(r, ms));
const dominio = u => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const json = (d, s = 200) => new Response(JSON.stringify(d, null, 2), { status: s, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" } });
async function hash(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
const rellenar = (t, vars = {}) => String(t ?? "").replace(/\{(\w+)(\|[uw_+-])?\}/g, (m, k, mod) => (k in vars ? aplicarMod(vars[k], mod || "") : m));

// costo de la tarea en curso (cada tarea corre en su propio contexto)
const costoCtx = new AsyncLocalStorage();
const costo = () => costoCtx.getStore() || { ia_usd: 0, navegador_seg: 0, tinyfish_usd: 0, llamadas: 0, vias: [] };
const via = v => { const c = costo(); if (!c.vias.includes(v)) c.vias.push(v); };

// ---------- topes y uso ----------
async function cfg(env) {
  const r = await env.DB.prepare("SELECT valor FROM config WHERE clave='topes'").first().catch(() => null);
  return { ia_usd_dia: 2, navegador_seg_dia: 7200, tinyfish_usd_dia: 1, ...(r ? JSON.parse(r.valor) : {}) };
}
async function sumarUso(env, campo, n) {
  await env.DB.prepare(`INSERT INTO uso (dia, ${campo}) VALUES (?1, ?2) ON CONFLICT(dia) DO UPDATE SET ${campo} = COALESCE(${campo},0) + ?2`).bind(diaAR(), n).run();
}
async function usoHoy(env) { return (await env.DB.prepare("SELECT * FROM uso WHERE dia=?").bind(diaAR()).first()) || {}; }
async function controlarTope(env, que) {
  const t = await cfg(env), u = await usoHoy(env);
  if (que === "ia" && (u.ia_usd || 0) >= t.ia_usd_dia) throw new Error(`tope diario de IA alcanzado (USD ${(u.ia_usd || 0).toFixed(3)} de ${t.ia_usd_dia})`);
  if (que === "navegador" && (u.navegador_seg || 0) >= t.navegador_seg_dia) throw new Error(`tope diario de navegador alcanzado (${Math.round(u.navegador_seg)} s de ${t.navegador_seg_dia})`);
  if (que === "tinyfish" && (u.tinyfish_usd || 0) >= t.tinyfish_usd_dia) throw new Error(`tope diario de TinyFish alcanzado (USD ${(u.tinyfish_usd || 0).toFixed(3)} de ${t.tinyfish_usd_dia})`);
}

// ---------- IA ----------
function nivelMax(env) { return env.APIMART_API_KEY ? 3 : 2; }
async function ia(env, mensajes, { nivel = 1, modelo, max = 2000 } = {}) {
  await controlarTope(env, "ia");
  const clave = modelo || ESCALERA[Math.min(nivel, nivelMax(env))];
  let contenido = "", usage = {}, precio;
  if (clave === "claude") {
    const id = (await env.DB.prepare("SELECT valor FROM config WHERE clave='apimart_modelo'").first().catch(() => null))?.valor || "claude-sonnet-4-5";
    const r = await fetch("https://api.apimart.ai/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${env.APIMART_API_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ model: id, messages: mensajes, max_tokens: max, temperature: 0.2, stream: false }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("APIMart: " + JSON.stringify(d).slice(0, 200));
    contenido = d.choices?.[0]?.message?.content || ""; usage = d.usage || {}; precio = PRECIOS.claude;
  } else {
    const id = M[clave] || clave;
    const extra = id === M.flash ? { chat_template_kwargs: { enable_thinking: false } } : {};
    const r = await env.AI.run(id, { messages: mensajes, max_tokens: max, temperature: 0.2, ...extra });
    contenido = r?.choices?.[0]?.message?.content ?? r?.response ?? ""; usage = r?.usage || {}; precio = PRECIOS[id] || [1.4, 4.4];
  }
  if (typeof contenido !== "string") contenido = JSON.stringify(contenido);
  const usd = ((usage.prompt_tokens || 0) * precio[0] + (usage.completion_tokens || 0) * precio[1]) / 1e6;
  const c = costo(); c.ia_usd += usd; c.llamadas++;
  await sumarUso(env, "ia_usd", usd); await sumarUso(env, "llamadas_ia", 1);
  if (!contenido.trim()) {
    // sin respuesta (el modelo gastó todo razonando): un escalón más arriba, con más margen
    const n = ESCALERA.indexOf(clave);
    if (!modelo && n < nivelMax(env)) return ia(env, mensajes, { nivel: n + 1, max: Math.max(max, 4000) });
    if (clave !== M.oss && clave !== "oss") return ia(env, mensajes, { modelo: M.oss, max: Math.max(max * 2, 8000) });
  }
  return contenido;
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
async function iaJSON(env, mensajes, opc = {}) {
  let txt = await ia(env, mensajes, opc);
  try { return sacarJSON(txt); }
  catch {
    const n = Math.min((opc.nivel ?? 1) + 1, nivelMax(env));
    txt = await ia(env, [...mensajes, { role: "assistant", content: txt }, { role: "user", content: "Respondé SOLO con el JSON válido, sin texto extra." }], { ...opc, nivel: n });
    return sacarJSON(txt);
  }
}
async function mirar(env, png, pregunta) {
  let s = ""; const b = new Uint8Array(png);
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return ia(env, [{ role: "user", content: [{ type: "text", text: pregunta + " Respondé en español, breve y concreto." }, { type: "image_url", image_url: { url: "data:image/png;base64," + btoa(s) } }] }], { modelo: M.ds, max: 1200 });
}

// ---------- lectura directa (sin navegador) ----------
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const desentidad = t => t.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e.toLowerCase()] ?? m));
function htmlATexto(html) {
  let h = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ");
  const main = /<main[\s\S]*?<\/main>/i.exec(h) || /<article[\s\S]*?<\/article>/i.exec(h);
  if (main && main[0].length > 2000) h = main[0];
  h = h.replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d|\/section|\/article|\/header|\/footer|\/td|\/th)[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ");
  return desentidad(h).split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
}
function datosOcultos(html) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/(?:ld\+)?json["'][^>]*>([\s\S]*?)<\/script>/gi)) { try { out.push(JSON.parse(m[1].trim())); } catch {} }
  const nx = /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (nx) { try { out.push({ __NEXT_DATA__: JSON.parse(nx[1]).props?.pageProps ?? null }); } catch {} }
  return out.length ? out : null;
}
async function leerDirecto(url, max) {
  const r = await fetch(url, { headers: { "user-agent": UA, "accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8", "accept-language": "es-AR,es;q=0.9,en;q=0.8" }, redirect: "follow", signal: AbortSignal.timeout(15000) });
  const tipo = r.headers.get("content-type") || "";
  const cuerpo = await r.text();
  if (tipo.includes("json")) return { ok: r.ok, titulo: url, url: r.url, texto: cuerpo.slice(0, max), datos: (() => { try { return JSON.parse(cuerpo); } catch { return null; } })(), via: "directo" };
  const titulo = desentidad((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(cuerpo)?.[1] || "").trim());
  const texto = htmlATexto(cuerpo);
  const links = [...cuerpo.matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map(m => { let u; try { u = new URL(desentidad(m[1]), r.url).href; } catch { return null; } return { t: htmlATexto(m[2]).slice(0, 80), u }; }).filter(l => l && l.t && l.u.startsWith("http")).slice(0, 80);
  const datos = datosOcultos(cuerpo);
  const muro = MURO.test(titulo + "\n" + texto.slice(0, 3000)) || [403, 429, 503].includes(r.status);
  return { ok: r.ok && !muro, muro, status: r.status, titulo, url: r.url, texto: texto.slice(0, max), largo: texto.length, links, datos, via: "directo" };
}

// ---------- TinyFish (búsqueda y lectura gratis; agente pago) ----------
async function tinyfishBuscar(env, q, n) {
  const r = await fetch(`https://api.search.tinyfish.ai?query=${encodeURIComponent(q)}`, { headers: { "X-API-Key": env.TINYFISH_API_KEY }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("TinyFish Search " + r.status);
  const d = await r.json();
  return (d.results || []).slice(0, n).map(x => ({ titulo: x.title, url: x.url, resumen: x.snippet || "", via: "tinyfish" }));
}
async function tinyfishLeer(env, url, max) {
  const r = await fetch("https://api.fetch.tinyfish.ai", { method: "POST", headers: { "X-API-Key": env.TINYFISH_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ urls: [url], format: "markdown" }), signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error("TinyFish Fetch " + r.status);
  const d = await r.json(), x = d.results?.[0];
  if (!x) throw new Error("TinyFish Fetch: " + JSON.stringify(d.errors || []).slice(0, 200));
  return { ok: true, titulo: x.title, url: x.final_url || url, texto: String(x.text || "").slice(0, max), largo: String(x.text || "").length, via: "tinyfish" };
}
async function tinyfishAgente(env, { url, objetivo, max_pasos = 25 }) {
  const no = await env.DB.prepare("SELECT valor FROM config WHERE clave=?").bind("tinyfish_no:" + dominio(url)).first();
  if (no) throw new Error(`TinyFish ya falló en ${dominio(url)} (pide login): no se vuelve a pagar. Usar pez-casa con la sesión iniciada.`);
  await controlarTope(env, "tinyfish");
  const r = await fetch("https://agent.tinyfish.ai/v1/automation/run-async", { method: "POST", headers: { "X-API-Key": env.TINYFISH_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ url, goal: objetivo }) }); // max_steps propio es beta en TinyFish: no se manda
  const d = await r.json().catch(() => ({}));
  if (!d.run_id) throw new Error("TinyFish Agent: " + JSON.stringify(d).slice(0, 300));
  const t0 = Date.now();
  let run = {};
  while (Date.now() - t0 < 12 * 60e3) {
    await dormir(6000);
    run = await (await fetch(`https://agent.tinyfish.ai/v1/runs/${d.run_id}`, { headers: { "X-API-Key": env.TINYFISH_API_KEY } })).json().catch(() => ({}));
    if (["COMPLETED", "FAILED", "CANCELLED"].includes(run.status)) break;
  }
  const pasos = run.num_steps ?? run.steps_count ?? run.step_count ?? (Array.isArray(run.steps) ? run.steps.length : max_pasos);
  const usd = pasos * TINYFISH_USD_PASO;
  costo().tinyfish_usd += usd; await sumarUso(env, "tinyfish_usd", usd); via("tinyfish_agente");
  if (run.status !== "COMPLETED") return { resultado: { error: `TinyFish terminó en ${run.status || "sin respuesta"}` }, run_id: d.run_id, via: "tinyfish_agente" };
  const texto = typeof run.result === "string" ? run.result : typeof run.result?.result === "string" ? run.result.result : "";
  if (texto && /no se pud|could not|unable to|couldn.t|inicio de sesi|requires? (a )?log ?in|credencial|credentials|captcha/i.test(texto) && texto.length < 1500) {
    // TinyFish no pudo (típico: login obligatorio). Se anota el sitio para no volver a pagar ahí.
    if (/inicio de sesi|log ?in|credencial|credentials/i.test(texto)) await env.DB.prepare("INSERT OR REPLACE INTO config (clave, valor) VALUES (?, ?)").bind("tinyfish_no:" + dominio(url), JSON.stringify({ motivo: texto.slice(0, 300), fecha: ahora() })).run();
    return { resultado: { error: texto, bloqueado: true }, run_id: d.run_id, pasos, via: "tinyfish_agente" };
  }
  return { resultado: run.result ?? null, run_id: d.run_id, pasos, via: "tinyfish_agente" };
}

// ---------- navegador ----------
async function conNavegador(env, fn) {
  await controlarTope(env, "navegador");
  const t0 = Date.now();
  // Siempre un navegador limpio: reutilizar sesiones acumula cookies y los buscadores la marcan como bot.
  const browser = await puppeteer.launch(env.BROWSER, { keep_alive: 60000 });
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1366, height: 900 });
    await page.setExtraHTTPHeaders({ "accept-language": "es-AR,es;q=0.9,en;q=0.8" });
    via("navegador");
    return await fn(page, browser);
  } finally {
    try { await page.close(); } catch {}
    try { await browser.close(); } catch {}
    const s = (Date.now() - t0) / 1000; costo().navegador_seg += s;
    await sumarUso(env, "navegador_seg", s);
  }
}
async function ir(page, url) {
  try { await page.goto(url, { waitUntil: "networkidle2", timeout: 30000 }); }
  catch { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {}); }
  await dormir(800);
}
async function evalSeguro(page, fn, ...args) {
  for (let i = 0; ; i++) {
    try { return await page.evaluate(fn, ...args); }
    catch (e) {
      if (i >= 3 || !/context was destroyed|Cannot find context|detached|navigat/i.test(String(e.message || e))) throw e;
      await page.waitForNavigation({ timeout: 5000 }).catch(() => {});
      await dormir(1500);
    }
  }
}
async function textoDePagina(page, max = 15000) {
  const d = await evalSeguro(page, (max) => {
    const sacar = el => { el.querySelectorAll("script,style,noscript,svg,iframe").forEach(n => n.remove()); return el; };
    const raiz = sacar((document.querySelector("main, article, [role=main]") || document.body).cloneNode(true));
    const texto = (raiz.innerText || "").split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
    const links = [...document.querySelectorAll("a[href]")].map(a => ({ t: (a.innerText || "").trim().slice(0, 80), u: a.href })).filter(l => l.t && l.u.startsWith("http")).slice(0, 80);
    return { titulo: document.title, url: location.href, texto: texto.slice(0, max), largo: texto.length, links };
  }, max);
  d.muro = MURO.test(d.titulo + "\n" + d.texto.slice(0, 3000));
  return d;
}
async function guardarCaptura(env, page, ruta) {
  try {
    const img = await page.screenshot({ type: "png" });
    await env.MEDIA.put(ruta, img, { httpMetadata: { contentType: "image/png" } });
    return `${env.BASE_PUBLICA}/f/${ruta}`;
  } catch { return null; }
}

// ---------- enrutador: leer ----------
async function leerInteligente(env, { url, max = 15000, captura = false, esperar_seg = 0, modo = "auto" }) {
  const intentos = [];
  if (modo === "auto" && !captura && !esperar_seg) {
    try {
      const d = await leerDirecto(url, max);
      if (d.ok && (d.largo > 1200 || d.datos)) { via("directo"); await sumarUso(env, "directo", 1); return d; }
      intentos.push(`directo: ${d.muro ? "bloqueado" : `poco texto (${d.largo})`}`);
    } catch (e) { intentos.push("directo: " + String(e.message || e).slice(0, 80)); }
  }
  if ((modo === "auto" || modo === "tinyfish") && env.TINYFISH_API_KEY && !captura) {
    try {
      const d = await tinyfishLeer(env, url, max);
      if (d.largo > 300 && !MURO.test(d.texto.slice(0, 3000))) { via("tinyfish"); return d; }
      intentos.push("tinyfish: poco texto");
    } catch (e) { intentos.push("tinyfish: " + String(e.message || e).slice(0, 80)); }
  }
  return conNavegador(env, async (page) => {
    await ir(page, url);
    if (esperar_seg) await dormir(esperar_seg * 1000);
    const d = await textoDePagina(page, max);
    d.via = "navegador";
    if (captura) d.captura = await guardarCaptura(env, page, `pez/capturas/${diaAR()}/${crypto.randomUUID().slice(0, 8)}.png`);
    if (intentos.length) d.intentos = intentos;
    return d;
  });
}

// ---------- enrutador: buscar ----------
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
const sinTildes = t => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const VACIAS = new Set("para como cual cuales donde sobre entre desde hasta este esta estos estas that with from what which precio precios 2024 2025 2026 2027".split(" "));
function relevante(x, q) {
  const claves = sinTildes(q).split(/[^a-z0-9ñ]+/).filter(w => w.length > 3 && !VACIAS.has(w));
  if (!claves.length) return true;
  const t = sinTildes(`${x.titulo} ${x.resumen} ${x.url}`);
  const hits = claves.filter(w => t.includes(w.slice(0, Math.max(4, w.length - 2)))).length;
  return hits >= Math.min(2, Math.max(1, Math.ceil(claves.length / 2)));
}
async function buscarEnNavegador(page, q, n = 10, pais = "AR") {
  const vistos = new Set();
  const limpiar = arr => arr.filter(x => x.url && x.titulo && /^https?:/.test(x.url) && !/(yahoo|bing|microsoft)\.com\//.test(x.url) && relevante(x, q) && !vistos.has(x.url) && vistos.add(x.url));
  const leerYahoo = () => evalSeguro(page, () => [...document.querySelectorAll("div.algo")].map(d => {
    const a = d.querySelector("h3 a, .compTitle a");
    return { titulo: (d.querySelector("h3")?.innerText || a?.innerText || "").trim().split("\n").pop().trim(), url: a?.href, resumen: (d.querySelector(".compText, p")?.innerText || "").trim() };
  }));
  const sub = pais && pais.toUpperCase() === "AR" ? "espanol." : "";
  await ir(page, `https://${sub}search.yahoo.com/search?p=${encodeURIComponent(q)}&n=${Math.min(n + 5, 30)}`);
  let r = limpiar((await leerYahoo()).map(x => ({ ...x, url: decodificarYahoo(x.url), via: "yahoo" })));
  if (r.length >= Math.min(3, n)) return r.slice(0, n);
  if (sub) {
    await ir(page, `https://search.yahoo.com/search?p=${encodeURIComponent(q)}&n=${Math.min(n + 5, 30)}`);
    r = [...r, ...limpiar((await leerYahoo()).map(x => ({ ...x, url: decodificarYahoo(x.url), via: "yahoo" })))];
    if (r.length >= Math.min(3, n)) return r.slice(0, n);
  }
  await ir(page, `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=es&count=${Math.min(n + 5, 30)}`);
  const b = await evalSeguro(page, () => [...document.querySelectorAll("li.b_algo")].map(li => ({ titulo: li.querySelector("h2")?.innerText?.trim(), url: li.querySelector("h2 a")?.href, resumen: (li.querySelector(".b_caption p, p")?.innerText || "").trim() })));
  return [...r, ...limpiar(b.map(x => ({ ...x, url: decodificarBing(x.url), via: "bing" })))].slice(0, n);
}
async function buscarInteligente(env, { q, n = 10, pais = "AR" }) {
  if (env.TINYFISH_API_KEY) {
    try { const r = await tinyfishBuscar(env, q, n); if (r.length) { via("tinyfish"); return r; } } catch {}
  }
  return conNavegador(env, page => buscarEnNavegador(page, q, n, pais));
}
async function buscarVarias(env, consultas, n, pais) {
  if (env.TINYFISH_API_KEY) {
    const out = [];
    let fallo = false;
    for (const q of consultas) { try { out.push(await tinyfishBuscar(env, q, n)); } catch { fallo = true; break; } }
    if (!fallo) { via("tinyfish"); return out; }
  }
  return conNavegador(env, async page => { const out = []; for (const q of consultas) out.push(await buscarEnNavegador(page, q, n, pais)); return out; });
}

// ---------- agente web ----------
// Foto de la página: elementos interactivos numerados + texto visible.
const FOTO_JS = () => {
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
  const txt = (document.body.innerText || "").split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, 3500);
  return { url: location.href, titulo: document.title, elementos: out.join("\n"), texto: txt };
};
// Descriptor estable de un elemento, para repetir la receta sin IA.
const DESCRIBIR_JS = (el) => {
  const css = e => { const p = []; while (e && e.nodeType === 1 && p.length < 5 && e.tagName !== "BODY") { let s = e.tagName.toLowerCase(); if (e.id && !/\d{3,}/.test(e.id)) { p.unshift(`#${CSS.escape(e.id)}`); break; } const her = e.parentElement ? [...e.parentElement.children].filter(x => x.tagName === e.tagName) : []; if (her.length > 1) s += `:nth-of-type(${her.indexOf(e) + 1})`; p.unshift(s); e = e.parentElement; } return p.join(" > "); };
  return { tag: el.tagName.toLowerCase(), id: el.id || null, name: el.getAttribute("name"), type: el.getAttribute("type"), placeholder: el.getAttribute("placeholder"), aria: el.getAttribute("aria-label"), texto: (el.innerText || el.value || "").trim().replace(/\s+/g, " ").slice(0, 60), href: el.getAttribute("href"), css: css(el) };
};
const BUSCAR_JS = (d) => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const q = s => { try { return [...document.querySelectorAll(s)].filter(vis); } catch { return []; } };
  const cands = [];
  if (d.id) cands.push(...q(`#${CSS.escape(d.id)}`));
  if (d.name) cands.push(...q(`${d.tag}[name="${CSS.escape(d.name)}"]`));
  if (d.placeholder) cands.push(...q(`${d.tag}[placeholder="${CSS.escape(d.placeholder)}"]`));
  if (d.aria) cands.push(...q(`${d.tag}[aria-label="${CSS.escape(d.aria)}"]`));
  if (d.texto) cands.push(...q(d.tag).filter(e => (e.innerText || e.value || "").trim().replace(/\s+/g, " ").slice(0, 60) === d.texto));
  if (d.href && d.tag === "a") cands.push(...q(`a[href="${CSS.escape(d.href)}"]`));
  if (d.css) cands.push(...q(d.css));
  const el = cands[0];
  if (!el) return false;
  document.querySelectorAll("[data-pez-r]").forEach(e => e.removeAttribute("data-pez-r"));
  el.setAttribute("data-pez-r", "1");
  return true;
};

const SISTEMA_AGENTE = `Sos "pez", un agente que maneja un navegador web para cumplir el objetivo del usuario.
En cada turno ves la URL, el texto visible y la lista de elementos interactivos numerados [n]. Si dice "(sin cambios)", vale lo del paso anterior.
Respondé SOLO con un JSON con esta forma:
{"pensamiento":"breve","accion":"ir|click|escribir|tecla|seleccionar|scroll|esperar|volver|mirar|terminar","indice":n,"texto":"...","url":"...","enter":true,"resultado":...}
- ir: abre "url".  click: clic en el elemento "indice".  escribir: escribe "texto" en el campo "indice" (enter:true para enviar).
- tecla: presiona "texto" (Enter, Escape, Tab...).  seleccionar: elige la opción "texto" del select "indice".
- scroll: baja una pantalla ("texto":"arriba" para subir).  esperar: espera 2 s.  volver: atrás.
- mirar: si el texto no alcanza (imágenes, mapas, gráficos), pedí ver la pantalla; poné en "texto" qué querés saber.
- terminar: cuando cumpliste el objetivo o es imposible. En "resultado" va lo pedido (si pidieron datos, un objeto/array JSON). Si falló, {"error":"motivo"}. Si hay captcha, verificación anti-bot o un login obligatorio, {"error":"motivo","bloqueado":true}.
Reglas: quedate en el sitio de la URL inicial salvo que el objetivo permita usar otros (si ese sitio te bloquea, terminá con "bloqueado":true en vez de irte a otro); nunca inventes datos que no viste; no ingreses contraseñas, tarjetas ni datos personales que no estén en el objetivo; no hagas compras ni pagos; no intentes resolver captchas; no repitas la misma acción fallida más de 2 veces.`;

function armarMensajes({ objetivo, n, max_pasos, historial, foto }) {
  return [
    { role: "system", content: SISTEMA_AGENTE },
    { role: "user", content: `OBJETIVO: ${objetivo}\n\nPasos anteriores:\n${historial.slice(-10).join("\n") || "(ninguno)"}\n\nPaso ${n} de ${max_pasos}.\nURL: ${foto.url}\nTÍTULO: ${foto.titulo}\n\nTEXTO VISIBLE:\n${foto.texto}\n\nELEMENTOS:\n${foto.elementos}` },
  ];
}
async function decidir(env, datos, nivel) {
  try { return await iaJSON(env, armarMensajes(datos), { nivel, max: 1500 }); }
  catch { return { accion: "esperar", pensamiento: "respuesta inválida", _invalida: true }; }
}
// Lleva la cuenta de si el agente está trabado, para subir un escalón de modelo.
function nuevoControl(env) { return { nivel: 0, atascos: 0, ultimaAccion: "", firma: "", max: nivelMax(env) }; }
function actualizarControl(ctl, a, res, firmaPagina, n, max_pasos) {
  const firmaAccion = `${a.accion}|${a.indice}|${a.texto}|${a.url}`;
  // "volver" o pasar la mitad de los pasos sin terminar = el modelo se está perdiendo
  if ((a.accion === "volver" || n === Math.ceil(max_pasos / 2)) && ctl.nivel < ctl.max) { ctl.nivel++; ctl.atascos = 0; ctl.ultimaAccion = firmaAccion; ctl.firma = firmaPagina; return true; }
  let malo = !!a._invalida || /no existe|error|no encontrada/.test(res) || firmaAccion === ctl.ultimaAccion;
  if (!malo && !["esperar", "mirar", "terminar"].includes(a.accion) && firmaPagina === ctl.firma) malo = true;
  ctl.ultimaAccion = firmaAccion; ctl.firma = firmaPagina;
  ctl.atascos = malo ? ctl.atascos + 1 : 0;
  if (ctl.atascos >= 2 && ctl.nivel < ctl.max) { ctl.nivel++; ctl.atascos = 0; return true; }
  return false;
}
// Compacta la foto: no repite lo que no cambió.
function compactar(foto, previa) {
  const f = { ...foto };
  if (previa && previa.url === foto.url) {
    if (previa.elementos === foto.elementos) f.elementos = "(sin cambios)";
    if (previa.texto === foto.texto) f.texto = "(sin cambios)";
  }
  return f;
}

async function ejecutarAccion(page, a, sel) {
  const el = sel ? await page.$(sel) : null;
  switch (a.accion) {
    case "ir": await ir(page, a.url); return "ok";
    case "click":
      if (!el) return "no existe ese elemento";
      await el.evaluate(e => e.scrollIntoView({ block: "center" }));
      await Promise.all([page.waitForNavigation({ timeout: 8000 }).catch(() => {}), el.click()]);
      return "ok";
    case "escribir":
      if (!el) return "no existe ese elemento";
      await el.click({ clickCount: 3 }).catch(() => {});
      await el.type(String(a.texto ?? ""), { delay: 20 });
      if (a.enter) await Promise.all([page.waitForNavigation({ timeout: 8000 }).catch(() => {}), page.keyboard.press("Enter")]);
      return "ok";
    case "tecla": await page.keyboard.press(a.texto || "Enter"); return "ok";
    case "seleccionar":
      if (!el) return "no existe ese elemento";
      return el.evaluate((s, t) => { const o = [...s.options].find(o => o.text.trim().toLowerCase().includes(String(t).toLowerCase())); if (!o) return "opción no encontrada"; s.value = o.value; s.dispatchEvent(new Event("change", { bubbles: true })); return "ok"; }, a.texto);
    case "scroll": await page.evaluate(d => window.scrollBy(0, d === "arriba" ? -innerHeight * 0.8 : innerHeight * 0.8), a.texto); return "ok";
    case "volver": await page.goBack({ timeout: 10000 }).catch(() => {}); return "ok";
    default: await dormir(2000); return "ok";
  }
}

// Extracción final barata (receta o cierre): el modelo más barato lee la página y devuelve el formato pedido.
async function extraerFinal(env, objetivo, texto, forma) {
  const r = await iaJSON(env, [{ role: "system", content: "Extraés datos de páginas web. Respondé SOLO JSON. Nunca inventes: si un dato no está, null." }, { role: "user", content: `OBJETIVO: ${objetivo}\n${forma ? `Devolvé el resultado con esta misma forma (mismas claves): ${forma}\n` : ""}Devolvé {"resultado": ...}.\n\nPÁGINA:\n${texto}` }], { nivel: 0, max: 3000 });
  return r && typeof r === "object" && "resultado" in r ? r.resultado : r;
}
// Un resultado sin ningún dato (todo null o vacío) no sirve: cuenta como falla.
function vacio(r) {
  if (r == null || r === "") return true;
  if (Array.isArray(r)) return r.length === 0 || r.every(vacio);
  if (typeof r === "object") { const v = Object.values(r); return v.length === 0 || v.every(vacio); }
  return false;
}
function formaDe(res) {
  if (Array.isArray(res)) return JSON.stringify(res.slice(0, 1)) + ` (array, había ${res.length})`;
  if (res && typeof res === "object") return JSON.stringify(Object.fromEntries(Object.keys(res).map(k => [k, "..."])));
  return null;
}

// --- recetas ---
// La página final tiene que hablar de lo que se pidió (los valores de las variables). Evita que una
// receta equivocada devuelva datos de otra cosa sin avisar.
function contieneVars(texto, vars) {
  const t = sinTildes(texto);
  for (const v of Object.values(vars || {})) {
    const palabras = sinTildes(v).split(/[^a-z0-9ñ]+/).filter(w => w.length > 2 && !["del", "las", "los", "para"].includes(w));
    if (!palabras.length) continue;
    const ok = palabras.filter(w => t.includes(w)).length;
    if (ok / palabras.length < 0.75) return false;
  }
  return true;
}
// Saca idas y vueltas: una acción seguida de "volver" no aporta.
function podarAcciones(acc) {
  const out = [];
  for (const a of acc) {
    if (a.accion === "volver") { out.pop(); continue; }
    out.push(a);
  }
  return out.filter(a => !["esperar", "scroll"].includes(a.accion) || out.length < 3);
}
async function idReceta(entrada) {
  if (entrada.receta) return "r-" + String(entrada.receta).toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return "r-" + await hash(dominio(entrada.url || "") + "|" + sinTildes(entrada.objetivo).replace(/\s+/g, " ").trim());
}
// En las recetas, los valores de las variables se guardan como {var} (tal cual), {var|u} (codificado),
// {var|-} (espacios → guiones) o {var|+} (espacios → +), según cómo aparecían en la URL o el texto.
function plantillar(texto, vars) {
  let t = String(texto ?? "");
  for (const [k, v] of Object.entries(vars || {})) {
    const sv = String(v); if (sv.length < 2) continue;
    const formas = [[encodeURIComponent(sv.replace(/\s+/g, "_")), "|w"], [encodeURIComponent(sv), "|u"], [sv.replace(/\s+/g, "_"), "|_"], [sv.replace(/\s+/g, "-"), "|-"], [sv.replace(/\s+/g, "+"), "|+"], [sv, ""]];
    for (const [f, mod] of formas) {
      for (const g of [f, f.toLowerCase()]) if (g && t.includes(g)) t = t.split(g).join(`{${k}${(g === sv || g === sv.toLowerCase()) && mod !== "" && f === sv ? "" : mod}}`);
    }
  }
  return t;
}
function aplicarMod(v, mod) {
  const sv = String(v);
  if (mod === "|w") return encodeURIComponent(sv.replace(/\s+/g, "_"));
  if (mod === "|_") return sv.replace(/\s+/g, "_");
  if (mod === "|u") return encodeURIComponent(sv);
  if (mod === "|-") return sv.replace(/\s+/g, "-");
  if (mod === "|+") return sv.replace(/\s+/g, "+");
  return sv;
}
function rellenarUrl(t, vars) {
  return String(t ?? "").replace(/\{(\w+)(\|[uw_+-])?\}/g, (m, k, mod) => (k in vars ? aplicarMod(vars[k], mod || "") : m));
}
async function guardarReceta(env, id, entrada, acciones, urlFinal, resultado, donde) {
  const vars = entrada.variables || {};
  const plantillaFinal = plantillar(urlFinal, vars);
  const url_directa = Object.keys(vars).length && /\{\w+(\|[uw_+-])?\}/.test(plantillaFinal) ? plantillaFinal : null;
  const accs = acciones.map(a => ({ ...a, texto: a.texto != null ? plantillar(a.texto, vars) : a.texto, url: a.url ? plantillar(a.url, vars) : a.url }));
  await env.DB.prepare(`INSERT INTO recetas (id,dominio,objetivo,url_inicio,acciones,url_directa,forma,donde,usos,fallos,activa,creada,actualizada) VALUES (?,?,?,?,?,?,?,?,0,0,1,?,?)
    ON CONFLICT(id) DO UPDATE SET acciones=excluded.acciones, url_directa=excluded.url_directa, forma=excluded.forma, donde=excluded.donde, fallos=0, activa=1, actualizada=excluded.actualizada`)
    .bind(id, dominio(entrada.url || urlFinal), entrada.objetivo, plantillar(entrada.url || "", vars), JSON.stringify(accs), url_directa, formaDe(resultado), donde, ahora(), ahora()).run();
}
async function reproducirReceta(env, receta, entrada) {
  const vars = entrada.variables || {};
  const objetivo = rellenar(entrada.objetivo, vars);
  const forma = receta.forma;
  // Camino más barato: la URL final depende solo de las variables → leer directo, sin navegador.
  if (receta.url_directa) {
    const url = rellenarUrl(receta.url_directa, vars);
    try {
      const d = await leerInteligente(env, { url, max: 12000 });
      if (!d.muro && d.largo > 500 && contieneVars(d.titulo + "\n" + d.texto, vars)) {
        const resultado = await extraerFinal(env, objetivo, d.texto + (d.datos ? "\n\nDATOS:\n" + JSON.stringify(d.datos).slice(0, 8000) : ""), forma);
        if (resultado && !resultado.error && !vacio(resultado)) return { resultado, url_final: d.url, via: "receta_directa" };
      }
    } catch {}
  }
  const acciones = JSON.parse(receta.acciones || "[]");
  return conNavegador(env, async (page) => {
    await ir(page, rellenarUrl(receta.url_inicio || entrada.url, vars));
    for (const a of acciones) {
      const b = { ...a, texto: a.texto != null ? rellenar(a.texto, vars) : a.texto, url: a.url ? rellenarUrl(a.url, vars) : a.url };
      let sel = null;
      if (b.el) { const ok = await evalSeguro(page, BUSCAR_JS, b.el); if (!ok) throw new Error(`receta: no encontré "${b.el.texto || b.el.placeholder || b.el.css}"`); sel = "[data-pez-r]"; }
      const res = await ejecutarAccion(page, b, sel);
      if (res !== "ok") throw new Error("receta: " + res);
      await dormir(700);
    }
    const d = await textoDePagina(page, 12000);
    if (d.muro) throw new Error("receta: el sitio pidió verificación");
    if (!contieneVars(d.titulo + "\n" + d.texto, vars)) throw new Error("receta: la página final no corresponde a lo pedido");
    const resultado = await extraerFinal(env, objetivo, d.texto, forma);
    if (!resultado || resultado.error || vacio(resultado)) throw new Error("receta: no salió el resultado");
    return { resultado, url_final: page.url(), via: "receta" };
  });
}

async function casaEnLinea(env) {
  const r = await env.DB.prepare("SELECT visto FROM casa WHERE id='pc'").first().catch(() => null);
  return !!(r && Date.now() - Date.parse(r.visto) < 3 * 60e3);
}

async function agenteWeb(env, tarea) {
  const e = tarea.entrada;
  const vars = e.variables || {};
  const objetivo = rellenar(e.objetivo, vars);
  const url = rellenarUrl(e.url || "https://www.bing.com", vars);
  const max_pasos = e.max_pasos || 25;
  const idR = await idReceta(e);
  const donde = e.donde || "auto";

  // 1) receta guardada
  if (e.usar_receta !== false) {
    const rec = await env.DB.prepare("SELECT * FROM recetas WHERE id=? AND activa=1").bind(idR).first();
    if (rec && rec.donde !== "casa") {
      try {
        const r = await reproducirReceta(env, rec, e);
        await env.DB.prepare("UPDATE recetas SET usos=usos+1, actualizada=? WHERE id=?").bind(ahora(), idR).run();
        await sumarUso(env, "recetas", 1); via(r.via);
        return { ...r, receta: idR };
      } catch (err) {
        await env.DB.prepare("UPDATE recetas SET fallos=fallos+1, actualizada=? WHERE id=?").bind(ahora(), idR).run();
        tarea.nota_receta = String(err.message || err).slice(0, 200);
      }
    }
    if (rec && rec.donde === "casa" && donde !== "nube") {
      if (await casaEnLinea(env)) return { __casa: true };
      if (env.TINYFISH_API_KEY && e.permitir_tinyfish !== false) return { ...(await tinyfishAgente(env, { url, objetivo, max_pasos })), escalado_desde: "receta de casa con la PC apagada" };
      return { __casa: true };
    }
  }
  if (donde === "casa") return { __casa: true };
  if (donde === "tinyfish") return { ...(await tinyfishAgente(env, { url, objetivo, max_pasos })), receta: null };

  // 2) agente propio en la nube
  const r = await agenteNube(env, tarea, { url, objetivo, max_pasos });
  if (r.bloqueado) {
    if (e.permitir_casa !== false && await casaEnLinea(env)) return { __casa: true };
    if (e.permitir_tinyfish !== false && env.TINYFISH_API_KEY) {
      try { return { ...(await tinyfishAgente(env, { url, objetivo, max_pasos })), escalado_desde: "nube bloqueada" }; }
      catch (err) { r.nota = String(err.message || err).slice(0, 200); }
    }
    r.sugerencia = env.TINYFISH_API_KEY ? "Sitio con bloqueo anti-bot: probar con pez-casa prendida." : "Sitio con bloqueo anti-bot: agregar TINYFISH_API_KEY o prender pez-casa.";
    return r;
  }
  // 3) aprender receta
  if (e.aprender !== false && r.resultado && !r.resultado.error && !vacio(r.resultado) && !r.incompleto && r.acciones?.length && contieneVars(r.texto_final || "", vars) && dominio(r.url_final) === dominio(url)) {
    await guardarReceta(env, idR, e, podarAcciones(r.acciones), r.url_final, r.resultado, "nube");
    r.receta = idR;
  }
  delete r.acciones; delete r.texto_final;
  return r;
}

async function agenteNube(env, tarea, { url, objetivo, max_pasos }) {
  const pasos = [], acciones = [], historial = [];
  const ctl = nuevoControl(env);
  ctl.nivel = Math.min({ maxima: 3, alta: 2 }[tarea.entrada.calidad] ?? 0, ctl.max);
  return conNavegador(env, async (page) => {
    await ir(page, url);
    let previa = null;
    for (let n = 1; n <= max_pasos; n++) {
      const foto = await evalSeguro(page, FOTO_JS);
      if ((MURO.test(foto.titulo + "\n" + foto.texto.slice(0, 2000)) || MURO.test(foto.url)) && n <= 3) {
        const captura = await guardarCaptura(env, page, `pez/capturas/${tarea.id}.png`);
        await guardarPasos(env, tarea.id, pasos);
        return { bloqueado: true, resultado: { error: "el sitio pide verificación anti-bot o captcha", bloqueado: true }, url_final: page.url(), pasos: n, captura };
      }
      const a = await decidir(env, { objetivo, n, max_pasos, historial, foto: compactar(foto, previa) }, ctl.nivel);
      previa = foto;
      let res = "ok", desc = null;
      try {
        if (a.accion === "terminar") {
          pasos.push({ n, nivel: ESCALERA[ctl.nivel], ...a });
          await guardarPasos(env, tarea.id, pasos);
          const bloq = !!(a.resultado && a.resultado.bloqueado);
          const fin = await textoDePagina(page, 20000).catch(() => ({ titulo: "", texto: "" }));
          return { bloqueado: bloq, resultado: a.resultado ?? null, url_final: page.url(), pasos: n, acciones, texto_final: fin.titulo + "\n" + fin.texto, captura: tarea.entrada.captura === false ? null : await guardarCaptura(env, page, `pez/capturas/${tarea.id}.png`) };
        }
        if (a.accion === "mirar") {
          res = "vi: " + (await mirar(env, await page.screenshot({ type: "png" }), a.texto || "Describí qué se ve en pantalla y qué opciones hay.")).slice(0, 600);
        } else {
          const sel = a.indice !== undefined && a.indice !== null ? `[data-pez="${a.indice}"]` : null;
          if (sel && ["click", "escribir", "seleccionar"].includes(a.accion)) { const h = await page.$(sel); if (h) desc = await h.evaluate(DESCRIBIR_JS); }
          res = await ejecutarAccion(page, a, sel);
          await dormir(900);
        }
      } catch (err) { res = "error: " + String(err.message || err).slice(0, 120); }
      if (res === "ok" && a.accion !== "mirar") acciones.push({ accion: a.accion, el: desc, texto: a.texto, url: a.url, enter: a.enter });
      historial.push(`${n}. ${a.accion}${a.indice != null ? ` [${a.indice}]` : ""}${a.texto ? ` "${String(a.texto).slice(0, 40)}"` : ""}${a.url ? ` ${a.url}` : ""} → ${res.slice(0, 300)} (${(a.pensamiento || "").slice(0, 80)})`);
      const firma = await hash(foto.url + foto.elementos + foto.texto.slice(0, 1000));
      const subio = actualizarControl(ctl, a, res, firma, n, max_pasos);
      pasos.push({ n, nivel: ESCALERA[ctl.nivel], accion: a.accion, indice: a.indice, texto: a.texto, url: a.url, pensamiento: a.pensamiento, res: res.slice(0, 300), ...(subio ? { escalo: true } : {}) });
      if (subio) historial.push(`(pez subió al modelo ${ESCALERA[ctl.nivel]} porque el anterior se trababa)`);
      if (n % 3 === 0) await guardarPasos(env, tarea.id, pasos);
    }
    const f = await textoDePagina(page, 8000);
    const resultado = await extraerFinal(env, objetivo, f.texto, null).catch(() => ({ error: "no se completó" }));
    await guardarPasos(env, tarea.id, pasos);
    return { resultado, incompleto: true, url_final: page.url(), pasos: max_pasos, captura: await guardarCaptura(env, page, `pez/capturas/${tarea.id}.png`) };
  });
}
async function guardarPasos(env, id, pasos) {
  await env.DB.prepare("UPDATE tareas SET pasos=?, actualizada=? WHERE id=?").bind(JSON.stringify(pasos), ahora(), id).run();
}

// ---------- investigación profunda ----------
async function investigar(env, tarea) {
  const { pregunta, max_fuentes = 8, pais = "AR" } = tarea.entrada;
  const plan = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON." }, { role: "user", content: `Armá entre 3 y 5 búsquedas web distintas y cortas (en el idioma que mejor sirva) para investigar a fondo: "${pregunta}". Fecha de hoy: ${diaAR()}. Devolvé {"busquedas":["..."]}` }], { nivel: 0 });
  const busquedas = (plan.busquedas || [pregunta]).slice(0, 5);
  const listas = await buscarVarias(env, busquedas, 6, pais);
  const fuentes = [], vistos = new Set();
  for (const lista of listas) for (const r of lista) {
    const dom = dominio(r.url);
    if (vistos.has(r.url) || fuentes.filter(f => dominio(f.url) === dom).length >= 2) continue;
    vistos.add(r.url); fuentes.push(r);
  }
  let leidas = 0;
  for (const f of fuentes.slice(0, max_fuentes * 2)) {
    if (leidas >= max_fuentes) break;
    try { const d = await leerInteligente(env, { url: f.url, max: 7000 }); if (!d.muro && d.texto.length > 300) { f.texto = d.texto; f.via = d.via; leidas++; } } catch {}
  }
  const usadas = fuentes.filter(f => f.texto);
  if (!usadas.length) throw new Error(`no se pudo leer ninguna fuente (resultados de búsqueda: ${fuentes.length})`);
  const contexto = usadas.map((f, i) => `[${i + 1}] ${f.titulo} — ${f.url}\n${f.texto}`).join("\n\n---\n\n").slice(0, 60000);
  const informe = await ia(env, [
    { role: "system", content: "Sos un investigador riguroso. Escribí en español rioplatense neutro, claro y directo. Usá SOLO la información de las fuentes; citá con [n]. Si algo no está en las fuentes, decilo. Si las fuentes se contradicen, mostralo." },
    { role: "user", content: `PREGUNTA: ${pregunta}\n\nFUENTES:\n${contexto}\n\nEscribí un informe en Markdown: resumen de 3-5 líneas, desarrollo con títulos, y al final la lista de fuentes usadas con su número y URL.` },
  ], { nivel: { maxima: 3, alta: 2 }[tarea.entrada.calidad] ?? 1, max: 10000 });
  return { informe, fuentes: usadas.map((f, i) => ({ n: i + 1, titulo: f.titulo, url: f.url, via: f.via })), busquedas };
}

// ---------- datasets ----------
async function dataset(env, tarea) {
  const e = tarea.entrada;
  const id = e.dataset_id || tarea.id;
  let columnas = e.columnas;
  if (!columnas?.length) {
    const p = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON." }, { role: "user", content: `Diseñá las columnas de una tabla para: "${e.descripcion}". Máximo 10 columnas, la primera es la clave única (ej. nombre). Nombres cortos en snake_case. Devolvé {"columnas":["..."]}` }], { nivel: 0 });
    columnas = p.columnas.slice(0, 10);
  }
  await env.DB.prepare("INSERT INTO datasets (id,nombre,descripcion,columnas,estado,creado) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET estado='armando'")
    .bind(id, e.nombre || e.descripcion.slice(0, 60), e.descripcion, JSON.stringify(columnas), "armando", ahora()).run();
  const max = e.max_filas || 30;
  let urls = e.urls || [];
  if (!urls.length) {
    const plan = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON." }, { role: "user", content: `Para armar una tabla de "${e.descripcion}", dame 3 o 4 búsquedas web cortas que lleven a páginas con listados o fichas de esos elementos. Devolvé {"busquedas":["..."]}` }], { nivel: 0 });
    const v = new Set();
    for (const lista of await buscarVarias(env, plan.busquedas.slice(0, 4), 6, e.pais || "AR")) for (const r of lista) if (!v.has(r.url)) { v.add(r.url); urls.push(r.url); }
  }
  let total = 0;
  for (const u of urls.slice(0, e.max_paginas || 12)) {
    if (total >= max) break;
    try {
      const d = await leerInteligente(env, { url: u, max: 12000 });
      if (d.muro || d.texto.length < 200) continue;
      const r = await iaJSON(env, [{ role: "system", content: "Extraés datos de páginas web. Respondé SOLO JSON. Nunca inventes: si un dato no está, null." }, { role: "user", content: `Tabla: "${e.descripcion}". Columnas: ${JSON.stringify(columnas)}.\nExtraé de esta página todas las filas que correspondan (máximo ${max - total}). Devolvé {"filas":[{...}]}\n\nPÁGINA (${d.url}):\n${d.texto}${d.datos ? "\n\nDATOS ESTRUCTURADOS:\n" + JSON.stringify(d.datos).slice(0, 6000) : ""}` }], { nivel: 0, max: 3000 });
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
  // Segunda pasada opcional: completar campos vacíos leyendo la web de cada fila
  if (e.completar) {
    const filas = (await env.DB.prepare("SELECT id, datos FROM filas WHERE dataset_id=?").bind(id).all()).results;
    for (const fila of filas.slice(0, e.max_completar || 15)) {
      const f = JSON.parse(fila.datos);
      const vacias = columnas.filter(c => f[c] == null || f[c] === "");
      if (!vacias.length) continue;
      try {
        const [res] = await buscarVarias(env, [`${f[columnas[0]]} ${e.pista || e.descripcion.split(":")[0]}`], 3, e.pais || "AR");
        const d = res?.[0] ? await leerInteligente(env, { url: res[0].url, max: 8000 }) : null;
        if (!d || d.muro) continue;
        const extra = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON. Nunca inventes." }, { role: "user", content: `De esta página sobre "${f[columnas[0]]}" completá solo estos campos: ${JSON.stringify(vacias)}. Si no está, null. Devolvé {...}\n\n${d.texto}` }], { nivel: 0 });
        for (const c of vacias) if (extra[c] != null && extra[c] !== "") f[c] = extra[c];
        await env.DB.prepare("UPDATE filas SET datos=? WHERE id=?").bind(JSON.stringify(f), fila.id).run();
      } catch {}
    }
  }
  await env.DB.prepare("UPDATE datasets SET estado='listo' WHERE id=?").bind(id).run();
  const filas = await env.DB.prepare("SELECT datos, fuente FROM filas WHERE dataset_id=? ORDER BY id").bind(id).all();
  return { dataset_id: id, columnas, total: filas.results.length, filas: filas.results.map(r => ({ ...JSON.parse(r.datos), _fuente: r.fuente })) };
}

// ---------- monitores ----------
async function revisarMonitor(env, id) {
  const m = await env.DB.prepare("SELECT * FROM monitores WHERE id=?").bind(id).first();
  if (!m) throw new Error("monitor inexistente");
  const d = await leerInteligente(env, { url: m.url, max: 20000 });
  let valor;
  if (m.objetivo) {
    const r = await iaJSON(env, [{ role: "system", content: "Respondé SOLO JSON. No inventes." }, { role: "user", content: `De esta página extraé exactamente: "${m.objetivo}". Devolvé {"valor": <texto corto, número u objeto; null si no está>}.\n\n${d.texto}` }], { nivel: 0 });
    valor = JSON.stringify(r.valor ?? null);
  } else valor = d.texto.slice(0, 20000);
  const h = await hash(valor);
  const cambio = m.ultimo_hash && h !== m.ultimo_hash;
  const prox = new Date(Date.now() + (m.cada_min || 60) * 60e3).toISOString();
  await env.DB.prepare("UPDATE monitores SET ultimo_valor=?, ultimo_hash=?, ultima_revision=?, proxima=? WHERE id=?").bind(valor.slice(0, 20000), h, ahora(), prox, id).run();
  let resumen = null;
  if (cambio) {
    resumen = m.objetivo ? `${m.nombre}: ${m.ultimo_valor} → ${valor}` :
      await ia(env, [{ role: "user", content: `Resumí en 1-3 líneas en español qué cambió en la página "${m.nombre}".\nANTES:\n${(m.ultimo_valor || "").slice(0, 6000)}\n\nAHORA:\n${valor.slice(0, 6000)}` }], { nivel: 0, max: 300 });
    await env.DB.prepare("INSERT INTO cambios (monitor_id,fecha,antes,despues,resumen) VALUES (?,?,?,?,?)").bind(id, ahora(), (m.ultimo_valor || "").slice(0, 20000), valor.slice(0, 20000), resumen).run();
    if (m.aviso_url) await fetch(m.aviso_url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ monitor: m.nombre, url: m.url, resumen, antes: m.ultimo_valor?.slice(0, 2000), despues: valor.slice(0, 2000) }) }).catch(() => {});
  }
  return { monitor: m.nombre, cambio: !!cambio, primera_vez: !m.ultimo_hash, valor: m.objetivo ? valor : `(${valor.length} caracteres)`, resumen, via: d.via };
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
    case "fetch": case "leer": return leerInteligente(env, e);
    case "buscar": return buscarInteligente(env, e);
    case "web": case "automatizar": return agenteWeb(env, tarea);
    case "investigar": return investigar(env, tarea);
    case "dataset": return dataset(env, tarea);
    case "monitor_crear": { const r = await crearMonitor(env, e); return { ...r, primera_revision: await revisarMonitor(env, r.monitor_id) }; }
    case "monitor_revisar": return revisarMonitor(env, e.monitor_id);
    case "apimart_modelos": {
      if (!env.APIMART_API_KEY) throw new Error("falta APIMART_API_KEY");
      const d = await (await fetch("https://api.apimart.ai/v1/models", { headers: { Authorization: `Bearer ${env.APIMART_API_KEY}` } })).json();
      return (d.data || []).map(m => m.id).filter(x => /claude|gpt|gemini/i.test(x));
    }
    default: throw new Error("tipo desconocido: " + tarea.tipo);
  }
}
async function correrTarea(env, msg) {
  const id = msg.id || nuevoId();
  const ya = await env.DB.prepare("SELECT estado FROM tareas WHERE id=?").bind(id).first();
  if (ya && ["listo", "corriendo", "esperando_casa", "en_casa"].includes(ya.estado) && !msg.repetir) return;
  const { tipo, id: _i, repetir, ...entrada } = msg;
  const tarea = { id, tipo, entrada: msg.entrada || entrada };
  await env.DB.prepare("INSERT OR REPLACE INTO tareas (id,tipo,estado,entrada,creada,actualizada) VALUES (?,?,?,?,?,?)").bind(id, tipo, "corriendo", JSON.stringify(tarea.entrada), ahora(), ahora()).run();
  await sumarUso(env, "tareas", 1);
  const c = { ia_usd: 0, navegador_seg: 0, tinyfish_usd: 0, llamadas: 0, vias: [] };
  await costoCtx.run(c, async () => {
    try {
      const r = await ejecutar(env, tarea);
      if (r && r.__casa) {
        await env.DB.prepare("UPDATE tareas SET estado='esperando_casa', actualizada=? WHERE id=?").bind(ahora(), id).run();
        return;
      }
      const out = Array.isArray(r) ? { resultados: r } : { ...r };
      out._costo = { usd: +(c.ia_usd + c.tinyfish_usd).toFixed(5), ia_usd: +c.ia_usd.toFixed(5), tinyfish_usd: +c.tinyfish_usd.toFixed(4), navegador_seg: Math.round(c.navegador_seg), llamadas_ia: c.llamadas, via: c.vias };
      if (tarea.nota_receta) out._nota_receta = tarea.nota_receta;
      await env.DB.prepare("UPDATE tareas SET estado='listo', resultado=?, actualizada=? WHERE id=?").bind(JSON.stringify(out), ahora(), id).run();
    } catch (err) {
      await env.DB.prepare("UPDATE tareas SET estado='fallido', error=?, actualizada=? WHERE id=?").bind(String(err?.message || err).slice(0, 2000), ahora(), id).run();
    }
  });
}

// ---------- pez-casa (la PC de Nico) ----------
async function casaHttp(req, env, p, body) {
  await env.DB.prepare("INSERT INTO casa (id,visto,version) VALUES ('pc',?,?) ON CONFLICT(id) DO UPDATE SET visto=excluded.visto, version=excluded.version").bind(ahora(), req.headers.get("x-pez-casa") || "?").run();
  if (p[1] === "siguiente") {
    const t = await env.DB.prepare("SELECT id, entrada FROM tareas WHERE estado='esperando_casa' ORDER BY creada LIMIT 1").first();
    if (!t) return json({ tarea: null });
    await env.DB.prepare("UPDATE tareas SET estado='en_casa', actualizada=? WHERE id=?").bind(ahora(), t.id).run();
    const e = JSON.parse(t.entrada), vars = e.variables || {};
    const rec = e.usar_receta !== false ? await env.DB.prepare("SELECT * FROM recetas WHERE id=? AND activa=1").bind(await idReceta(e)).first() : null;
    return json({ tarea: { id: t.id, objetivo: rellenar(e.objetivo, vars), url: rellenarUrl(e.url || "https://www.bing.com", vars), max_pasos: e.max_pasos || 25, variables: vars, receta: rec ? { acciones: JSON.parse(rec.acciones), url_inicio: rec.url_inicio, forma: rec.forma } : null } });
  }
  if (p[1] === "pensar") {
    return costoCtx.run(costo(), async () => json(await decidir(env, body, Math.min(body.nivel || 0, nivelMax(env)))));
  }
  if (p[1] === "extraer") {
    return costoCtx.run(costo(), async () => json({ resultado: await extraerFinal(env, body.objetivo, body.texto, body.forma || null) }));
  }
  if (p[1] === "mirar") {
    const bin = Uint8Array.from(atob(body.imagen_b64), ch => ch.charCodeAt(0));
    return costoCtx.run(costo(), async () => json({ respuesta: await mirar(env, bin, body.pregunta || "Describí la pantalla.") }));
  }
  if (p[1] === "resultado") {
    const t = await env.DB.prepare("SELECT entrada FROM tareas WHERE id=?").bind(body.id).first();
    if (!t) return json({ error: "no existe" }, 404);
    const e = JSON.parse(t.entrada);
    const r = { resultado: body.resultado, url_final: body.url_final, pasos: body.pasos?.length, via: body.via || "casa" };
    if (body.bloqueado && e.permitir_tinyfish !== false && env.TINYFISH_API_KEY) {
      await env.DB.prepare("UPDATE tareas SET estado='corriendo', actualizada=? WHERE id=?").bind(ahora(), body.id).run();
      await env.PEDIDOS.send({ id: body.id, tipo: "web", repetir: true, ...e, donde: "tinyfish" });
      return json({ ok: true, escalado: "tinyfish" });
    }
    if (!body.bloqueado && body.resultado && !body.resultado.error && body.acciones?.length && e.aprender !== false)
      await guardarReceta(env, await idReceta(e), e, podarAcciones(body.acciones), body.url_final, body.resultado, "casa");
    await env.DB.prepare("UPDATE tareas SET estado=?, resultado=?, pasos=?, actualizada=? WHERE id=?").bind(body.bloqueado ? "fallido" : "listo", JSON.stringify(r), JSON.stringify(body.pasos || []), ahora(), body.id).run();
    return json({ ok: true });
  }
  return json({ error: "ruta de casa desconocida" }, 404);
}

// ---------- HTTP ----------
async function http(req, env) {
  const u = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization,content-type,x-pez-casa", "access-control-allow-methods": "GET,POST,DELETE" } });
  if (u.pathname === "/") return json({ servicio: "pez v2", rutas: ["POST /leer", "POST /buscar", "POST /tarea {tipo,...}", "GET /tarea/:id", "GET /monitores", "POST /monitores", "GET /monitores/:id/cambios", "DELETE /monitores/:id", "GET /datasets", "GET /datasets/:id", "GET /recetas", "DELETE /recetas/:id", "GET /uso", "/casa/*"] });
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") || u.searchParams.get("token");
  if (!env.PEZ_TOKEN || tok !== env.PEZ_TOKEN) return json({ error: "token inválido" }, 401);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const p = u.pathname.split("/").filter(Boolean);
  try {
    if (p[0] === "casa") return await casaHttp(req, env, p, body);
    if (p[0] === "leer" || p[0] === "fetch") return json(await costoCtx.run(costo(), () => leerInteligente(env, { url: body.url || u.searchParams.get("url"), ...body })));
    if (p[0] === "buscar") return json(await costoCtx.run(costo(), () => buscarInteligente(env, { q: body.q || u.searchParams.get("q"), ...body })));
    if (p[0] === "tarea" && req.method === "POST") { const id = body.id || nuevoId(); await env.PEDIDOS.send({ ...body, id }); return json({ id, estado: "en cola" }, 202); }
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
    if (p[0] === "recetas") {
      if (req.method === "DELETE" && p[1]) { await env.DB.prepare("UPDATE recetas SET activa=0 WHERE id=?").bind(p[1]).run(); return json({ ok: true }); }
      return json((await env.DB.prepare("SELECT id,dominio,objetivo,url_directa,donde,usos,fallos,activa,actualizada FROM recetas").all()).results);
    }
    if (p[0] === "uso") return json({ hoy: await usoHoy(env), topes: await cfg(env), tinyfish: !!env.TINYFISH_API_KEY, apimart: !!env.APIMART_API_KEY, casa_en_linea: await casaEnLinea(env) });
    return json({ error: "ruta desconocida" }, 404);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
}

export default {
  fetch: http,
  async queue(batch, env) {
    for (const m of batch.messages) { await correrTarea(env, m.body); m.ack(); }
  },
  async scheduled(ev, env) {
    const due = await env.DB.prepare("SELECT id FROM monitores WHERE activo=1 AND (proxima IS NULL OR proxima <= ?)").bind(ahora()).all();
    for (const m of due.results) await env.PEDIDOS.send({ id: `rev-${m.id}-${Date.now()}`, tipo: "monitor_revisar", monitor_id: m.id });
    // Tareas esperando a pez-casa: si la PC no aparece en 20 min, pasan a TinyFish (si hay clave) o fallan.
    const viejas = await env.DB.prepare("SELECT id, entrada FROM tareas WHERE estado IN ('esperando_casa','en_casa') AND actualizada < ?").bind(new Date(Date.now() - 20 * 60e3).toISOString()).all();
    for (const t of viejas.results) {
      const e = JSON.parse(t.entrada);
      if (env.TINYFISH_API_KEY && e.permitir_tinyfish !== false) {
        await env.DB.prepare("UPDATE tareas SET estado='corriendo', actualizada=? WHERE id=?").bind(ahora(), t.id).run();
        await env.PEDIDOS.send({ id: t.id, tipo: "web", repetir: true, ...e, donde: "tinyfish" });
      } else await env.DB.prepare("UPDATE tareas SET estado='fallido', error='pez-casa no respondió en 20 minutos', actualizada=? WHERE id=?").bind(ahora(), t.id).run();
    }
  },
};
