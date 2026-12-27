# Build tools run natively. Runtime dependencies are pure JavaScript.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS development
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
COPY apps/archive/package.json apps/archive/
COPY apps/manager/package.json apps/manager/
COPY apps/web/package.json apps/web/
COPY apps/sensor/package.json apps/sensor/
COPY packages/contracts/package.json packages/contracts/
COPY packages/types/package.json packages/types/
RUN npm ci --no-audit
COPY apps/archive apps/archive
COPY apps/manager apps/manager
COPY packages packages
FROM development AS build
COPY apps/web apps/web
RUN npm run build && npm prune --omit=dev --no-audit

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
RUN mkdir /archive-data /archive-secrets && chown node:node /archive-data /archive-secrets
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist/archive dist/archive
COPY --from=build /app/dist/manager dist/manager
USER node
EXPOSE 1831
CMD ["node","dist/manager/index.js"]
