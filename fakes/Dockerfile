FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
WORKDIR /app
COPY package.json ./
COPY fakes/anthropic.ts fakes/server.ts ./fakes/
USER node
EXPOSE 8080
HEALTHCHECK --interval=2s --timeout=2s --retries=15 CMD ["node", "-e", "fetch('http://localhost:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "fakes/server.ts"]
