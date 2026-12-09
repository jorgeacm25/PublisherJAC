<p align="center"><img src="docs/logo.png" alt="FB Publisher" width="280" /></p>

# FB Publisher

Crea una publicación una vez y se publica en varios grupos de Facebook en horarios distintos.

## Piezas

- `backend/`: API (Express + TypeScript + Postgres). Crea tareas escalonadas, las entrega a la extensión y sirve el panel web.
- `web/`: panel en React + Vite. Pestañas: Publicar, Grupos, Estado y Conexión.
- `extension/`: extensión para Chrome o Edge (Manifest V3). Consulta tareas pendientes y publica desde tu navegador ya logueado.
- `Dockerfile`: construye panel y backend en un solo servicio.

## Flujo

1. En el panel escribes la publicación y eliges los grupos.
2. Eliges el ritmo y el backend crea una tarea por grupo, de una en una, con esperas aleatorias entre ellas.
3. La extensión pregunta cada 30 segundos si hay una tarea vencida.
4. Si la hay, abre el grupo en una pestaña, escribe el texto, adjunta las imágenes, publica y reporta el resultado.

## Imágenes

- En el panel, «Añadir imágenes» (o arrastrarlas sobre el texto): hasta 4 por publicación, JPG, PNG, WEBP
  o GIF de hasta 5 MB cada una. Se suben al momento y se guardan en Postgres (tabla `images`), así que no
  hace falta un disco persistente en Railway.
- Cada imagen queda en `/images/<id>`. Esa ruta es pública (sin clave) para que el panel pueda mostrarla;
  el id es un UUID imposible de adivinar.
- La extensión descarga las imágenes antes de abrir el grupo y las adjunta con el botón «Foto/video»
  (o pegándolas si ese botón no aparece). Si Facebook no muestra las vistas previas, **no publica** y la
  tarea falla, para no salir solo con el texto. Si eso pasa, revisa los textos de `PHOTO_BUTTON_LABELS`
  en `extension/content.js`.
- Tras actualizar la extensión, recárgala en `chrome://extensions` o `edge://extensions` (versión 0.6.0 o posterior).

## Despliegue en Railway

El proyecto `fb-publisher` ya tiene un Postgres y un servicio `app` con las variables configuradas
(`DATABASE_URL`, `API_KEY`, `MAX_PER_DAY`, `MIN_GAP_MIN`, `MAX_GAP_MIN`). Si `MAX_PER_DAY` está en Railway,
manda sobre el valor por defecto: súbelo allí para publicar en más de 10 grupos al día. Falta conectar este repositorio:

1. Sube este código a un repositorio de GitHub.
2. En Railway, servicio `app` → Settings → Source → conecta el repositorio. Railway detecta el `Dockerfile` en la raíz.
3. Las tablas se crean solas al arrancar.

## Uso

1. Abre la URL pública del servicio y, en la pestaña Conexión, pon la clave de API.
2. Carga la extensión en tu navegador:
   - **Chrome:** `chrome://extensions` → «Modo de desarrollador» → «Cargar descomprimida» → carpeta `extension/`.
   - **Edge:** `edge://extensions` → «Modo de desarrollador» (abajo a la izquierda) → «Cargar desempaquetada» →
     carpeta `extension/`. Edge puede avisar de que hay extensiones en modo de desarrollador: es normal.
3. En las opciones de la extensión pon la URL del servicio y la misma clave (en Edge: «Detalles» →
   «Opciones de extensión»).
4. Inicia sesión en Facebook **en ese mismo navegador**: la extensión usa su sesión.
5. Añade tus grupos y programa publicaciones. El navegador debe estar abierto con la extensión activa.

## Desarrollo local

- Backend: copia `backend/.env.example` a `backend/.env` y ejecuta `npm install && npm run dev` en `backend/`.
- Panel: `npm install && npm run dev` en `web/`.

## Gestión desde el panel

- **Cola y Estado:** cada tarea pendiente tiene «Cancelar»; en Estado también «Cancelar publicación» para
  todas las pendientes de la misma publicación. Las fallidas y canceladas tienen «Reintentar», que las vuelve a
  programar en el próximo hueco libre con el ritmo de su publicación. Si la extensión no confirmó una
  publicación, el panel avisa de revisar Facebook antes de reintentar, porque puede que sí saliera.
- **Grupos:** se pueden editar (nombre y URL), activar/desactivar y borrar. Borrar un grupo borra también su
  historial; no se puede mientras se está publicando en él.
- **Estado de la extensión:** la extensión avisa al servidor cada 30 s. La barra superior muestra
  «Extensión activa», «publicando», «pausada» o «sin señal hace …», y la cola avisa si hay tareas
  esperando y la extensión no responde (por ejemplo, con el ordenador apagado).

## Cómo probar sin riesgo

La extensión viene con el **modo prueba activado** (opciones de la extensión → «Modo prueba: hacer todo
menos pulsar Publicar»). En modo prueba abre el grupo, abre la ventana de publicar, escribe el texto y adjunta
las imágenes, comprueba que el botón «Publicar» está listo y se detiene **sin publicar**. La tarea queda como
**Prueba OK** y en Estado → Ver registro se ve cada paso. El panel avisa arriba de que la extensión está en modo
prueba. Las pruebas no cuentan para el cupo diario.

Plan recomendado, de menos a más:

1. **Modo prueba** en 1–2 grupos reales: comprueba en el registro que todos los pasos salen en verde.
2. **Desactiva el modo prueba** y publica 1–2 veces en un **grupo privado tuyo** (créalo con solo tú como
   miembro), con ritmo **Seguro**. En Estado deberían salir como «Confirmada por Facebook».
3. **Una publicación** en un grupo real donde ya publicas a mano.
4. Durante unos días, **3–5 grupos** con ritmo **Normal** y variantes por grupo. Solo después, más grupos.

