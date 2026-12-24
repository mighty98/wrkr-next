# The wrkr worlds runner: the worlds packages, git, and a Docker client that drives the engine whose socket is
# mounted. Built by `wrkr verify` from packages/worlds and packages/worlds-* (no tests).
FROM docker:29-cli AS docker
FROM node:22-bookworm
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
WORKDIR /opt/wrkr-worlds
COPY package.json ./
COPY packages ./packages
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund
ENV TMPDIR=/tmp/wrkr-worlds
# On your own machine, say which stage of a world failed and why.
ENV WORLDS_COMPILER_FAILURE_STDERR=1
ENTRYPOINT ["node", "packages/worlds/runner/run.mjs"]
