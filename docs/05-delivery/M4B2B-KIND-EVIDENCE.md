# P0-M4b2b kind 真集群证据（WSL `OpenDream-E`）

> 本文只记录 **2026-12-22 在 E 盘 WSL 发行版 `OpenDream-E` 的单节点 kind 集群**上实际执行、实际观测到的命令输出与对象摘要；未执行/受环境限制的项目在 §12 如实列出，不冒充通过。
>
> - 执行时间（UTC）：`2026-12-22T17:52Z` ~ `2026-12-22T18:02Z`
> - 运行时：WSL2 发行版 `OpenDream-E`（Ubuntu 24.04.5 LTS，VHDX 在 `E:\OpenDream\wsl\OpenDream-E`），Docker `29.1.3`（data-root `/var/lib/docker`，E 盘）
> - 集群：kind `v0.33.0`，集群名 `opendream-m4b2b`，节点镜像 `kindest/node:v1.37.0`（Kubernetes `v1.37.0`，containerd `2.3.4`）
> - 客户端：kubectl `v1.38.0`（内置 Kustomize `v5.8.3`）
> - CNI：Calico `v3.33.1`（`quay.io/calico/node:v3.33.1`；因 kind 默认 kindnet 不执行 NetworkPolicy，使用 `disableDefaultCNI: true` 安装 Calico）
> - Operator：`opendream-cloud/workspace-operator:0.1.0`，镜像 digest `sha256:d6b5a85812813217e313c9cf9d7bfce01b469e0bbee98fe3815293daffdea100`（修复后重新构建）
> - 仓内变更：新增 `services/workspace-operator/Dockerfile`；修复 `deploy/kind/20-operator.yaml` 缺 `coordination.k8s.io/leases` RBAC；修复 shared Pod reconcile 默认字段导致的删建循环（含回归测试）；新增本文档
> - 未改动/未重启 C/D 盘常驻栈；验证结束后 `kind delete cluster` 并停止 `OpenDream-E` dockerd，3000/4000/4096/8080 无监听

## 0. 验收项对照

| 验收项 | 结果 | 证据位置 |
| --- | --- | --- |
| kind / kubectl / kustomize 安装 + `kind create cluster` | ✅ 通过（kind v0.33.0，K8s v1.37.0，Calico 就绪） | §1、§2、§4 |
| `workspace-operator` 多阶段 Dockerfile + 构建 `opendream-cloud/workspace-operator:0.1.0` + 入 kind | ✅ 通过（16.6MB，USER 65532:65532；用 `docker save \| ctr import` 入节点） | §2.3、§4.1 |
| `deploy/kind/` 部署、operator Ready、CRD 建立 | ✅ 通过（修复缺失 lease RBAC 后 2/2 Ready、lease 获取成功、2 CRD Established=True） | §3.1、§4.2 |
| 租户 namespace（每租户独立 + 标签/配额） | ✅ 通过（`opencode-tenant-org-demo`、`opencode-tenant-org-beta`） | §5.1 |
| ResourceQuota / LimitRange 生效 + 超限 Pod 被拒 | ✅ 通过（LimitRange 拒绝 8C16G、默认注入 4C8G；Quota 拒绝第 3 个 4C8G Pod） | §5.2 |
| 默认拒绝 NetworkPolicy + 跨 namespace 流量拒绝 | ✅ 通过（Calico 实测：白名单标签 200 vs 跨 ns/跨租户/错误标签 timeout） | §7 |
| Pod 安全上下文 | ✅ 通过（live Pod 字段 + 拒绝违规 Pod 的 PSA restricted 报错） | §6 |
| PVC retain（创建→删除 Deployment→PVC 仍存在/保留策略） | ✅ 通过（删除 workload Deployment 后 PVC 不变；删除 CR 后 `PVCRetained` + `retain-until` + PV `Retain`） | §8 |
| access-ticket 入口地址 / ticket 校验 | ⚠️ 部分：kind 内取到 operator 状态 `url` / `accessService` / `accessPath` 且 Service 从 gateway 标签 Pod 可达；ticket 契约由控制面测试与本机 HTTP 响应验证；**kind 内未部署 control-plane/workspace-gateway，未做浏览器换票端到端** | §9、§12 |
| 跨租户拒绝（403/404 + 响应） | ✅ 通过：K8s API 403（Bearer token 响应体）+ operator `InvalidSpec` 拒绝跨租户 CR + 控制面 HTTP 404 响应 | §10 |
| 清理 kind 集群、3000/4000 无监听 | ✅ 通过 | §11 |
| PR 含 Dockerfile + 本文档、CI 绿 | 提交 PR 后由 CI 验证（见 PR 描述） | — |

## 1. 环境与版本（命令输出）

```text
$ date -u '+%Y-%m-%dT%H:%M:%SZ'
2026-12-22T17:59:36Z

$ uname -a
Linux LAPTOP-NM20M9FV 6.6.114.1-microsoft-standard-WSL2 #1 SMP PREEMPT_DYNAMIC Mon Dec  1 20:46:23 UTC 2025 x86_64 x86_64 x86_64 GNU/Linux

$ cat /etc/os-release | head -3
PRETTY_NAME="Ubuntu 24.04.5 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"

$ kind version
kind v0.33.0 go1.26.7 linux/amd64

$ kubectl version --client
Client Version: v1.38.0
Kustomize Version: v5.8.3

$ kubectl version -o json | grep -E '"gitVersion"|"platform"'
    "gitVersion": "v1.38.0",
    "platform": "linux/amd64"
    "gitVersion": "v1.37.0",
    "platform": "linux/amd64"

$ docker version --format 'docker server={{.Server.Version}} client={{.Client.Version}}'
docker server=29.1.3 client=29.1.3

$ kind get clusters
opendream-m4b2b

$ kubectl config current-context
kind-opendream-m4b2b

$ kubectl get nodes -o wide
NAME                            STATUS   ROLES           AGE     VERSION   INTERNAL-IP   EXTERNAL-IP   OS-IMAGE                       KERNEL-VERSION                              CONTAINER-RUNTIME
opendream-m4b2b-control-plane   Ready    control-plane   9m40s   v1.37.0   172.22.0.2    <none>        Debian GNU/Linux 13 (trixie)   6.6.114.1-microsoft-standard-WSL2 (amd64)   containerd://2.3.4

$ kubectl get crd | grep workspace.opencode.cloud
opencodedeployments.workspace.opencode.cloud            Namespaced   v1alpha1(storage)   2026-12-22T17:52:05Z
opencodeworkspaces.workspace.opencode.cloud             Namespaced   v1alpha1(storage)   2026-12-22T17:52:05Z

$ kubectl -n kube-system get ds calico-node -o jsonpath='{.spec.template.spec.containers[0].image}'
quay.io/calico/node:v3.33.1
```

环境限制（影响后续项，见 §12）：WSL VM 内存 `7.6Gi`，kind 节点 allocatable memory = `7990328Ki`（≈7.62Gi），**小于 4C8G workspace 容器的 8Gi requests**。

## 2. 可复现步骤

### 2.1 WSL 依赖与 kind 集群

```bash
# OpenDream-E 内（root）
apt-get update && apt-get install -y ca-certificates curl conntrack
# kind v0.33.0 / kubectl v1.38.0 放入 /usr/local/bin
kind version && kubectl version --client

cat > /root/kind-config.yaml <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: opendream-m4b2b
networking:
  disableDefaultCNI: true
  podSubnet: "192.168.0.0/16"
  serviceSubnet: "10.96.0.0/16"
nodes:
  - role: control-plane
EOF
kind create cluster --name opendream-m4b2b --config /root/kind-config.yaml

# 镜像入 kind（Docker 29 containerd snapshotter 下 kind load docker-image 报 content digest not found，
# 等价改用 docker save | ctr import，成功）
for img in quay.io/calico/calico:v3.33.1 quay.io/calico/node:v3.33.1 \
           quay.io/calico/third-party-cni-plugins:v3.33.1 \
           opendream-cloud/workspace-operator:0.1.0 \
           opendream-cloud/app-demo:0.1.0 \
           opendream-cloud/workspace-runtime:kind-evidence busybox:1.36; do
  docker save "$img" | docker exec -i opendream-m4b2b-control-plane \
    ctr --namespace=k8s.io images import --snapshotter=overlayfs -
done

kubectl apply -f calico.yaml   # Calico v3.33.1（kind 默认 kindnet 不执行 NetworkPolicy）
kubectl rollout status ds/calico-node -n kube-system --timeout=240s
kubectl wait --for=condition=Ready nodes --all --timeout=180s
kubectl label node opendream-m4b2b-control-plane dedicated=workspace --overwrite
```

> 下载说明：WSL 直连 Docker Hub/quay 不稳定，kind 节点镜像从 `docker.1ms.run`、Calico 从 `quay.m.daocloud.io`（镜像源）拉取后重新 tag，再入 kind；未修改集群外任何常驻栈。

### 2.2 部署 `deploy/kind/`

