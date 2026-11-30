# syntax=docker/dockerfile:1
# 在 repo 根目錄建置：docker build -f apps/api/Dockerfile .
FROM node:24-alpine AS build
RUN npm install -g pnpm@12.18.0
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm turbo run build --filter=@trackport/api...
# 只留 api 與它用到的 workspace 套件（含 db 的 migrations）、正式依賴
RUN pnpm --filter @trackport/api deploy --prod /out

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out .
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
