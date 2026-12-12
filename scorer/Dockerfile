# ctf scorer engine — one image, two modes (serve + judge).
#
# Default build bakes the vendored six-target rubric at /rubric:
#   docker build -t ghcr.io/<org>/score:latest scorer/
#
# Three rubric directories live under the build context, and RUBRIC_DIR picks one:
#   rubric.owasp/    vendored exec rubrics for all six targets (the default)
#   rubric.example/  the declarative-grammar tutorial (juice-shop.yaml)
#   rubric/          the organizer's own rubric — gitignored, never committed
#
# Private-rubric build. COPY can only read paths INSIDE the build context, and
# the context here is scorer/, so a rubric that lives outside the repo cannot be
# referenced with `../my-rubric`. Place it at scorer/rubric/ and point RUBRIC_DIR:
#   cp -r /path/to/private-rubric scorer/rubric
#   docker build -t ghcr.io/<org>/score:latest --build-arg RUBRIC_DIR=rubric scorer/
# RUBRIC_DIR is resolved relative to the context root (scorer/); keep it inside.
# The docker CLI: the judge entrypoint drives sibling containers over the
# mounted docker.sock (boot the app under test, self-attach to the ctf
# network). It comes from the official CLI image by digest, not from apk:
# Alpine keeps only the latest package revision in its index, so an apk pin
# breaks a fresh build ("unable to select packages") every time Alpine
# rebuilds the package, and the base digest does not freeze the index.
# Dependabot's docker ecosystem for /scorer bumps this stage like any FROM.
FROM docker:29.10.0-cli@sha256:34507eb5069d8be82c95dd3b6987d4250fd5fee49b82e2509b7d7a7030740d6d AS docker-cli

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

# Only the static `docker` binary, no buildx/compose plugins: the judge's
# entrypoints call plain `docker` subcommands, and an inner build that needs
# a newer CLI runs its own digest-pinned docker image (see webgoat.sh).
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app

# yaml is the only runtime dependency; install from the lockfile first so the
# layer caches across src/rubric changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

# Bake the rubric. Default = the vendored six-target rubric; override with
# RUBRIC_DIR (see the rubric-directory note above).
ARG RUBRIC_DIR=rubric.owasp
COPY ${RUBRIC_DIR} /rubric

# `score` on PATH so `command: ["score", "serve"]` (docker-compose) and
# `score judge` (entrypoint) both work without hardcoding node paths.
RUN printf '#!/bin/sh\nexec node /app/src/index.js "$@"\n' > /usr/local/bin/score \
    && chmod +x /usr/local/bin/score

# Judge entrypoint. score-action overrides the entrypoint to this path
# (--entrypoint /usr/local/bin/entrypoint.sh); serve mode uses the CMD below.
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# Per-target bring-up scripts, sourced by entrypoint.sh when TARGET matches.
COPY entrypoints /usr/local/lib/ctf/entrypoints

# Bare `docker run` of the image = leaderboard API (compose overrides nothing).
CMD ["score", "serve"]

# The commit this image was built from. The deploy scripts mirror the image
# rather than build it, and read this label to warn when scorer/ has changed
# since (scripts/lib/scorer-revision.sh). Pass it on every build:
#   --build-arg SCORER_BUILD_REV=$(scripts/scorer-build-rev.sh)
# That script stamps HEAD only while scorer/ matches it, and nothing otherwise.
# Declared last so a new commit invalidates no cached layer above it.
ARG SCORER_BUILD_REV=
LABEL org.opencontainers.image.revision=$SCORER_BUILD_REV
