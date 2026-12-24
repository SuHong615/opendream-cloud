# SPDX-License-Identifier: Apache-2.0
# OpenDream Cloud · workspace-operator（M4b2b）
#
# 多阶段构建：golang:1.24-alpine 编译静态二进制 → alpine 运行镜像。
# 与 deploy/kind/20-operator.yaml 对齐：
#   - 镜像名 opendream-cloud/workspace-operator:0.1.0
#   - runAsNonRoot / runAsUser 65532、readOnlyRootFilesystem、drop ALL
#   - 不依赖 shell 与写根文件系统；/tmp 由 emptyDir 挂载
#
# 构建：
#   docker build -t opendream-cloud/workspace-operator:0.1.0 services/workspace-operator

FROM golang:1.24-alpine AS builder

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build \
    -trimpath \
    -ldflags="-s -w" \
    -o /out/workspace-operator .

FROM alpine:3.20 AS runtime

# 运行阶段不访问网络：直接复用 builder 的 CA 证书包，并用 busybox 内置
# addgroup/adduser 建 uid/gid 65532（与 20-operator.yaml 的 runAsUser 对齐）。
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN addgroup -g 65532 -S nonroot \
 && adduser -u 65532 -S -G nonroot -H -s /sbin/nologin nonroot

COPY --from=builder /out/workspace-operator /usr/local/bin/workspace-operator

LABEL org.opencontainers.image.title="opendream-cloud workspace-operator" \
      org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.source="https://github.com/SuHong615/opendream-cloud" \
      org.opencontainers.image.licenses="Apache-2.0"

USER 65532:65532

EXPOSE 8080 8081

ENTRYPOINT ["/usr/local/bin/workspace-operator"]