```bash
kubectl kustomize <repo>/deploy/kind > /root/rendered-kind.yaml   # 1746 行 / 50 个文档
kubectl apply -f /root/rendered-kind.yaml
kubectl wait --for condition=established --timeout=60s \
  crd/opencodeworkspaces.workspace.opencode.cloud \
  crd/opencodedeployments.workspace.opencode.cloud
# CRD 刚建立时同一次 apply 中 CR 可能报 "no matches for kind ... ensure CRDs are installed first"；
# CRD Established 后重新 apply，Samples 正常创建（另见 §3.3 quota 状态同步注意）
kubectl apply -k <repo>/deploy/kind
```

### 2.3 Operator 镜像

`services/workspace-operator/Dockerfile`（多阶段：`golang:1.24-alpine` 静态编译 → `alpine:3.20` 运行；无 shell 依赖，UID/GID 65532）：

```dockerfile
FROM golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/workspace-operator .

FROM alpine:3.20 AS runtime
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
```

```text
$ docker build -t opendream-cloud/workspace-operator:0.1.0 services/workspace-operator
Successfully built d6b5a8581281
Successfully tagged opendream-cloud/workspace-operator:0.1.0

$ docker image inspect opendream-cloud/workspace-operator:0.1.0 \
    --format 'RepoDigests={{.RepoDigests}} Id={{.Id}} Size={{.Size}} User={{.Config.User}} Entrypoint={{.Config.Entrypoint}}'
RepoDigests=[opendream-cloud/workspace-operator@sha256:d6b5a85812813217e313c9cf9d7bfce01b469e0bbee98fe3815293daffdea100]
Id=sha256:d6b5a85812813217e313c9cf9d7bfce01b469e0bbee98fe3815293daffdea100
Size=16633827 User=65532:65532 Entrypoint=[/usr/local/bin/workspace-operator]

# 只读根 + 非 root 运行二进制 smoke
$ docker run --rm --user 65532:65532 --read-only --cap-drop ALL \
    opendream-cloud/workspace-operator:0.1.0 --help
Usage of /usr/local/bin/workspace-operator:
  -health-probe-bind-address string
    	health probe bind address (default ":8081")
  -kubeconfig string
    	Paths to a kubeconfig. Only required if out-of-cluster.
  -leader-elect
    	enable leader election (2 replicas HA) (default true)
  -leader-election-id string
    	leader election id (default "workspace-operator.opencode.cloud")
...
```

Go 单测（同一源码，`golang:1.24-alpine` 容器内）：

```text
$ go test ./...
?   	github.com/opendream-cloud/workspace-operator	[no test files]
?   	github.com/opendream-cloud/workspace-operator/api/v1alpha1	[no test files]
ok  	github.com/opendream-cloud/workspace-operator/internal/controller	0.033s
```

### 2.4 证据用 fixture（不进仓库）

仓库没有 `opendream-cloud/app-demo:0.1.0` 镜像，且 `60-samples.yaml` 的 workspace 镜像使用占位 digest（`sha256:0123...`，真实 kubelet 无法拉取）。为让样例 workload 真正运行并做网络/安全证据，本机临时构建了两个最小 fixture 镜像（`busybox:1.36` + 只读根可运行 `httpd`，USER 1000:1000；仅用于本次 kind 验证，不改 `60-samples.yaml`）：

```dockerfile
# opendream-cloud/app-demo:0.1.0（起 :3000，/ 返回 ok）
FROM busybox:1.36
RUN mkdir -p /www && printf 'ok\n' > /www/index.html
USER 1000:1000
EXPOSE 3000
CMD ["httpd","-f","-p","3000","-h","/www"]
```

```dockerfile
# opendream-cloud/workspace-runtime:kind-evidence（起 :4096，用于验证 workspace 4C8G Pod spec）
FROM busybox:1.36
RUN mkdir -p /www && printf 'ok\n' > /www/index.html
USER 1000:1000
EXPOSE 4096
CMD ["httpd","-f","-p","4096","-h","/www"]
```

第二租户 `org-beta`（namespace 由控制面预建并带 org-id 标签，operator 补齐 PSA 等标签/配额/RBAC；与 `00-namespaces.yaml` 对 `org-demo` 的约定一致）：

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: opencode-tenant-org-beta
  labels:
    opencode.cloud/org-id: org-beta
    opendream.cloud/org-id: org-beta
---
apiVersion: workspace.opencode.cloud/v1alpha1
kind: OpenCodeDeployment
metadata:
  name: app-beta-shared
  namespace: opencode-tenant-org-beta
  labels:
    app.kubernetes.io/name: opencode-deployment
    app.kubernetes.io/managed-by: workspace-operator
    opendream.cloud/org-id: org-beta
    opendream.cloud/team-id: team-beta
    opendream.cloud/deployment-id: app-beta-shared
spec:
  orgId: org-beta
  teamId: team-beta
  deploymentId: app-beta-shared
  releaseId: release-beta-1
  mode: shared
  runtime:
    image: opendream-cloud/app-demo:0.1.0
    cpu: 500m
    memory: 512Mi
    port: 3000
  retentionPolicy: { pvcRetainDays: 0 }
  netpolProfile: shared-default
  desiredState: running
```

> 内存调度说明：单节点 WSL VM 仅 7.6Gi，为让 `org-demo`/`org-beta` 的 1C2G/500m 样例 Pod 同时 Running，将与本任务无关且镜像不可用的 `opencode-control/control-plane` 和 `platform-system` 四中心 Deployment 临时 `scale --replicas=0`。`ws-demo` 的 4C8G Pod 无法调度（见 §6.3）。

## 3. 真集群发现与修复

### 3.1 `20-operator.yaml` 缺 leader election Lease RBAC（已修复）

首次部署后 operator Pod 1/1 Running 但日志持续报：

```text
E1222 17:52:09.653312       1 leaderelection.go:436] error retrieving resource lock opencode-system/workspace-operator.opencode.cloud: leases.coordination.k8s.io "workspace-operator.opencode.cloud" is forbidden: User "system:serviceaccount:opencode-system:workspace-operator" cannot get resource "leases" in API group "coordination.k8s.io" in the namespace "opencode-system"
```

根因：controller-runtime leader election 默认使用 `coordination.k8s.io/leases`，`ClusterRole workspace-operator` 未授权。修复（`deploy/kind/20-operator.yaml`）：

```yaml
  - apiGroups: ["coordination.k8s.io"]
    resources: ["leases"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
```

修复后重启 rollout，日志与 Lease 证据：

```text
$ kubectl -n opencode-system logs deploy/workspace-operator 2>&1 | grep -E 'starting workspace-operator|attempting to acquire|successfully acquired|Starting workers'
{"level":"info","ts":"2026-12-22T17:58:28Z","logger":"setup","msg":"starting workspace-operator"}
I1222 17:58:28.706696       1 leaderelection.go:254] attempting to acquire leader lease opencode-system/workspace-operator.opencode.cloud...
I1222 17:58:43.854534       1 leaderelection.go:268] successfully acquired lease opencode-system/workspace-operator.opencode.cloud
{"level":"info","ts":"2026-12-22T17:58:43Z","msg":"Starting workers","controller":"opencodeworkspace",...,"worker count":1}
{"level":"info","ts":"2026-12-22T17:58:43Z","msg":"Starting workers","controller":"opencodedeployment",...,"worker count":1}

$ kubectl -n opencode-system get lease
NAME                                HOLDER                                                                     AGE
workspace-operator.opencode.cloud   workspace-operator-7bd8b765dc-bcn69_0660ff3d-440b-482c-a4b7-1fb38054f5b1   7m15s
```

### 3.2 shared 模式 Pod reconcile 默认字段导致删建循环（已修复）

首次部署 `app-demo-shared` / `app-beta-shared` 后，Pod 不断 `Terminating` 重建。根因：`ensureSharedPod` 将 `existing.Spec`（API server 已注入 `restartPolicy/dnsPolicy/schedulerName/terminationMessagePath...` 默认值）与 `desired.Spec`（未填默认值）做 `reflect.DeepEqual`，永远不相等 → 每次 reconcile 删除并重建 Pod。

修复（`services/workspace-operator/internal/controller/opencode_deployment_controller.go`）：改用 `apiequality.Semantic.DeepDerivative(desired.Spec, existing.Spec)`，只校验 desired 声明的字段，保留 API server 默认值，仍能检测受管字段漂移；并新增回归测试 `TestOpenCodeDeploymentSharedReconcileKeepsServerDefaultedPod`。

修复后集群证据（间隔 8s，Pod UID/创建时间不变；CR 进入 `running`）：

```text
$ kubectl -n opencode-tenant-org-demo get pod app-demo-shared-runtime -o jsonpath='{.metadata.uid} {.metadata.creationTimestamp}{"\n"}'
9374dceb-7510-4ec2-9511-b9b6a36241d1 2026-12-22T17:58:44Z
$ sleep 8
$ kubectl -n opencode-tenant-org-demo get pod app-demo-shared-runtime -o jsonpath='{.metadata.uid} {.metadata.creationTimestamp}{"\n"}'
9374dceb-7510-4ec2-9511-b9b6a36241d1 2026-12-22T17:58:44Z

