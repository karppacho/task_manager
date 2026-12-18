# Build and run the web app and API in a single image.
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build -w apps/web
# Пустой том вложений наследует права каталога при первом подключении.
RUN mkdir -p apps/server/storage

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    WEB_DIST=/app/apps/web/dist
COPY --from=build --chown=node:node /app /app
# The image's built-in unprivileged user; local file storage lives under /app/apps/server/storage.
USER node
EXPOSE 3000
# Reject invalid application settings before migrations can change the database.
# Migrations and reference data are idempotent, so every start brings the database up to date.
CMD ["sh", "-c", "node deploy/check-app-env.mjs && npm run db:migrate -w apps/server && npm run db:seed -w apps/server && exec npm start -w apps/server"]
