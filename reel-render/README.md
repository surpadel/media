# reel-render

Worker + Container (ffmpeg) al lado del media-gateway. Toma recetas de la cola `reel-render`,
baja las entradas por URL, corre los pasos de ffmpeg y deja el resultado en el R2 `media-gateway`
(URL pública `https://media-gateway.nicolas-f-gallo.workers.dev/f/<destino>`).
Estado en el KV del gateway, clave `render:<id>` (`renderizando` → `listo` / `fallido`).

Receta:
```json
{"id": "2026-11-mundial-reel-v1", "destino": "surpadel/reels/2026-11-mundial/reel.mp4",
 "entradas": {"toma1": "https://media-gateway.../f/surpadel/reels/2026-11-mundial/toma1.mp4",
              "titulo": "https://raw.githubusercontent.com/.../titulo.png"},
 "pasos": [["ffmpeg", "-i", "{toma1}", "-i", "{titulo}", "-filter_complex", "...", "{salida}"]],
 "salida": "reel.mp4", "nota": "para qué es"}
```
`{nombre}` = ruta local de cada entrada, `{salida}` = archivo final, `{tmp}` = carpeta para intermedios.
Solo se ejecutan `ffmpeg` y `ffprobe`. Despliegue: workflow "Desplegar reel-render" (necesita los
secretos `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID`).

## Alarma de 15 minutos (4/12/2026)
Cada container anota en el KV `instancia:<id del DO>` cuándo arrancó y lo borra al apagarse. Un cron del
Worker (cada 5 min) revisa esas claves: si una instancia lleva más de `ALERTA_MINUTOS` (15) prendida, la
apaga con `destroy()`, marca su trabajo como `fallido`, deja `alarma:<fecha>` en el KV y manda un mail
desde `ALERTA_DE` a `ALERTA_PARA` (secreto del Worker; tiene que ser una dirección verificada en Email Routing).
Para probarla con otro límite, mandar a la cola `{"tipo": "revisar-alarma", "limite_min": 1}`.
Se evaluó achicar el container y reusarlo entre trabajos: con el uso actual (≈ 7 GiB-hora/mes) entra en lo
incluido en Workers Paid, así que no se hizo.