$ kubectl -n opencode-tenant-org-demo get pod app-demo-shared-runtime -o wide
NAME                      READY   STATUS    RESTARTS   AGE    IP               NODE
app-demo-shared-runtime   1/1     Running   0          3m53s  192.168.234.87   opendream-m4b2b-control-plane

$ kubectl -n opencode-tenant-org-demo get opencodedeployment app-demo-shared -o jsonpath='{.status}'
{"accessPath":"/shared-runtime/app-demo-shared/","accessService":"http://app-gateway.opencode-gateway.svc.cluster.local:8080","conditions":[{"message":"shared runtime pod is ready","reason":"PodReady","status":"True","type":"Ready"}],"observedGeneration":2,"phase":"running","reason":"PodReady"}

$ kubectl -n opencode-tenant-org-beta get opencodedeployment app-beta-shared -o jsonpath='{.status}'
{"accessPath":"/shared-runtime/app-beta-shared/","accessService":"http://app-gateway.opencode-gateway.svc.cluster.local:8080","conditions":[{"message":"shared runtime pod is ready","reason":"PodReady","status":"True","type":"Ready"}],"observedGeneration":2,"phase":"running","reason":"PodReady"}
```

### 3.3 运维注意（非仓库改动）

- **ResourceQuota 自定义资源计数同步**：当 `tenant-quota` 在 CRD 刚建立时立刻创建，K8s quota controller 尚未发现 `count/opencodeworkspaces...`/`count/opencodedeployments...`，创建 CR 会报 `status unknown for quota: tenant-quota`；等 CRD Established 后删除重建 quota（或先等待 quota status 含 count 项）即恢复。真实 apply 时建议 CRD 先就绪再创建 CR/Quota。
- **`deploy/kind` 中非 M4b2b 组件**：`postgres`/`redis` 在 `opencode-control`（PSA restricted）下 apply 时出现 `allowPrivilegeEscalation != false` / `unrestricted capabilities` 警告（Pod 未创建）；`control-plane` 与四中心镜像未本地构建，kind 内未运行。均不在 M4b2b 范围，未改动其清单。

## 4. Operator 部署与 CRD

### 4.1 运行对象

```text
$ kubectl -n opencode-system get deploy,pods -o wide
NAME                                 READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/workspace-operator   2/2     2            2           7m32s

NAME                                      READY   STATUS    RESTARTS   AGE
pod/workspace-operator-7bd8b765dc-bcn69   1/1     Running   0          70s
pod/workspace-operator-7bd8b765dc-tcllf   1/1     Running   0          69s

$ kubectl get crd opencodeworkspaces.workspace.opencode.cloud opencodedeployments.workspace.opencode.cloud \
    -o jsonpath='{range .items[*]}{.metadata.name}{" established="}{.status.conditions[?(@.type=="Established")].status}{"\n"}{end}'
opencodeworkspaces.workspace.opencode.cloud established=True
opencodedeployments.workspace.opencode.cloud established=True

# 节点 containerd 内 operator 镜像
docker.io/opendream-cloud/workspace-operator:0.1.0 ... sha256:d6b5a85812813217e313c9cf9d7bfce01b469e0bbee98fe3815293daffdea100 linux/amd64
```

Operator Deployment 关键安全字段（来自 `20-operator.yaml`，live Pod 见 §6）：2 replicas、serviceAccount `workspace-operator`、`runAsNonRoot: true`、`runAsUser: 65532`、容器 `allowPrivilegeEscalation: false`、`readOnlyRootFilesystem: true`、`capabilities.drop: ["ALL"]`、`seccompProfile: RuntimeDefault`、`/tmp` emptyDir、liveness `/healthz` + readiness `/readyz` :8081。修复后实际 2/2 Ready 并完成 leader 选举。

## 5. 租户隔离与配额

### 5.1 每租户独立 namespace / 标签 / 配额

```text
$ kubectl get ns opencode-tenant-org-demo opencode-tenant-org-beta --show-labels
NAME                       STATUS   AGE   LABELS
opencode-tenant-org-demo   Active   7m41s app.kubernetes.io/managed-by=workspace-operator,app.kubernetes.io/name=opencode-tenant,app.kubernetes.io/part-of=opendream-cloud,kubernetes.io/metadata.name=opencode-tenant-org-demo,opencode.cloud/org-id=org-demo,opendream.cloud/org-id=org-demo,pod-security.kubernetes.io/audit-version=latest,pod-security.kubernetes.io/audit=restricted,pod-security.kubernetes.io/enforce-version=latest,pod-security.kubernetes.io/enforce=restricted,pod-security.kubernetes.io/warn-version=latest,pod-security.kubernetes.io/warn=restricted
opencode-tenant-org-beta   Active   5m4s  app.kubernetes.io/managed-by=workspace-operator,app.kubernetes.io/name=opencode-tenant,kubernetes.io/metadata.name=opencode-tenant-org-beta,opencode.cloud/org-id=org-beta,opendream.cloud/org-id=org-beta,pod-security.kubernetes.io/audit-version=latest,pod-security.kubernetes.io/audit=restricted,pod-security.kubernetes.io/enforce-version=latest,pod-security.kubernetes.io/enforce=restricted,pod-security.kubernetes.io/warn-version=latest,pod-security.kubernetes.io/warn=restricted

$ kubectl -n opencode-tenant-org-demo get opencodeworkspaces,opencodedeployments -o wide
NAME                                                 PHASE          URL                              AGE
opencodeworkspace.workspace.opencode.cloud/ws-demo   Provisioning   https://ws-demo.ws.example.com   6m24s
NAME                                                             PHASE     MODE        ACCESS                                                                     PVC                       AGE
opencodedeployment.workspace.opencode.cloud/app-demo-dedicated   running   dedicated   http://app-demo-dedicated-svc.opencode-tenant-org-demo.svc.cluster.local   app-demo-dedicated-data   6m24s
opencodedeployment.workspace.opencode.cloud/app-demo-shared      running   shared      http://app-gateway.opencode-gateway.svc.cluster.local:8080                                       6m24s

$ kubectl -n opencode-tenant-org-beta get opencodedeployments -o wide
NAME              PHASE     MODE     ACCESS                                                       PVC   AGE
app-beta-shared   running   shared   http://app-gateway.opencode-gateway.svc.cluster.local:8080         5m5s

$ kubectl get pods -A -o wide | grep -v '^kube-system'
NAMESPACE                  NAME                                          READY   STATUS    RESTARTS   AGE
local-path-storage         local-path-provisioner-75f7fc7dc5-5fvbn       1/1     Running   0          9m41s
opencode-apps              app-demo-778b646d48-wfz26                     1/1     Running   0          5m30s
opencode-system            workspace-operator-7bd8b765dc-bcn69           1/1     Running   0          80s
opencode-system            workspace-operator-7bd8b765dc-tcllf           1/1     Running   0          79s
opencode-tenant-org-beta   app-beta-shared-runtime                       1/1     Running   0          63s
opencode-tenant-org-demo   app-demo-dedicated-6988c5684f-z7frx           1/1     Running   0          5m30s
opencode-tenant-org-demo   app-demo-shared-runtime                       1/1     Running   0          63s
opencode-tenant-org-demo   ws-demo-768c974b84-hq7h7                      0/1     Pending   0          6m24s

$ kubectl -n opencode-tenant-org-demo get svc,pvc,netpol,sa,role,rolebinding
NAME                             TYPE        CLUSTER-IP     EXTERNAL-IP   PORT(S)    AGE
service/app-demo-dedicated-svc   ClusterIP   10.96.117.11   <none>        80/TCP     6m24s
service/app-demo-shared-svc      ClusterIP   10.96.140.87   <none>        80/TCP     6m24s
service/ws-demo                  ClusterIP   10.96.75.143   <none>        4096/TCP   6m24s
NAME                                            STATUS    VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS
persistentvolumeclaim/app-demo-dedicated-data   Bound     pvc-f87f51ae-71a9-49af-80f6-6364b279a738   5Gi        RWO            opencode-essd
persistentvolumeclaim/ws-ws-demo                Pending                                                                        opencode-essd
NAME                                                       POD-SELECTOR                                       AGE
networkpolicy.networking.k8s.io/app-demo-dedicated-allow   opendream.cloud/deployment-id=app-demo-dedicated   6m24s
networkpolicy.networking.k8s.io/app-demo-shared-allow      opendream.cloud/deployment-id=app-demo-shared      6m24s
networkpolicy.networking.k8s.io/tenant-default-deny        <none>                                             7m42s
networkpolicy.networking.k8s.io/ws-demo-allow              opencode.cloud/workspace-id=ws-demo                7m42s
NAME                               AGE
serviceaccount/default             7m42s
serviceaccount/workspace-runtime   6m24s
NAME                                               CREATED AT
role.rbac.authorization.k8s.io/workspace-runtime   2026-12-22T17:53:23Z
NAME                                                      ROLE                     AGE
rolebinding.rbac.authorization.k8s.io/workspace-runtime   Role/workspace-runtime   6m24s

