# syntax=docker/dockerfile:1.7
# The named context is a matching Worlds checkout or extracted release.
ARG NODE_IMAGE=node@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d
FROM ${NODE_IMAGE} AS build
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /opt/worlds
COPY --from=worlds /package.json /npm-shrinkwrap.json ./
COPY --from=worlds /packages ./packages
COPY --from=worlds /apps ./apps
COPY --from=worlds /infra ./infra
RUN npm ci --omit=dev --ignore-scripts
WORKDIR /opt/resolve
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM ${NODE_IMAGE} AS runtime
ARG GCLOUD_CLI_PACKAGE_VERSION=586.0.0-0
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep python3 curl gnupg \
    && curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | gpg --dearmor -o /usr/share/keyrings/cloud.google.gpg \
    && echo 'deb [signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main' > /etc/apt/sources.list.d/google-cloud-sdk.list \
    && apt-get update && CLOUDSDK_SKIP_PY_COMPILATION=1 apt-get install -y --no-install-recommends "google-cloud-cli=${GCLOUD_CLI_PACKAGE_VERSION}" \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY --from=build --chown=node:node /opt/worlds /opt/worlds
COPY --from=build --chown=node:node /opt/resolve/package.json /opt/resolve/package-lock.json /opt/resolve/
COPY --from=build --chown=node:node /opt/resolve/dist /opt/resolve/dist
COPY --from=build --chown=node:node /opt/resolve/node_modules /opt/resolve/node_modules
COPY --chown=node:node scripts/deployment.mjs /opt/resolve/scripts/deployment.mjs
COPY --chown=node:node scripts/gcp-resource-watchdog.mjs /opt/resolve/scripts/gcp-resource-watchdog.mjs
COPY --chown=node:node scripts/gcp-resource-fence-enroll.mjs /opt/resolve/scripts/gcp-resource-fence-enroll.mjs
COPY --chown=node:node scripts/gcp-host-budget-plan.mjs /opt/resolve/scripts/gcp-host-budget-plan.mjs
COPY --chown=node:node scripts/gcp-n4-provisioner.mjs /opt/resolve/scripts/gcp-n4-provisioner.mjs
WORKDIR /opt/resolve
USER node
ENTRYPOINT ["node", "dist/cli.js", "assurance-spine"]
CMD ["--config", "/run/resolve/config.json"]
