# Orchestrator image. Trusted code — it holds docker.sock — so it stays small
# and has no agent tooling in it.
FROM node:26-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src
# The web UI. Static files only — no build step, no bundler.
COPY public ./public

# Runs as root only because it must read /var/run/docker.sock, whose group id
# varies by host. If your host's docker group is stable, prefer:
#   RUN groupadd -g <docker-gid> docker && usermod -aG docker node
#   USER node
EXPOSE 3000

CMD ["node", "src/server.js"]
