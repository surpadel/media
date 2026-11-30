# pez-casa

Programa chico que corre en la PC de Nico y hace las tareas web de `pez` que los sitios bloquean desde la nube (Mercado Libre, tiendas con Cloudflare, etc.). Sale con la conexión de la casa y con un Chrome propio (perfil aparte en `perfil-chrome/`, dentro de la carpeta del programa). Las decisiones las sigue tomando pez en Cloudflare; acá solo se maneja el navegador.

## Requisitos
- Node 20 o más nuevo
- Google Chrome instalado

## Instalación (una vez)
```bash
# en Windows: Documents\pez-casa (cualquier carpeta sirve; todo queda adentro)
# copiar pez-casa.mjs y package.json de surpadel/media/pez/casa/
npm install
```
Crear `config.json` en la misma carpeta:
```json
{ "url": "https://pez.nicolas-f-gallo.workers.dev", "token": "<token de pez: D1 pez-db, tabla config, clave token_http>", "headless": true }
```

## Uso
- `node pez-casa.mjs` → queda esperando tareas (revisa cada 5 s). pez lo considera "en línea" si lo vio en los últimos 3 minutos.
- `node pez-casa.mjs --abrir` → abre el Chrome de pez-casa con ventana para iniciar sesión a mano en sitios (por ejemplo Mercado Libre). La sesión queda guardada en ese perfil.
- Para que arranque solo con la PC: tarea programada de Windows / launchd en Mac / systemd en Linux apuntando a `node <carpeta>\pez-casa.mjs`.

## Cuándo se usa
- Una tarea `web` con `"donde": "casa"`.
- Una tarea `web` normal cuando la nube encuentra un bloqueo anti-bot y pez-casa está en línea.
- Las recetas aprendidas en casa se repiten en casa.
Si la PC no responde en 20 minutos, la tarea pasa a TinyFish (si hay clave) o queda fallida.
