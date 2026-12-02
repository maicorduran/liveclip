# LiveClip v2 — imagen con Node + Python + ffmpeg + yt-dlp
# El hosting que uses (Render, Railway...) debe desplegar con Docker
# para que yt-dlp y ffmpeg estén instalados. Sin ellos no hay clips.
FROM node:20-slim

# Herramientas del sistema: Python (para yt-dlp), ffmpeg (para cortar video)
# y las fuentes DejaVu (para quemar los subtítulos en el video).
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip ffmpeg fonts-dejavu-core curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp (se instala con pip, fuera del sistema, para no romper nada)
RUN pip install --break-system-packages --no-cache-dir yt-dlp

WORKDIR /app
COPY package.json ./
# No hay dependencias de npm: no hace falta "npm install".
COPY server.js ./
COPY public ./public

# Los datos (registros y clips) viven dentro del contenedor.
# En planes gratuitos pueden borrarse al reiniciar: es una limitación conocida.
RUN mkdir -p data/jobs data/uploads

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
