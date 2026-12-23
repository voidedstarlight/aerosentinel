# Build tools run natively. Runtime dependencies are pure JavaScript.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY apps/manager/package.json apps/manager/
COPY apps/web/package.json apps/web/
COPY apps/sensor/package.json apps/sensor/
COPY packages/contracts/package.json packages/contracts/
COPY packages/types/package.json packages/types/
RUN npm ci --no-audit
COPY apps apps
COPY packages packages
RUN npm run build && npm prune --omit=dev --no-audit

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist/manager dist/manager
USER node
EXPOSE 8080
CMD ["node","dist/manager/index.js"]