$ kubectl -n opencode-tenant-org-beta get svc,pvc,netpol,sa,role,rolebinding
service/app-beta-shared-svc   ClusterIP   10.96.25.174   <none>        80/TCP    5m5s
networkpolicy.networking.k8s.io/app-beta-shared-allow   opendream.cloud/deployment-id=app-beta-shared   5m5s
networkpolicy.networking.k8s.io/tenant-default-deny     <none>                                          5m5s
serviceaccount/workspace-runtime   5m5s
role.rbac.authorization.k8s.io/workspace-runtime   2026-12-22T17:54:42Z
rolebinding.rbac.authorization.k8s.io/workspace-runtime   Role/workspace-runtime   5m5s
```

`OpencodeWorkspace` 状态（样例对象，真实 operator 写入）：

```text
$ kubectl -n opencode-tenant-org-demo get opencodeworkspace ws-demo -o jsonpath='{.status}'
{"conditions":[{"message":"waiting for pod readiness","reason":"PVCBound","status":"True","type":"Ready"}],"observedGeneration":2,"phase":"Provisioning","pvcName":"ws-ws-demo","serviceName":"ws-demo","url":"https://ws-demo.ws.example.com"}
```

`app-demo-dedicated` 状态：`phase=running`、`reason=DeploymentReady`、`accessService=http://app-demo-dedicated-svc.opencode-tenant-org-demo.svc.cluster.local`、`accessPath=/`、`pvcName=app-demo-dedicated-data`。`app-demo-shared`/`app-beta-shared`：`phase=running`、`reason=PodReady`、`accessService=http://app-gateway.opencode-gateway.svc.cluster.local:8080`、`accessPath=/shared-runtime/<deploymentId>/`。

### 5.2 ResourceQuota / LimitRange 生效证据

```text
$ kubectl get resourcequota,limitrange -A
NAMESPACE                  NAME                         REQUEST                                                                                                                                                                                                                       LIMIT
opencode-apps              resourcequota/apps-quota     count/deployments.apps: 1/8, requests.cpu: 1/8, requests.memory: 2Gi/16Gi                                                                                                                                                     limits.cpu: 1/8, limits.memory: 2Gi/16Gi
opencode-tenant-org-beta   resourcequota/tenant-quota   count/opencodedeployments.workspace.opencode.cloud: 1/20, count/opencodeworkspaces.workspace.opencode.cloud: 0/4, persistentvolumeclaims: 0/4, requests.cpu: 500m/12, requests.memory: 512Mi/24Gi, requests.storage: 0/80Gi   limits.cpu: 500m/12, limits.memory: 512Mi/24Gi
opencode-tenant-org-demo   resourcequota/tenant-quota   count/opencodedeployments.workspace.opencode.cloud: 2/20, count/opencodeworkspaces.workspace.opencode.cloud: 1/4, persistentvolumeclaims: 2/4, requests.cpu: 6/12, requests.memory: 12Gi/24Gi, requests.storage: 25Gi/80Gi    limits.cpu: 6/12, limits.memory: 12Gi/24Gi
NAMESPACE                  NAME                          CREATED AT
opencode-apps              limitrange/app-limits         2026-12-22T17:52:05Z
opencode-tenant-org-beta   limitrange/workspace-limits   2026-12-22T17:54:42Z
opencode-tenant-org-demo   limitrange/workspace-limits   2026-12-22T17:52:05Z

$ kubectl -n opencode-tenant-org-demo describe resourcequota tenant-quota
Name:                                               tenant-quota
Namespace:                                          opencode-tenant-org-demo
Resource                                            Used  Hard
--------                                            ----  ----
count/opencodedeployments.workspace.opencode.cloud  2     20
count/opencodeworkspaces.workspace.opencode.cloud   1     4
limits.cpu                                          6     12
limits.memory                                       12Gi  24Gi
persistentvolumeclaims                              2     4
requests.cpu                                        6     12
requests.memory                                     12Gi  24Gi
requests.storage                                    25Gi  80Gi

$ kubectl -n opencode-tenant-org-demo get limitrange workspace-limits -o yaml
apiVersion: v1
kind: LimitRange
metadata:
  name: workspace-limits
  namespace: opencode-tenant-org-demo
  labels:
    app.kubernetes.io/managed-by: workspace-operator
    opendream.cloud/org-id: org-demo
spec:
  limits:
  - default:
      cpu: "4"
      memory: 8Gi
    defaultRequest:
      cpu: "4"
      memory: 8Gi
    max:
      cpu: "4"
      memory: 8Gi
    type: Container
```

超限 Pod 被拒（`org-beta`，LimitRange 拦截）：

```text
$ kubectl apply -f /root/limit-over.yaml   # Pod requests/limits cpu=8, memory=16Gi
Error from server (Forbidden): error when creating "/root/limit-over.yaml": pods "limit-over-probe" is forbidden: [maximum cpu usage per Container is 4, but limit is 8, maximum memory usage per Container is 8Gi, but limit is 16Gi]
```

LimitRange 默认注入（Pod 不写 resources → 自动补 4C8G Guaranteed）：

```text
$ kubectl apply -f /root/limit-default.yaml
pod/limit-default-probe created

$ kubectl -n opencode-tenant-org-beta get pod limit-default-probe -o custom-columns='NAME:.metadata.name,STATE:.status.phase,QOS:.status.qosClass,REQ_CPU:.spec.containers[0].resources.requests.cpu,REQ_MEM:.spec.containers[0].resources.requests.memory,LIM_CPU:.spec.containers[0].resources.limits.cpu,LIM_MEM:.spec.containers[0].resources.limits.memory'
NAME                  STATE     QOS          REQ_CPU   REQ_MEM   LIM_CPU   LIM_MEM
limit-default-probe   Pending   Guaranteed   4         8Gi       4         8Gi
```

Quota 放行 4C8G Pod 后 used 增长：

```text
$ kubectl apply -f /root/quota-admit.yaml
pod/quota-admit-1 created
$ kubectl -n opencode-tenant-org-beta describe resourcequota tenant-quota
Resource                                            Used     Hard
count/opencodedeployments.workspace.opencode.cloud  1        20
count/opencodeworkspaces.workspace.opencode.cloud   0        4
limits.cpu                                          8500m    12
limits.memory                                       16896Mi  24Gi
persistentvolumeclaims                              0        4
requests.cpu                                        8500m    12
requests.memory                                     16896Mi  24Gi
requests.storage                                    0        80Gi
```

再创建 4C8G Pod（将超过 12 CPU / 24Gi）被 Quota 拒绝：

```text
$ kubectl apply -f /root/quota-deny.yaml
Error from server (Forbidden): error when creating "/root/quota-deny.yaml": pods "quota-deny-1" is forbidden: exceeded quota: tenant-quota, requested: limits.cpu=4,limits.memory=8Gi,requests.cpu=4,requests.memory=8Gi, used: limits.cpu=8500m,limits.memory=16896Mi,requests.cpu=8500m,requests.memory=16896Mi, limited: limits.cpu=12,limits.memory=24Gi,requests.cpu=12,requests.memory=24Gi
```

## 6. Pod 安全上下文

### 6.1 PodSecurity restricted 拒绝违规 Pod

`opencode-tenant-org-demo` 带 `pod-security.kubernetes.io/enforce=restricted`（`latest`）。创建 root/提权/未 drop caps 的 Pod 被 admission 拒绝：

```text
$ kubectl apply -f /root/psa-bad.yaml
Error from server (Forbidden): error when creating "/root/psa-bad.yaml": pods "psa-bad-root" is forbidden: violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "bad" must set securityContext.allowPrivilegeEscalation=false), unrestricted capabilities (container "bad" must set securityContext.capabilities.drop=["ALL"]; container "bad" must not include "SYS_ADMIN" in securityContext.capabilities.add), runAsNonRoot != true (container "bad" must not set securityContext.runAsNonRoot=false), runAsUser=0 (container "bad" must not set runAsUser=0), seccompProfile (pod or container "bad" must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")
```

```text
$ kubectl get ns opencode-tenant-org-demo opencode-tenant-org-beta opencode-system -o custom-columns='NAME:.metadata.name,PSA_ENFORCE:.metadata.labels.pod-security\.kubernetes\.io/enforce,PSA_VERSION:.metadata.labels.pod-security\.kubernetes\.io/enforce-version'
NAME                       PSA_ENFORCE   PSA_VERSION
opencode-tenant-org-demo   restricted    latest
opencode-tenant-org-beta   restricted    latest
opencode-system            restricted    latest
```

### 6.2 Live Pod 安全字段（API server 读回）

