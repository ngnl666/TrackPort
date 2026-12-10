# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f apps/api/Dockerfile .
# Debian slim, not Alpine: onnxruntime-node (the local embedding model) needs glibc
FROM node:24-slim AS build
RUN npm install -g pnpm@12.18.0
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm turbo run build --filter=@trackport/api...
# Keep only the api, the workspace packages it uses (incl. db migrations) and prod dependencies
RUN pnpm --filter @trackport/api deploy --prod /out
# onnxruntime-node ships binaries for every OS; keep this platform's only (~90 MB less)
RUN find /out/node_modules -path '*onnxruntime-node/bin/napi-v6/*' -mindepth 0 -maxdepth 20 \
      -type d \( -name darwin -o -name win32 \) -prune -exec rm -rf {} + \
 && arch=$(node -p "process.arch") \
 && find /out/node_modules -path "*onnxruntime-node/bin/napi-v6/linux/*" -maxdepth 20 -type d \
      -not -name "$arch" -not -path "*/linux/$arch/*" -prune -exec rm -rf {} +
# Bake the embedding model into the image: no download at runtime, same model everywhere
RUN node /out/node_modules/@trackport/worker/dist/download-model.js /out/models

FROM node:24-slim
ENV NODE_ENV=production
ENV MODEL_CACHE_DIR=/app/models
WORKDIR /app
COPY --from=build --chown=node:node /out .
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
