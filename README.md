# choreo-xray-proxy-ws

在 [choreo.dev](https://choreo.dev) 上部署一个 Xray 代理（Service 类型）。Express 提供 `/sub` 订阅，Xray 监听 8081，cloudflared 把 Tunnel 域名转发到 Xray。

## 和旧版的区别（按实测改的）

- **只用 WebSocket（ws），不用 xhttp。** Web Application（choreoapps.dev 地址）对所有 WebSocket 请求返回 403，所以节点必须走 Service 的 API 网关（choreoapis.dev 地址）。
- **ALPN 强制 `http/1.1`。** 客户端默认走 HTTP/2，但 Choreo 网关只回 HTTP/1.1，握手对不上就连不上。三个协议的节点里都带了 `alpn=http/1.1`。
- **`/sub` 按 Host 头动态生成节点。** 从哪个域名打开 `/sub`，节点地址就是那个域名（部署后用 Service 网关地址打开 `/sub`，节点就是网关地址），端口 443，TLS，路径 `/vless`、`/vmess`、`/trojan`。
- 新增环境变量 `SERVICE_PATH_PREFIX`：网关的路径前缀，例如 `/hostfree/jiuyao/v1.0`，拼在 WS 路径前面（网关转发时会去掉这段前缀，Xray 里还是 `/vless`）。不走网关时设为空。

## 文件说明

| 文件 | 说明 |
|---|---|
| `index.js` | 入口：拼 Xray、生成 `config.json`、启动 Xray + cloudflared、提供 `/` 和 `/sub` |
| `config.template.json` | Xray 配置模板，`__UUID__` 由启动时替换成环境变量 `UUID`；入站全是 ws，没有 xhttp |
| `package.json` | 启动命令：`chmod +x server && node index.js`（不要在这里 chmod `web`，`web` 是启动时拼出来的） |
| `server` | cloudflared，x86-64，Choreo 跑在 x86-64 上 |
| `web.part00` / `web.part01` | Xray 26.11.9（x86-64，约 35MB）。GitHub 网页上传单个文件限 25MB，所以拆成两份，启动时拼回 `web` |
| `.choreo/component.yaml` | 告诉 Choreo：Service，REST，端口 8080，公开访问 |
| `openapi.yaml` | 关掉 Choreo 默认的 OAuth2 网关，否则 `/sub` 会报 `900901 Invalid Credentials` |

注意：不要用 ARM 版 Xray（在 Choreo 的 x86-64 上会报 `./web: Syntax error: "(" unexpected`，Xray 根本起不来）。这里的 `web.part00/01` 已经是 x86-64 版。

## 1. 传到 GitHub

新建一个公开或私有仓库，把本项目所有文件都传上去（用网页上传就可以，`web.part00` 和 `web.part01` 各约 17MB，都在 25MB 限制内）。`web` 这个文件不要传，它是启动时生成的。

## 2. 在 Cloudflare 建 Tunnel

1. Cloudflare 后台 → Zero Trust → Networks → Tunnels → 创建一个 Tunnel。
2. Public Hostname：域名填你的域名（例如 `cho.example.com`），Service 填 `http://localhost:8081`。
3. 复制 Tunnel 的 Token（很长一串，以 `eyJ` 开头）。

## 3. 在 Choreo 建 Service 并设环境变量

1. Choreo → Create a New Component → 选 **Service**（不要选 Web Application；选错了类型建完改不了，只能重建）。
2. 连上第 1 步的 GitHub 仓库。
3. Endpoint Details：API Type 选 **REST**，Port 填 **8080**，Base Path `/`，点 Create and Deploy。
4. 在 Service → Development → Configs（或 Environment Variables）里加这几项，设好后重新部署一次：

| 变量名 | 值 |
|---|---|
| `UUID` | 自己生成一个 UUID。`/sub` 和 Xray 共用这一个，改这里就全改了，不用改文件 |
| `ARGO_AUTH` | 第 2 步复制的 Cloudflare Tunnel Token |
| `ARGO_DOMAIN` | 第 2 步填的域名，例如 `cho.example.com`（Tunnel 域名；`/sub` 的 Host 取不到时用它回退） |
| `SERVICE_PATH_PREFIX` | Service 网关的路径前缀，例如 `/hostfree/jiuyao/v1.0`（从 Service 的 Endpoint URL 里抄：域名后面那段）。不走网关时留空 |

可选：`NAME`（节点名字，默认 `Choreo`）。

## 4. 检查并测节点

1. 看 Service 的 Runtime Logs，应该有这几行（按顺序）：

```
reassembling web: part00=17825792 bytes part01=17608828 bytes
web reassembled: 35434620 bytes
config.json generated: xray port=8081
starting web: ./web -c ./config.json
Xray 26.11.9 started
App is listening on port 8080!
starting server: ./server tunnel ... run --token ...
Registered tunnel connection connIndex=0 ...
```

2. 用 Service 的 Endpoint 地址打开 `/sub`，例如：

```
https://<你的 choreoapis.dev 域名>/hostfree/<组件名>/v1.0/sub
```

能返回一串 base64，解出来是 VLESS / VMess / Trojan 三个节点，就说明通了。节点地址是网关域名、端口 443、TLS、传输 ws、ALPN `http/1.1`，路径是前缀加 `/vless`、`/vmess`、`/trojan`。

3. 把节点导入客户端就测，趁 Tunnel 还连着的时候测。**不要用 Web Application（choreoapps.dev）的地址开节点**，那里 WebSocket 会被 403 拦掉。

## 已知问题

- Development 环境的 Pod 可能会被平台停掉（日志里出现 `SIGTERM` / `terminated` / `scaled to 0`），停了 Tunnel 就断开，域名会报 Cloudflare Tunnel 错误 1033，客户端报“基础连接已经关闭”。这时候重新部署一次，等 Tunnel 显示 1 个 replica 就马上测。
- 只留一个环境在跑，不要 Development 和 Production 同时跑同一份代码、同一个 Tunnel Token，会互相抢。
