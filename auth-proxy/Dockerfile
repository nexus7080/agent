FROM node:26-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

# Glob rather than a list. This proxy is more than one module now, and the
# failure mode of forgetting one is a container that boots straight into
# ERR_MODULE_NOT_FOUND — nothing in this directory is unshippable.
COPY *.js ./

USER node
EXPOSE 8080

CMD ["node", "index.js"]
