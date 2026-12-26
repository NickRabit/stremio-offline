FROM node:26-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/source-selection/package.json packages/source-selection/package.json
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci
COPY packages/source-selection packages/source-selection
COPY server server
COPY web web
# server/node_modules holds what the server needs in a version other packages in the
# lockfile do not share (undici 8 beside Electron's undici 7); it is created even when
# empty so the runtime stage can always copy it.
RUN npm run build \
    && npm ci --omit=dev --workspace=@stremio-offline/server \
    && mkdir -p server/node_modules \
    && npm cache clean --force

FROM python:3.13-slim-trixie AS kodi
WORKDIR /app
COPY package.json LICENSE ./
COPY web/public/icon-512.png web/public/icon-512.png
COPY web/public/avatars web/public/avatars
COPY kodi kodi
RUN python kodi/build.py

FROM ubuntu:24.04 AS runtime
# Stamped by the build script and by CI so a running server can say which image it is.
ARG BUILD_TIME=""
ARG GIT_COMMIT=""
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data DOWNLOAD_DIR=/downloads UV_THREADPOOL_SIZE=16 \
    BUILD_TIME=$BUILD_TIME GIT_COMMIT=$GIT_COMMIT
WORKDIR /app
# Intel QuickSync drivers exist only for amd64; the arm64 image is built without them.
# Architecture comes from dpkg, not ARG TARGETARCH: only BuildKit fills that in, and
# the classic builder (Container Manager on Synology) leaves it empty, so the drivers
# would be skipped silently and QuickSync would never run on the NAS.
# libatomic1: the Node 26 binary copied in below links against it, and ubuntu:24.04 does not ship it.
# Upgrade first: the ubuntu:24.04 base lags behind security updates (e.g. pcre2).
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends ffmpeg libva-drm2 vainfo util-linux libatomic1 \
    && if [ "$(dpkg --print-architecture)" = "amd64" ]; then apt-get install -y --no-install-recommends intel-media-va-driver i965-va-driver; fi \
    && useradd --uid 1001 --create-home node \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY package.json package-lock.json ./
COPY packages/source-selection/package.json packages/source-selection/package.json
COPY server/package.json server/package.json
COPY web/package.json web/package.json
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/server/node_modules /app/server/node_modules
COPY --from=build /app/packages/source-selection/dist /app/packages/source-selection/dist
COPY --from=build /app/server/dist /app/server/dist
COPY --from=build /app/web/dist /app/web
COPY --from=kodi /app/kodi/dist /app/kodi/dist
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN mkdir -p /data /downloads && chown -R node:node /app /data /downloads && chmod +x /usr/local/bin/entrypoint.sh
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server/dist/index.js"]
