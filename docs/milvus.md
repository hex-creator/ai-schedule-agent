# 本地 Milvus 开发环境

使用 Docker Desktop 和 Docker Compose 在项目根目录运行 [Milvus Standalone](https://milvus.io/docs/install_standalone-docker-compose.md)。在 Mac 上，建议给 Docker 虚拟机分配至少 4 个 CPU 核心和 8 GB 内存。无需安装 Python、Node.js SDK 或 Embedding 模型。

## 首次启动

1. 启动 Docker Desktop，等待引擎就绪。用 `docker context show` 确认当前连接的是本机。Docker Desktop 在 Mac 上通常使用 `desktop-linux`。
2. 在项目根目录的 `.env` 中设置 `MILVUS_STORAGE_PASSWORD`。首次配置可用 `openssl rand -hex 24` 生成随机值。已有值时保留它。该密码仅用于 Milvus 访问 MinIO。请勿提交 `.env` 或分享完整的 Compose 配置展开结果。
3. 在项目根目录执行以下命令。

```sh
docker compose config --quiet
docker compose up -d --wait --wait-timeout 240
docker compose ps -a
```

`milvus-volume-init` 为 Milvus 数据卷设置权限，成功后以退出码 0 结束。长期运行的 `etcd`、`minio`、`standalone` 应显示为 `healthy`。

## 验证

在 [Milvus WebUI](http://127.0.0.1:9091/webui/) 查看实例、版本和组件状态。也可以在终端检查服务。

```sh
curl -fsS http://127.0.0.1:9091/healthz
curl -fsS -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:19530/v2/vectordb/collections/list
```

新实例的集合列表为空属于正常情况。数据库接口使用 `127.0.0.1:19530`。WebUI 和健康检查使用 `127.0.0.1:9091`。etcd 和 MinIO 只在 Compose 网络内提供服务。本地 Milvus API 未启用身份验证，仅用于虚构数据。

## 日常操作

| 操作 | 命令 |
| --- | --- |
| 查看状态 | `docker compose ps -a` |
| 查看最近日志 | `docker compose logs --tail 60 standalone` |
| 停止容器并保留数据 | `docker compose stop` |
| 重新启动和检查 | `docker compose up -d --wait --wait-timeout 240` |

三个命名卷分别存放 Milvus 数据、etcd 元数据和 MinIO 对象。使用 `docker compose down` 移除容器时会保留命名卷。添加 `-v` 会删除卷及其数据。
