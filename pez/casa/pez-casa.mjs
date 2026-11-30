// pez-casa — corre en la PC de Nico y hace las tareas web de pez que los sitios bloquean en la nube.
// Sale a internet con la conexión de la casa y un Chrome propio (perfil en ./perfil-chrome, persistente: si una vez
// iniciás sesión a mano en un sitio, queda guardada). Las decisiones las toma pez en Cloudflare.
//
// Uso:  node pez-casa.mjs            (queda esperando tareas)
//       node pez-casa.mjs --abrir    (abre el Chrome de pez-casa para iniciar sesión a mano en sitios)
// Config: config.json en la misma carpeta que este archivo  {"url":"https://pez.nicolas-f-gallo.workers.dev","token":"...","headless":true}

import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "1.1";
// Todo vive en la carpeta del programa (config.json y el perfil de Chrome).
const DIR = process.env.PEZ_CASA_DIR || path.dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
const PERFIL = path.join(DIR, "perfil-chrome");
const ESCALONES = 3;
const MURO = /verify (you are|that you are) (a )?human|checking your browser|unusual traffic|attention required|access denied|are you a robot|no soy un robot|press (&|and) hold|enable javascript and cookies|just a moment|completa(r)? el captcha|account-verification|verificá tu cuenta|confirm(a|á) que sos humano|choose all the|select all (images|squares)/i;
const dormir = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString("es-AR"), ...a);

async function api(ruta, body) {
  const r = await fetch(CFG.url + "/casa/" + ruta, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + CFG.token, "content-type": "application/json", "x-pez-casa": VERSION },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${ruta}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// --- mismo código de página que usa pez en la nube ---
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
const sinTildes = x => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function contieneVars(texto, vars) {
  const tx = sinTildes(texto);
  for (const v of Object.values(vars || {})) {
    const p = sinTildes(v).split(/[^a-z0-9ñ]+/).filter(w => w.length > 2 && !["del", "las", "los", "para"].includes(w));
    if (p.length && p.filter(w => tx.includes(w)).length / p.length < 0.75) return false;
  }
  return true;
}
const TEXTO_JS = () => (document.body.innerText || "").split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, 12000);

const rellenar = (t, vars = {}) => String(t ?? "").replace(/\{(\w+)(\|[uw_+-])?\}/g, (m, k, mod) => {
  if (!(k in vars)) return m; const v = String(vars[k]);
  if (mod === "|w") return encodeURIComponent(v.replace(/\s+/g, "_"));
  if (mod === "|_") return v.replace(/\s+/g, "_");
  return mod === "|u" ? encodeURIComponent(v) : mod === "|-" ? v.replace(/\s+/g, "-") : mod === "|+" ? v.replace(/\s+/g, "+") : v;
});

async function ir(page, url) {
  try { await page.goto(url, { waitUntil: "networkidle", timeout: 30000 }); }
  catch { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {}); }
  await dormir(800);
}
async function accion(page, a, sel) {
  const el = sel ? page.locator(sel).first() : null;
  const existe = el ? (await el.count()) > 0 : false;
  switch (a.accion) {
    case "ir": await ir(page, a.url); return "ok";
    case "click": if (!existe) return "no existe ese elemento"; await el.scrollIntoViewIfNeeded().catch(() => {}); await el.click({ timeout: 8000 }); await page.waitForLoadState("domcontentloaded").catch(() => {}); return "ok";
    case "escribir": if (!existe) return "no existe ese elemento"; await el.fill(""); await el.pressSequentially(String(a.texto ?? ""), { delay: 30 }); if (a.enter) { await el.press("Enter"); await page.waitForLoadState("domcontentloaded").catch(() => {}); } return "ok";
    case "tecla": await page.keyboard.press(a.texto || "Enter"); return "ok";
    case "seleccionar": if (!existe) return "no existe ese elemento"; await el.selectOption({ label: a.texto }).catch(async () => el.selectOption(a.texto)); return "ok";
    case "scroll": await page.mouse.wheel(0, a.texto === "arriba" ? -700 : 700); return "ok";
    case "volver": await page.goBack({ timeout: 10000 }).catch(() => {}); return "ok";
    default: await dormir(2000); return "ok";
  }
}

async function porReceta(page, t) {
  const vars = t.variables || {};
  await ir(page, rellenar(t.receta.url_inicio || t.url, vars) || t.url);
  for (const a0 of t.receta.acciones) {
    const a = { ...a0, texto: a0.texto != null ? rellenar(a0.texto, vars) : a0.texto, url: a0.url ? rellenar(a0.url, vars) : a0.url };
    let sel = null;
    if (a.el) { if (!(await page.evaluate(BUSCAR_JS, a.el))) throw new Error("no encontré un elemento de la receta"); sel = "[data-pez-r]"; }
    const r = await accion(page, a, sel);
    if (r !== "ok") throw new Error(r);
    await dormir(700);
  }
  const texto = await page.evaluate(TEXTO_JS);
  if (MURO.test(texto.slice(0, 3000))) throw new Error("verificación anti-bot");
  if (!contieneVars(texto, vars)) throw new Error("la página final no corresponde a lo pedido");
  const { resultado } = await api("extraer", { objetivo: t.objetivo, texto, forma: t.receta.forma });
  const vacio = r => r == null || r === "" || (Array.isArray(r) ? r.length === 0 || r.every(vacio) : typeof r === "object" ? Object.values(r).every(vacio) : false);
  if (!resultado || resultado.error || vacio(resultado)) throw new Error("sin resultado");
  return { resultado, url_final: page.url(), via: "casa_receta", pasos: [], acciones: null };
}

