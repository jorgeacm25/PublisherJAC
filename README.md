# FB Publisher

Crea una publicación una vez y se publica en varios grupos de Facebook en horarios distintos.

## Piezas

- `backend/`: API (Express + TypeScript + Postgres). Crea tareas escalonadas, las entrega a la extensión y sirve el panel web.
- `web/`: panel en React + Vite. Pestañas: Publicar, Grupos, Estado y Conexión.
- `extension/`: extensión de Chrome (Manifest V3). Consulta tareas pendientes y publica desde tu navegador ya logueado.
- `Dockerfile`: construye panel y backend en un solo servicio.

## Flujo

1. En el panel escribes la publicación y eliges los grupos.
2. El backend crea una tarea por grupo con horas aleatorias y separadas.
3. La extensión pregunta cada minuto si hay una tarea vencida.
4. Si la hay, abre el grupo en una pestaña, escribe el texto, publica y reporta el resultado.

## Despliegue en Railway

El proyecto `fb-publisher` ya tiene un Postgres y un servicio `app` con las variables configuradas
(`DATABASE_URL`, `API_KEY`, `MAX_PER_DAY`, `MIN_GAP_MIN`, `MAX_GAP_MIN`). Falta conectar este repositorio:

1. Sube este código a un repositorio de GitHub.
2. En Railway, servicio `app` → Settings → Source → conecta el repositorio. Railway detecta el `Dockerfile` en la raíz.
3. Las tablas se crean solas al arrancar.

## Uso

1. Abre la URL pública del servicio y, en la pestaña Conexión, pon la clave de API.
2. En Chrome: `chrome://extensions` → modo desarrollador → "Cargar descomprimida" → carpeta `extension/`.
3. En las opciones de la extensión pon la URL del servicio y la misma clave.
4. Añade tus grupos y programa publicaciones. Chrome debe estar abierto con la extensión activa.

## Desarrollo local

- Backend: copia `backend/.env.example` a `backend/.env` y ejecuta `npm install && npm run dev` en `backend/`.
- Panel: `npm install && npm run dev` en `web/`.

## Límites de seguridad

- Máximo 10 publicaciones por día (`MAX_PER_DAY`), contando el día en la hora local
  (`TIMEZONE`, por defecto `America/Havana`). Al llenarse, sigue al día siguiente a las 9:00 (`DAY_START_HOUR`).
- Separación aleatoria de 15 a 40 minutos entre publicaciones, también entre publicaciones
  programadas por separado. Aunque haya tareas atrasadas (Chrome cerrado), nunca se abren dos grupos
  con menos de `MIN_GAP_MIN` minutos.
- Una sola publicación a la vez.
- Si la extensión empieza una publicación y no confirma el resultado en 10 minutos, la tarea queda
  como fallida («no confirmó») en vez de reintentarse, para no publicar dos veces. Revisa el grupo en
  Facebook antes de volver a programarla.
- Usa una cuenta secundaria: automatizar publicaciones va contra los términos de Facebook.
