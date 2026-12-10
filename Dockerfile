# Backend for Render: Node API + Python sidecar (loopback :8090) in one container.
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY sidecar/requirements.txt sidecar/
RUN pip3 install --no-cache-dir --break-system-packages -r sidecar/requirements.txt

COPY backend-node/package*.json backend-node/
RUN cd backend-node && npm ci --no-audit --no-fund

COPY backend-node backend-node
COPY sidecar sidecar
RUN cd backend-node && npx tsc && npm prune --omit=dev

ENV NODE_ENV=production SIDECAR_PYTHON=python3 PORT=10000
WORKDIR /app/backend-node
EXPOSE 10000
CMD ["node", "dist/index.js"]
