FROM node:26-slim
WORKDIR /app
COPY package.json ./
COPY fakes/anthropic.ts fakes/github.ts fakes/server.ts ./fakes/
USER node
EXPOSE 8080
HEALTHCHECK --interval=2s --timeout=2s --retries=15 CMD ["node", "-e", "fetch('http://localhost:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "fakes/server.ts"]
