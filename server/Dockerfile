# Nexora-Server mit Weboberfläche. Bau aus dem Wurzelordner des Repos:
#   docker build -f server/Dockerfile -t nexora-server .
# Normalerweise baut GitHub das Image (.github/workflows/server-image.yml)

# Weboberfläche bauen; die Pakete dafür kommen nicht ins fertige Image
FROM node:24-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/tokens.css src/Select.jsx src/Shares.jsx ./src/
COPY src-tauri/icons/icon.svg ./src-tauri/icons/
COPY server/web ./server/web
RUN npm run build:web

# Nur die Pakete, die der Server zur Laufzeit braucht, aus derselben Lockdatei
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
RUN npm ci --omit=dev --workspace=nexora-server --include-workspace-root=false --ignore-scripts --no-audit --no-fund

FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json server/*.js ./server/
# Installer der Desktop-App, nur bei einem Release dabei (siehe Workflow)
COPY server/download ./server/download
COPY --from=web /app/server/public ./server/public
# /data gehört dem Benutzer node; ein benanntes Volume übernimmt das beim ersten Start, ohne Startskript
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 TZ=Europe/Berlin
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