```text
$ kubectl -n opencode-system get pod -l app.kubernetes.io/name=workspace-operator -o custom-columns=$SEC
NAME                                  RNR    USER    SECCOMP          AUTOMOUNT   C_APE   C_ROFS   C_PRIV   C_DROP   C_RNR    QOS         REQ_CPU   REQ_MEM   LIM_CPU   LIM_MEM
workspace-operator-7bd8b765dc-bcn69   true   65532   RuntimeDefault   true        false   true     <none>   [ALL]    <none>   Burstable   100m      128Mi     500m      512Mi
workspace-operator-7bd8b765dc-tcllf   true   65532   RuntimeDefault   true        false   true     <none>   [ALL]    <none>   Burstable   100m      128Mi     500m      512Mi

$ kubectl -n opencode-tenant-org-demo get pod -l opendream.cloud/deployment-id=app-demo-dedicated -o custom-columns=$SEC
NAME                                  RNR    USER   SECCOMP          AUTOMOUNT   C_APE   C_ROFS   C_PRIV   C_DROP   C_RNR   QOS          REQ_CPU   REQ_MEM   LIM_CPU   LIM_MEM
app-demo-dedicated-6988c5684f-z7frx   true   1000   RuntimeDefault   false       false   true     false    [ALL]    true    Guaranteed   1         2Gi       1         2Gi

$ kubectl -n opencode-tenant-org-demo get pod app-demo-shared-runtime -o custom-columns=$SEC
NAME                      RNR    USER   SECCOMP          AUTOMOUNT   C_APE   C_ROFS   C_PRIV   C_DROP   C_RNR   QOS          REQ_CPU   REQ_MEM   LIM_CPU   LIM_MEM
app-demo-shared-runtime   true   1000   RuntimeDefault   false       false   true     false    [ALL]    true    Guaranteed   1         2Gi       1         2Gi

$ kubectl -n opencode-tenant-org-beta get pod app-beta-shared-runtime -o custom-columns=$SEC
NAME                      RNR    USER   SECCOMP          AUTOMOUNT   C_APE   C_ROFS   C_PRIV   C_DROP   C_RNR   QOS          REQ_CPU   REQ_MEM   LIM_CPU   LIM_MEM
app-beta-shared-runtime   true   1000   RuntimeDefault   false       false   true     false    [ALL]    true    Guaranteed   500m      512Mi     500m      512Mi

$ kubectl -n opencode-tenant-org-demo get pod -l opencode.cloud/workspace-id=ws-demo -o custom-columns=$SEC
NAME                       RNR    USER   SECCOMP          AUTOMOUNT   C_APE   C_ROFS   C_PRIV   C_DROP   C_RNR   QOS          REQ_CPU   REQ_MEM   LIM_CPU   LIM_MEM
ws-demo-768c974b84-hq7h7   true   1000   RuntimeDefault   false       false   true     false    [ALL]    true    Guaranteed   4         8Gi       4         8Gi

$ kubectl -n opencode-apps get pod -l app.kubernetes.io/name=app-demo -o custom-columns=$SEC
NAME                        RNR    USER   SECCOMP          AUTOMOUNT   C_APE   C_ROFS   C_PRIV   C_DROP   C_RNR    QOS          REQ_CPU   REQ_MEM   LIM_CPU   LIM_MEM
app-demo-778b646d48-wfz26   true   1000   RuntimeDefault   false       false   true     <none>   [ALL]    <none>   Guaranteed   1         2Gi       1         2Gi
```

（列含义：`RNR`=pod runAsNonRoot；`USER`=pod runAsUser；`C_APE`=容器 allowPrivilegeEscalation；`C_ROFS`=容器 readOnlyRootFilesystem；`C_PRIV`=容器 privileged；`C_DROP`=capabilities.drop；`C_RNR`=容器 runAsNonRoot；`QOS`=status.qosClass；`AUTOMOUNT`=automountServiceAccountToken。`<none>` 表示清单未显式设置该字段；tenant 运行 Pod 由 operator 全部显式设置 `privileged: false` 且禁 automount。）

Dedicated Pod 关键 YAML 摘要（来自 `kubectl get pod -l opendream.cloud/deployment-id=app-demo-dedicated -o yaml`）：

```yaml
spec:
  automountServiceAccountToken: false
  serviceAccountName: workspace-runtime
  containers:
  - name: runtime
    image: opendream-cloud/app-demo:0.1.0
    ports: [{ name: http, containerPort: 3000, protocol: TCP }]
    resources:
      requests: { cpu: "1", memory: 2Gi }
      limits: { cpu: "1", memory: 2Gi }
    securityContext:
      allowPrivilegeEscalation: false
      capabilities: { drop: [ALL] }
      privileged: false
      readOnlyRootFilesystem: true
      runAsGroup: 1000
      runAsNonRoot: true
      runAsUser: 1000
      seccompProfile: { type: RuntimeDefault }
    volumeMounts:
    - { name: tmp, mountPath: /tmp }
    - { name: var-tmp, mountPath: /var/tmp }
    - { name: data, mountPath: /data }
  securityContext:
    fsGroup: 1000
    runAsGroup: 1000
    runAsNonRoot: true
    runAsUser: 1000
    seccompProfile: { type: RuntimeDefault }
  volumes:
  - { name: tmp, emptyDir: { sizeLimit: 1Gi } }
  - { name: var-tmp, emptyDir: { sizeLimit: 1Gi } }
  - { name: data, persistentVolumeClaim: { claimName: app-demo-dedicated-data } }
status:
  phase: Running
  qosClass: Guaranteed
```

Workspace Pod 安全字段与 dedicated 同源（`DesiredDeployment`）：`runAsNonRoot/runAsUser 1000/readOnlyRootFilesystem/allowPrivilegeEscalation false/privileged false/drop ALL/seccomp RuntimeDefault/automount false`；但其 4C8G Pod 在 7.6Gi 节点不可调度：

```text
$ kubectl -n opencode-tenant-org-demo get pod -l opencode.cloud/workspace-id=ws-demo \
    -o jsonpath='{.items[0].spec.containers[0].resources}{"\n"}'
{"limits":{"cpu":"4","ephemeral-storage":"2Gi","memory":"8Gi"},"requests":{"cpu":"4","ephemeral-storage":"2Gi","memory":"8Gi"}}

$ kubectl get node opendream-m4b2b-control-plane -o jsonpath='{.status.allocatable.memory}{"\n"}'
7990328Ki

$ kubectl -n opencode-tenant-org-demo describe pod -l opencode.cloud/workspace-id=ws-demo | tail -6
Events:
  Type     Reason            Age                    From               Message
  ----     ------            ----                   ----               -------
  Warning  FailedScheduling  90s (x175 over 6m31s)  default-scheduler  0/1 nodes are available: 1 Insufficient memory. preemption: 0/1 nodes are available: 1 Preemption is not helpful for scheduling.
```

## 7. 默认拒绝 NetworkPolicy 与跨 namespace 流量

CNI 为 Calico `v3.33.1`（`disableDefaultCNI: true` 安装），策略被真实执行。

```text
$ kubectl -n opencode-tenant-org-demo get netpol
NAME                       POD-SELECTOR                                       AGE
app-demo-dedicated-allow   opendream.cloud/deployment-id=app-demo-dedicated   6m53s
app-demo-shared-allow      opendream.cloud/deployment-id=app-demo-shared      6m53s
tenant-default-deny        <none>                                             8m11s
ws-demo-allow              opencode.cloud/workspace-id=ws-demo                8m11s

$ kubectl -n opencode-tenant-org-beta get netpol
NAME                    POD-SELECTOR                                    AGE
app-beta-shared-allow   opendream.cloud/deployment-id=app-beta-shared   5m34s
tenant-default-deny     <none>                                          5m34s
```

`tenant-default-deny`（默认拒绝 Ingress+Egress，tenant shared 对象）：

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: tenant-default-deny
  namespace: opencode-tenant-org-demo
  labels:
    app.kubernetes.io/managed-by: workspace-operator
    opendream.cloud/org-id: org-demo
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
```

`app-demo-dedicated-allow`（仅 `opencode-gateway` 内 `app.kubernetes.io/name=workspace-gateway` 的 Pod 可入站 TCP 3000；出站仅 DNS）：

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: app-demo-dedicated-allow
  namespace: opencode-tenant-org-demo
  annotations: { opendream.cloud/netpol-profile: dedicated-default }
  ownerReferences:
  - { apiVersion: workspace.opencode.cloud/v1alpha1, controller: true, kind: OpenCodeDeployment, name: app-demo-dedicated }
spec:
  podSelector:
    matchLabels: { opendream.cloud/deployment-id: app-demo-dedicated }
  policyTypes: [Ingress, Egress]
  ingress:
  - from:
    - namespaceSelector:
        matchLabels: { kubernetes.io/metadata.name: opencode-gateway }
      podSelector:
        matchLabels: { app.kubernetes.io/name: workspace-gateway }
    ports: [{ protocol: TCP, port: 3000 }]
  egress:
  - to:
    - namespaceSelector:
        matchLabels: { kubernetes.io/metadata.name: kube-system }
      podSelector:
        matchLabels: { k8s-app: kube-dns }
    ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
```

`app-demo-shared-allow` 结构相同，仅 ingress 标签为 `app.kubernetes.io/name: app-gateway`（`shared-default`）；`app-beta-shared-allow` 在 `org-beta` 同理。

探针 Pod（`opencode-gateway` 内两个带网关标签的 busybox Pod + `default` 内一个普通 busybox Pod；均 restricted 合规、requests 10m/16Mi）：

