# syntax=docker/dockerfile:1

FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json main.ts mod.ts ./
COPY scripts ./scripts
COPY src ./src
COPY ee ./ee
COPY design ./design
RUN --mount=type=secret,id=cm_manifest_key \
    if [ -s /run/secrets/cm_manifest_key ]; then \
      export CM_MANIFEST_KEY_FILE=/run/secrets/cm_manifest_key CM_MANIFEST_KID=ee-1; \
    fi; \
    npm run build && npm prune --omit=dev

FROM node:26-slim AS tools
COPY src/tools/codegraph.ts /tmp/codegraph.ts
# punctuation: code, the sed script ends its substitution with a semicolon
RUN version="$(sed -n 's/^export const CODEGRAPH_VERSION = "\(.*\)";/\1/p' /tmp/codegraph.ts)" \
 && test -n "$version" \
 && npm install "@colbymchenry/codegraph@$version" \
      --prefix "/opt/cm-tools/codegraph/$version" --no-audit --no-fund

FROM node:26-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    XDG_CONFIG_HOME=/data/config \
    XDG_CACHE_HOME=/data/cache \
    CM_TOOLS_DIR=/opt/cm-tools
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=tools /opt/cm-tools /opt/cm-tools
COPY --chmod=755 docker-entrypoint.sh ./docker-entrypoint.sh
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:5000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "/app/docker-entrypoint.sh"]
CMD ["serve", "--port=5000"]

# Enterprise target: the same image plus the optional pg peer. npm skips an
# optional peer of the root package, so pg is installed in its own stage from
# an empty package and copied over. The version is the peer range in
# package.json, so the two never drift. The free target never sees this stage.
FROM node:26-slim AS pg-deps
WORKDIR /pg
COPY package.json /tmp/app-package.json
RUN version="$(node -p "require('/tmp/app-package.json').peerDependencies.pg")" \
 && test -n "$version" \
 && echo '{"private":true}' > package.json \
 && npm install "pg@$version" --omit=dev --no-audit --no-fund

FROM runtime AS ee
COPY --from=pg-deps --chown=node:node /pg/node_modules /app/node_modules

# Default target (a plain `docker build` ends here): the free image, no pg.
FROM runtime AS foss
