# One multi-stage image definition; each service is its own target:
#   docker build --target demo-shop .   (or trap, ssh-trap, agents, dashboard)

FROM node:22-alpine AS base
WORKDIR /app

# Workspace manifests only, so dependency layers stay cached when source changes.
FROM base AS manifests
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY agents/package.json agents/
COPY demo-shop/package.json demo-shop/
COPY trap/package.json trap/
COPY traffic/package.json traffic/
COPY dashboard/package.json dashboard/
COPY ssh-trap/package.json ssh-trap/

FROM manifests AS deps
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM deps AS build
COPY tsconfig.base.json ./
COPY shared/ shared/
COPY agents/ agents/
COPY demo-shop/ demo-shop/
COPY trap/ trap/
COPY traffic/ traffic/
COPY dashboard/ dashboard/
COPY ssh-trap/ ssh-trap/
RUN npm run build

FROM manifests AS prod-deps
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Shared runtime: production dependencies, the shared package, a non-root user and the
# folders the named volumes mount on (owned by that user so it can write to them).
FROM base AS runtime
ENV NODE_ENV=production
RUN mkdir -p /var/lib/night-watch /var/log/night-watch /var/log/night-watch-trap \
    /var/lib/night-watch-ssh /var/log/night-watch-ssh /var/lib/night-watch-graph \
  && chown node:node /var/lib/night-watch /var/log/night-watch /var/log/night-watch-trap \
    /var/lib/night-watch-ssh /var/log/night-watch-ssh /var/lib/night-watch-graph \
  && chmod 700 /var/lib/night-watch-ssh /var/lib/night-watch-graph
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/shared/package.json shared/
COPY --from=build /app/shared/dist shared/dist
USER node
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

FROM runtime AS demo-shop
COPY --from=build /app/demo-shop/package.json demo-shop/
COPY --from=build /app/demo-shop/dist demo-shop/dist
# The shop defaults to 127.0.0.1 outside Docker; in a container it must listen on all interfaces.
ENV PORT=3000 HOST=0.0.0.0
EXPOSE 3000
CMD ["node", "demo-shop/dist/main.js"]

FROM runtime AS trap
COPY --from=build /app/trap/package.json trap/
COPY --from=build /app/trap/dist trap/dist
ENV PORT=3001
EXPOSE 3001
CMD ["node", "trap/dist/main.js"]

# The decoy SSH server. Its ssh2 dependency runs in pure JavaScript (install scripts are skipped,
# so the optional native speed-ups are never built). Host keys and blocks live in
# /var/lib/night-watch-ssh, its log in /var/log/night-watch-ssh.
FROM runtime AS ssh-trap
COPY --from=build /app/ssh-trap/package.json ssh-trap/
COPY --from=build /app/ssh-trap/dist ssh-trap/dist
ENV PORT=3200 NW_SSH_TRAP_PORT=2222 NW_SSH_TRAP_HOST=0.0.0.0 \
  NW_SSH_TRAP_KEY_DIR=/var/lib/night-watch-ssh/keys \
  NW_SSH_TRAP_STATE_DIR=/var/lib/night-watch-ssh/state \
  NW_SSH_TRAP_LOG_DIR=/var/log/night-watch-ssh
EXPOSE 2222
CMD ["node", "ssh-trap/dist/main.js"]

FROM runtime AS agents
COPY --from=build /app/agents/package.json agents/
COPY --from=build /app/agents/dist agents/dist
ENV PORT=3002
EXPOSE 3002
CMD ["node", "agents/dist/main.js"]

FROM runtime AS dashboard
COPY --from=build /app/dashboard/package.json dashboard/
COPY --from=build /app/dashboard/dist dashboard/dist
ENV PORT=3003
EXPOSE 3003
CMD ["node", "dashboard/dist/main.js"]