```yaml
# probe-gw-dedicated (ns=opencode-gateway, label app.kubernetes.io/name=workspace-gateway)
# probe-gw-shared    (ns=opencode-gateway, label app.kubernetes.io/name=app-gateway)
# probe-default      (ns=default, 无特殊 label)
spec:
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    seccompProfile: { type: RuntimeDefault }
  containers:
  - name: probe
    image: busybox:1.36
    command: ["sleep", "3600"]
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities: { drop: [ALL] }
    resources:
      requests: { cpu: 10m, memory: 16Mi }
      limits: { cpu: 50m, memory: 32Mi }
```

PodIP：`dedicated=192.168.234.82`、`shared=192.168.234.87`、`beta=192.168.234.88`。实测（`kubectl exec ... -- sh -c 'wget -qO- -T 3 http://<ip>:3000/; echo rc=$?'`）：

| # | 场景 | 来源 → 目标 | 结果 | 原始输出 |
| --- | --- | --- | --- | --- |
| F1 | 允许（dedicated profile 白名单） | `opencode-gateway/probe-gw-dedicated`（label workspace-gateway）→ dedicated Pod:3000 | ✅ 放行 | `ok` / `rc=0` |
| F2 | 允许（shared profile 白名单） | `opencode-gateway/probe-gw-shared`（label app-gateway）→ shared Pod:3000 | ✅ 放行 | `ok` / `rc=0` |
| F3 | 允许（tenant B shared profile 白名单） | `opencode-gateway/probe-gw-shared` → beta Pod:3000 | ✅ 放行 | `ok` / `rc=0` |
| F4 | 拒绝（跨 ns，非网关来源） | `default/probe-default` → dedicated Pod:3000 | ❌ 拒绝 | `wget: download timed out` / `rc=1` |
| F5 | 拒绝（跨 ns，非网关来源） | `default/probe-default` → shared Pod:3000 | ❌ 拒绝 | `wget: download timed out` / `rc=1` |
| F6 | 拒绝（跨 ns，默认拒绝目标） | `default/probe-default` → beta Pod:3000 | ❌ 拒绝 | `wget: download timed out` / `rc=1` |
| F7 | 拒绝（跨租户） | `org-beta/app-beta-shared-runtime` → org-demo dedicated Pod:3000 | ❌ 拒绝 | `wget: download timed out` / `rc=1` |
| F8 | 拒绝（标签不匹配） | `probe-gw-dedicated`（workspace-gateway）→ shared Pod:3000 | ❌ 拒绝 | `wget: download timed out` / `rc=1` |
| F9 | 拒绝（标签不匹配） | `probe-gw-shared`（app-gateway）→ dedicated Pod:3000 | ❌ 拒绝 | `wget: download timed out` / `rc=1` |
| F10 | 允许（operator 入口 Service DNS:80→3000） | `probe-gw-dedicated` → `app-demo-dedicated-svc.opencode-tenant-org-demo.svc.cluster.local/` | ✅ 放行 | `ok` / `rc=0` |
| F10b | 允许（operator 入口 Service DNS:80→3000） | `probe-gw-shared` → `app-demo-shared-svc.opencode-tenant-org-demo.svc.cluster.local/` | ✅ 放行 | `ok` / `rc=0` |

## 8. PVC retain

### 8.1 创建与绑定

```text
$ kubectl -n opencode-tenant-org-demo get pvc
NAME                      STATUS    VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS    AGE
app-demo-dedicated-data   Bound     pvc-f87f51ae-71a9-49af-80f6-6364b279a738   5Gi        RWO            opencode-essd   7m47s
ws-ws-demo                Pending                                                                        opencode-essd   7m47s

$ kubectl get pv -o wide
NAME                                       CAPACITY   ACCESS MODES   RECLAIM POLICY   STATUS   CLAIM                                              STORAGECLASS    AGE
pvc-f87f51ae-71a9-49af-80f6-6364b279a738   5Gi        RWO            Retain           Bound    opencode-tenant-org-demo/app-demo-dedicated-data   opencode-essd   9m10s

PVC before: uid=f87f51ae-71a9-49af-80f6-6364b279a738 pv=pvc-f87f51ae-71a9-49af-80f6-6364b279a738 deploy_uid=56c49dd1-779b-4b98-895c-d96a4bc922ad
```

PVC `app-demo-dedicated-data` 无 ownerReferences、注解 `opendream.cloud/retain: "true"`、`storageClassName: opencode-essd`、5Gi RWO、Bound；PV `reclaimPolicy=Retain`。Workspace PVC `ws-ws-demo`（20Gi）带 `opencode.cloud/retain: "true"`、无 ownerReferences，因 4C8G Pod 不可调度而 `WaitForFirstConsumer` Pending（见 §6.3）。

### 8.2 删除 workload Deployment → PVC 仍存在、operator 重建 Deployment

```text
$ kubectl -n opencode-tenant-org-demo delete deployment app-demo-dedicated
deployment.apps "app-demo-dedicated" deleted from opencode-tenant-org-demo namespace

$ sleep 8; kubectl -n opencode-tenant-org-demo get deploy app-demo-dedicated \
    -o custom-columns='NAME:.metadata.name,UID:.metadata.uid,READY:.status.readyReplicas,AGE:.metadata.creationTimestamp'
NAME                 UID                                    READY    AGE
app-demo-dedicated   afb8ce4f-d9e9-497a-b81c-ddc8e568e3cb   <none>   2026-12-22T18:01:10Z

$ kubectl -n opencode-tenant-org-demo get pvc app-demo-dedicated-data \
    -o custom-columns='NAME:.metadata.name,STATUS:.status.phase,VOLUME:.spec.volumeName,CAP:.status.capacity.storage,RETAIN:.metadata.annotations.opendream\.cloud/retain'
NAME                      STATUS   VOLUME                                     CAP   RETAIN
app-demo-dedicated-data   Bound    pvc-f87f51ae-71a9-49af-80f6-6364b279a738   5Gi   true
```

Deployment 被 operator 重建（UID 变化，ReplicaSet/Pod 新建），PVC 仍为同一个 Bound 对象（UID 不变）。

### 8.3 删除 OpenCodeDeployment CR（`pvcRetainDays: 7`）→ `PVCRetained`

```text
$ kubectl -n opencode-tenant-org-demo delete opencodedeployment app-demo-dedicated --wait=false
opencodedeployment.workspace.opencode.cloud "app-demo-dedicated" deleted from opencode-tenant-org-demo namespace

$ sleep 8; kubectl -n opencode-tenant-org-demo get opencodedeployments
NAME                 PHASE     MODE        ACCESS                                                       PVC                       AGE
app-demo-dedicated   deleted   dedicated                                                                app-demo-dedicated-data   8m4s
app-demo-shared      running   shared      http://app-gateway.opencode-gateway.svc.cluster.local:8080                             8m4s

$ kubectl -n opencode-tenant-org-demo get opencodedeployment app-demo-dedicated \
    -o jsonpath='{.metadata.deletionTimestamp}{" finalizers="}{.metadata.finalizers}{" status="}{.status}{"\n"}'
2026-12-22T18:01:19Z finalizers=["workspace.opencode.cloud/deployment-finalizer"] status={"conditions":[{"lastTransitionTime":"2026-12-22T18:01:19Z","message":"PVC app-demo-dedicated-data retained until 2026-12-29T18:01:19Z","reason":"PVCRetained","status":"True","type":"Deleted"}],"observedGeneration":2,"phase":"deleted","pvcName":"app-demo-dedicated-data","reason":"PVCRetained"}

$ kubectl -n opencode-tenant-org-demo get deploy,svc,pod,netpol -l opendream.cloud/deployment-id=app-demo-dedicated
NAME                                      READY   STATUS        RESTARTS   AGE
pod/app-demo-dedicated-6988c5684f-z7frx   1/1     Terminating   0          7m10s

$ kubectl -n opencode-tenant-org-demo get netpol
NAME                    POD-SELECTOR                                    AGE
app-demo-shared-allow   opendream.cloud/deployment-id=app-demo-shared    8m5s
tenant-default-deny     <none>                                          9m23s
ws-demo-allow           opencode.cloud/workspace-id=ws-demo             9m23s

$ kubectl -n opencode-tenant-org-demo get pvc app-demo-dedicated-data -o yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  annotations:
    opendream.cloud/retain: "true"
    opendream.cloud/retain-until: "2026-12-29T18:01:19Z"
    pv.kubernetes.io/bind-completed: "yes"
    pv.kubernetes.io/bound-by-controller: "yes"
    volume.kubernetes.io/selected-node: opendream-m4b2b-control-plane
  finalizers:
  - kubernetes.io/pvc-protection
  labels:
    app.kubernetes.io/component: dedicated
    app.kubernetes.io/managed-by: workspace-operator
    app.kubernetes.io/name: opencode-deployment
    opendream.cloud/deployment-id: app-demo-dedicated
    opendream.cloud/org-id: org-demo
    opendream.cloud/team-id: team-demo
  name: app-demo-dedicated-data
  namespace: opencode-tenant-org-demo
  uid: f87f51ae-71a9-49af-80f6-6364b279a738
spec:
  accessModes: [ReadWriteOnce]
  resources: { requests: { storage: 5Gi } }
  storageClassName: opencode-essd
  volumeName: pvc-f87f51ae-71a9-49af-80f6-6364b279a738
status:
  accessModes: [ReadWriteOnce]
  capacity: { storage: 5Gi }
  phase: Bound

after: pvc_uid=f87f51ae-71a9-49af-80f6-6364b279a738 (before=f87f51ae-71a9-49af-80f6-6364b279a738)
annotations={"opendream.cloud/retain":"true","opendream.cloud/retain-until":"2026-12-29T18:01:19Z",...} ownerRefs= uid=f87f51ae-71a9-49af-80f6-6364b279a738
PV: reclaim=Retain status=Bound claim=opencode-tenant-org-demo/app-demo-dedicated-data
```

