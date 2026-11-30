// choreo-xray-proxy-ws: Express + Xray + cloudflared, for Choreo (Service, REST, port 8080)
// 部署前在 Choreo 里设置环境变量: UUID / ARGO_AUTH / ARGO_DOMAIN / SERVICE_PATH_PREFIX (见 README.md)
// 传输只用 WebSocket (ws), 不用 xhttp: Web Application (choreoapps.dev) 对 WebSocket 返回 403,
// 所以节点要走 Service 的 API 网关 (choreoapis.dev 地址), 在那里 ws 能通。
// 客户端默认走 HTTP/2, 但 Choreo 网关只回 HTTP/1.1, 所以节点里必须带 alpn=http/1.1, 否则连不上。
// Xray 的 web 二进制因为超过 GitHub 网页上传 25MB 限制, 拆成了 web.part00 + web.part01,
// 启动时由下面这段代码拼回 ./web, 所以 package.json 里不要 chmod web。

const fs = require('fs');
const { spawn } = require('child_process');
const express = require('express');

// ---------- 环境变量 ----------
const UUID = process.env.UUID || '11111111-2222-4333-8444-555555555555';
const ARGO_AUTH = process.env.ARGO_AUTH || ''; // Cloudflare Tunnel token, 必填
const ARGO_DOMAIN = process.env.ARGO_DOMAIN || ''; // 例如 cho.example.com, 必填 (Tunnel 域名, 也是 /sub 的 Host 回退值)
// Service 网关的路径前缀, 例如 /hostfree/jiuyao/v1.0; 拼在 WS 路径前面。
// 网关收到 /hostfree/jiuyao/v1.0/vless 这类请求后, 会去掉前缀再转发给后端, 所以 Xray 里还是 /vless。
// 如果直接用 Tunnel 域名打开 /sub (不走网关), 设为空就行。
const SERVICE_PATH_PREFIX = (() => {
  const p = (process.env.SERVICE_PATH_PREFIX || '').trim().replace(/\/+$/, '');
  return p ? (p.startsWith('/') ? p : '/' + p) : '';
})();
const NAME = process.env.NAME || 'Choreo';
const PORT = process.env.SERVER_PORT || process.env.PORT || 3000;
const XRAY_PORT = 8081; // Xray 监听端口, Tunnel 转发到这里; 不要和 Express 的 8080 冲突

if (!ARGO_AUTH) console.error('[warn] ARGO_AUTH is empty: cloudflared will not start. Set it in Choreo Configs.');
if (!ARGO_DOMAIN) console.error('[warn] ARGO_DOMAIN is empty: /sub will have no fallback host. Set it in Choreo Configs.');

// ---------- 1. 把 web.part00 + web.part01 拼回 x86-64 版 Xray ----------
try {
  const p0 = './web.part00', p1 = './web.part01';
  if (fs.existsSync(p0) && fs.existsSync(p1)) {
    const s0 = fs.statSync(p0).size, s1 = fs.statSync(p1).size;
    const need = !fs.existsSync('./web') || fs.statSync('./web').size !== s0 + s1;
    if (need) {
      console.log(`reassembling web: part00=${s0} bytes part01=${s1} bytes`);
      fs.writeFileSync('./web', Buffer.concat([fs.readFileSync(p0), fs.readFileSync(p1)]));
      fs.chmodSync('./web', 0o755);
      console.log(`web reassembled: ${fs.statSync('./web').size} bytes`);
    } else {
      fs.chmodSync('./web', 0o755);
      console.log(`web already exists: ${fs.statSync('./web').size} bytes`);
    }
  } else {
    console.log(`web parts missing: part00 exists=${fs.existsSync(p0)} part01 exists=${fs.existsSync(p1)}`);
  }
} catch (e) {
  console.error(`reassemble web failed: ${e}`);
}

