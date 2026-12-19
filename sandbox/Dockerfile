# The agent's world. Everything the agent can reach at runtime should ideally
# already be in here — the fewer things it must fetch at runtime, the less
# egress traffic there is to reason about.
FROM node:26-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      git \
      ripgrep \
      ca-certificates \
      curl \
      jq \
      less \
    && rm -rf /var/lib/apt/lists/*

# The agents live in one image so a session can pick any of them without
# the orchestrator juggling per-agent images. Costs a little size; saves a
# config axis and lets you A/B the same workspace across agents.
RUN npm install -g @anthropic-ai/claude-code opencode-ai @openai/codex \
    && npm cache clean --force

# Install DSH with its platform binaries as required dependencies. npm can
# skip optional native packages and still report a successful install.
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) dsh_arch=x64 ;; \
      arm64) dsh_arch=arm64 ;; \
      *) echo "Unsupported DeepSeek Harness architecture" >&2; exit 1 ;; \
    esac; \
    npm install --prefix /opt/dsh --include=optional --no-audit --no-fund \
      @deepseek-ai/dsh@0.2.2-rc.5 \
      "node-addon-require-builtin-linux-${dsh_arch}-gnu@0.1.10" \
      "@deepseek-ai/node-addon-system-linux-${dsh_arch}@0.1.2"; \
    ln -s /opt/dsh/node_modules/.bin/dsh /usr/local/bin/dsh; \
    node -e 'require(require.resolve("node-addon-require-builtin", {paths: ["/opt/dsh"]})).requireBuiltin("internal/modules/cjs/loader")'; \
    DSH_HOME="$(mktemp -d)"; \
    export DSH_HOME; \
    DSH_TELEMETRY_MODE=DISABLED dsh headless --help >/dev/null; \
    rm -rf "$DSH_HOME"; \
    npm cache clean --force

# Non-root. The volume is chowned to this uid by the orchestrator on first use.
RUN useradd --create-home --shell /bin/bash --uid 1001 agent

# /work is the per-session volume mount point. Every agent's state directory
# lives here so that a reaped container comes back able to resume:
#   /work/workspace         user files, the only path the file API exposes
#   /work/.claude           CLAUDE_CONFIG_DIR (Claude Code transcripts)
#   /work/.opencode-data    XDG_DATA_HOME (opencode session records)
#   /work/.opencode-config  XDG_CONFIG_HOME (opencode.json → auth-proxy)
#   /work/.codex            CODEX_HOME (config.toml → auth-proxy, session db)
RUN mkdir -p /work/workspace /work/.claude /work/.opencode-data /work/.opencode-config \
             /work/.codex \
    && chown -R agent:agent /work

USER agent
WORKDIR /work/workspace

# The orchestrator drives this container via `exec`, so the entrypoint just
# needs to stay alive.
CMD ["sleep", "infinity"]
