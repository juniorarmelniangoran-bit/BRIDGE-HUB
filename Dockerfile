# Keep in step with node-version in .github/workflows/ci.yml. Node 24 gets security updates until April 2028.
ARG NODE_VERSION=24
FROM node:${NODE_VERSION}-alpine

ENV NODE_ENV=production \
    PORT=8787 \
    STATE_FILE=/app/data/state.json \
    WORKSPACES_DIR=/app/data/workspaces

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir -p data && chown node:node data

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8787/health || exit 1

# A container is meant to be reachable by others, so it refuses to start without authentication.
CMD case "$BRIDGE_USERS" in \
      *?:?*) ;; \
      *) if [ -z "$BRIDGE_INVITE_CODE" ]; then \
           echo "[Sibidi] Refusing to start in open mode: set BRIDGE_USERS (name:token) or BRIDGE_INVITE_CODE." >&2; \
           exit 1; \
         fi ;; \
    esac; \
    exec node src/cli.js server
