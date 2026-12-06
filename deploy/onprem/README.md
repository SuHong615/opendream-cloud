# 私有化 / 高可用部署基线

本目录给出**企业内网私有化**的参考部署方式；不依赖阿里云 SaaS。完整架构见
[ARCH-V4-ONPREM.md](../../docs/02-architecture/ARCH-V4-ONPREM.md)。

## 组件

| 能力 | 开源实现 | 说明 |
| --- | --- | --- |
| Kubernetes | RKE2 / k3s / 标准 K8s | 内网集群 |
| 数据库 | PostgreSQL HA（CloudNativePG/Patroni） | 替换 SQLite |
| 缓存 | Redis Sentinel/Cluster | 会话、锁、队列辅助 |
| 事件总线 | NATS JetStream | Outbox/DLQ/重试 |
| 对象存储 | MinIO / Ceph RGW | 导出、快照、附件；**控制面已支持 S3 兼容导出** |
| 身份 | Keycloak | OIDC/SAML/LDAP；**realm 模板见 `deploy/onprem/keycloak/`** |
| 密钥 | Vault / OpenBao | 凭证与 Provider Key |
| 模型网关 | LiteLLM + vLLM/SGLang | OpenAI 兼容 |
| MCP 网关 | Higress + MCP Hub | 内网工具接入 |
| 观测 | Prometheus + Grafana + Loki + Tempo | OTel Collector |
| 镜像 | Harbor | 离线镜像/扫描/签名 |

## Helmfile 参考

```bash
# 需先准备 kubeconfig 与 StorageClass
helmfile -f deploy/onprem/helmfile.yaml sync
```

`helmfile.yaml` 中 chart 版本需按企业镜像仓库固定；离线环境先把 chart 与镜像同步到 Harbor。

### Control-plane 数据库角色

`control-plane-env` Secret 必须分别提供请求面与迁移/平台连接，禁止把 superuser 连接交给应用：

```bash
kubectl -n opendream-control create secret generic control-plane-env \
  --from-literal=DATABASE_URL='postgresql://opencode_app:<password>@postgresql-ha-pgpool.opendream-data.svc:5432/opendream' \
  --from-literal=DATABASE_MIGRATION_URL='postgresql://opencode_platform:<password>@postgresql-ha-pgpool.opendream-data.svc:5432/opendream' \
  --from-literal=DATABASE_PLATFORM_URL='postgresql://opencode_platform:<password>@postgresql-ha-pgpool.opendream-data.svc:5432/opendream' \
  --from-literal=SESSION_SECRET='<session-secret-from-vault>' \
  --from-literal=APIKEY_PEPPER='<apikey-pepper-from-vault>' \
  --from-literal=TICKET_SECRET='<ticket-secret-from-vault>' \
  --from-literal=MEMORY_API_KEY='<memory-api-key-from-vault>' \
  --from-literal=MODEL_SECRET_KEY='<model-encryption-key-from-vault-32chars-min>'
```

- `opencode_app`：`LOGIN NOBYPASSRLS`，仅供 control-plane 请求面使用；
- `opencode_platform`：`LOGIN BYPASSRLS`，仅供迁移、回填与 outbox publisher 使用；
- `postgres` / `opencode` / `test` 等 superuser 不得出现在 `DATABASE_URL` 中。

生产启动还要求 `SESSION_SECRET`、`APIKEY_PEPPER`、`TICKET_SECRET`、`MEMORY_API_KEY`、`MODEL_SECRET_KEY` 全部来自外部 Secret/KMS（Vault、OpenBao 或 External Secrets Operator），不得使用仓库默认值或提交明文；其中 `MODEL_SECRET_KEY` 至少 32 字符。

`bun run validate:deploy` 会校验仓库内可解析的连接串，并要求 on-prem manifest 声明 `opendream.cloud/database-role: opencode_app`。外部 Secret 的实际内容仍需在部署流水线中用数据库角色检查步骤验证。

## HA 基线

- 控制面/门户/MCP Gateway：≥3 副本，PDB minAvailable=2，反亲和 + topology spread；
- PostgreSQL：1 primary + 2 sync standby，自动 failover；
- Redis：3 Sentinel；
- NATS：3 节点 JetStream；
- MinIO：4 节点纠删码；
- 所有服务 readiness/liveness/startup probe，优雅停机 30s；
- 备份：pgBackRest + MinIO replication，季度恢复演练；
- 目标：RPO ≤ 15min，RTO ≤ 1h。

## 已提供的落地文件

- `k8s/control-plane-ha.yaml`：3 副本 / PDB / HPA / 反亲和
- `observability/prometheus.yml`、`loki-config.yaml`、`tempo.yaml`
- `observability/alerts.yml`：控制面宕机、5xx、Outbox failed、工作区 error 告警
- `observability/grafana-dashboard.json`：RPS/工作区/Outbox/模型供应商面板
- `nats/README.md`：3 节点 JetStream、Stream/Consumer、DLQ
- `keycloak/realm-opendream.json`：OIDC realm
- `scripts/onprem/backup-restore-drill.sh`：Postgres + MinIO 恢复演练
- 控制台 `/outbox`：Outbox 失败事件查询/重放

## 当前限制

本地 compose 仍使用 SQLite + 内存 store，**不是 HA**；Postgres/NATS/Vault/Keycloak 适配器尚未全部接入。
本目录是部署模板，接入顺序见 ARCH-V4 §9。
