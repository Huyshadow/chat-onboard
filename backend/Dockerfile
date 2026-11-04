# One image for every role (ZL-M7 A17, handbook ch14 "containers"): the first argument picks the
# role, exactly like bin/zalo. Multi-stage: the Go toolchain stays in the build stage, the
# runtime image is the static binary on Alpine (Alpine rather than distroless so the compose
# healthcheck can call /readyz with wget).
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/zalo ./cmd/zalo

FROM alpine:3.21
COPY --from=build /out/zalo /usr/local/bin/zalo
# Not root: a compromised process should not own the container's filesystem.
RUN adduser -D -H zalo && mkdir -p /data/media && chown zalo /data/media
USER zalo
# The binary is PID 1. That is fine here because it handles SIGTERM itself (signal.NotifyContext,
# then drainAfter) and starts no child processes that would need reaping (handbook ch02).
ENTRYPOINT ["zalo"]
