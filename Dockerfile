# Monorepo build for the Apify Standby Actor.
# Compiles packages/insightly-mcp from this repo, then apify-actor.
# `apify push` from the repository root — no npm publish required.
FROM apify/actor-node:22 AS builder

COPY --chown=myuser:myuser packages/insightly-mcp/package.json packages/insightly-mcp/package-lock.json ./packages/insightly-mcp/
WORKDIR /usr/src/app/packages/insightly-mcp
RUN npm install --include=dev --audit=false
COPY --chown=myuser:myuser packages/insightly-mcp ./
RUN npm run build

WORKDIR /usr/src/app
COPY --chown=myuser:myuser apify-actor/package.json apify-actor/package-lock.json ./apify-actor/
WORKDIR /usr/src/app/apify-actor
# file:../packages/insightly-mcp is already built above
RUN npm ci --include=dev --audit=false
COPY --chown=myuser:myuser apify-actor ./
RUN npm run build

FROM apify/actor-node:22

COPY --chown=myuser:myuser packages/insightly-mcp/package.json ./packages/insightly-mcp/
COPY --from=builder --chown=myuser:myuser /usr/src/app/packages/insightly-mcp/dist ./packages/insightly-mcp/dist
COPY --from=builder --chown=myuser:myuser /usr/src/app/packages/insightly-mcp/LICENSE ./packages/insightly-mcp/LICENSE
COPY --from=builder --chown=myuser:myuser /usr/src/app/packages/insightly-mcp/README.md ./packages/insightly-mcp/README.md

COPY --chown=myuser:myuser apify-actor/package.json apify-actor/package-lock.json ./apify-actor/
WORKDIR /usr/src/app/apify-actor
# dist is already compiled; skip the package's "prepare" script (it needs typescript)
RUN npm --quiet set progress=false \
    && npm ci --omit=dev --omit=optional --audit=false --ignore-scripts \
    && rm -rf ~/.npm

COPY --from=builder --chown=myuser:myuser /usr/src/app/apify-actor/dist ./dist
COPY --chown=myuser:myuser apify-actor/README.md ./README.md
COPY --chown=myuser:myuser .actor ./.actor

CMD ["node", "dist/main.js"]
