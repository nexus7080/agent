ARG BASE_IMAGE=agent-sandbox:latest
FROM ${BASE_IMAGE}
LABEL agent-sandbox.profile="reader"

USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      poppler-utils pandoc unzip \
    && rm -rf /var/lib/apt/lists/*
USER agent