Para publicar de verdad una tarea que se probó, desactiva el modo prueba y pulsa «Reintentar» en ella.

## Resultado y registro de cada publicación

- Tras pulsar «Publicar», la extensión lee el aviso de Facebook y guarda el resultado en la tarea:
  **Confirmada por Facebook**, **En revisión** (pendiente de aprobación del administrador) o
  **Sin aviso de Facebook** (la ventana se cerró, pero no apareció ningún aviso reconocible). El texto del
  aviso queda como prueba.
- En **Estado → Ver registro** se ve cada paso con su hora: entregada a la extensión, descargar imágenes,
  abrir el grupo, abrir la ventana de publicar, escribir, adjuntar, pulsar «Publicar», aviso de Facebook y
  resultado. Si algo falla, el paso aparece en rojo con el motivo.

## Textos de Facebook

En **Conexión → Textos de Facebook** están los textos y selectores con los que la extensión reconoce los
botones y avisos («Escribe algo…», «Publicar», «Foto/video», avisos de publicación, de aprobación y de
error). La extensión los descarga en cada publicación: si Facebook cambia un texto, se corrige ahí y no hace
falta tocar ni recargar la extensión. «Restaurar los de fábrica» vuelve a los valores iniciales.

## Equipo siempre encendido

La extensión solo publica mientras el navegador (Chrome o Edge) está abierto. Lo más práctico es dejar un equipo dedicado
(un portátil viejo o un mini PC) en casa:

1. **Prepara el navegador** (Chrome o Edge): inicia sesión en Facebook con la cuenta que publica y carga la
   extensión como se explica en «Uso». Ponle la URL y la clave en sus opciones.
2. **Que no se suspenda:** Configuración de Windows → Sistema → Energía → «Suspender» y «Apagar la pantalla»
   en **Nunca** (con el portátil enchufado). Si es portátil, en Panel de control → Opciones de energía →
   «Elegir el comportamiento al cerrar la tapa» → **No hacer nada**.
3. **Que el navegador arranque solo:** pulsa Win + R, escribe `shell:startup` y crea ahí un acceso directo a tu
   navegador. Además:
   - **Chrome:** Configuración → «Al abrir» → **Continuar donde lo dejaste**.
   - **Edge:** Configuración → Inicio, página principal y nuevas pestañas → «Cuando se inicie Edge» →
     **Abrir pestañas de la sesión anterior**.
4. **Que Windows no reinicie por sorpresa:** Windows Update → Opciones avanzadas → «Horas activas» que cubran
   el horario de publicación. Si se reinicia, el navegador vuelve a abrirse solo por el paso 3.
5. **Deja una ventana del navegador abierta** (puede estar minimizada). La extensión abre los grupos en pestañas
   de fondo y las cierra al terminar.
   - **Solo en Edge:** Configuración → Sistema y rendimiento → Optimizar el rendimiento → añade `facebook.com` a
     «No poner nunca estos sitios en suspensión» (Edge duerme las pestañas de fondo), y deja activado «Continuar
     ejecutando extensiones y aplicaciones en segundo plano cuando Microsoft Edge esté cerrado».
6. **Compruébalo desde el móvil:** en el panel, arriba debe poner «En línea · Extensión activa». Si pone
   «sin señal hace …», el equipo está apagado, suspendido o sin internet; la cola también lo avisa.

## Ritmo de publicación

Al programar, el panel deja elegir la espera aleatoria entre un grupo y el siguiente:

| Ritmo | Espera entre grupos | 20 grupos tardan aprox. |
|---|---|---|
| Rápido (por defecto) | 30 s – 3 min | 50 min |
| Normal | 5 – 15 min | 3 h 30 min |
| Seguro | `MIN_GAP_MIN`–`MAX_GAP_MIN` (15 – 40 min) | 9 h |

El ritmo por defecto se cambia con `DEFAULT_PACE` (`fast`, `normal` o `safe`). Las publicaciones salen
siempre de una en una, nunca a la vez. Publicar el mismo texto en muchos grupos muy seguido es lo que
Facebook suele marcar como spam: usa variantes por grupo o un ritmo más lento si la cuenta es importante.

## Límites de seguridad

- Máximo 30 publicaciones por día (`MAX_PER_DAY`), contando el día en la hora local
  (`TIMEZONE`, por defecto `America/Havana`). Al llenarse, sigue al día siguiente a las 9:00 (`DAY_START_HOUR`).
- La espera del ritmo elegido se respeta también entre publicaciones programadas por separado y aunque
  haya tareas atrasadas (navegador cerrado): nunca se abre otro grupo antes de la espera mínima.
- Una sola publicación a la vez.
- Si la extensión empieza una publicación y no confirma el resultado en 10 minutos, la tarea queda
  como fallida («no confirmó») en vez de reintentarse, para no publicar dos veces. Revisa el grupo en
  Facebook antes de volver a programarla.
- Automatizar publicaciones va contra los términos de Facebook: siempre hay riesgo de que limiten la cuenta.
  Facebook solo permite una cuenta personal por persona, así que una cuenta secundaria no es la solución
  (va contra sus normas y una cuenta nueva publicando en grupos es más sospechosa). Lo que reduce el riesgo
  es empezar en modo prueba, publicar poco, despacio y con textos variados (ver «Cómo probar sin riesgo»).

## Logo

El original está en `docs/brand/logo-original.jpg`. Los iconos del panel (`web/public/`), de la extensión
(`extension/icons/`) y `docs/logo.png` se generan desde él con `docs/brand/make-icons.ps1` (Windows PowerShell):

```powershell
.docsrandmake-icons.ps1 -Src .docsrandlogo-original.jpg -Out .iconos-generados
```