async function porAgente(page, t) {
  await ir(page, t.url);
  const historial = [], pasos = [], acciones = [];
  let nivel = 0, atascos = 0, ultima = "", firmaPrev = "", previa = null;
  for (let n = 1; n <= t.max_pasos; n++) {
    const foto = await page.evaluate(FOTO_JS);
    if (n <= 3 && (MURO.test(foto.titulo + "\n" + foto.texto.slice(0, 2000)) || MURO.test(foto.url))) return { bloqueado: true, resultado: { error: "verificación anti-bot también desde casa", bloqueado: true }, url_final: page.url(), pasos };
    const f = { ...foto };
    if (previa && previa.url === foto.url) { if (previa.elementos === foto.elementos) f.elementos = "(sin cambios)"; if (previa.texto === foto.texto) f.texto = "(sin cambios)"; }
    previa = foto;
    const a = await api("pensar", { objetivo: t.objetivo, n, max_pasos: t.max_pasos, historial, foto: f, nivel });
    if (a.accion === "terminar") {
      pasos.push({ n, ...a });
      const bloq = !!(a.resultado && a.resultado.bloqueado);
      return { bloqueado: bloq, resultado: a.resultado ?? null, url_final: page.url(), pasos, acciones };
    }
    let res = "ok", desc = null;
    try {
      if (a.accion === "mirar") {
        const img = await page.screenshot({ type: "png" });
        res = "vi: " + (await api("mirar", { pregunta: a.texto || "Describí la pantalla.", imagen_b64: img.toString("base64") })).respuesta.slice(0, 600);
      } else {
        const sel = a.indice != null ? `[data-pez="${a.indice}"]` : null;
        if (sel && ["click", "escribir", "seleccionar"].includes(a.accion) && (await page.locator(sel).count())) desc = await page.locator(sel).first().evaluate(DESCRIBIR_JS);
        res = await accion(page, a, sel);
        await dormir(900);
      }
    } catch (e) { res = "error: " + String(e.message || e).slice(0, 120); }
    if (res === "ok" && a.accion !== "mirar") acciones.push({ accion: a.accion, el: desc, texto: a.texto, url: a.url, enter: a.enter });
    historial.push(`${n}. ${a.accion}${a.indice != null ? ` [${a.indice}]` : ""}${a.texto ? ` "${String(a.texto).slice(0, 40)}"` : ""}${a.url ? ` ${a.url}` : ""} → ${res.slice(0, 300)} (${(a.pensamiento || "").slice(0, 80)})`);
    pasos.push({ n, nivel, accion: a.accion, indice: a.indice, texto: a.texto, res: res.slice(0, 200) });
    // si se traba, sube un escalón de modelo
    const firmaA = `${a.accion}|${a.indice}|${a.texto}|${a.url}`, firmaP = foto.url + foto.elementos + foto.texto.slice(0, 1000);
    const malo = !!a._invalida || /no existe|error|no encontrada/.test(res) || firmaA === ultima || (!["esperar", "mirar"].includes(a.accion) && firmaP === firmaPrev);
    ultima = firmaA; firmaPrev = firmaP; atascos = malo ? atascos + 1 : 0;
    if (((atascos >= 2) || a.accion === "volver" || n === Math.ceil(t.max_pasos / 2)) && nivel < ESCALONES) { nivel++; atascos = 0; historial.push("(pez subió de modelo porque se trababa)"); }
  }
  const texto = await page.evaluate(TEXTO_JS);
  const { resultado } = await api("extraer", { objetivo: t.objetivo, texto });
  return { resultado, incompleto: true, url_final: page.url(), pasos, acciones: null };
}

async function main() {
  const abrir = process.argv.includes("--abrir");
  const opciones = { headless: abrir ? false : CFG.headless !== false, viewport: { width: 1366, height: 900 }, locale: "es-AR" };
  let ctx;
  for (const channel of [CFG.navegador, "chrome", "msedge"].filter(Boolean)) {
    try { ctx = await chromium.launchPersistentContext(PERFIL, { ...opciones, channel }); log("navegador:", channel); break; }
    catch (e) { log(`no pude abrir ${channel}:`, String(e.message || e).split("\n")[0]); }
  }
  if (!ctx) throw new Error("No encontré Chrome ni Edge instalados.");
  if (abrir) { log("Chrome de pez-casa abierto: iniciá sesión en los sitios que quieras y cerralo."); await new Promise(r => ctx.on("close", r)); return; }
  log(`pez-casa ${VERSION} esperando tareas de ${CFG.url}`);
  for (;;) {
    let t = null;
    try { t = (await api("siguiente")).tarea; } catch (e) { log("sin conexión con pez:", e.message); await dormir(30000); continue; }
    if (!t) { await dormir(5000); continue; }
    log("tarea", t.id, "-", t.objetivo.slice(0, 80));
    const page = await ctx.newPage();
    let r;
    try {
      if (t.receta) { try { r = await porReceta(page, t); } catch (e) { log("la receta falló:", e.message, "→ agente"); } }
      if (!r) r = await porAgente(page, t);
    } catch (e) { r = { resultado: { error: String(e.message || e) }, pasos: [] }; }
    try { await api("resultado", { id: t.id, via: r.via || "casa", ...r }); } catch (e) { log("no pude devolver el resultado:", e.message); }
    log("listo", t.id, r.bloqueado ? "(bloqueado)" : "");
    await page.close().catch(() => {});
  }
}
main().catch(e => { console.error(e); process.exit(1); });
