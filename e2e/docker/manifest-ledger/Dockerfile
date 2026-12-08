# Build stage - compile manifestd from source
#
# Pinned to the exact patch that submodules/manifest-ledger's go.mod names as its
# toolchain (v2.5.0: `go 1.26.0`, `toolchain go1.26.11`). These images set
# GOTOOLCHAIN=local, so a builder older than the `go` line fails at
# `go mod download`. Bump this line with any gitlink move that changes it. The
# production stack builds manifest-ledger v2.4.0 with it too (`toolchain
# go1.26.10`): a newer patch of the same minor satisfies an older directive.
FROM golang:1.26.11-alpine AS go-builder

SHELL ["/bin/sh", "-ecuxo", "pipefail"]

RUN apk add --no-cache ca-certificates build-base git

WORKDIR /code

# Copy go module files first for better caching
COPY go.mod go.sum ./

# Download wasmvm library and dependencies
RUN set -eux; \
    export ARCH=$(uname -m); \
    WASM_VERSION=$(go list -m all | grep github.com/CosmWasm/wasmvm/v2); \
    if [ ! -z "${WASM_VERSION}" ]; then \
      WASMVM_REPO=$(echo $WASM_VERSION | awk '{print $1}'); \
      WASMVM_VERS=$(echo $WASM_VERSION | awk '{print $2}'); \
      wget -O /lib/libwasmvm_muslc.a https://${WASMVM_REPO%/v2}/releases/download/${WASMVM_VERS}/libwasmvm_muslc.${ARCH}.a; \
      chmod +x /lib/libwasmvm_muslc.a; \
      ln -s /lib/libwasmvm_muslc.a /lib/libwasmvm_muslc.${ARCH}.a; \
    fi; \
    go mod download;

# Copy source code
COPY . /code

# Build the binary with static linking
RUN LEDGER_ENABLED=false BUILD_TAGS=muslc LINK_STATICALLY=true make build \
  && file /code/build/manifestd \
  && echo "Ensuring binary is statically linked ..." \
  && (file /code/build/manifestd | grep "statically linked")

# Record the store layout this binary expects: every x/ module's consensus
# version, as `billing-3,manifest-1,sku-1`. The devnet never runs a scheduled
# upgrade, so no store migration runs there; init_chain.sh compares this record
# with the one in existing chain data and refuses a mismatch. It is derived from
# the source the binary was built from, so it cannot drift from a ledger pin. A
# module whose version cannot be read fails the build instead of being skipped.
RUN for module in x/*/module.go; do \
      version=$(sed -n 's/^[[:space:]]*ConsensusVersion[[:space:]]*=[[:space:]]*\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$module"); \
      case "$version" in ''|*[!0-9]*) echo "Cannot read one ConsensusVersion from $module" >&2; exit 1 ;; esac; \
      name=${module#x/}; \
      echo "${name%/module.go}-$version"; \
    done | sort | tr '\n' ',' | sed 's/,$//' > build/chain-state-version \
  && grep -Eq '^[a-z0-9]+-[0-9]+(,[a-z0-9]+-[0-9]+)*$' build/chain-state-version

# Runtime stage
FROM alpine:3.22

COPY --from=go-builder /code/build/manifestd /usr/bin/manifestd
COPY --from=go-builder /code/build/chain-state-version /usr/local/share/chain-state-version

# Install runtime dependencies
RUN apk add --no-cache curl make bash jq sed openssl

# Download the MFX→PWR converter wasm artifact at build time so init scripts
# can run offline. Pinned to v0.2.0 — bump SHA256 alongside the URL.
ARG CONVERTER_WASM_URL=https://github.com/manifest-network/manifest-contracts/releases/download/v0.2.0/converter.wasm
ARG CONVERTER_WASM_SHA256=2c85770a97449e70da7be9e80d7b81546bcf43267e4014af46444bc6623e95da
RUN curl -sSLf -o /usr/local/share/converter.wasm "${CONVERTER_WASM_URL}" \
  && echo "${CONVERTER_WASM_SHA256}  /usr/local/share/converter.wasm" | sha256sum -c -

WORKDIR /opt

# REST API, P2P, RPC, gRPC
EXPOSE 1317 26656 26657 9090

CMD ["/usr/bin/manifestd", "version"]