结果：Deployment/Pod/Service/NetworkPolicy 已由 finalizer 清理；PVC 仍是同一 UID、Bound、无 ownerRefs，并新增 `opendream.cloud/retain-until: 2026-12-29T18:01:19Z`；PV 保留策略 `Retain`；CR 因 finalizer 与保留期停留在 `deleted/PVCRetained`（按契约在保留期到期后才删除 PVC 并移除 finalizer）。

### 8.4 Workspace 删除（未确认 snapshot）同样保留 PVC

```text
$ kubectl -n opencode-tenant-org-demo get pvc ws-ws-demo -o jsonpath='{"annotations="}{.metadata.annotations}{" ownerRefs="}{.metadata.ownerReferences}{" status="}{.status.phase}{"\n"}'
annotations={"opencode.cloud/retain":"true"} ownerRefs= status=Pending

$ kubectl -n opencode-tenant-org-demo delete opencodeworkspace ws-demo --wait=false
$ kubectl -n opencode-tenant-org-demo get opencodeworkspace ws-demo \
    -o jsonpath='{.metadata.deletionTimestamp}{" finalizers="}{.metadata.finalizers}{" status="}{.status}{"\n"}'
2026-12-22T18:01:28Z finalizers=["workspace.opencode.cloud/finalizer"] status={"conditions":[{"message":"waiting for snapshot confirmation before deleting persistent data","reason":"SnapshotPending","status":"True","type":"SnapshotPending"}],"observedGeneration":3,"phase":"Deleting","pvcName":"ws-ws-demo","serviceName":"ws-demo","url":"https://ws-demo.ws.example.com"}

$ kubectl -n opencode-tenant-org-demo get deploy,svc,pod -l opencode.cloud/workspace-id=ws-demo
No resources found in opencode-tenant-org-demo namespace.

$ kubectl -n opencode-tenant-org-demo get pvc ws-ws-demo -o jsonpath='{"annotations="}{.metadata.annotations}{" ownerRefs="}{.metadata.ownerReferences}{" status="}{.status.phase}{"\n"}'
annotations={"opencode.cloud/retain":"true"} ownerRefs= status=Pending
```

## 9. access-ticket 入口地址与票据契约

### 9.1 kind 内 operator 状态入口（CR status）

```text
$ kubectl -n opencode-tenant-org-demo get opencodeworkspace ws-demo -o jsonpath='{.status}'
{"conditions":[{"message":"waiting for pod readiness","reason":"PVCBound","status":"True","type":"Ready"}],"observedGeneration":2,"phase":"Provisioning","pvcName":"ws-ws-demo","serviceName":"ws-demo","url":"https://ws-demo.ws.example.com"}

$ kubectl -n opencode-tenant-org-demo get opencodedeployment app-demo-dedicated -o jsonpath='{.status}'
{"accessPath":"/","accessService":"http://app-demo-dedicated-svc.opencode-tenant-org-demo.svc.cluster.local","conditions":[{"message":"dedicated workload is ready","reason":"DeploymentReady","status":"True","type":"Ready"}],"observedGeneration":1,"phase":"running","pvcName":"app-demo-dedicated-data","reason":"DeploymentReady"}

$ kubectl -n opencode-tenant-org-demo get opencodedeployment app-demo-shared -o jsonpath='{.status}'
{"accessPath":"/shared-runtime/app-demo-shared/","accessService":"http://app-gateway.opencode-gateway.svc.cluster.local:8080","conditions":[{"message":"shared runtime pod is ready","reason":"PodReady","status":"True","type":"Ready"}],"observedGeneration":2,"phase":"running","reason":"PodReady"}
```

入口 Service 从网关标签 Pod 内可访问（§7 F10/F10b：`wget` 返回 `ok`/`rc=0`）；`40-ingress-storage.yaml` 的示例 Ingress 为 `ws-demo.ws.localhost`，kind 未安装 ingress-nginx，未验证 Ingress 层。

### 9.2 控制面票据契约（现有测试 + 本机真实 HTTP 响应）

> kind 的 `deploy/kind/30-data-plane.yaml` 引用 `opendream-cloud/control-plane:0.1.0`（未构建/未入 kind），因此票据签发与验签使用仓库现有控制面应用（in-process Fastify + SQLite 测试 harness）验证；不是 kind 内控制面部署实测，如实说明。

现有测试（本机 `bun test`）：

```text
$ bun test apps/control-plane/test/ticket.test.ts
(pass) access ticket > TICKET-01 签发并通过验签（aud=workspace:<id>） [75.17ms]
(pass) access ticket > TICKET-02 同一 ticket 重放被拒绝（ticket_reused） [62.15ms]
(pass) access ticket > TICKET-03 过期 ticket 被拒绝 [0.09ms]
(pass) access ticket > TICKET-04 跨工作区 audience 不匹配被拒绝 [55.33ms]
(pass) access ticket > TICKET-05 工作区未 ready 时签发返回 409 workspace_not_ready [14.21ms]
 5 pass, 0 fail

$ bun test apps/control-plane/test/m4b2a-app-deployment.test.ts -t "ACCESS-TICKET"
(pass) ... > M4B2A-ACCESS-TICKET is short-lived and bound to deployment, org and user [70.01ms]
(pass) ... > M4B2B-ACCESS-TICKET uses dedicated Service URLs, stored fallback, and fails closed without an entrypoint [47.87ms]
 2 pass, 14 filtered out, 0 fail
```

临时脚本调用现有 harness 打印的实际 HTTP 响应（脚本运行后已删除，未入库）：

```text
tenantA=d063751a-1030-49cf-89a3-ffb21a5f4620 userA=05261953-9847-4d21-a4c6-9286a2160e80
tenantB=08761bde-83f1-49c5-8871-b840d384474e userB=0f7d28e9-7041-4843-956b-bd08186b8c57
tenants_distinct=true
workspaceA=efa2c43c-bfa4-40d2-83c7-8271bd12ba73 state=ready

### UNAUTH GET /api/v1/workspaces/{A} -> expect 401
HTTP 401
{"error":{"code":"unauthorized","reason":"auth_session_expired","message":"Session missing or expired","request_id":"a6d0101b-b61b-4cd2-874d-c2434bf2624f"}}

### A POST /api/v1/workspaces/{A}/access-ticket -> expect 200 (ticket/url truncated)
HTTP 200
{"workspace_id":"efa2c43c-bfa4-40d2-83c7-8271bd12ba73","url":"https://w-efa2c43c.ws.op...<redacted>...5FNEmthySrSk","base_url":"https://w-efa2c43c.ws.opencode.local/","ticket":"eyJhbGciOiJIUzI1NiIsInR5...<redacted>...5FNEmthySrSk","expires_in":60,"mode":"redirect"}
ticket_fields: workspace_id=true expires_in=60 mode=redirect url_has_ticket=true
ticket_claims: aud=workspace:efa2c43c-bfa4-40d2-83c7-8271bd12ba73 sub_matches=true tenant_matches=true ttl=60
ticket_replay: rejected (ticket already used)
```

Deployment 票据契约由 `M4B2B-ACCESS-TICKET` 覆盖：返回 `deployment_id/url/access_ticket/token/expires_at/expires_in`，dedicated 使用 `http://<deploymentId>-svc.<tenant-ns>.svc.cluster.local/`，`url=null` 时回退已存储 URL，无入口时 503 `orchestrator_unavailable`；claims 绑定 deployment+org+user，跨租户签发返回 404（`M4B2A-ACCESS-TICKET` 用例）。

## 10. 跨租户拒绝

### 10.1 Kubernetes API：租户 A/B 的 runtime ServiceAccount token 直连 API（403）

