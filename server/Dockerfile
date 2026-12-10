# ---------- Build: compila TypeScript (src/ -> dist/) ----------
FROM node:20-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- Runtime ----------
FROM node:20-slim
WORKDIR /app

# ffmpeg + yt-dlp (o servidor executa `python -m yt_dlp`, por isso python-is-python3)
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    python-is-python3 \
    ca-certificates \
  && pip3 install --no-cache-dir --break-system-packages yt-dlp \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# cache/ fica em /app/cache (SERVER_ROOT = dist/..) e precisa ser gravável
RUN mkdir -p cache && chown -R node:node /app
USER node

EXPOSE 3001

CMD ["node", "--max-http-header-size=81920", "dist/index.js"]
