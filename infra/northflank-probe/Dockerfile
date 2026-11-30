# Derive separately from reviewed API and worker runtime images. No app startup.
ARG RUNTIME_IMAGE=flux-probe-worker-runtime:local
FROM ${RUNTIME_IMAGE}
COPY --chown=node:node infra/northflank-probe/probe.mjs /app/apps/backend/security-probe.mjs
COPY infra/security/worker-seccomp.json /app/apps/backend/probe-reference-seccomp.json
WORKDIR /app/apps/backend
USER node
ENTRYPOINT ["node", "security-probe.mjs"]
CMD []