```text
# TA = kubectl -n opencode-tenant-org-demo create token workspace-runtime --duration=1h
# TB = kubectl -n opencode-tenant-org-beta create token workspace-runtime --duration=1h
# server = https://127.0.0.1:42235 (kind CA)

$ curl -sS --cacert /root/kind-ca.crt -H "Authorization: Bearer $TA" -w '\nHTTP_STATUS=%{http_code}\n' \
    "https://127.0.0.1:42235/api/v1/namespaces/opencode-tenant-org-demo/pods"
{
  "kind": "Status",
  "apiVersion": "v1",
  "metadata": {},
  "status": "Failure",
  "message": "pods is forbidden: User \"system:serviceaccount:opencode-tenant-org-demo:workspace-runtime\" cannot list resource \"pods\" in API group \"\" in the namespace \"opencode-tenant-org-demo\"",
  "reason": "Forbidden",
  "details": { "kind": "pods" },
  "code": 403
}
HTTP_STATUS=403

$ curl -sS --cacert /root/kind-ca.crt -H "Authorization: Bearer $TA" -w '\nHTTP_STATUS=%{http_code}\n' \
    "https://127.0.0.1:42235/apis/workspace.opencode.cloud/v1alpha1/namespaces/opencode-tenant-org-beta/opencodedeployments"
{
  "kind": "Status",
  "apiVersion": "v1",
  "status": "Failure",
  "message": "opencodedeployments.workspace.opencode.cloud is forbidden: User \"system:serviceaccount:opencode-tenant-org-demo:workspace-runtime\" cannot list resource \"opencodedeployments\" in API group \"workspace.opencode.cloud\" in the namespace \"opencode-tenant-org-beta\"",
  "reason": "Forbidden",
  "details": { "group": "workspace.opencode.cloud", "kind": "opencodedeployments" },
  "code": 403
}
HTTP_STATUS=403

$ curl -sS --cacert /root/kind-ca.crt -H "Authorization: Bearer $TB" -w '\nHTTP_STATUS=%{http_code}\n' \
    "https://127.0.0.1:42235/apis/workspace.opencode.cloud/v1alpha1/namespaces/opencode-tenant-org-demo/opencodedeployments"
{
  "kind": "Status",
  "apiVersion": "v1",
  "status": "Failure",
  "message": "opencodedeployments.workspace.opencode.cloud is forbidden: User \"system:serviceaccount:opencode-tenant-org-beta:workspace-runtime\" cannot list resource \"opencodedeployments\" in API group \"workspace.opencode.cloud\" in the namespace \"opencode-tenant-org-demo\"",
  "reason": "Forbidden",
  "details": { "group": "workspace.opencode.cloud", "kind": "opencodedeployments" },
  "code": 403
}
HTTP_STATUS=403
```

> 说明：runtime ServiceAccount 绑定空规则 Role（零 K8s API 权限），因此连自身 namespace 的 Pod 列表也 403；以直连 API 的 Bearer token HTTP 响应为准（未采用 `kubectl auth can-i --token` 的输出，其可能沿用 kubeconfig 管理员证书导致误导）。

### 10.2 Operator 拒绝跨租户 CR（spec.orgId 与 namespace 不匹配）

在 `opencode-tenant-org-beta` 创建 `spec.orgId: org-demo` 的 `OpenCodeDeployment`：

```text
$ kubectl apply -f /root/cross-tenant-cr.yaml
opencodedeployment.workspace.opencode.cloud/cross-tenant-probe created

$ kubectl -n opencode-tenant-org-beta get opencodedeployment cross-tenant-probe -o jsonpath='{.status}'
{"conditions":[{"lastTransitionTime":"2026-12-22T18:00:45Z","message":"deployment must run in tenant namespace opencode-tenant-org-demo for org org-demo","reason":"InvalidSpec","status":"True","type":"Failed"}],"observedGeneration":1,"phase":"failed","reason":"InvalidSpec"}

$ kubectl -n opencode-tenant-org-beta get svc,deploy,pod -l opendream.cloud/deployment-id=cross-tenant-probe
No resources found in opencode-tenant-org-beta namespace.
```

### 10.3 控制面 API：B 租户访问 A 租户资源 → 404（含响应体）

```text
### B GET /api/v1/workspaces/{A} -> expect 404
HTTP 404
{"error":{"code":"not_found","reason":"workspace_not_found","message":"workspace not found","request_id":"0f3ef3ec-f67e-4dbb-b9f7-4e8c8a3206d4"}}

### B POST /api/v1/workspaces/{A}/access-ticket -> expect 404
HTTP 404
{"error":{"code":"not_found","reason":"workspace_not_found","message":"workspace not found","request_id":"6de9f61b-eaf1-4225-ad47-70ed75c05b82"}}

### B POST /api/v1/workspaces/{A}/destroy -> expect 404
HTTP 404
{"error":{"code":"not_found","reason":"workspace_not_found","message":"workspace not found","request_id":"551b7594-8871-4cd8-aaa6-527eec8de4d9"}}

### B GET /api/v1/workspaces -> expect 200 without A
HTTP 200
items=0 contains_A=false
```

Deployment access-ticket 跨租户 404 由 `M4B2A-ACCESS-TICKET` 用例断言通过（§9.2 `2 pass`）。网络层跨租户拒绝见 §7 F6/F7。

## 11. 清理

```text
$ kind delete cluster --name opendream-m4b2b
Deleting cluster "opendream-m4b2b" ...
Deleted nodes: ["opendream-m4b2b-control-plane"]
exit=0

$ kind get clusters
No kind clusters found.
clusters_count=0

$ docker ps -a --format '{{.Names}} {{.Status}}'   # kind node 容器已删除；仅旧历史 Exited 容器
...
magical_blackburn Exited (2) 28 minutes ago

$ ss -tlnp | grep -E ':3000|:4000|:4096|:8080' || echo "no listeners ..."
no listeners on 3000/4000/4096/8080 in WSL

$ pkill -x dockerd; sleep 3; pgrep -x dockerd | wc -l
0

$ ss -tlnp | grep -E ':3000|:4000|:4096|:8080' || echo "no listeners ..."
no listeners on 3000/4000/4096/8080 in WSL
```

Windows 宿主侧 `Get-NetTCPConnection -State Listen | ? LocalPort -in 3000,4000,4096,8080` 输出为空（无监听）。清理后执行 `wsl.exe --terminate OpenDream-E`，`wsl -l -v` 显示 `OpenDream-E Stopped`、`opencode-docker Running`（旧 D 盘发行版未改动）；未启动/重启 C/D 盘常驻栈，未写 C 盘自启。kind/Calico/operator 等镜像仍缓存于 E 盘 Docker data-root（未删除），`dockerd` 已停。

## 12. 未闭环 / 环境限制（如实）

1. **4C8G workspace Pod 未 Running/Ready**：WSL VM 内存 7.6Gi，kind 节点 allocatable `7990328Ki` < 4C8G Pod 的 `requests.memory: 8Gi`，`ws-demo` Pod 一直 `Pending`（`0/1 nodes are available: 1 Insufficient memory`），PVC `ws-ws-demo` 因 `WaitForFirstConsumer` 保持 `Pending`。已验证：Pod spec 确实为 requests=limits=4C8G/2Gi ephemeral、安全上下文合规、PSA restricted 通过、PVC/Service/NetworkPolicy 已创建、删除 CR 时 snapshot 未确认保留 PVC；**未验证**：该 Pod 实际调度运行、workspace Ready、OOMKilled、通过 workspace-gateway 访问工作区。需要 ≥8Gi 可用内存节点（或真实节点池）复验。
2. **access-ticket 端到端未在 kind 内执行**：`deploy/kind` 的 control-plane/workspace-gateway 镜像未本地构建/加载，kind 内也没有 ingress-nginx/DNS/TLS；因此未做 `POST /access-ticket → ?__ticket= → gateway 验签 → 302` 浏览器/网关换票。已完成：operator 状态中的入口 URL/Service/Path、入口 Service 从 gateway 标签 Pod 可达、控制面票据签发/验签/一次性/跨租户 404 的测试与 HTTP 响应。需要构建 control-plane/gateway 镜像或在真实环境补验。
3. **Deployment access-ticket 的 kind 内实测未执行**：同上，只通过控制面测试（`M4B2B-ACCESS-TICKET`）与 operator 状态字段验证；未在 kind 内调用 `POST /api/v1/deployments/{id}/access-ticket`。
4. **非 M4b2b 的 `deploy/kind` 组件未运行**：`30-data-plane.yaml` 的 `postgres`/`redis` 在 `opencode-control` 的 PSA restricted 下 apply 有违规警告（未改清单）；`control-plane` 与四中心镜像未构建/未入 kind，并且为 7.6Gi 内存临时缩容为 0；kind 内未运行 control-plane、数据面、四中心、ingress-nginx。
5. **RuntimeClass `sandbox-runtime` 仅对象存在**：kind 节点无 `runsc`/Kata handler，未实测强隔离 RuntimeClass 调度与逃逸。
6. **高可用/故障切换未压测**：operator 2 replicas 完成 leader 选举（一个 Lease holder），未做 leader 故障切换/混沌。
7. **样例镜像占位**：`60-samples.yaml` 的 workspace 引用占位 digest `sha256:0123...` 且仓库无 `opendream-cloud/app-demo:0.1.0` 镜像；本次用 `busybox:1.36` 临时构建 fixture 镜像验证工作负载与隔离，未修改 sample 清单。
8. **host 内存/性能数字不作准出**：单节点 WSL kind 仅作功能/隔离/策略证据；性能与云盘（ESSD）语义仍需 ACK/staging 验证。