// ---------- 2. 用环境变量里的 UUID 生成 config.json ----------
// 模板在 config.template.json, 里面的 __UUID__ 会被替换成上面的 UUID。
try {
  const tpl = fs.readFileSync('./config.template.json', 'utf-8');
  const cfg = tpl.split('__UUID__').join(UUID).replace('__XRAY_PORT__', String(XRAY_PORT));
  fs.writeFileSync('./config.json', cfg);
  console.log(`config.json generated: xray port=${XRAY_PORT}`);
} catch (e) {
  console.error(`generate config.json failed: ${e}`);
}

// ---------- 3. Express: / 和 /sub ----------
// 节点地址取请求里的 Host 头: 用户从哪个域名打开 /sub, 节点就是那个域名 (Service 网关地址)。
// Host 取不到时回退到 ARGO_DOMAIN。端口固定 443, TLS, 传输 ws, ALPN 强制 http/1.1。
const app = express();
app.get('/', (req, res) => res.send('Hello world!'));

function nodeHost(req) {
  const h = (req.get('host') || '').split(':')[0].trim();
  return h || ARGO_DOMAIN;
}
// 客户端用的 WS 路径, 例如 /hostfree/jiuyao/v1.0/vless?ed=2048 (有前缀) 或 /vless?ed=2048 (无前缀)
function wsPath(p) { return `${SERVICE_PATH_PREFIX}${p}?ed=2048`; }
// vless/trojan 链接里的 path 参数: 斜杠编码成 %2F, ?ed=2048 保持原样 (和原来写法一致)
function encWsPath(p) { return encodeURIComponent(wsPath(p)).replace(/%3F/g, '?').replace(/%3D/g, '='); }

app.get('/sub', (req, res) => {
  const host = nodeHost(req);
  const VMESS = { v: '2', ps: `${NAME}`, add: host, port: '443', id: UUID, aid: '0', scy: 'none', net: 'ws', type: 'none', host: host, path: wsPath('/vmess'), tls: 'tls', sni: host, alpn: 'http/1.1' };
  const vlessURL = `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}&type=ws&host=${host}&path=${encWsPath('/vless')}&alpn=http%2F1.1#${NAME}`;
  const vmessURL = `vmess://${Buffer.from(JSON.stringify(VMESS)).toString('base64')}`;
  const trojanURL = `trojan://${UUID}@${host}:443?security=tls&sni=${host}&type=ws&host=${host}&path=${encWsPath('/trojan')}&alpn=http%2F1.1#${NAME}`;
  const base64Content = Buffer.from(`${vlessURL}\n\n${vmessURL}\n\n${trojanURL}`).toString('base64');
  res.type('text/plain; charset=utf-8').send(base64Content);
});

app.listen(PORT, () => console.log(`App is listening on port ${PORT}!`));

// ---------- 4. 启动进程: 死了 5 秒后自动重启, 日志直接打到 Choreo ----------
function startProcess(name, cmd, args, onReady) {
  console.log(`starting ${name}: ${cmd} ${args.join(' ')}`);
  const child = spawn(cmd, args, { stdio: 'inherit' });
  child.on('error', (err) => console.error(`${name} start error: ${err}`));
  child.on('exit', (code, signal) => {
    console.error(`${name} exited code=${code} signal=${signal}, restarting in 5s`);
    setTimeout(() => startProcess(name, cmd, args, null), 5000);
  });
  if (onReady) setTimeout(onReady, 2000);
  return child;
}

function runWeb() {
  startProcess('web', './web', ['-c', './config.json'], runServer);
}

function runServer() {
  if (!ARGO_AUTH) { console.error('server skipped: ARGO_AUTH is empty'); return; }
  let args;
  if (/^[A-Z0-9a-z=]{120,250}$/.test(ARGO_AUTH)) {
    args = ['tunnel', '--edge-ip-version', 'auto', '--no-autoupdate', '--region', 'us', '--protocol', 'http2', 'run', '--token', ARGO_AUTH];
  } else {
    args = ['tunnel', '--edge-ip-version', 'auto', '--config', 'tunnel.yml', 'run'];
  }
  startProcess('server', './server', args, null);
}

// 先启动 Xray, 2 秒后再启动 cloudflared
runWeb();
