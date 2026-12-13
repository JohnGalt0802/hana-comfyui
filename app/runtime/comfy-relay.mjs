#!/usr/bin/env node
// runtime/comfy-relay.mjs — Hana-ComfyUI 受管中继（Node 单文件，无第三方依赖）· v0.5
// ─────────────────────────────────────────────────────────────────────────────
// 干什么：把宿主受管服务代理（/api/apps/comfyui-hana/routes/_runtime/<runtimeId>/…）
//         转发来的请求，HTTP/WS 全量反代到本机 ComfyUI（默认 127.0.0.1:8188）。
// 业务面（/_relay/*，只读为主；管理端点需 x-comfy-relay-key）：
//   GET  /_relay/status            聚合状态（后端可达性、队列、请求计数、事件订阅、日志文件；
//                                  后端不可达时附 env：本机 ComfyUI 安装探测）
//   GET  /_relay/backend/stuck     8188 占用诊断（free / live / stuck / foreign / unknown-owner + 建议动作；只读，不需 controlKey）
//                                  recommendation：start / stop / kill-stuck / manual / none；unknown-owner = 有监听但定位不到 pid（交人工）
//   POST /_relay/backend/kill-stuck 清理僵死进程（{port?, dryRun?, source?}；需 controlKey；非 ComfyUI 的监听者不杀）
//   GET  /_relay/prompts           进度事件缓存（订阅后端 /ws 得来）：active + recent
//   GET  /_relay/prompts/<id>      单个 prompt 的事件记录
//   GET  /_relay/history?id=&max=  历史摘要（裁剪版：status/error/outputs，避免全量历史体积）
//   GET  /_relay/queue-detail      /queue 详情（running/pending 的 prompt_id 列表 + known；与 probeQueue 同缓存）
//   GET  /_relay/metrics           主机指标（GPU / CPU / 内存；GPU 走 nvidia-smi 定时缓存）
//   GET  /_relay/drives            安装位置候选（各盘剩余空间/可写性 + 推荐 <盘>:\ComfyUI）
//   GET/POST /_relay/custom-roots  App 推送的自定义安装位置（POST 需 controlKey）
//   GET/POST /_relay/preview-config 出图实时预览配置（{enabled, method}；POST 需 controlKey）
//   GET/POST /_relay/launch-config  启动参数配置（{extraArgs, env}；POST 需 controlKey；校验失败 400 不落盘）
//   POST /_relay/fs/stat           文件 stat（本机路径；{path}）
//   POST /_relay/fs/read           读取文本/二进制（{path, encoding, maxBytes}，上限 8 MiB）
//   POST /_relay/fs/write          写入文本（{path, text}，上限 16 MiB；原子写 .tmp→rename；app 沙箱外的落盘代做）
//   POST /_relay/upload            读取本机图片并 multipart 上传到后端 /upload/image
//                                  （{path, subfolder?, type?, overwrite?}）
//   POST /_relay/validate         校验工作流（{path | template | workflow, options?}；三选一；需 controlKey）
//                                 → T2 validateWorkflow 的结构化结果（ok/format/errors/warnings/stats/source）
//   POST /_relay/node-deps        缺包诊断（{classes:[..]} 或 {workflow:{path|template|object}}；需 controlKey）
//                                 → 未知类名（不在 object_info）反查映射表 → 三态摘要（未装/装了没加载/查不到）；不实现自动安装
//   POST /_relay/submit-file      读本机工作流文件（或 userdata 模板）→ UI→API 转换 → 注入 inputs
//                                  → 提交后端 /prompt，返回 {prompt_id, source, nodeCount, applied}
//                                  （{path | template, inputs?, front?}；需 controlKey）
//   GET  /_relay/theme             宿主主题写入状态（跨源主题跟随，见「主题同步」区）
//   GET  /_relay/update            ComfyUI 本体更新检查（git fetch + 比较，带 TTL 缓存）
//   POST /_relay/update            执行更新（{op:"check"|"apply"}；apply 后台跑，需 controlKey）
//   GET  /_relay/update/status     更新进度（阶段 / 步骤 / 日志尾）
//   GET  /_relay/templates        官方模板库检索（?q=&task=&model=&mediaType=&tag=&recommend=&limit=&offset=&refresh=1；缓存 24h，带 If-None-Match；
//                                 refresh=1 走 stale-while-revalidate：立刻回当前缓存 + 后台单飞强刷，响应带 refreshing）
//   POST /_relay/template-fetch   拉取指定模板落盘（{name, target:"hub"|"tmp"}；需 controlKey；只报缺哪些模型，不下载权重）
  //   POST /_relay/bridge           画布桥（只读阶段）：{op,args} → ComfyUI 内 hana_bridge 扩展执行
  //                                 （需 controlKey；token 读 custom_nodes/hana_bridge/.token）
  //                                 op=canvas.queue 时中继额外注入 args.clientId（本中继的 config.clientId）
  //                                 与 args.previewMethod（preview-config 开启时的档位）：前端自己发的 /prompt
  //                                 才能用中继的 clientId，实时预览帧才会回到中继的 /ws（issue #1）
//
// OpenAI 兼容网关（2026-11-02，另起一只 http server，默认 127.0.0.1:8790，config.llmGatewayPort 可覆盖）：
//   GET  /healthz                  免鉴权探活（workerOnline / models 条数）
//   GET  /v1/models                需 Bearer token；App 经 /_relay/llm/config 下发的目录缓存
//   POST /v1/chat/completions      需 Bearer token；生成 job 入队，stream 走 SSE，非 stream 挂起等结果
//   POST /_relay/llm/config        App 下发 {token, models, defaultModel}（需 controlKey）
//   GET  /_relay/llm/jobs?wait=ms  App 长轮询取 job（同一 job 只取一次；无 job 超时 204；需 controlKey）
//   POST /_relay/llm/jobs/:id/event App 回填增量 {type:text-delta|reasoning-delta|error, ...}（需 controlKey）
//   POST /_relay/llm/jobs/:id/done  App 收尾 {ok:true,text}|{ok:false,error}（需 controlKey）
//   —— 以上 4 条 App 桥路由与其它 /_relay 控制面同口径，均校验 controlKey（x-comfy-relay-key），
//   失败 403；实际由主中继 server 承载（App 经 ctx.runtime.fetch 只能到 service 端口，到不了 8790），
//   8790 网关的 route 守卫只放行对外 OpenAI 面，对桥路由回 404。共用同一 handler 与同一队列。
//   job 30s 无任何回填超时：stream 发 error 事件后 [DONE]，非 stream 504。
//
// 启动方式：
//   受管模式（生产）：node comfy-relay.mjs <runtime-config.json>
//     —— 由 App 的 ctx.runtime.start({runtime:"node", service:{port,readyMarker}}) 拉起；
//        配置 0600，启动时读取后立即自删；就绪标记独占一行写 stdout（宿主按整行匹配）。
//   standalone（本地测试）：node comfy-relay.mjs --standalone --port 39123 --backend 127.0.0.1:8188
//     可选：--ready-marker <文本>、--require-backend、--log-file <路径>、
//           --control-key <密钥>（≥16 字符）、--comfy-base <ComfyUI 根>、--help
//  鉴权（2026-12-14 起 fail-closed）：/_relay/* 管理端点无 controlKey 时一律 403；
//     要无鉴权跑只能显式加 --allow-no-control-key（本机调试口，默认关）。
//  诊断：node comfy-relay.mjs --probe-env（打印本机安装探测 JSON 后退出）
//
// 退出码：0 OK / 1 INTERNAL / 2 BACKEND_UNREACHABLE（requireBackend 时）/ 3 USAGE / 7 PORT
// 日志：请求与信息走 stdout（宿主受管 runtime 捕获）；warn/error 走 stderr；
//       配置了 logFile 时同步落盘（启动时 >5MiB 滚动到 <logFile>.1）。
//
// ── 路径口径（宿主段已实测：宿主在转发前剥离前缀与 _surface 凭证段）────────────────
// 中继收到的应是干净目标路径（如 /api/queue、/ws）；防御性清理保留为保险：
//   · 路径开头的 /_surface/<票据>/ 段    · 查询串里的 appSurfaceSession
// 上游请求一律以"服务端转发"语义发出——不携带 Origin / Sec-Fetch-*；Host 重写为后端 authority。
// ─────────────────────────────────────────────────────────────────────────────
import http from "node:http";
import net from "node:net";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { accessSync, appendFileSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { execFile, spawn, spawnSync } from "node:child_process";
import { cpus as osCpus, freemem, homedir, platform as osPlatform, release as osRelease, tmpdir, totalmem } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { isPlainObject, convertUiToApi, applyInputs } from "../lib/workflow-tools.mjs";
// 节点适配档案加载（2026-10-30）：内置 <app>/lib/node-adapters + <appDataDir>/node-adapters（用户覆盖内置）。
// 中继没有 sdk.dataDir：app-data 根目录由运行时配置的 appDataDir 传入（兼容旧配置：缺字段则只加载内置）。
import { loadNodeAdapters } from "../lib/node-adapter-store.mjs";
import { writeFileAtomic } from "../workflow-file.mjs"; // 原子写共享实现（T-fs 修复：中继代 app 落盘）
import { handleHistoryCommit } from "./history-commit.mjs"; // 画布提交快照落盘（P1-B1，纯逻辑模块；中继只做路由接线）
import { validateWorkflow } from "../lib/validate-workflow.mjs"; // 提交前校验内核（T2，纯函数；/_relay/validate 用）
import { buildCatalog, searchCatalog, compareVersion, collectRequiredModels, diffModels, runnableCheck } from "../lib/template-hub.mjs"; // 模板库内核（T5，纯函数；/_relay/templates 与 /_relay/template-fetch 用）
import { buildReverseIndex, resolveMissing, summarize, normalizeRepo } from "../lib/node-deps.mjs"; // 缺包诊断内核（T8，纯函数；/_relay/node-deps 用）

// ── 退出码 ──────────────────────────────────────────────────────────────────
const EXIT = Object.freeze({ OK: 0, INTERNAL: 1, BACKEND: 2, USAGE: 3, PORT: 7 });

// ── 常量 ────────────────────────────────────────────────────────────────────
const PROBE_INTERVAL_MS = 5_000;   // 后端被动探测节拍
// 探测超时（2026-09-29 修复）：3s→5s。"生图中假性不可达"事件中，后端在重负载下
// /system_stats 迟滞为 3–9s 量级；5s 可直接吞掉 3–5s 档、配合「连续 2 次」去抖后需
// ~10s 以上持续迟滞才翻转；连接拒绝类（真宕机）仍单次即报，不受影响。
const PROBE_TIMEOUT_MS = 5_000;
// 「慢」类失败（超时）连续 N 次才翻「不可达」；「死」类（拒绝/重置等）单次即翻。
const PROBE_SLOW_FAIL_THRESHOLD = 2;
// 近期探测耗时（ms）保留条数（供 /_relay/status 观测）。
const PROBE_RECENT_MAX = 20;
const QUEUE_CACHE_MS = 1_000;
const WS_HANDSHAKE_TIMEOUT_MS = 10_000;
const WS_RETRY_MS = 2_000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const PROMPT_MAX_RECORDS = 300;    // 事件缓存上限（条）
const PROMPT_KEEP_TERMINAL_MS = 30 * 60 * 1000;
const FS_READ_MAX_BYTES = 8 * 1024 * 1024;
const FS_WRITE_MAX_BYTES = 16 * 1024 * 1024; // fs/write 内容上限（工作流文件通常 <200KB；防呆）
const GPU_CACHE_MS = 4_000;        // nvidia-smi 采集缓存（子进程开销大，别按请求频率跑）
const CPU_SAMPLE_MS = 1_500;       // CPU 采样节拍（按间隔算 delta，与客户端无关）
const UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
const SUBMIT_FILE_MAX_BYTES = 64 * 1024 * 1024;  // submit-file 工作流读入上限（理智保护）
const JSON_BODY_MAX_BYTES = 256 * 1024;
const PREVIEW_MAX_FRAMES = 16;             // 预览帧环形上限（条/记录）
const PREVIEW_MAX_FRAME_BYTES = 512 * 1024; // 单帧上限（超过即丢弃，防内存膨胀）
const TRACKED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
// 逐跳头（RFC 7230）：不向下游/上游透传
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);
// 服务端转发语义下剔除的浏览器语义头
const BROWSER_ONLY = new Set(["origin"]);
const CREDENTIAL_QUERY_KEYS = new Set(["appSurfaceSession"]);
const MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff",
};

// ── 日志 ────────────────────────────────────────────────────────────────────
let logFilePath = null;
function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
function logLine(stream, level, text) {
  for (const line of String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    if (line.trim().length === 0) continue;
    const out = `[comfy-relay] [${ts()}] [${level}] ${line.trimEnd()}\n`;
    stream.write(out);
    if (logFilePath) {
      try { appendFileSync(logFilePath, out); } catch { /* 落盘失败不影响主流程 */ }
    }
  }
}
const log = (...a) => logLine(process.stdout, "info", a.map(String).join(" "));
const warn = (...a) => logLine(process.stderr, "warn", a.map(String).join(" "));
const logErr = (...a) => logLine(process.stderr, "error", a.map(String).join(" "));

// 节点适配档案（2026-10-30）：用户目录 = <appDataDir>/node-adapters（同名 nodeType 覆盖内置）。
// 加载失败或返回空对象 → {}，convertUiToApi 的第三参等效于不传，行为与接线前一致。
async function nodeAdaptersForConvert() {
  try {
    const root = config && typeof config.appDataDir === "string" ? config.appDataDir : "";
    return await loadNodeAdapters({ userDir: root ? join(root, "node-adapters") : null, warn });
  } catch (e) {
    warn(`节点适配档案加载失败（按无档案处理）：${(e && e.message) || e}`);
    return {};
  }
}

function initLogFile(path) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size > LOG_MAX_BYTES) {
      try { rmSync(`${path}.1`, { force: true }); } catch { /* 忽略 */ }
      renameSync(path, `${path}.1`);
    }
    logFilePath = path;
    return true;
  } catch (e) {
    warn(`日志文件初始化失败（仅保留 stdout/stderr）：${(e && e.message) || e}`);
    return false;
  }
}

// ── 统计 ────────────────────────────────────────────────────────────────────
const stats = {
  startedAtMs: Date.now(),
  total: 0,
  byMethod: Object.create(null),
  errors: 0,
  active: 0,
  ws: 0,
  wsActive: 0,
};

const backend = {
  host: "127.0.0.1",
  port: 8188,
  reachable: false,
  checkedAt: 0,
  lastError: null,
  system: null,
  probeInFlight: false,   // 探测防重入（超时 5s ≥ 节拍 5s，避免叠加）
  probeSlowStreak: 0,     // 「慢」类失败（超时）连续计数（成功清零）
  probeRecentMs: [],      // 近期探测耗时（ms，含失败），上限 PROBE_RECENT_MAX
};
let queueInfo = null;
let queueAt = 0;
// /queue 详情（issue #2 P3-c）：只增不改——queueInfo 的 {running,pending} 数量语义保持不变（有其它消费方）。
// queueDetail 保留 prompt_id 列表，供 App 判定「这个 prompt 到底在不在跑」。
let queueDetail = null; // { running: string[], pending: string[], at: number }
// 详情超过该时长未刷新即视为「探测不可用」（known=false）：宁可不断言，也不拿旧快照误判。
// 取 5s（≥ 探测节拍 5s / 缓存 1s）：后端不可达时不刷新，5s 内就自动降为 known=false；
// 反之若真在跑图，reachable 仍为 true（探测超时已去抖），probeQueue 会持续刷新，不会误降。
const QUEUE_DETAIL_MAX_AGE_MS = 5_000;
let config = null;
let servingPort = null;

// ── 参数 / 配置 ─────────────────────────────────────────────────────────────
const USAGE = `用法：
  node comfy-relay.mjs <runtime-config.json>          受管模式（由 Hana ctx.runtime.start 拉起）
  node comfy-relay.mjs --standalone --port <端口> --backend <host:端口>
                                                      本地测试模式
选项：
  --ready-marker <文本>   受管模式下由配置提供；standalone 默认 COMFY_RELAY_READY:<port>
  --require-backend       启动时后端不可达则退出码 2（默认关闭：attach 模式下后端可后起）
  --log-file <路径>       追加写日志文件（启动时 >5MiB 滚动为 <路径>.1）
  --control-key <密钥>    /_relay/* 管理端点密钥（≥16 字符）；受管模式由配置提供
  --allow-no-control-key  显式关闭管理端点鉴权（仅本机调试用；不加则无密钥一律 403）
  --comfy-base <路径>     ComfyUI 安装根（可选；不传则由本机安装探测自动识别）
  --client-id <id>        后端 /ws 订阅与提交共用的 clientId（默认 comfyui-relay）
  --probe-env             打印本机 ComfyUI 安装探测结果（JSON）后退出（诊断用）
  --help                  显示本帮助`;

function usageExit(text) {
  if (text) logErr(text);
  process.stderr.write(USAGE + "\n");
  process.exit(EXIT.USAGE);
}

function parseBackendAddress(text) {
  const m = /^([A-Za-z0-9.:[\]_-]+):(\d{1,5})$/.exec(String(text || "").trim());
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

function validateConfig(raw, sourceLabel) {
  const out = {
    mode: "managed",
    port: 0,
    backend: { host: "127.0.0.1", port: 8188 },
    readyMarker: "",
    requireBackend: false,
    logRequests: true,
    upstreamTimeoutMs: 0,
    backendWaitMs: 8_000,
    logFile: null,
    controlKey: null,
    allowNoControlKey: false,
    comfyBase: null,
    clientId: "comfyui-relay-" + randomBytes(4).toString("hex"),
    appDataDir: null,
    llmGatewayPort: 8790,
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${sourceLabel}: 配置必须是 JSON 对象`);
  }
  if (typeof raw.mode === "string" && raw.mode === "standalone") out.mode = "standalone";
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`${sourceLabel}: port 必须是 0..65535 的整数`);
  out.port = port;
  if (raw.backend && typeof raw.backend === "object") {
    const host = String(raw.backend.host || "").trim();
    const bport = Number(raw.backend.port);
    if (!host) throw new Error(`${sourceLabel}: backend.host 必填`);
    if (!Number.isInteger(bport) || bport < 1 || bport > 65535) throw new Error(`${sourceLabel}: backend.port 必须是 1..65535 的整数`);
    out.backend = { host, port: bport };
  }
  if (typeof raw.readyMarker === "string" && raw.readyMarker.length > 0) {
    if (/[\r\n]/.test(raw.readyMarker)) throw new Error(`${sourceLabel}: readyMarker 不能含换行`);
    out.readyMarker = raw.readyMarker;
  }
  if (typeof raw.requireBackend === "boolean") out.requireBackend = raw.requireBackend;
  if (typeof raw.logRequests === "boolean") out.logRequests = raw.logRequests;
  if (typeof raw.upstreamTimeoutMs === "number" && Number.isFinite(raw.upstreamTimeoutMs) && raw.upstreamTimeoutMs > 0) {
    out.upstreamTimeoutMs = Math.round(raw.upstreamTimeoutMs);
  }
  if (typeof raw.backendWaitMs === "number" && Number.isFinite(raw.backendWaitMs) && raw.backendWaitMs > 0) {
    out.backendWaitMs = Math.round(raw.backendWaitMs);
  }
  if (typeof raw.logFile === "string" && raw.logFile.trim()) out.logFile = raw.logFile.trim();
  if (typeof raw.controlKey === "string" && raw.controlKey.length >= 16) out.controlKey = raw.controlKey;
  // 无鉴权调试口（2026-12-14）：只有显式 true 才认，缺省/其他值一律 false（fail-closed）。
  if (raw.allowNoControlKey === true) out.allowNoControlKey = true;
  if (typeof raw.comfyBase === "string" && raw.comfyBase.trim()) out.comfyBase = raw.comfyBase.trim();
  if (typeof raw.clientId === "string" && raw.clientId.trim()) out.clientId = raw.clientId.trim();
  // app-data 根目录（2026-10-30）：仅用于定位节点适配档案目录 <appDataDir>/node-adapters
  if (typeof raw.appDataDir === "string" && raw.appDataDir.trim()) out.appDataDir = raw.appDataDir.trim();
  // LLM 网关端口（2026-11-02）：默认 8790；App 经 /_relay/llm/config 下发 token 与模型目录
  const gwPort = Number(raw.llmGatewayPort);
  if (raw.llmGatewayPort !== undefined && (!Number.isInteger(gwPort) || gwPort < 1 || gwPort > 65535)) {
    throw new Error(`${sourceLabel}: llmGatewayPort 必须是 1..65535 的整数`);
  }
  if (Number.isInteger(gwPort) && gwPort > 0) out.llmGatewayPort = gwPort;
  return out;
}

function loadConfig(argv) {
  if (argv.includes("--help") || argv.includes("-h")) usageExit();
  const standalone = argv.includes("--standalone");
  const getFlag = (name) => {
    const i = argv.indexOf(name);
    if (i < 0) return null;
    return argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  if (!standalone) {
    const path = argv.find((a) => !a.startsWith("-"));
    if (!path) usageExit("缺少运行时配置文件路径（或使用 --standalone）");
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw Object.assign(new Error(`读取运行时配置失败：${(e && e.message) || e}`), { usage: true });
    }
    // 读取后立即自删（配置里含端口/密钥；不留在盘上）
    try { rmSync(path, { force: true }); } catch { /* 忽略 */ }
    const cfg = validateConfig(raw, "runtime-config");
    cfg.mode = "managed";
    return cfg;
  }
  // standalone
  const raw = {
    mode: "standalone",
    port: 0,
    backend: { host: "127.0.0.1", port: 8188 },
    requireBackend: argv.includes("--require-backend"),
    logRequests: true,
    // 调试口：显式 --allow-no-control-key 才关闭管理端点鉴权；默认 fail-closed
    allowNoControlKey: argv.includes("--allow-no-control-key"),
  };
  const portText = getFlag("--port");
  if (portText !== null) {
    const p = Number(portText);
    if (!Number.isInteger(p) || p < 0 || p > 65535) usageExit(`--port 非法：${portText}`);
    raw.port = p;
  }
  const backendText = getFlag("--backend");
  if (backendText) {
    const addr = parseBackendAddress(backendText);
    if (!addr) usageExit(`--backend 非法（应为 host:port）：${backendText}`);
    raw.backend = addr;
  }
  const marker = getFlag("--ready-marker");
  if (marker) raw.readyMarker = marker;
  const logFile = getFlag("--log-file");
  if (logFile) raw.logFile = logFile;
  const controlKey = getFlag("--control-key");
  if (controlKey) raw.controlKey = controlKey;
  // 安全（2026-10-21）：显式传了 --control-key 但不合法时必须硬失败。
  // 原行为：validateConfig 里 <16 字符直接静默丢弃 → config.controlKey=undefined
  //        → 旧 controlOk() 的「未配置密钥就开放」分支放行 → 整个 /_relay/* 变成无鉴权。
  // 后果：传错密钥 = 把管理端点（含 backend/stop）裸露给任何人。
  // 实测事故：测试传 --control-key testkey123（10 字符）导致本机 ComfyUI 被误杀。
  // 2026-12-14：controlOk 已改 fail-closed（无密钥即拒绝），即便密钥被丢弃也不会再开放；
  //   这里仍保持硬失败——静默降级会让调用方误以为自己已带鉴权。
  if (controlKey && String(controlKey).length < 16) {
    console.error(`[comfy-relay] --control-key 太短（${String(controlKey).length} 字符，需 ≥16）。`);
    console.error("[comfy-relay] 拒绝启动：密钥不合法时不会退化成无鉴权，但也不该让调用方误以为已启用鉴权。");
    console.error("[comfy-relay] 请传入长度足够的密钥；本机无鉴权调试请改用 --allow-no-control-key。");
    process.exit(2);
  }
  const comfyBase = getFlag("--comfy-base");
  if (comfyBase) raw.comfyBase = comfyBase;
  const clientId = getFlag("--client-id");
  if (clientId) raw.clientId = clientId;
  const cfg = validateConfig(raw, "standalone");
  cfg.mode = "standalone";
  return cfg;
}

// ── 路径防御性清理 ──────────────────────────────────────────────────────────
let stripSurfaceCount = 0;
let stripQueryCount = 0;

function sanitizeTarget(rawUrl) {
  let rest = String(rawUrl || "/").replace(/[\r\n\u0000]/g, "");
  let query = "";
  const qi = rest.indexOf("?");
  if (qi >= 0) {
    query = rest.slice(qi + 1);
    rest = rest.slice(0, qi);
  }
  // 1) /_surface/<票据>/ 段
  const SURFACE = "/_surface/";
  if (rest.startsWith(SURFACE)) {
    const tail = rest.slice(SURFACE.length);
    const slash = tail.indexOf("/");
    const token = slash >= 0 ? tail.slice(0, slash) : tail;
    if (token) {
      rest = slash >= 0 ? tail.slice(slash) : "/";
      stripSurfaceCount += 1;
      if (stripSurfaceCount <= 3) warn(`收到未剥离的 /_surface/ 凭证段，已防御性清理（第 ${stripSurfaceCount} 次）：${key2(rawUrl)}`);
    }
  }
  // 2) 凭证查询参数
  if (query) {
    let hit = false;
    const kept = [];
    for (const seg of query.split("&")) {
      const key = seg.split("=", 1)[0];
      if (CREDENTIAL_QUERY_KEYS.has(key)) { hit = true; continue; }
      kept.push(seg);
    }
    if (hit) {
      query = kept.join("&");
      stripQueryCount += 1;
      if (stripQueryCount <= 3) warn(`收到凭证查询参数，已防御性清理（第 ${stripQueryCount} 次）：${key2(rawUrl)}`);
    }
  }
  return rest + (query ? `?${query}` : "");
}
function key2(u) {
  return String(u)
    .replace(/(\/_surface\/)[^/?&]+/gi, "$1<redacted>")
    .replace(/(appSurfaceSession=)[^&]*/gi, "$1<redacted>");
}

// ── 头处理 ─────────────────────────────────────────────────────────────────
function filterHeaders(rawHeaders, { forUpgrade = false, backendHost, backendPort } = {}) {
  const out = Object.create(null);
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i]);
    const value = rawHeaders[i + 1];
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (lower === "host") continue; // 重写为后端 authority
    if (BROWSER_ONLY.has(lower)) continue; // Origin 不转发
    if (lower.startsWith("sec-fetch-")) continue; // 浏览器跨站保护头不转发
    if (!forUpgrade && HOP_BY_HOP.has(lower)) continue; // upgrade 握手需要 connection/upgrade
    if (out[lower] !== undefined) {
      out[lower] = Array.isArray(out[lower]) ? [...out[lower], value] : [out[lower], value];
    } else {
      out[lower] = value;
    }
  }
  out.host = `${backendHost}:${backendPort}`;
  return out;
}

function copyResponseHeaders(rawHeaders) {
  const out = Object.create(null);
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i]);
    const value = rawHeaders[i + 1];
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (out[lower] !== undefined) {
      out[lower] = Array.isArray(out[lower]) ? [...out[lower], value] : [out[lower], value];
    } else {
      out[lower] = value;
    }
  }
  return out;
}

// ── 后端探测 / 状态聚合 ────────────────────────────────────────────────────
// 探测失败分类（2026-09-29 修复）：区分「慢」与「死」两类。
//   "slow" = 超时（后端忙/迟滞）——允许单次误超时，连续 PROBE_SLOW_FAIL_THRESHOLD 次才翻「不可达」；
//   "dead" = 连接拒绝/重置/其它网络错/HTTP 非 2xx——立即翻（保持原行为，真宕机不迟报）。
function classifyProbeError(e) {
  if (e && e.name === "TimeoutError") return "slow";
  return "dead";
}

function recordProbeLatency(ms) {
  backend.probeRecentMs.push(ms);
  if (backend.probeRecentMs.length > PROBE_RECENT_MAX) backend.probeRecentMs.shift();
}

function markBackendDown(errText) {
  const was = backend.reachable;
  backend.reachable = false;
  backend.lastError = errText;
  backend.checkedAt = Date.now();
  if (was) warn(`后端 ${backend.host}:${backend.port} 转为不可达：${errText}`);
}

async function probeBackend() {
  if (backend.probeInFlight) return; // 防重入：上一条探测未完成时跳过本轮
  backend.probeInFlight = true;
  const startedMs = Date.now();
  try {
    const res = await fetch(`http://${backend.host}:${backend.port}/system_stats`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      backend.probeSlowStreak = 0;
      markBackendDown(`/system_stats HTTP ${res.status}`);
      return;
    }
    const data = await res.json().catch(() => null);
    const was = backend.reachable;
    backend.reachable = true;
    backend.lastError = null;
    backend.checkedAt = Date.now();
    backend.probeSlowStreak = 0;
    backend.system = data && typeof data === "object" ? extractSystem(data) : null;
    if (!was) log(`后端 ${backend.host}:${backend.port} 可达（ComfyUI ${backend.system?.comfyui_version || "?"}）`);
    if (backendProc.starting) { backendProc.starting = false; saveBackendState(); }
    if (startInFlight) startInFlight = null;
  } catch (e) {
    if (classifyProbeError(e) === "slow") {
      backend.probeSlowStreak += 1;
      if (backend.reachable && backend.probeSlowStreak >= PROBE_SLOW_FAIL_THRESHOLD) {
        markBackendDown(`探测超时（连续 ${backend.probeSlowStreak} 次）`);
      } else {
        backend.checkedAt = Date.now(); // 未达阈值：不翻状态（单次超时属负载抖动）
      }
    } else {
      backend.probeSlowStreak = 0;
      markBackendDown(String((e && e.message) || e));
    }
  } finally {
    backend.probeInFlight = false;
    recordProbeLatency(Date.now() - startedMs);
  }
}

// /system_stats 形状（0.37.0 实测）：system.{comfyui_version, required_frontend_version, python_version,
// comfy_package_versions:[{name:"comfyui-frontend-package",installed,required}]}；取前端包已装版本。
function extractSystem(data) {
  const s = data && data.system && typeof data.system === "object" ? data.system : {};
  let installedFrontend = null;
  if (Array.isArray(s.comfy_package_versions)) {
    const row = s.comfy_package_versions.find((p) => p && String(p.name || "").includes("frontend"));
    if (row && row.installed !== undefined) installedFrontend = row.installed;
  }
  return {
    comfyui_version: s.comfyui_version !== undefined ? s.comfyui_version : null,
    python_version: s.python_version !== undefined ? s.python_version : null,
    required_frontend_version: s.required_frontend_version !== undefined ? s.required_frontend_version : null,
    installed_frontend_version: installedFrontend,
    deploy_environment: s.deploy_environment !== undefined ? s.deploy_environment : null,
    devices: Array.isArray(data.devices)
      ? data.devices.map((d) => ({
          name: d && d.name !== undefined ? d.name : null,
          vram_total: d && d.vram_total !== undefined ? d.vram_total : null,
          vram_free: d && d.vram_free !== undefined ? d.vram_free : null,
        }))
      : null,
  };
}

// ── 本机安装探测（环境引导用）───────────────────────────────────────────────
// 目标：区分「装了但没跑」与「可能没装」，供 App / 壳页给出对应引导文案。
// 策略：有限候选路径 + 指纹判定，绝不做全盘扫描；结果按 TTL 缓存（同步、廉价）。
const ENV_PROBE_TTL_MS = 15_000;
const envProbe = { at: 0, result: null };
let customRoots = []; // App 推送的自定义安装位置（优先于常见路径检查）

// 出图实时预览配置（内存 + 落盘；POST /_relay/preview-config 推送，见 previewCfgPath）。
// 默认关闭：关闭时提交不带 extra_data，行为与既有完全一致（零开销）。
let previewCfg = { enabled: false, method: null }; // method: "latent2rgb" | "taesd" | null

// 归一化预览配置：method 仅接受两级档位，非法值→关。enabled 且 method 为空则视为关。
function normalizePreviewCfg(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const method = src.method === "latent2rgb" || src.method === "taesd" ? src.method : null;
  return { enabled: src.enabled === true && !!method, method };
}

// ── 启动参数配置（issue #2 P1：额外启动参数 + 启动前环境变量）────────────────────
// 为什么需要：用户往往已有自己的 bat（带 --windows-standalone-build、代理环境变量）。
//   App「启动服务」自己生成启动器，拿不到这些配置 → 同一个 ComfyUI 两边行为不一致
//   （v0.40+ 少了 standalone 参数就连带关掉 assets 系统；缺 HTTP(S)_PROXY 则 Manager 装节点/下模型失败）。
// 形态选择：env 的规范形态是 [{k,v}] 数组（落盘 / 传输都是它）。
//   也接受 "KEY=VALUE\nKEY2=VALUE2" 文本作为输入，解析后立刻归一成数组——
//   VALUE 里常带 `=`（代理 URL 带查询串、密码含 `=`），文本形态只能约定「首个 = 切分」才无歧义；
//   数组形态没有这个问题，所以内部一律用数组。
// 口径：校验只做「拒绝」，不做转义。转义规则写错会把整条命令行连日志重定向一起弄坏。
let launchCfg = { extraArgs: "", env: [] };
const LAUNCH_ENV_MAX_ITEMS = 32;
const LAUNCH_EXTRAARGS_MAX = 800;
const LAUNCH_ENV_VALUE_MAX = 512;
const LAUNCH_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// .cmd 里会破坏语句的字符：换行、重定向/管道/连接、转义符、延迟展开与变量展开
const LAUNCH_EXTRAARGS_BAD_RE = /[\r\n<>&|^`%!]/;
// set "K=V" 行里被 cmd 展开或提前闭合引号的字符
const LAUNCH_ENV_BAD_RE = /[\r\n%!"]/;
// App 自己决定的参数：覆盖会把服务起到别的端口/地址上，UI 与中继就对不上了
const LAUNCH_RESERVED_ARG_RE = /(^|\s)"?--(?:port|listen)(?=[="\s]|$)/i;

// env 输入归一化：数组原样返回；文本按首个 = 切分。抛错由 validateLaunchConfig 统一转成 error。
function normalizeLaunchEnvInput(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const items = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const eq = line.indexOf("=");
      if (eq < 0) throw new Error(`环境变量第 ${i + 1} 行：缺少「=」，应写成 KEY=VALUE`);
      items.push({ k: line.slice(0, eq).trim(), v: line.slice(eq + 1).trim() });
    }
    return items;
  }
  throw new Error("env 必须是 [{k,v}] 数组，或 KEY=VALUE 多行文本");
}

// 校验 + 归一化启动配置。返回 {ok:true, cfg} 或 {ok:false, error}（error 逐项指名，不静默丢弃）。
function validateLaunchConfig(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const extraRaw = src.extraArgs === undefined || src.extraArgs === null ? "" : src.extraArgs;
  if (typeof extraRaw !== "string") return { ok: false, error: "额外启动参数：必须是字符串" };
  const extraArgs = extraRaw.trim();
  if (extraArgs.length > LAUNCH_EXTRAARGS_MAX) {
    return { ok: false, error: `额外启动参数：超长（${extraArgs.length} 字符，上限 ${LAUNCH_EXTRAARGS_MAX}）` };
  }
  const badArg = LAUNCH_EXTRAARGS_BAD_RE.exec(extraArgs);
  if (badArg) {
    const ch = badArg[0] === "\r" ? "\\r" : badArg[0] === "\n" ? "\\n" : badArg[0];
    return { ok: false, error: `额外启动参数：不允许字符「${ch}」（.cmd 里会被解释成命令分隔/重定向/转义，App 不做转义）` };
  }
  if (((extraArgs.match(/"/g) || []).length) % 2 === 1) {
    return { ok: false, error: "额外启动参数：双引号必须成对（落单的双引号会让整条命令行错位）" };
  }
  const reserved = LAUNCH_RESERVED_ARG_RE.exec(extraArgs);
  if (reserved) {
    return { ok: false, error: `额外启动参数：不允许 ${reserved[0].trim()}（监听地址与端口由 App 决定，覆盖会连错端口）` };
  }

  let items;
  try { items = normalizeLaunchEnvInput(src.env); }
  catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  if (items.length > LAUNCH_ENV_MAX_ITEMS) {
    return { ok: false, error: `环境变量：共 ${items.length} 项，上限 ${LAUNCH_ENV_MAX_ITEMS} 项` };
  }
  const seen = new Map();
  const env = [];
  for (let i = 0; i < items.length; i++) {
    const n = i + 1;
    const it = items[i];
    if (!it || typeof it !== "object" || Array.isArray(it)) {
      return { ok: false, error: `环境变量第 ${n} 项：应为 {k, v} 对象，收到 ${it === null ? "null" : typeof it}` };
    }
    const k = typeof it.k === "string" ? it.k.trim() : "";
    if (!k) return { ok: false, error: `环境变量第 ${n} 项：KEY 为空` };
    if (!LAUNCH_ENV_KEY_RE.test(k)) {
      return { ok: false, error: `环境变量第 ${n} 项：KEY「${k}」不是合法环境变量名（须以字母或 _ 开头，仅含字母/数字/_）` };
    }
    const lower = k.toLowerCase();
    if (seen.has(lower)) {
      return { ok: false, error: `环境变量第 ${n} 项：KEY「${k}」与第 ${seen.get(lower)} 项重复（Windows 环境变量名不区分大小写）` };
    }
    seen.set(lower, n);
    if (it.v !== undefined && it.v !== null && typeof it.v !== "string") {
      return { ok: false, error: `环境变量第 ${n} 项（${k}）：VALUE 必须是字符串` };
    }
    const v = typeof it.v === "string" ? it.v : "";
    if (v.length > LAUNCH_ENV_VALUE_MAX) {
      return { ok: false, error: `环境变量第 ${n} 项（${k}）：VALUE 超长（${v.length} 字符，上限 ${LAUNCH_ENV_VALUE_MAX}）` };
    }
    const badVal = LAUNCH_ENV_BAD_RE.exec(v);
    if (badVal) {
      const ch = badVal[0] === "\r" ? "\\r" : badVal[0] === "\n" ? "\\n" : badVal[0];
      return { ok: false, error: `环境变量第 ${n} 项（${k}）：VALUE 不允许字符「${ch}」（.cmd 的 set 语句会被展开或提前闭合，App 不做转义）` };
    }
    env.push({ k, v });
  }
  return { ok: true, cfg: { extraArgs, env } };
}

// 受管 runtime 的环境被宿主重写过（USERPROFILE/HOME 可能指向 app 的 .runtime-tmp），
// os.homedir() 在那里拿到的不是真实用户目录。逐级回退并排除污染路径。
function realHome() {
  const cands = [];
  const push = (p) => { if (p && !cands.includes(p)) cands.push(p); };
  if (process.env.USERPROFILE) push(process.env.USERPROFILE);
  if (process.env.HOMEDRIVE && process.env.HOMEPATH) push(`${process.env.HOMEDRIVE}${process.env.HOMEPATH}`);
  push(homedir());
  if (process.env.HOME) push(process.env.HOME);
  for (const c of cands) {
    if (/[\\/]app-data[\\/]|[\\/]\.runtime-tmp/i.test(c)) continue; // 运行时临时目录，不是真家目录
    if (existsSync(c)) return c.replace(/[\\/]+$/, "");
  }
  return null;
}

function candidateRoots() {
  const home = realHome();
  const roots = [];
  const push = (p) => { if (p && !roots.includes(p)) roots.push(p); };
  for (const r of customRoots) push(r); // 自定义优先
  if (process.env.COMFYUI_PATH) push(process.env.COMFYUI_PATH.trim());
  if (process.platform === "win32") {
    for (const d of ["C", "D", "E", "F", "G"]) {
      push(`${d}:\\ComfyUI`);
      push(`${d}:\\ComfyUI\\ComfyUI`);
      push(`${d}:\\ComfyUI_windows_portable`);
    }
    push(join(home, "ComfyUI"));
    push(join(home, "Desktop", "ComfyUI"));
    push(join(home, "Documents", "ComfyUI"));
    if (process.env.LOCALAPPDATA) push(join(process.env.LOCALAPPDATA, "Programs", "@comfyorgcomfyui-electron"));
  } else if (process.platform === "darwin") {
    push(join(home, "ComfyUI"));
    push(join(home, "Documents", "ComfyUI"));
    push("/Applications/ComfyUI.app");
  } else {
    push(join(home, "ComfyUI"));
    push("/opt/ComfyUI");
  }
  return roots;
}

function detectInstall(root) {
  try {
    if (!existsSync(root)) return null;
    // ComfyUI Desktop（Electron 版）：安装目录名特异，存在即视为线索
    if (root.includes("@comfyorgcomfyui-electron")) {
      return { path: root, kind: "desktop", version: null, hasVenv: false, mainPy: null };
    }
    // 源码安装：main.py + folder_paths.py 同目录
    if (existsSync(join(root, "main.py")) && existsSync(join(root, "folder_paths.py"))) {
      let version = null;
      try {
        const vf = join(root, "comfyui_version.py");
        if (existsSync(vf)) {
          const m = /__version__\s*=\s*["']([^"']+)["']/.exec(readFileSync(vf, "utf8").slice(0, 4000));
          if (m) version = m[1];
        }
      } catch { /* 版本读不到不致命 */ }
      const parent = dirname(root);
      const hasVenv = ["venv", ".venv"].some((d) =>
        existsSync(join(root, d, "Scripts", "python.exe")) || existsSync(join(root, d, "bin", "python")) ||
        existsSync(join(parent, d, "Scripts", "python.exe")) || existsSync(join(parent, d, "bin", "python")));
      return { path: root, kind: "source", version, hasVenv, mainPy: join(root, "main.py") };
    }
    // 外层布局：root/ComfyUI/main.py + 自带环境（便携包的 python_embeded，或外层源码布局的兄弟 venv）
    if (existsSync(join(root, "ComfyUI", "main.py"))) {
      const hasEmbeded = existsSync(join(root, "python_embeded", "python.exe"));
      const hasSiblingVenv = ["venv", ".venv"].some((d) =>
        existsSync(join(root, d, "Scripts", "python.exe")) || existsSync(join(root, d, "bin", "python")));
      if (hasEmbeded || hasSiblingVenv) {
        return {
          path: root, kind: hasEmbeded ? "portable" : "source",
          version: null, hasVenv: true,
          mainPy: join(root, "ComfyUI", "main.py"),
        };
      }
    }
    return null;
  } catch { return null; }
}

function probeEnv(force = false) {
  if (!force && envProbe.result && Date.now() - envProbe.at < ENV_PROBE_TTL_MS) return envProbe.result;
  const roots = candidateRoots();
  const installs = [];
  for (const root of roots) {
    const hit = detectInstall(root);
    if (hit && !installs.some((i) => i.path === hit.path)) installs.push(hit);
  }
  envProbe.result = {
    platform: process.platform,
    found: installs.length > 0,
    installs: installs.slice(0, 5),
    candidatesChecked: roots.length,
    probeAt: new Date().toISOString(),
  };
  envProbe.at = Date.now();
  return envProbe.result;
}

// 工作流目录（user/default/workflows）解析：复用安装探测结果，候选与 app 侧口径一致
// （main.py 同级的 user/default；安装根直接子路径；外层布局的 ComfyUI/user/default）。
// 取「首个存在的候选」；都不存在时退回首个候选（端点会 mkdirSync 自建）。
function resolveWorkflowsDir() {
  const env = probeEnv(true);
  const hit = env && Array.isArray(env.installs) ? env.installs[0] : null;
  if (!hit) return null;
  const cands = [];
  if (typeof hit.mainPy === "string" && hit.mainPy) cands.push(join(dirname(hit.mainPy), "user", "default", "workflows"));
  if (typeof hit.path === "string" && hit.path) {
    cands.push(join(hit.path, "user", "default", "workflows"));
    cands.push(join(hit.path, "ComfyUI", "user", "default", "workflows"));
  }
  const list = [...new Set(cands.filter(Boolean))];
  if (!list.length) return null;
  return list.find((p) => existsSync(p)) || list[0];
}

// ── 主机指标采集（GPU / CPU / 内存）──────────────────────────────────────────
// 供 App 状态面板的实时图表与「释放显存」按钮；只读，不碰后端。
// GPU 走 nvidia-smi：受管 runtime 的 local-machine profile 允许子进程。
// 踩坑（llama-monitor 2026-09-19 实测）：宿主裁剪过子进程环境，缺 ProgramFiles
// 会让 nvidia-smi 的 NVML 初始化失败（exit 255，"Failed to initialize NVML"）；
// 统一补 CHILD_ENV，缺 PATH 时固化的 "C:\Windows\System32" 也在内。
const CHILD_ENV = {
  ...process.env,
  // 禁止 git 任何交互式提问（2026-10-22 事故）：origin 走 ghproxy 镜像时，
  // 镜像对 git-upload-pack 的 POST 回 401，git 判定「需要认证」→ 弹 GCM 凭据窗，
  // 面板每 10 分钟静默查一次更新，于是无限弹窗、僵死进程越堆越多。
  // 这里固化为「拿不到凭据就直接失败」：更新检查只报 error，绝不打扰用户。
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  ProgramFiles: process.env.ProgramFiles || "C:\\Program Files",
  "ProgramFiles(x86)": process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
  ProgramData: process.env.ProgramData || "C:\\ProgramData",
  SystemRoot: process.env.SystemRoot || "C:\\Windows",
  windir: process.env.windir || "C:\\Windows",
  SystemDrive: process.env.SystemDrive || "C:",
  PATH: process.env.PATH || "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem",
};
const SMI_PATH = existsSync("C:\\Windows\\System32\\nvidia-smi.exe") ? "C:\\Windows\\System32\\nvidia-smi.exe" : "nvidia-smi";
const SMI_ARGS = [
  "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu,power.draw,power.limit",
  "--format=csv,noheader,nounits",
];

let gpuCache = { at: 0, value: null, error: null };
let gpuInflight = false;
function refreshGpu() {
  if (gpuInflight) return;
  gpuInflight = true;
  execFile(SMI_PATH, SMI_ARGS, { windowsHide: true, timeout: 6_000, env: CHILD_ENV }, (err, stdout) => {
    gpuInflight = false;
    if (err) {
      gpuCache = { at: Date.now(), value: null, error: String((err && err.message) || err).slice(0, 200) };
      return;
    }
    try {
      const p = String(stdout).trim().split(",").map((s) => s.trim());
      const num = (i) => { const v = parseFloat(p[i]); return Number.isNaN(v) ? null : v; };
      gpuCache = {
        at: Date.now(),
        value: {
          name: p[0] || null,
          memoryTotalMiB: num(1), memoryUsedMiB: num(2), memoryFreeMiB: num(3),
          utilPct: num(4), tempC: num(5), powerW: num(6), powerLimitW: num(7),
        },
        error: null,
      };
    } catch (e) {
      gpuCache = { at: Date.now(), value: null, error: String((e && e.message) || e).slice(0, 200) };
    }
  });
}

let cpuPrev = null;
let cpuSnapshot = { usagePct: null, cores: 0, model: null };
function sampleCpu() {
  const cs = osCpus();
  const now = Date.now();
  const cur = cs.map((c) => {
    const t = c.times;
    return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq };
  });
  let usagePct = null;
  if (cpuPrev && now > cpuPrev.t) {
    let dIdle = 0, dTotal = 0;
    for (let i = 0; i < Math.min(cur.length, cpuPrev.times.length); i++) {
      dIdle += cur[i].idle - cpuPrev.times[i].idle;
      dTotal += cur[i].total - cpuPrev.times[i].total;
    }
    if (dTotal > 0) usagePct = Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100));
  }
  cpuPrev = { t: now, times: cur };
  cpuSnapshot = {
    usagePct: usagePct === null ? null : Math.round(usagePct * 10) / 10,
    cores: cur.length,
    model: (cs[0] && cs[0].model) ? String(cs[0].model).replace(/\s+/g, " ").trim() : null,
  };
}

function metricsPayload() {
  if (Date.now() - gpuCache.at > GPU_CACHE_MS) refreshGpu(); // 异步刷新，本次回缓存值
  const memTotal = totalmem();
  const memFree = freemem();
  return {
    ok: true,
    at: new Date().toISOString(),
    gpu: gpuCache.value,
    gpuError: gpuCache.value ? null : gpuCache.error,
    gpuAt: gpuCache.at ? new Date(gpuCache.at).toISOString() : null,
    cpu: cpuSnapshot,
    mem: {
      totalMiB: Math.round(memTotal / 1048576),
      freeMiB: Math.round(memFree / 1048576),
      usedMiB: Math.round((memTotal - memFree) / 1048576),
      usedPct: memTotal > 0 ? Math.round(((memTotal - memFree) / memTotal) * 1000) / 10 : null,
    },
    platform: osPlatform(),
    release: osRelease(),
  };
}

// ── ComfyUI 服务进程管理（启动 / 停止）─────────────────────────────────────
// 为什么要绕「计划任务」这一圈（2026-09-23 实测，非推断）：
//   中继自身跑在宿主的受限令牌 + job object 里（hana-win-sandbox --normal-token-job）。
//   中继直接 spawn 的子进程即使 detached + unref，也会在中继退出时被 job 连带回收
//   （实测：沙箱父进程退出后子进程消失）。宿主一重启 / App 一重载，正在跑的 ComfyUI 就没了。
//   改由 Task Scheduler 以当前用户身份拉起：天然脱离沙箱与 job，Hana 退出后服务仍在
//   （实测：沙箱退出后 8188 继续服务，ComfyUI 0.37.0，45s 就绪）。
// 撤下：受限令牌下 taskkill 能终止该进程（实测成功）；计划任务只当启动器，不常驻。
// 生命周期口径：服务一旦由本入口拉起就独立于 Hana 存活，中继重启不影响它；
//   只有「停止服务」入口（或外部手段）能把它撤下。
const BACKEND_TASK_NAME = "HanaComfyUI-Backend";
const LAUNCHER_NAME = "backend-launcher.cmd";
const LAUNCHER_VBS_NAME = "backend-launcher.vbs";
const WSCRIPT_EXE = "C:\\Windows\\System32\\wscript.exe";
const PID_CACHE_MS = 5_000;
const backendProc = {
  startedAt: null,
  install: null,
  python: null,
  mainPy: null,
  launcher: null,
  logFile: null,
  starting: false,        // 启动中标志（写入 state 文件，中继重启后可恢复）
  lastStartResult: null,  // 最近一次启动受理结果 {at, ok, accepted|error}
  lastError: null,
  lastStop: null,
};
let startInFlight = null;   // 本进程内 in-flight 启动时间戳（去重用，兜底 state/计划任务）
let pidCache = { at: 0, pids: [], diag: null };  // diag = 本次三路枚举的逐源诊断（停止服务日志 / 回执用）
// 降级与淘汰的 warn 按 key 去重：listeningPids 在 5s 轮询路径上被反复调用，否则刷屏
const pidWarned = new Set();
function warnOnce(key, text) {
  if (pidWarned.has(key)) return;
  pidWarned.add(key);
  if (pidWarned.size > 200) pidWarned.clear();
  warn(text);
}

// 生成 backend-launcher.cmd 的内容（纯函数：便于单测，也用于「空配置逐字节一致」比对）。
// 行序固定：@echo off → chcp → cd /d → set 环境变量（每项一行）→ python 行 → 末尾空行。
// 空配置（launchCfg 缺省 / extraArgs 空 / env 空）时输出必须与改造前的内联拼装逐字节一致。
function buildLauncherScript({ python, cwd, host, port, logFile, useManager, launchCfg: cfg } = {}) {
  const userArgs = cfg && typeof cfg.extraArgs === "string" ? cfg.extraArgs.trim() : "";
  // 顺序约定：App 自己加的（--enable-manager）在前，用户参数在后
  const merged = [useManager ? "--enable-manager" : "", userArgs].filter(Boolean).join(" ");
  const extraArgs = merged ? ` ${merged}` : "";
  const envLines = Array.isArray(cfg && cfg.env)
    ? cfg.env
      .filter((e) => e && typeof e.k === "string" && e.k)
      .map((e) => `set "${e.k}=${e.v === undefined || e.v === null ? "" : String(e.v)}"`)
    : [];
  return [
    "@echo off",
    "chcp 65001 >nul",
    `cd /d "${cwd}"`,
    ...envLines,
    `"${python}" main.py --listen ${host} --port ${port}${extraArgs} >> "${logFile}" 2>&1`,
    "",
  ].join("\r\n");
}

function backendStatePath() {
  const dir = logFilePath ? dirname(logFilePath) : process.cwd();
  return join(dir, "backend-state.json");
}

function loadBackendState() {
  try {
    const raw = JSON.parse(readFileSync(backendStatePath(), "utf8"));
    for (const k of ["startedAt", "install", "python", "mainPy", "launcher", "logFile"]) {
      if (raw && typeof raw[k] === "string" && raw[k]) backendProc[k] = raw[k];
    }
    if (raw && typeof raw.starting === "boolean") backendProc.starting = raw.starting;
    if (raw && raw.lastStartResult !== undefined) backendProc.lastStartResult = raw.lastStartResult;
  } catch { /* 首次运行没有状态文件，正常 */ }
}

function saveBackendState() {
  try {
    mkdirSync(dirname(backendStatePath()), { recursive: true });
    writeFileSync(backendStatePath(), JSON.stringify({ ...backendProc, savedAt: new Date().toISOString() }, null, 2), "utf8");
  } catch (e) {
    warn(`backend-state 写入失败：${(e && e.message) || e}`);
  }
}

// 预览配置落盘（与 backend-state 同目录：runtime 日志目录 / standalone 的 cwd）
function previewCfgPath() {
  const dir = logFilePath ? dirname(logFilePath) : process.cwd();
  return join(dir, "preview-config.json");
}

function loadPreviewCfg() {
  try {
    const raw = JSON.parse(readFileSync(previewCfgPath(), "utf8"));
    previewCfg = normalizePreviewCfg(raw);
  } catch { /* 首次运行没有配置文件，正常（默认关闭） */ }
}

function savePreviewCfg() {
  try {
    mkdirSync(dirname(previewCfgPath()), { recursive: true });
    writeFileSync(previewCfgPath(), JSON.stringify({ ...previewCfg, savedAt: new Date().toISOString() }, null, 2), "utf8");
  } catch (e) {
    warn(`preview-config 写入失败（仅内存生效）：${(e && e.message) || e}`);
  }
}

// 启动参数落盘（与 preview-config 同目录：runtime 日志目录 / standalone 的 cwd）
function launchCfgPath() {
  const dir = logFilePath ? dirname(logFilePath) : process.cwd();
  return join(dir, "launch-config.json");
}

function loadLaunchCfg() {
  try {
    const raw = JSON.parse(readFileSync(launchCfgPath(), "utf8"));
    const r = validateLaunchConfig(raw);
    if (!r.ok) {
      warn(`launch-config 落盘内容不合法（${r.error}）→ 按空配置启动（不影响服务启动）`);
      return;
    }
    launchCfg = r.cfg;
  } catch { /* 首次运行没有配置文件，正常（空配置 = 改造前行为） */ }
}

function saveLaunchCfg() {
  try {
    mkdirSync(dirname(launchCfgPath()), { recursive: true });
    writeFileSync(launchCfgPath(), JSON.stringify({ ...launchCfg, savedAt: new Date().toISOString() }, null, 2), "utf8");
  } catch (e) {
    warn(`launch-config 写入失败（仅内存生效）：${(e && e.message) || e}`);
  }
}

function runExe(exe, args, timeoutMs = 20_000) {
  try {
    const r = spawnSync(exe, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, env: CHILD_ENV });
    return {
      code: r.status === null || r.status === undefined ? -1 : r.status,
      stdout: String(r.stdout || "").trim(),
      stderr: String(r.stderr || "").trim(),
      error: r.error ? String(r.error.message) : null,
    };
  } catch (e) {
    return { code: -1, stdout: "", stderr: "", error: String((e && e.message) || e) };
  }
}

// ── 8188 监听进程定位（三路兜底，issue #3）────────────────────────────────────
// 为什么三路（2026-10-21，报告者 Win10 便携版实测）：他机器上 netstat 只有 ESTABLISHED/TIME_WAIT、
//   一条 LISTENING 行都没有 → 原实现解析出 pids=[]，一个进程都没杀，UI 却报「已停止」。
//   因此「一条 LISTENING 行都没有」判为该源**失明**（ok=false），而不是「端口没监听」。
// 顺序：(a) netstat → (b) Get-NetTCPConnection → (c) 命令行匹配；前一路拿到结果即停。
//   都拿不到时返回空数组（调用方语义不变：仍是 pid 数组）。

// (a) netstat 解析；两种「失明」都要判 ok=false（issue #3 第二形态，2026-10-23 报告者实测）：
//   (a1) 全局一条 LISTENING 行都没有 → netstat 没给出全貌；
//   (a2) 目标端口**有** LISTENING 行，但最后一列 PID 被抹成 0 / 解析不出正整数
//        → 旧的 ok:true + pids=[] 会被上层读成「查询成功、没人监听」，从而短路掉命令行兜底，
//        最终 pids=[] 什么都不杀，接口却还能回 ok。这里必须判失明，让上层继续兜底。
//   hidden=true 标记「PID 不可见」，供 listeningPids 的短路前置条件使用。
function netstatListeningPids(port) {
  const r = runExe("netstat.exe", ["-ano", "-p", "TCP"], 15_000);
  const pids = new Set();
  let listenRows = 0;      // 全局 LISTENING 行数
  let portListenRows = 0;  // 命中目标端口的 LISTENING 行数
  let hiddenRows = 0;      // 其中 PID 列不可见（0 / 非正整数）的行数
  for (const line of String(r.stdout || "").split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || parts[0].toUpperCase() !== "TCP") continue;
    if (String(parts[3]).toUpperCase() === "LISTENING") listenRows += 1;
    if (!parts[1].endsWith(`:${port}`)) continue;
    if (String(parts[3]).toUpperCase() !== "LISTENING") continue;
    portListenRows += 1;
    const pid = Number(parts[4]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    else hiddenRows += 1;
  }
  if (!listenRows) {
    return { ok: false, hidden: false, hiddenRows, pids: [], reason: `netstat 输出无任何 LISTENING 行（exit ${r.code}${r.error ? ` ${r.error}` : ""}）` };
  }
  if (!pids.size && portListenRows) {
    return {
      ok: false, hidden: true, hiddenRows, pids: [],
      reason: `netstat 报 ${port} 处于 LISTENING（${portListenRows} 行），但 PID 列不可见（PID=0/非正整数，${hiddenRows} 行）`,
    };
  }
  // hiddenRows 即使不足以判失明也要回传（同行里一行 PID=0、一行有 PID 的情形）：只用来看，不影响采用结果
  return { ok: true, hidden: false, hiddenRows, pids: [...pids], reason: null };
}

// (b) Get-NetTCPConnection -State Listen（PS 不可用/被拒 → 静默降级为 ok=false）
// 坑（未处理会误判）：本机实测 -LocalPort 无匹配行时该 cmdlet **抛异常**，
//   FullyQualifiedErrorId = "CmdletizationQuery_NotFound,Get-NetTCPConnection"（不是返回空集合）。
//   这是「查询成功、结果为空」，必须判 ok=true/pids=[]，否则会被当成失明而白跑 CIM 兜底。
// 输出强制 UTF-8，且错误摘要只带类型名 + FQID（ASCII），避免 GBK 中文横幅乱码混入日志。
function psListeningPids(port) {
  const base = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; try { $c=@(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop); "HANA_PS_OK"; if($c.Count -eq 0){"HANA_PS_EMPTY"} else { foreach($x in $c){ "HANA_PS_PID:" + [int]$x.OwningProcess } } } catch { if(("" + $_.FullyQualifiedErrorId) -like 'CmdletizationQuery_NotFound*'){ "HANA_PS_OK"; "HANA_PS_EMPTY" } else { "HANA_PS_ERR:" + $_.Exception.GetType().Name + " FQID=" + $_.FullyQualifiedErrorId } }`;
  const r = runExe(PS_EXE, [...base, script], 12_000);
  const out = String(r.stdout || "");
  const text = `${out}\n${r.stderr || ""}`;
  const err = text.match(/HANA_PS_ERR:([^\r\n]*)/);
  if (err) return { ok: false, pids: [], reason: `Get-NetTCPConnection 不可用：${String(err[1]).replace(/[^\x20-\x7E]/g, "?").slice(0, 160)}` };
  if (!/HANA_PS_OK/.test(text)) return { ok: false, pids: [], reason: `PowerShell 无标记输出（exit ${r.code}${r.error ? ` ${String(r.error).replace(/[^\x20-\x7E]/g, "?")}` : ""}）` };
  const pids = [];
  let pidRows = 0;  // 打出的 PID 行数（含 OwningProcess=0 的不可见行）
  for (const m of out.matchAll(/HANA_PS_PID:(\d+)/g)) {
    pidRows += 1;
    const pid = Number(m[1]);
    if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  // 有 Listen 行却一个有效 PID 都没有 = OwningProcess 全是 0 → 同属「PID 不可见」，判失明
  if (!pids.length && pidRows) {
    return { ok: false, hidden: true, pids: [], reason: `Get-NetTCPConnection 报 ${pidRows} 条 Listen 连接，但 OwningProcess 全为 0（PID 不可见）` };
  }
  return { ok: true, hidden: false, pids, reason: null };  // 查询成功且为空（HANA_PS_EMPTY）= 确无监听者，不是失明
}

// (c) 命令行匹配：python*.exe 且命令行含 main.py 且 --port 值精确等于目标端口
const PY_IMAGE_RE = /^python(w)?(\d+(\.\d+)*)?\.exe$/i;
function portArgValue(cmdline) {
  const m = String(cmdline || "").match(/--port(?:=|\s+)(\d+)/i);
  return m ? Number(m[1]) : null;
}
function cmdlineComfyCandidates(port) {
  const base = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; try { $p=@(Get-CimInstance Win32_Process -Filter "Name like 'python%'" -ErrorAction Stop | Select-Object ProcessId,Name,CommandLine); "HANA_CIM_OK"; if($p.Count -eq 0){"HANA_CIM_EMPTY"} else { $p | ConvertTo-Json -Compress -Depth 3 } } catch { "HANA_CIM_ERR:" + $_.Exception.GetType().Name + " FQID=" + $_.FullyQualifiedErrorId }`;
  const r = runExe(PS_EXE, [...base, script], 20_000);
  const out = String(r.stdout || "");  // 只认 stdout（stderr 可能有本地化横幅，混进去会弄坏 JSON）
  const err = `${out}\n${r.stderr || ""}`.match(/HANA_CIM_ERR:([^\r\n]*)/);
  if (err) return { ok: false, cands: [], eliminated: [], reason: `CIM 枚举不可用：${String(err[1]).replace(/[^\x20-\x7E]/g, "?").slice(0, 160)}` };
  if (!/HANA_CIM_OK/.test(out)) return { ok: false, cands: [], eliminated: [], reason: `CIM 枚举无标记输出（exit ${r.code}${r.error ? ` ${String(r.error).replace(/[^\x20-\x7E]/g, "?")}` : ""}）` };
  const rows = parseJsonRows(out.split("HANA_CIM_OK")[1] ? out.split("HANA_CIM_OK")[1].replace(/HANA_CIM_EMPTY/g, "").trim() : "");
  const cands = [];
  const eliminated = [];
  const noPort = [];  // python*.exe + main.py 但命令行没写 --port（手启动走默认端口的常见形态）
  for (const row of rows) {
    const pid = Number(row && row.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const name = basename(String((row && row.Name) || ""));
    const cmdline = String((row && row.CommandLine) || "");
    if (!PY_IMAGE_RE.test(name)) continue;                                    // 只认 python*.exe
    if (!/(^|[\\/\s"'])main\.py([\s"']|$)/i.test(cmdline)) continue;         // 只认以 main.py 为入口的
    const pv = portArgValue(cmdline);
    if (pv === null) { noPort.push({ pid, name, cmdline }); continue; }       // 待定：可能走「缺 --port」兜底
    if (pv !== Number(port)) { eliminated.push({ pid, reason: `--port=${pv} ≠ ${port}` }); continue; }
    cands.push({ pid, name, cmdline });
  }
  // 缺 --port 的唯一候选兜底（issue #3 第一形态）：手启动不给 --port（用默认 8188）或用包装器启动时，
  //   严格口径（--port 精确等于目标端口）一个候选都找不到，于是「终止僵死进程」永远没有靶子。
  // 放宽只有两条，必须同时成立，防误杀的红线不动：
  //   ① 没有任何 --port 精确匹配的候选（有严格候选时绝不退而求其次）；
  //   ② 全机只有一个缺 --port 的候选（≥2 一律放弃：谁在监听本端口无从判断）。
  let noPortFallback = false;
  if (!cands.length && noPort.length === 1) {
    cands.push({ ...noPort[0], noPort: true });
    noPortFallback = true;
    warnOnce(`cmdline-noport:${noPort[0].pid}`, `监听进程兜底：pid=${noPort[0].pid} 命令行含 main.py 但未写 --port，且全机唯一候选 → 按端口 ${port} 的候选采用（缺 --port 的唯一候选兜底，未经 --port 交叉验证）`);
  } else if (!cands.length && noPort.length > 1) {
    for (const c of noPort) eliminated.push({ pid: c.pid, reason: `含 main.py 但无 --port，且缺 --port 的候选不唯一（${noPort.length} 个），无法确认谁在监听 ${port}` });
  } else {
    for (const c of noPort) eliminated.push({ pid: c.pid, reason: `含 main.py 但无 --port 参数（不判为 ${port} 的监听者）` });
  }
  return { ok: true, cands, eliminated, noPortFallback, reason: null };
}

// 逐源诊断 → 日志片段：`netstat=0 ps=0 cmdline=1 候选=2(淘汰1) 采用=cmdline`（`-` = 该路未尝试）
// 失明的源前缀 `!`（如 `ps=!0`），并在末尾追加 `失明=ps`，便于一眼看出降级发生在哪一路。
// (c) 与监听结果取交集（纯函数，便于单测）。
// 为何必需（2026-10-21 本机实测）：同一台机器有两个 python 进程命令行**完全一致**
//   （`main.py --listen 127.0.0.1 --port 8188 --enable-manager`，pid 16908 / 6276），
//   只有 6276 真在监听 8188。不取交集会误杀无辜进程。
// listenersOk=false 时没有可信监听集合：只有单一候选才采用；多候选一律返回空 + 淘汰理由。
function reconcileCmdlineCandidates(cands, listeners, listenersOk) {
  const list = Array.isArray(cands) ? cands : [];
  if (!list.length) return { keep: [], eliminated: [], ambiguous: false };
  if (listenersOk) {
    const set = new Set((listeners || []).map(Number));
    const keep = list.filter((x) => set.has(Number(x.pid)));
    const eliminated = list
      .filter((x) => !set.has(Number(x.pid)))
      .map((x) => ({ pid: x.pid, reason: `命令行匹配但不在 Get-NetTCPConnection 监听者中（监听者=${[...set].join(",") || "无"}）` }));
    return { keep, eliminated, ambiguous: false };
  }
  if (list.length === 1) return { keep: [list[0]], eliminated: [], ambiguous: false };
  return {
    keep: [],
    eliminated: list.map((x) => ({ pid: x.pid, reason: `无可信监听集合（Get-NetTCPConnection 不可用），多候选不采用` })),
    ambiguous: true,
  };
}

function pidSourcesText(diag) {
  if (!diag) return "未知";
  const cell = (s) => {
    if (!s || s.state === "skip") return "-";
    const n = String((s.pids || []).length);
    return s.state === "blind" ? `!${n}` : n;
  };
  const hiddenNote = diag.netstat && diag.netstat.hiddenRows > 0 ? `(隐${diag.netstat.hiddenRows})` : "";
  const parts = [`netstat=${cell(diag.netstat)}${hiddenNote}`, `ps=${cell(diag.ps)}`];
  let cmd = `cmdline=${cell(diag.cmdline)}`;
  if (diag.cmdline && diag.cmdline.state !== "skip" && (diag.cmdline.candidates || 0) > 0) {
    cmd += ` 候选=${diag.cmdline.candidates}(淘汰${(diag.cmdline.eliminated || []).length})`;
  }
  parts.push(cmd, `采用=${diag.adopted || "无"}`);
  const blind = ["netstat", "ps", "cmdline"].filter((k) => diag[k] && diag[k].state === "blind");
  if (blind.length) parts.push(`失明=${blind.join(",")}`);
  return parts.join(" ");
}

// 8188 上正在监听的进程（撤下按钮的靶子；按端口找，不依赖进程名，兼容外部启动方式）
// 返回类型仍是 number[]（5 个调用点全部按数组消费）；逐源诊断挂在 pidCache.diag。
// 5s 缓存只做防抖（同一次界面渲染里不必反复跑 netstat / Get-NetTCPConnection），
//   **不带任何「未知」语义**：过期即重算，缓存里永远是上一次真查到的结果。
// 命令行兜底（CIM 全表枚举）不额外加频率门：实测它本身百毫秒级（大头是 PowerShell 子进程启动），
//   且只在「netstat 与 Get-NetTCPConnection 双盲」的机器上才会走到，正常机器碰不到。
let pidCachePort = null; // pidCache 归属的端口（端口可配，换端口必须作废缓存）

function listeningPids(opts = {}) {
  // 强制刷新口径沿用既有约定：pidCache.at === 0 表示调用方刚把缓存归零（不吃缓存）。
  // 显式 force 也直接跳过 5s 缓存，让「停止服务」不必依赖调用方先归零才拿得到最新结论。
  const force = opts.force === true || pidCache.at === 0;
  // 端口变了：pidCache 作废，不跨端口继承
  if (pidCachePort !== backend.port) {
    pidCachePort = backend.port;
    pidCache = { at: 0, pids: [], diag: null };
  }
  if (!force && Date.now() - pidCache.at < PID_CACHE_MS) return pidCache.pids;
  const port = backend.port;
  const diag = {
    port,
    netstat: { state: "skip", pids: [], note: null, hiddenRows: 0 },
    ps: { state: "skip", pids: [], note: null },
    cmdline: { state: "skip", pids: [], candidates: 0, eliminated: [], note: null },
    adopted: null,
  };
  let pids = [];

  // (a) netstat
  const a = netstatListeningPids(port);
  diag.netstat = { state: a.ok ? "ok" : "blind", pids: a.pids, note: a.reason || null, hiddenRows: a.hiddenRows || 0 };
  if (a.ok && a.pids.length) {
    pids = a.pids;
    diag.adopted = "netstat";
  } else if (!a.ok) {
    warnOnce(`netstat-blind:${a.reason}`, `监听进程枚举降级：netstat 源失明（${a.reason}），改用 Get-NetTCPConnection`);
  }

  if (!diag.adopted) {
    // (b) Get-NetTCPConnection
    const b = psListeningPids(port);
    diag.ps = { state: b.ok ? "ok" : "blind", pids: b.pids, note: b.reason || null };
    if (b.ok && b.pids.length) {
      pids = b.pids;
      diag.adopted = "ps";
    } else if (!b.ok) {
      warnOnce(`ps-blind:${b.reason}`, `监听进程枚举降级：${b.reason}（PowerShell 受限属预期，继续命令行兜底）`);
    }

    // 短路：(a)(b) 两个独立枚举器都成功且都为 0 → 一致认为无监听者，不必跑 (c)（CIM 全表枚举开销大）。
    // 前置条件（issue #3 第二形态）：任何一路报了「PID 不可见」（hidden）时禁止短路 ——
    //   那种 0 不是「没人监听」，只是 PID 列被抹成 0/空，必须让命令行兜底给出名字。
    const pidHidden = a.hidden === true || b.hidden === true;
    const bothOkEmpty = a.ok && b.ok && !pidHidden && a.pids.length === 0 && b.pids.length === 0;
    if (!diag.adopted && !bothOkEmpty) {
      const c = cmdlineComfyCandidates(port);
      diag.cmdline = {
        state: c.ok ? "ok" : "blind",
        pids: [],
        candidates: c.cands.length,
        eliminated: c.eliminated,
        note: c.reason || null,
      };
      if (c.ok && c.cands.length) {
        // 能走到兜底，就说明没有可信监听集合（(b) 要么失明、要么成功但为 0）；
        // 把 b.ok 直接当 listenersOk 会把「成功但 0 个」当成可信交集，单候选也会被无谓淘汰。
        const listenersOk = b.ok && b.pids.length > 0;
        const rec = reconcileCmdlineCandidates(c.cands, b.pids, listenersOk);
        diag.cmdline.eliminated.push(...rec.eliminated);
        diag.cmdline.pids = rec.keep.map((x) => x.pid);
        if (rec.keep.length) {
          pids = diag.cmdline.pids;
          diag.adopted = "cmdline";
          if (c.noPortFallback) diag.cmdline.note = "缺 --port 的唯一候选兜底（全机仅 1 个候选，未经 --port 交叉验证）";
        } else if (rec.ambiguous) {
          // (b) 失明且多候选：无法交叉验证监听者，绝不批量 kill
          diag.cmdline.note = `${c.cands.length} 个候选且无监听交叉验证 → 放弃（不批量 kill）`;
          warnOnce(`cmdline-ambiguous:${c.cands.map((x) => x.pid).join(",")}`, `监听进程兜底放弃：命令行命中 ${c.cands.length} 个候选（${c.cands.map((x) => `pid=${x.pid}`).join(", ")}）且 Get-NetTCPConnection 不可用，无法确认谁在监听 ${port} → 一个都不杀`);
        } else {
          diag.cmdline.note = "候选与监听者交集为空（不采用）";
        }
      } else if (!c.ok) {
        warnOnce(`cmdline-blind:${c.reason}`, `监听进程枚举降级：${c.reason}`);
      }
      for (const e of c.eliminated) warnOnce(`elim:${e.pid}:${e.reason}`, `监听进程候选淘汰：pid=${e.pid} ${e.reason}`);
    } else if (bothOkEmpty) {
      diag.cmdline.state = "skip";
      diag.cmdline.note = "netstat 与 Get-NetTCPConnection 一致为 0，跳过命令行兜底";
    }
  }

  pidCache = { at: Date.now(), pids: [...pids], diag };
  return pidCache.pids;
}

// ── 停止后的硬证据（issue #3：不再用「HTTP 是否可达」代言「进程是否杀掉」）──────────
// alivePidsAmong：taskkill 后复查 pid 是否真的不在。CIM/Get-Process 回执缺失（被拒/不可用）
//   即视为已退出；整体失明退化为逐 pid tasklist。
// 等待给定 pid 终结（内核对象，不是轮询）。
// 为什么换掉原来的「sleep 800ms + 单次查」：ComfyUI 退出要释放显存、关子进程，
// 常超过 800ms —— 那一刻进程还在，就被判成 survivors，报「仍有进程存活」假失败
// （2026-10-21 实际踩到：taskkill 成功、36300 随后确实消失，但判定报了 survivors）。
// WaitForSingleObject 等的是进程句柄变 signaled —— 进程一终结内核直接唤醒，
// 不存在「等得不够久」这种误判；超时才有真凭据说它还活着。
// WAIT_OBJECT_0=0 已终结 / WAIT_TIMEOUT=0x102 仍存活 / OpenProcess 失败=进程已不存在。
function waitPidsExit(pids, timeoutMs = 8_000) {
  const ids = [...new Set((pids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return { ok: true, alive: [], waitedMs: 0 };
  const base = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
  // 逐个 pid：OpenProcess(SYNCHRONIZE) → WaitForSingleObject。
  // 多个 pid 时串行等，总时长受 timeoutMs 约束（剩余时间递减）。
  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class HanaWait {
  [DllImport(\"kernel32.dll\", SetLastError=true)] public static extern IntPtr OpenProcess(int a, bool i, int p);
  [DllImport(\"kernel32.dll\", SetLastError=true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
}
"@
$SYNCHRONIZE = 0x00100000
$budget = ${timeoutMs}
"HANA_WAIT_OK"
foreach ($id in @(${ids.join(",")})) {
  $h = [HanaWait]::OpenProcess($SYNCHRONIZE, $false, $id)
  if ($h -eq [IntPtr]::Zero) { "HANA_WAIT_GONE:\${id}"; continue }
  $r = [HanaWait]::WaitForSingleObject($h, [uint32][Math]::Max(0, $budget))
  [HanaWait]::CloseHandle($h) | Out-Null
  if ($r -eq 0) { "HANA_WAIT_EXITED:\${id}" }
  elseif ($r -eq 0x102) { "HANA_WAIT_ALIVE:\${id}" }
  else { "HANA_WAIT_ERR:\${id}:$r" }
}`;
  const t0 = Date.now();
  const r = runExe(PS_EXE, [...base, script], timeoutMs + 12_000);
  const waitedMs = Date.now() - t0;
  const text = `${r.stdout || ""}\n${r.stderr || ""}`;
  if (/HANA_WAIT_OK/.test(text)) {
    const alive = [];
    for (const m of text.matchAll(/HANA_WAIT_ALIVE:(\d+)/g)) {
      const pid = Number(m[1]);
      if (ids.includes(pid) && !alive.includes(pid)) alive.push(pid);
    }
    // GONE（OpenProcess 失败）与 EXITED 都算已退出；ERR 保守当存活
    for (const m of text.matchAll(/HANA_WAIT_ERR:(\d+):/g)) {
      const pid = Number(m[1]);
      if (ids.includes(pid) && !alive.includes(pid)) alive.push(pid);
    }
    return { ok: true, alive, waitedMs };
  }
  // 内核等待不可用（受限令牌/PowerShell 异常）→ 退化为单次快照，但**明确标记 ok:false**，
  // 让调用方能分辨「等过了」与「只查了一眼」。
  const alive = [];
  for (const pid of ids) {
    const t = runExe("tasklist.exe", ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"], 10_000);
    if (new RegExp(`"${pid}"`, "m").test(String(t.stdout || ""))) alive.push(pid);
  }
  return { ok: false, alive, waitedMs };
}

// 保留原名兼容既有调用方（语义已变为「等结束后再报」）。
function alivePidsAmong(pids) {
  return waitPidsExit(pids);
}

// probePortListening：独立做一次 TCP 连接探测。连上=true，ECONNREFUSED=false，超时/其它=null（不猜）
function probePortListening(port, timeoutMs = 1_500) {
  return new Promise((resolve) => {
    let done = false;
    let sock = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { if (sock) sock.destroy(); } catch { /* 忽略 */ }
      resolve(v);
    };
    try {
      sock = net.connect({ host: backend.host, port });
    } catch {
      finish(null);
      return;
    }
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(null));
    sock.once("error", (e) => finish(e && e.code === "ECONNREFUSED" ? false : null));
  });
}

// 停止结果判定（纯函数，便于单测）。reachable 只作佐证，不参与判定。
function decideStopOutcome({ pids = [], survivors = [], portListening = null, reachable = false, failed = [], port = null } = {}) {
  const hasPids = Array.isArray(pids) && pids.length > 0;
  const failText = Array.isArray(failed) && failed.length ? `；taskkill 失败：${JSON.stringify(failed)}` : "";
  if (hasPids && survivors.length) {
    return { ok: false, branch: "survivors", error: `已执行 taskkill，但仍有进程存活：${survivors.join(",")}${failText}` };
  }
  if (hasPids && portListening === true) {
    return { ok: false, branch: "killed-but-listening", error: `进程已终止（${pids.join(",")}），但端口 ${port} 仍被监听（可能被其他实例接手），不能判为已停止` };
  }
  if (hasPids) {
    return { ok: true, branch: "killed", error: null };
  }
  if (portListening === false) {
    return { ok: true, branch: "not-running", error: null };
  }
  if (portListening === true) {
    return { ok: false, branch: "listen-no-pid", error: `端口 ${port} 有监听，但 netstat / Get-NetTCPConnection / 命令行三路均定位不到监听进程，服务可能仍在运行（未终止任何进程）` };
  }
  return { ok: false, branch: "unknown", error: `未定位到监听进程，且端口 ${port} 探测超时（无法确认是否已释放）——不猜成功，服务可能仍在运行` };
}

// 解析可启动目标：安装根 → venv python → main.py。策略与 probeEnv 同一套指纹，不硬编码路径。
function resolveLaunchTarget(overridePath) {
  const cands = [];
  const push = (p) => { if (p && !cands.includes(p)) cands.push(p); };
  if (overridePath) push(overridePath);
  for (const r of customRoots) push(r);
  const env = probeEnv(true);
  for (const i of env.installs || []) push(i.path);

  const tried = [];
  for (const root of cands) {
    const hit = detectInstall(root);
    if (!hit || !hit.mainPy) continue;
    const mainDir = dirname(hit.mainPy);
    const outer = dirname(mainDir);
    const pyCands = [];
    if (hit.kind === "portable") {
      pyCands.push(join(outer, "python_embeded", "python.exe"), join(mainDir, "python_embeded", "python.exe"));
    }
    for (const r of [outer, mainDir]) {
      pyCands.push(join(r, "venv", "Scripts", "python.exe"), join(r, ".venv", "Scripts", "python.exe"));
    }
    for (const p of pyCands) {
      if (existsSync(p)) return { ok: true, install: hit, python: p, mainPy: hit.mainPy, cwd: mainDir };
      tried.push(p);
    }
  }
  return { ok: false, tried, roots: cands };
}

async function startBackendService(overridePath) {
  const baseUrl = `http://${backend.host}:${backend.port}`;
  if (backend.reachable) return { ok: true, already: true, reachable: true, state: "ready", url: baseUrl };
  // 启动前自愈（2026-11-26）：端口被占但 /system_stats 不通 = 典型僵死进程（崩溃后不退出、仍 LISTENING）。
  //   不清掉的话计划任务起来也绑不上端口，只会干等 90s。
  //   ① 必须排在下面 dedup 之前：僵死进程往往让计划任务继续显示 Running，去重会把这次启动直接挡回去；
  //   ② 启动窗口内（startWindowOpen）不动手：那可能是我们自己刚拉起、还没开始监听（或正在重启）的进程；
  //   ③ 只清 verified / unverifiable 的监听者，foreign 一律拒绝启动并给出可操作错误。
  if (!startWindowOpen()) {
    const pids = listeningPids({ force: true });
    // 占用判定与 diagnoseStuckPort 同一口径（issue #3 第二形态，2026-11-27）：
    //   occupied = TCP 连得上 或 枚举到 pid。旧写法只看 pids.length，PID 不可见时直接跳过自愈，
    //   接着按「空端口」去启动，结果只能干等 90s 后报端口占用。
    const probeListening = await probePortListening(backend.port);
    const occupied = probeListening === true || pids.length > 0;
    // 占用但 pids 为空（unknown-owner）：没靶子可杀，也不该盲目继续启动去干等 —— 直接给可操作错误。
    if (occupied && !pids.length) {
      backendProc.lastError = `${backend.port} 有监听但定位不到监听进程（常见于提权或其他用户拉起），无法自动清理；请用管理员权限运行本 App 或用 netstat -ano 人工确认后结束该进程，再点启动`;
      backendProc.starting = false;
      backendProc.lastStartResult = { at: new Date().toISOString(), ok: false, error: backendProc.lastError };
      saveBackendState();
      logErr(`启动 ComfyUI 服务被拒：${backendProc.lastError}`);
      return { ok: false, verdict: "unknown-owner", error: backendProc.lastError, note: backendProc.lastError, pids: [], url: baseUrl };
    }
    if (pids.length) {
      const preProbe = await probeBackendSilent();
      if (!preProbe.reachable) {
        const heal = await killStuckBackend({ source: "start-autoclean" });
        if (heal.killed.length) {
          log(`启动前清理僵死进程 pid=${heal.killed.map((k) => k.pid).join(",")}（端口 ${backend.port} 占用但不可达：${preProbe.detail}）`);
        } else if (heal.verdict === "foreign-only" || !heal.ok) {
          const detail = heal.skipped.length
            ? heal.skipped.map((s) => `pid ${s.pid}${s.name ? ` ${s.name}` : ""}：${s.reason}`).join("；")
            : heal.note;
          backendProc.lastError = heal.verdict === "foreign-only"
            ? `${backend.port} 被非 ComfyUI 进程占用（${detail}），请先处理该进程再启动`
            : `启动前清理僵死进程失败：${heal.note}`;
          backendProc.starting = false;
          backendProc.lastStartResult = { at: new Date().toISOString(), ok: false, error: backendProc.lastError };
          saveBackendState();
          logErr(`启动 ComfyUI 服务被拒：${backendProc.lastError}`);
          return { ok: false, verdict: heal.verdict, error: backendProc.lastError, note: heal.note, skipped: heal.skipped, url: baseUrl };
        }
      }
    }
  }
  // 去重（三路 start 都走本入口）：in-flight → state 文件标记 → 计划任务 Running 兜底
  const dedup = detectStarting();
  if (dedup.starting) {
    return {
      ok: true, already: true, starting: true, state: "starting",
      detail: dedup.detail, startedAt: dedup.startedAt || backendProc.startedAt,
      logFile: backendProc.logFile, url: baseUrl,
    };
  }
  const t = resolveLaunchTarget(overridePath);
  if (!t.ok) {
    backendProc.lastError = "未找到可启动的 ComfyUI 安装（缺 main.py 或缺 venv python）";
    backendProc.starting = false;
    backendProc.lastStartResult = { at: new Date().toISOString(), ok: false, error: backendProc.lastError };
    saveBackendState();
    return { ok: false, error: backendProc.lastError, tried: t.tried, roots: t.roots };
  }

  const dir = logFilePath ? dirname(logFilePath) : process.cwd();
  const launcher = join(dir, LAUNCHER_NAME);
  const launcherVbs = join(dir, LAUNCHER_VBS_NAME);
  const logFile = join(dir, "backend.log");
  // ComfyUI-Manager（pip 版，2025-12 起官方集成）：site-packages 里装了 comfyui_manager 就在启动参数里启用。
  // 没装则不加参数——对未配置 Manager 的环境保持原行为兼容。
  // 参考：blog.comfy.org/p/meet-the-new-comfyui-manager（非 Desktop 需 pip 包 + --enable-manager）
  const pyDir = dirname(t.python);
  const useManager = [
    join(pyDir, "..", "Lib", "site-packages", "comfyui_manager"),
    join(pyDir, "Lib", "site-packages", "comfyui_manager"),
  ].some((p) => existsSync(p));
  // 用户配置的额外参数与启动前环境变量（launchCfg，落盘见 launchCfgPath）：
  // 空配置时生成的 .cmd 与改造前逐字节一致（见 buildLauncherScript 的说明）。
  const script = buildLauncherScript({
    python: t.python,
    cwd: t.cwd,
    host: backend.host,
    port: backend.port,
    logFile,
    useManager,
    launchCfg,
  });
  // 隐藏窗口：任务若直接指向 .cmd，Windows 会开一个可见控制台（实测：任务栏多出一个 cmd 窗口）。
  // 改用 wscript 的 Run(..., 0, False) 隐藏拉起；wscript 不可用（组策略禁脚本宿主）时回退直接 .cmd。
  const useVbs = existsSync(WSCRIPT_EXE);
  const vbsScript = [
    "' Hana-ComfyUI service launcher (auto-generated by the app; do not edit)",
    "' Purpose: run backend-launcher.cmd with a hidden window (no console popup from the scheduled task)",
    "Dim sh, q",
    "Set sh = CreateObject(\"WScript.Shell\")",
    "q = Chr(34)",
    `sh.Run "cmd /c " & q & "${launcher}" & q, 0, False`,
    "",
  ].join("\r\n");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(launcher, script, "utf8");
    if (useVbs) writeFileSync(launcherVbs, vbsScript, "utf8");
  } catch (e) {
    backendProc.lastError = `启动器写入失败：${(e && e.message) || e}`;
    backendProc.starting = false;
    backendProc.lastStartResult = { at: new Date().toISOString(), ok: false, error: backendProc.lastError };
    saveBackendState();
    return { ok: false, error: backendProc.lastError };
  }

  // 任务命令行：vbs 分支整串交给 Task Scheduler，路径带空格靠内部引号（与 launcher 同一坑）
  const taskCommand = useVbs ? `${WSCRIPT_EXE} //B //NoLogo "${launcherVbs}"` : `"${launcher}"`;
  runExe("schtasks.exe", ["/delete", "/tn", BACKEND_TASK_NAME, "/f"], 15_000); // 任务不存在会非零退出，忽略
  // 2026-09-23 实测：不加引号 → Last Result -2147024703；加引号 → 任务 Running、服务起得来。
  const cr = runExe("schtasks.exe", ["/create", "/tn", BACKEND_TASK_NAME, "/tr", taskCommand, "/sc", "once", "/st", "00:00", "/f"], 20_000);
  if (cr.code !== 0) {
    backendProc.lastError = `计划任务创建失败：${cr.stderr || cr.error || `exit ${cr.code}`}`;
    backendProc.starting = false;
    backendProc.lastStartResult = { at: new Date().toISOString(), ok: false, error: backendProc.lastError };
    saveBackendState();
    logErr(`启动 ComfyUI 服务失败：${backendProc.lastError}`);
    return { ok: false, error: backendProc.lastError, launcher };
  }
  const rr = runExe("schtasks.exe", ["/run", "/tn", BACKEND_TASK_NAME], 20_000);
  if (rr.code !== 0) {
    backendProc.lastError = `计划任务启动失败：${rr.stderr || rr.error || `exit ${rr.code}`}`;
    backendProc.starting = false;
    backendProc.lastStartResult = { at: new Date().toISOString(), ok: false, error: backendProc.lastError };
    saveBackendState();
    logErr(`启动 ComfyUI 服务失败：${backendProc.lastError}`);
    return { ok: false, error: backendProc.lastError, launcher };
  }

  backendProc.startedAt = new Date().toISOString();
  backendProc.install = t.install.path;
  backendProc.python = t.python;
  backendProc.mainPy = t.mainPy;
  backendProc.launcher = launcher;
  backendProc.logFile = logFile;
  backendProc.starting = true;          // 启动中：供去重与「排除自身」窗口使用
  backendProc.lastStartResult = { at: backendProc.startedAt, ok: true, accepted: true };
  startInFlight = Date.now();
  backendProc.lastError = null;
  saveBackendState();
  pidCache = { at: 0, pids: [] };
  log(`请求启动 ComfyUI 服务：${t.python} main.py（cwd=${t.cwd}，日志 ${logFile}，启动器 ${useVbs ? launcherVbs : launcher}，manager=${useManager ? "on" : "off"}，额外参数=${launchCfg.extraArgs ? JSON.stringify(launchCfg.extraArgs) : "无"}，启动前环境变量=${launchCfg.env.length} 项）`);

  // 兜底诊断：90s 后仍未就绪就把成因指向可查的两处（否则面板只会显示“不可达”，无从下手）
  setTimeout(async () => {
    if (backend.reachable) return;
    await probeBackend();
    if (backend.reachable) return;
    backendProc.lastError = "服务启动 90 秒后仍不可达：查 logs/backend.log 与计划任务 HanaComfyUI-Backend 的 Last Result";
    saveBackendState();
    warn(`ComfyUI 服务 90s 未就绪（见 ${logFile}）`);
  }, 90_000).unref?.();

  return {
    ok: true,
    accepted: true,
    install: t.install.path,
    python: t.python,
    mainPy: t.mainPy,
    cwd: t.cwd,
    launcher: useVbs ? launcherVbs : launcher,
    launcherCmd: launcher,
    hidden: useVbs,
    manager: useManager,
    launch: { extraArgs: launchCfg.extraArgs, envCount: launchCfg.env.length },
    logFile,
    url: `http://${backend.host}:${backend.port}`,
  };
}

// taskkill 等中文系统工具输出是 GBK，而 runExe 按 utf8 解码 → 日志会出「????」乱码。
// 停止日志要可读（issue #3），这里单独拿原始 buffer 按 GBK 解码。
function killPidTree(pid) {
  const r = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    timeout: 20_000, windowsHide: true, env: CHILD_ENV,
  });
  let text = "";
  const raw = Buffer.concat([r.stdout || Buffer.alloc(0), r.stderr || Buffer.alloc(0)]);
  if (raw.length) {
    try { text = new TextDecoder("gbk").decode(raw); }
    catch { text = raw.toString("utf8"); }
  }
  const code = r.status === null || r.status === undefined ? -1 : r.status;
  text = String(text || "").replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  if (text.length > 240) text = `${text.slice(0, 240)}…`;
  return { code, text: text || (r.error ? String(r.error.message) : "") };
}

// 归属校验（停止闸二）：listeningPids 只按端口取 pid，不回答「谁在监听」。
// 三条件与命令行兜底同一口径：python*.exe + main.py + --port=<port>。
// 降级策略（受限令牌下 CIM 可能被拒、命令行读不到）：
//   verified    —— 命令行可读且三条件全中：可杀
//   mismatched  —— 命令行可读但不含 ComfyUI 特征：**不杀**（拒绝并报出它的命令行摘要）
//   unverifiable—— 命令行不可读（既知降级情形）：**放行但标注**，不把「读不到」当「不是」
function verifyListenerOwnership(info, port) {
  const name = info && info.name ? basename(String(info.name)) : "";
  const cmdline = info && info.cmdline != null ? String(info.cmdline) : "";
  if (!cmdline) {
    return {
      verdict: "unverifiable",
      reason: info && info.name
        ? `命令行不可读（映像名 ${name}，受限令牌或 Get-Process/tasklist 降级）`
        : "进程信息与命令行均不可读（受限令牌，或进程已退出）",
    };
  }
  const cl = cmdline.toLowerCase();
  const firstToken = basename(cl.split(/\s+/)[0].replace(/"/g, ""));
  const imageOk = PY_IMAGE_RE.test(name) || (!name && PY_IMAGE_RE.test(firstToken));
  const mainOk = /(^|[\\/\s"'])main\.py([\s"']|$)/i.test(cl);
  const pv = portArgValue(cl);
  if (imageOk && mainOk && pv === Number(port)) return { verdict: "verified", reason: null };
  const brief = cmdline.replace(/\s+/g, " ").trim().slice(0, 160);
  const why = !imageOk
    ? `映像名不是 python*.exe（${name || firstToken || "未知"}）`
    : (!mainOk ? "命令行不含 main.py" : `--port=${pv === null ? "（无）" : pv} ≠ ${port}`);
  return { verdict: "mismatched", reason: `${why}；cmdline=${brief}` };
}

// 静默探测：只回答「此刻后端可达吗」，作为停止回执的佐证字段。
// 为什么不用 probeBackend（2026-11-03 实踩）：它会翻转全局 backend.reachable 并打「转为不可达」warn，
//   而停止后不可达**本来就是停止的结果**，日志读起来像因果倒置（把停止的后果当成了杀进程的原因）。
async function probeBackendSilent() {
  try {
    const res = await fetch(`http://${backend.host}:${backend.port}/system_stats`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    return { reachable: res.ok, detail: `/system_stats HTTP ${res.status}` };
  } catch (e) {
    return { reachable: false, detail: classifyProbeError(e) };
  }
}

// 停止 8188 上的 ComfyUI 本体。opts：
//   force  —— true 时穿过「启动宽限」闸（用户显式点停止、重启类流程）
//   source —— 调用方标识，写进日志与回执，回答「这次是谁停的」
// 两道闸（2026-11-03 John 定；agent 仍允许停服务，但必须过闸）：
//   闸一·启动宽限：backendProc.starting 且在 START_GRACE_MS 内且未 force → 不杀（branch=starting-grace）
//   闸二·归属校验：端口上的 pid 必须自证是 ComfyUI（python + main.py + --port），不匹配的跳过不杀
async function stopBackendService(opts = {}) {
  const force = opts.force === true;
  const source = typeof opts.source === "string" && opts.source.trim() ? opts.source.trim().slice(0, 64) : "unknown";
  const srcTag = `src=${source} force=${force}`;

  // 闸一·启动宽限：宁可让调用方报错，也不杀一个正在起来的进程（更新流程正是靠这条兜住）。
  // 锚点取 startedAt；缺 startedAt 时退到本进程内的 startInFlight（同 startWindowOpen 口径）；
  // 两者都没有 = 没有任何「正在启动」的证据，不拦。
  if (!force && backendProc.starting === true) {
    const anchor = backendProc.startedAt ? Date.parse(backendProc.startedAt) : (startInFlight || 0);
    if (anchor && Date.now() - anchor < START_GRACE_MS) {
      const sec = Math.max(0, Math.round((Date.now() - anchor) / 1000));
      const note = `服务正在启动（已 ${sec} 秒），如确需强制停止请带 force=true`;
      backendProc.lastStop = {
        at: new Date().toISOString(), pids: [], stopped: [], alive: true,
        ok: false, branch: "starting-grace", source, force,
      };
      saveBackendState();
      warn(`停止 ComfyUI 服务被拦（启动宽限）：${srcTag} 启动已 ${sec}s < ${Math.round(START_GRACE_MS / 1000)}s，未杀任何进程`);
      return {
        ok: false, branch: "starting-grace", note, error: note,
        source, force, pids: [], stopped: [], failed: [], alive: true, already: false, survivors: [],
      };
    }
  }

  pidCache = { at: 0, pids: [], diag: null }; // 强制重查：不强依赖「可达」判断（端口有监听但 HTTP 不响时也要能撤）
  const pids = listeningPids({ force: true }); // force：不吃 5s 缓存，停止必须拿最新结论
  const diag = pidCache.diag;
  const sources = pidSourcesText(diag);

  // 闸二·归属校验：逐 pid 自证，不匹配的不进 kill 队列（不让「端口上有个 pid」直接等于「可以杀」）
  const targets = [];
  const skipped = [];
  const unverified = [];
  if (pids.length) {
    const infos = queryProcessInfo(pids);
    for (const pid of pids) {
      const own = verifyListenerOwnership(infos.get(pid), backend.port);
      if (own.verdict === "mismatched") {
        skipped.push({ pid, reason: own.reason });
        warn(`停止服务跳过 pid=${pid}：端口 ${backend.port} 的监听者不像 ComfyUI（${own.reason}） ${srcTag}`);
        continue;
      }
      if (own.verdict === "unverifiable") {
        unverified.push({ pid, reason: own.reason });
        warn(`停止服务无法校验 pid=${pid} 归属（${own.reason}）→ 放行，branch 记 owner-unverified ${srcTag}`);
      }
      targets.push(pid);
    }
  }

  const stopped = [];
  const failed = [];
  for (const pid of targets) {
    const k = killPidTree(pid);
    if (k.code === 0) stopped.push(pid);
    else failed.push({ pid, error: k.text || `exit ${k.code}` });
  }
  // 一个 pid 都不可信（全被归属校验跳过）时不动计划任务：这不是一次成立的「停止」，别顺手改启动器状态
  const foreignOnly = pids.length > 0 && targets.length === 0;
  if (!foreignOnly) {
    // 只有真停掉了东西才删启动器任务（2026-11-27）：pids=[] / 全 taskkill 失败时
    //   删任务属于「没停成还偷了人家的启动器」，下次启动直接找不到任务。
    if (stopped.length > 0) runExe("schtasks.exe", ["/delete", "/tn", BACKEND_TASK_NAME, "/f"], 15_000);
    backendProc.starting = false;
    startInFlight = null;
  }

  // 硬证据 1：等这些 pid **真正终结**（内核等待，不是轮询也不是固定 sleep）。
  // 原来的 `sleep 800ms 后查一次」会把「正在退出」误判成 survivors（2026-10-21 实踩）。
  // 返回 survivor 才算真没杀成；内核等待失败（受限令牌）时 ok=false，降级为快照，
  // 此时 survivors 的结论仍可用但要当「没等过」看。
  const waited = targets.length ? waitPidsExit(targets, 8_000) : { ok: true, alive: [], waitedMs: 0 };
  const survivors = waited.alive;
  if (survivors.length) {
    log(`停止后仍有进程未退出（等 ${waited.waitedMs}ms）：${survivors.join(",")}${waited.ok ? "" : "（内核等待不可用，仅为快照）"}`);
  }
  // 硬证据 2：停止后独立做一次 TCP 连接探测（连上=true / ECONNREFUSED=false / 超时=null）
  let portListening = await probePortListening(backend.port);
  if (portListening === true) {
    // true 分支复核：只允许 true→false 降级（避免把「正在退出」误判成「仍在运行」）
    await new Promise((r) => setTimeout(r, 700));
    if ((await probePortListening(backend.port)) === false) portListening = false;
  }
  const probe = await probeBackendSilent(); // 静默：只作佐证，不翻转全局状态、不打「转为不可达」
  const reachable = probe.reachable;
  pidCache = { at: 0, pids: [], diag: null };

  const verdict = decideStopOutcome({ pids: targets, survivors, portListening, reachable, failed, port: backend.port });
  let ok = verdict.ok;
  let branch = verdict.branch;
  let errorText = verdict.error;
  // 全被归属校验拦下 → 明确 ok:false（不能让调用方以为停成功了）；部分被拦时按杀后证据判（通常会是 killed-but-listening）
  if (!stopped.length && skipped.length) {
    ok = false;
    branch = "foreign-listener";
    errorText = `端口 ${backend.port} 的监听进程不是 ComfyUI，未终止任何进程：${skipped.map((x) => `pid=${x.pid} ${x.reason}`).join("; ")}`;
  } else if (ok && unverified.length) {
    branch = "owner-unverified"; // 杀成功了，但归属只是读不到命令行而非证实：降级标注，不改结论
  }
  const alive = survivors.length > 0 || portListening !== false; // 旧字段兼容：可能仍在跑（不用 reachable 代言）
  backendProc.lastStop = {
    at: new Date().toISOString(), pids, targets, stopped, alive, survivors, portListening,
    ok, branch, source, force, skipped,
  };
  backendProc.lastError = ok
    ? null
    : (survivors.length || failed.length
        ? `部分进程未能终止：${JSON.stringify(failed)}${survivors.length ? `，存活：${survivors.join(",")}` : ""}`
        : errorText);
  saveBackendState();
  const elimText = diag && diag.cmdline && (diag.cmdline.eliminated || []).length
    ? ` 淘汰: ${diag.cmdline.eliminated.map((e) => `pid=${e.pid} ${e.reason}`).join("; ")}`
    : "";
  const skipText = skipped.length ? ` 跳过: ${skipped.map((x) => `pid=${x.pid} ${x.reason}`).join("; ")}` : "";
  // pids=[]（什么都没找到）时明确告诉调用方「本轮未做任何清理」，避免被当成「已停止且已清理」
  const noPidNote = pids.length === 0 ? "未找到监听进程，未做任何清理（计划任务未删除）" : null;
  const line = `停止 ComfyUI 服务：${srcTag} pids=${JSON.stringify(pids)} 采用=${JSON.stringify(targets)} stopped=${JSON.stringify(stopped)} 仍可达=${reachable}（${probe.detail}） ok=${ok}[${branch}]（源: ${sources}${elimText}${skipText}）${errorText ? ` error=${errorText}` : ""}`;
  if (ok) log(line); else logErr(line);
  return {
    ok,
    pids,
    targets,
    stopped,
    failed,
    alive,
    already: pids.length === 0,
    survivors,
    portListening,
    branch,
    source,
    force,
    sources,
    reachable,
    probe,
    skipped,
    unverified,
    ...(noPidNote ? { note: noPidNote } : {}),
    ...(errorText ? { error: errorText } : {}),
  };
}

// ── 8188「僵死进程」诊断与清理（2026-11-26）────────────────────────────────
// 真实故障：ComfyUI 崩在 access violation → 进程不退出、8188 仍 LISTENING，但 /system_stats
//   直接 connect 失败；此时再点「启动服务」只会因端口绑不上而干等 90s（计划任务起了、python 报占用）。
// 口径：这里只回答「谁在占端口、它是不是 ComfyUI、此刻 HTTP 通不通」；能不能杀由归属校验
//   （verifyListenerOwnership，与停止闸二同一口径）决定，mismatched 一律不碰。
const STUCK_CACHE_MS = 5_000;                       // 与 listeningPids 的 5s 同频：/status 轮询不额外多跑一套探测
const stuckDiag = { at: 0, port: null, data: null }; // 最近一次诊断快照（/status 直接复用，force 时重算）

// 端口占用诊断（响应契约见文件头 /_relay/backend/stuck）。opts：
//   force    —— 不吃 5s 缓存（诊断端点与清理前都用 true：要的就是「此刻」）
//   reachable—— 调用方已有的可达结论（/status 用：同一轮刚 probeBackend 过，别再打一次 /system_stats）
async function diagnoseStuckPort(opts = {}) {
  const port = backend.port;
  const force = opts.force === true;
  if (!force && stuckDiag.data && stuckDiag.port === port && Date.now() - stuckDiag.at < STUCK_CACHE_MS) {
    return stuckDiag.data;
  }
  const pids = listeningPids({ force }); // 5s 缓存口径与停止服务一致；force 供清理后复查
  // 端口占用与 pid 枚举解耦（issue #3 第二形态）：PID 不可见（受限令牌 / 其他用户 / 提权拉起）时
  //   枚举回来是空数组，旧口径 occupied=false → verdict="free" → 面板给「启动」不给「终止僵死进程」，
  //   而启动又会因端口真被占而干等。现在 occupied = TCP 连得上 或 枚举到 pid（两者取或）。
  //   probe=null（超时/其他错误）只表示没探出来，不能反向否掉枚举结果，所以不做反向压制。
  const probeListening = await probePortListening(port);
  const occupied = probeListening === true || pids.length > 0;
  const entries = [];
  let responsive = false;
  if (occupied) {
    if (typeof opts.reachable === "boolean") {
      responsive = opts.reachable;
    } else {
      const probe = await probeBackendSilent(); // 静默：不翻转全局 backend.reachable
      responsive = probe.reachable;
    }
    const infos = queryProcessInfo(pids);
    for (const pid of pids) {
      const info = infos.get(pid);
      const own = verifyListenerOwnership(info, port);
      const raw = info && info.cmdline ? String(info.cmdline).replace(/\s+/g, " ").trim() : "";
      entries.push({
        pid,
        name: (info && info.name) || null,
        verdict: own.verdict,
        reason: own.reason || null,
        cmdlineBrief: raw ? (raw.length > 160 ? `${raw.slice(0, 160)}…` : raw) : "（命令行不可读）",
      });
    }
  }
  // 判定：无监听=free / 可达=live / 有监听但定位不到 pid=unknown-owner /
  //       不可达且有自证或读不到命令行的 pid=stuck / 全 mismatched=foreign
  const unknownOwner = occupied && !responsive && pids.length === 0;
  const verdict = !occupied
    ? "free"
    : (responsive
        ? "live"
        : (unknownOwner ? "unknown-owner" : (entries.some((e) => e.verdict !== "mismatched") ? "stuck" : "foreign")));
  // recommendation 新增 manual：占用与 pid 枚举解耦后必然多出「有人占着但本机看不见是谁」这一态，
  //   它不是 stuck（不能自动杀）也不是 free（不能直接启动），交人工确认。调用方按本字段分支。
  const recommendation = verdict === "free"
    ? "start"
    : verdict === "live"
      ? "stop"
      : verdict === "stuck"
        ? "kill-stuck"
        : verdict === "unknown-owner" ? "manual" : "none";
  const note = unknownOwner
    ? `端口 ${port} 有监听但本机定位不到监听进程（常见于进程由其他用户/提权拉起，或系统枚举被限制），请用管理员权限运行或用 netstat -ano 人工确认后结束该进程`
    : null;
  const data = { ok: true, port, occupied, responsive, verdict, pids: entries, recommendation, note, portListening: probeListening, checkedAt: new Date().toISOString() };
  stuckDiag.at = Date.now();
  stuckDiag.port = port;
  stuckDiag.data = data;
  return data;
}

// 清理僵死进程（响应契约见文件头 /_relay/backend/kill-stuck）。opts：dryRun / source。
// 顺序即判定优先级：live 拒杀 → free 不用杀 → 全 mismatched 是别人家的 → dryRun 只诊断 → 真杀 → 复查。
async function killStuckBackend(opts = {}) {
  const port = backend.port;
  const dryRun = opts.dryRun === true;
  const source = typeof opts.source === "string" && opts.source.trim() ? opts.source.trim().slice(0, 64) : "unknown";
  const before = await diagnoseStuckPort({ force: true }); // 清理必须拿最新结论，不吃 5s 缓存
  const pids = before.pids.map((p) => p.pid);
  const killed = [];
  const skipped = [];
  const out = {
    ok: false,
    port,
    dryRun,
    source,
    before: { occupied: before.occupied, responsive: before.responsive, verdict: before.verdict },
    killed,
    skipped,
    after: { occupied: before.occupied, responsive: before.responsive },
    verdict: "nothing-to-kill",
    note: "",
  };
  const line = () => `僵死进程清理：src=${source} dryRun=${dryRun} pids=${JSON.stringify(pids)} killed=${JSON.stringify(killed.map((k) => k.pid))} skipped=${JSON.stringify(skipped.map((s) => s.pid))} 后：occupied=${out.after.occupied} responsive=${out.after.responsive}`;

  // 1) 后端还活着 → 不是僵死，交给「停止服务」（它有两道闸：启动宽限 + 归属校验）
  if (before.verdict === "live") {
    out.verdict = "refused-live";
    out.note = `后端在端口 ${port} 上仍可达，拒绝清理；如需停止请改用停止服务（POST /_relay/backend/stop）`;
    log(line());
    return out;
  }
  // 2) 没人监听 → 本来就没事
  if (!before.occupied) {
    out.ok = true;
    out.verdict = "not-needed";
    out.note = `端口 ${port} 上没有监听进程，无需清理`;
    log(line());
    return out;
  }
  // 2.5) 有监听但定位不到 pid（issue #3 第二形态）：绝不假装杀成功，也不猜 pid
  if (!pids.length) {
    out.verdict = "no-pid";
    out.note = `端口 ${port} 有监听但本机定位不到监听进程（常见于进程由其他用户/提权拉起，或系统枚举被限制），请用管理员权限运行或用 netstat -ano 人工确认后结束该进程；未终止任何进程`;
    logErr(line());
    return out;
  }
  // 3) 归属分拣：mismatched 是别人的进程，记进 skipped，不进 kill 队列
  const targets = [];
  for (const p of before.pids) {
    if (p.verdict === "mismatched") skipped.push({ pid: p.pid, name: p.name, reason: p.reason || "端口监听者不像 ComfyUI" });
    else targets.push(p);
  }
  if (!targets.length) {
    out.verdict = "foreign-only";
    out.note = `端口 ${port} 被非 ComfyUI 进程占用（${skipped.map((s) => `pid=${s.pid} ${s.name || "?"}：${s.reason}`).join("；")}），未终止任何进程`;
    log(line());
    return out;
  }
  // 4) dryRun：只诊断不杀
  if (dryRun) {
    out.ok = true;
    out.note = `dryRun：未执行杀进程；将终止 ${targets.map((t) => `pid=${t.pid}(${t.verdict})`).join("、")}`;
    log(line());
    return out;
  }
  // 5) 真杀（taskkill /T /F，与停止服务同一手段）
  for (const t of targets) {
    const k = killPidTree(t.pid);
    if (k.code === 0) killed.push({ pid: t.pid, name: t.name || null });
    else skipped.push({ pid: t.pid, name: t.name || null, reason: `taskkill 失败：${k.text || `exit ${k.code}`}` });
  }
  // 复查：force 重查监听（缓存里是杀之前的结论，没意义）+ 静默探测 + 独立 TCP 探测
  //   （issue #3 第二形态：pid 枚举可能与真实占用脱钩，复查不能只看 remain 长度）
  const remain = listeningPids({ force: true });
  const probe = await probeBackendSilent();
  const stillListening = (await probePortListening(port)) === true;
  out.after = { occupied: remain.length > 0 || stillListening, responsive: probe.reachable };
  if (out.after.occupied) {
    out.verdict = killed.length ? "killed" : "nothing-to-kill";
    out.note = remain.length
      ? `清理后端口 ${port} 仍有监听：剩余 pid=${remain.join(",")}（${probe.detail}）；已终止 ${killed.length ? killed.map((k) => `pid=${k.pid}`).join("、") : "无"}`
      : `清理后端口 ${port} 仍连得上，但本机定位不到监听进程（可能被其他实例/其他用户接手，或系统枚举被限制）；已终止 ${killed.length ? killed.map((k) => `pid=${k.pid}`).join("、") : "无"}`;
    logErr(line());
    return out;
  }
  out.ok = killed.length > 0;
  out.verdict = killed.length ? "killed" : "nothing-to-kill";
  out.note = killed.length
    ? `已终止僵死进程 ${killed.map((k) => `pid=${k.pid}`).join("、")}；端口 ${port} 已释放（探测：${probe.detail}）`
    : `归属校验通过但未终止任何进程：${skipped.map((s) => `pid=${s.pid} ${s.reason}`).join("；")}`;
  if (out.ok) log(line()); else logErr(line());
  return out;
}

// ── 拉起服务·T1 中继层（环境检查 / 快照清理 / 去重 / 等待就绪）───────────────────
// 入口：POST /_relay/backend/envcheck | /wait | /clear（均需 controlKey）。
// 安全边界（方案 v2）：clear 只认 envcheck 的一次性快照；按快照复核 pid+启动时间+映像名，
//   列表外一律拒绝；分类靠映像名+命令行而非显存数值（WDDM 下 per-proc 显存常为 N/A）。
const START_GRACE_MS = 150_000;    // 启动窗口：此刻内不把自家 ComfyUI 判为异常
const START_INFLIGHT_MS = 180_000; // in-flight 标志兜底过期
const SNAPSHOT_TTL_MS = 180_000;   // 快照有效期
const CLEAR_RECHECK_MS = 2_500;    // 清理后复查等待（2–3s）
const envSnapshots = new Map();    // snapshotId -> {at, entries:Map<pid,{name,cmdline,startedAtMs,category,clearable}>}

// 受限令牌允许子进程，但 PowerShell CIM 可能被拒；实用候选链见 queryProcessInfo。
const PS_EXE = (() => {
  const p = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(p) ? p : "powershell.exe";
})();

const normPath = (s) => String(s || "").replace(/\\/g, "/");

function parseJsonRows(s) {
  const t = String(s || "").trim();
  if (!t) return [];
  try { const v = JSON.parse(t); return Array.isArray(v) ? v : [v]; } catch { return []; }
}
function epochFromCim(v) {
  if (v === null || v === undefined) return null;
  const m = String(v).match(/\/Date\((-?\d+)([+-]\d+)?\)\//);
  if (m) return Number(m[1]);
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? null : t;
}

// 取 PID 的映像名/命令行/启动时间。候选链（受限令牌下 CIM 可能被拒）：
//   ① Win32_Process（命令行+启动时间）② Get-Process（映像名+启动时间）③ tasklist（仅映像名）
function queryProcessInfo(pids) {
  const ids = [...new Set((pids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map();
  if (!ids.length) return out;
  const base = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
  const idList = ids.join(",");
  let r = runExe(PS_EXE, [...base, `$ids=@(${idList}); Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ProcessId } | Select-Object ProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress`], 15_000);
  let rows = parseJsonRows(r.stdout);
  if (rows.length) {
    for (const row of rows) {
      const pid = Number(row.ProcessId);
      if (!Number.isInteger(pid)) continue;
      out.set(pid, { pid, name: row.Name || null, cmdline: row.CommandLine || null, startedAtMs: epochFromCim(row.CreationDate) });
    }
    return out;
  }
  r = runExe(PS_EXE, [...base, `$ids=@(${idList}); Get-Process -Id $ids -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,StartTime,Path | ConvertTo-Json -Compress`], 12_000);
  rows = parseJsonRows(r.stdout);
  if (rows.length) {
    for (const row of rows) {
      const pid = Number(row.Id);
      if (!Number.isInteger(pid)) continue;
      const nm = row.Path ? basename(String(row.Path)) : (row.ProcessName ? `${row.ProcessName}.exe` : null);
      out.set(pid, { pid, name: nm, cmdline: null, startedAtMs: epochFromCim(row.StartTime) });
    }
    return out;
  }
  for (const pid of ids) {
    const t = runExe("tasklist.exe", ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"], 10_000);
    const m = String(t.stdout || "").match(/^"([^"]+)","(\d+)"/m);
    if (m) out.set(Number(m[2]), { pid: Number(m[2]), name: m[1], cmdline: null, startedAtMs: null });
  }
  return out;
}

// nvidia-smi 计算进程（--query-compute-apps）。失败降级：调用方只警告不阻塞。
function smiComputeApps() {
  const r = runExe(SMI_PATH, ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"], 8_000);
  if (r.code !== 0) return { ok: false, error: r.stderr || r.error || `nvidia-smi exit ${r.code}`, rows: [] };
  const rows = [];
  for (const line of String(r.stdout || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const i = t.indexOf(",");
    if (i < 0) continue;
    const pid = Number(t.slice(0, i).trim());
    const rest = t.slice(i + 1).trim();
    const j = rest.lastIndexOf(",");
    const name = (j >= 0 ? rest.slice(0, j) : rest).trim();
    const used = j >= 0 ? rest.slice(j + 1).trim() : null;
    if (Number.isInteger(pid) && pid > 0) rows.push({ pid, name, usedMemory: used });
  }
  return { ok: true, rows };
}

// 分类：已知推理/模型服务映像名，或 python/node 且命令行带推理指纹（含另一路 ComfyUI main.py）。
// 注意 not 按显存数值判断（WDDM 下 used_memory 常为 [N/A]）。
const BLOCKER_IMAGE = /^(llama-server|llama_server|llama-kvmem-server|llama-cpp-server|ollama|ollama_llama_server|koboldcpp|text-generation-launcher|vllm|whisper-server|sd-server)(\.exe)?$/i;
function classifyCompute(name, cmdline) {
  const base = String(name || "").split(/[\\/]/).pop().toLowerCase();
  const cl = String(cmdline || "").toLowerCase();
  if (BLOCKER_IMAGE.test(base)) return "blocker";
  if (/^(python|pythonw|python3|python3\.\d+)(\.exe)?$/.test(base) || base === "node.exe") {
    if (/(llama|vllm|ollama|kobold|text-generation|--model\b|inference|whisper)/.test(cl)) return "blocker";
    if (/main\.py/.test(cl)) return "blocker";
  }
  return "other";
}

function startWindowOpen() {
  if (startInFlight && Date.now() - startInFlight < START_GRACE_MS) return true;
  const sa = backendProc.startedAt ? Date.parse(backendProc.startedAt) : 0;
  return !!sa && Date.now() - sa < START_GRACE_MS;
}

// 是否「正在启动/已运行的 ComfyUI 自身」：路径匹配为主，窗口自证为兜底。
// ③ 与 listening 解耦：启动窗口早期 8188 可能未监听，只要「main.py + 窗口开」即可自证（防自杀）。
function isSelfProc(pid, cmdline, startedAtMs) {
  const cl = normPath(String(cmdline || "").toLowerCase());
  if (backendProc.mainPy && cl.includes(normPath(String(backendProc.mainPy).toLowerCase()))) return true;
  if (backendProc.install && cl.includes(normPath(String(backendProc.install).toLowerCase())) && cl.includes("main.py")) return true;
  if (/main\.py/.test(cl) && startWindowOpen()) return true;
  return false;
}

// 去重判定（排在阻断逻辑之前）：in-flight → state 文件标记 → 计划任务 Running 兜底。
function detectStarting() {
  const now = Date.now();
  if (startInFlight && now - startInFlight < START_INFLIGHT_MS) {
    return { starting: true, detail: "已发起启动（in-flight，本中继进程内）", startedAt: new Date(startInFlight).toISOString() };
  }
  const sa = backendProc.startedAt ? Date.parse(backendProc.startedAt) : 0;
  if (backendProc.starting && sa && now - sa < START_GRACE_MS) {
    return { starting: true, detail: "状态文件标记启动中", startedAt: backendProc.startedAt };
  }
  const q = runExe("schtasks.exe", ["/query", "/tn", BACKEND_TASK_NAME, "/fo", "list"], 12_000);
  if (q.code === 0 && /(Status:\s*Running|状态[:：]\s*正在运行|Running)/i.test(q.stdout)) {
    return { starting: true, detail: "计划任务处于 Running（兜底判定）", startedAt: backendProc.startedAt };
  }
  return { starting: false };
}

function pruneSnapshots() {
  const now = Date.now();
  for (const [k, v] of envSnapshots) if (now - v.at > SNAPSHOT_TTL_MS) envSnapshots.delete(k);
}

// 长超时单探后端（用于 residual 前区分「忙/慢」与「真残留」）。任何 HTTP 响应都算“有响应”。
async function probeBackendBusy(timeoutMs = 13_000) {
  try {
    const res = await fetch(`http://${backend.host}:${backend.port}/system_stats`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
    return { responded: true, status: res.status };
  } catch (e) {
    return { responded: false, status: null, error: String((e && e.message) || e) };
  }
}

async function serviceEnvCheck() {
  const warnings = [];
  const analyzed = new Map(); // pid -> rec（可回指快照）
  const processes = [];

  // ── 1. GPU 计算进程 + 显存水位（nvidia-smi 可用性实测；失败降级不阻塞）──
  const smi = smiComputeApps();
  const gpu = { available: smi.ok, error: smi.ok ? null : smi.error, name: null, memoryTotalMiB: null, memoryUsedMiB: null, memoryFreeMiB: null, utilPct: null, usedPct: null, computeAppCount: smi.ok ? smi.rows.length : null };
  if (!smi.ok) {
    warnings.push(`nvidia-smi 不可用，已跳过 GPU 计算进程检查（${smi.error}）`);
  } else {
    const gr = runExe(SMI_PATH, ["--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu", "--format=csv,noheader,nounits"], 8_000);
    if (gr.code === 0) {
      const p = String(gr.stdout).split(/\r?\n/)[0].split(",").map((x) => x.trim());
      const num = (i) => { const v = parseFloat(p[i]); return Number.isNaN(v) ? null : v; };
      gpu.name = p[0] || null;
      gpu.memoryTotalMiB = num(1); gpu.memoryUsedMiB = num(2); gpu.memoryFreeMiB = num(3); gpu.utilPct = num(4);
      if (gpu.memoryTotalMiB && gpu.memoryUsedMiB != null) {
        gpu.usedPct = Math.round((gpu.memoryUsedMiB / gpu.memoryTotalMiB) * 1000) / 10;
        if (gpu.usedPct > 85) warnings.push(`显存水位偏高：${gpu.usedPct}%（>85%，可继续）`);
      }
    } else {
      warnings.push(`显存水位读取失败：${gr.stderr || gr.error || `exit ${gr.code}`}`);
    }
    for (const row of smi.rows) {
      const rec = { pid: row.pid, name: basename(String(row.name || "")), cmdline: null, startedAtMs: null, usedMemory: row.usedMemory || null, category: "other", clearable: false, reason: null };
      analyzed.set(row.pid, rec);
      processes.push(rec);
    }
  }

  // ── 2. 批量补齐映像名/命令行/启动时间（含 8188 监听者）──
  const portPids = listeningPids();
  const wantPids = [...new Set([...analyzed.keys(), ...portPids])];
  const info = queryProcessInfo(wantPids);
  for (const pid of wantPids) {
    const i = info.get(pid) || {};
    let rec = analyzed.get(pid);
    if (!rec) {
      rec = { pid, name: i.name || null, cmdline: i.cmdline || null, startedAtMs: i.startedAtMs ?? null, usedMemory: null, category: "other", clearable: false, reason: null };
      analyzed.set(pid, rec); processes.push(rec);
    } else {
      if (i.name) rec.name = i.name;
      if (i.cmdline) rec.cmdline = i.cmdline;
      if (i.startedAtMs != null) rec.startedAtMs = i.startedAtMs;
    }
  }
  if (!info.size && wantPids.length) warnings.push("进程详情查询失败（CIM/Get-Process/tasklist 均不可用），已按映像名降级判定");

  // ── 3. 分类：先排除自身，其余按映像名+命令行（阻断项在端口探测后统一汇总）──
  for (const rec of processes) {
    if (rec.pid && isSelfProc(rec.pid, rec.cmdline || rec.name, rec.startedAtMs)) { rec.category = "self"; rec.reason = null; continue; }
    if (classifyCompute(rec.name, rec.cmdline) === "blocker") {
      rec.category = "blocker"; rec.clearable = true; rec.reason = "GPU 计算进程：疑似其他模型/推理服务";
    }
  }

  // ── 4. 8188 端口探测（健康可达 → 无需拉起；占用不可达 → 残留分类）──
  await probeBackend();
  const portBlockers = [];
  const port = { occupied: portPids.length > 0, pids: portPids, reachable: backend.reachable, owners: [], note: null };
  if (port.occupied && backend.reachable) {
    port.note = "8188 健康可达（无需拉起）";
    for (const pid of portPids) { const r = analyzed.get(pid); if (r) { r.category = "self"; r.clearable = false; r.reason = null; } }
  } else if (port.occupied && !backend.reachable) {
    const inWindow = startWindowOpen();
    // 标 residual 前做一次长超时（10–15s）单探：有响应 → 忙/慢，不标可清。
    // 启动窗口内直接按自身处理，不做长探（省时且防自杀）。
    let busy = { responded: false, status: null };
    if (!inWindow) busy = await probeBackendBusy(13_000);
    port.owners = portPids.map((pid) => {
      const r = analyzed.get(pid) || {};
      const comfy = /(^|[\\/ ])(main\.py|server\.py)(\s|$)/i.test(String(r.cmdline || "")) || isSelfProc(pid, r.cmdline, r.startedAtMs);
      return { pid, name: r.name || null, cmdline: r.cmdline || null, comfyui: comfy, note: null };
    });
    const comfyOwners = port.owners.filter((o) => o.comfyui);
    const foreign = port.owners.filter((o) => !o.comfyui);
    const residualClearable = [];
    for (const o of comfyOwners) {
      const r = analyzed.get(o.pid);
      if (inWindow) {
        // 窗口期监听者：保 self 语义、不可清（监听期 G 红线变体）
        if (r) { r.category = "self"; r.clearable = false; r.reason = null; }
        o.note = "启动窗口内监听，保持自身（不清理）";
      } else if (busy.responded) {
        // 有响应但慢/忙：仅报告，不阻断
        if (r) { r.category = "self"; r.clearable = false; r.reason = null; }
        o.note = `8188 有响应（HTTP ${busy.status}）但慢/忙，等待或重试（不清理）`;
      } else {
        if (r) { r.category = "port-residual"; r.clearable = true; r.reason = "8188 残留（ComfyUI 监听且无响应）"; }
        o.note = "8188 监听无响应，判定为残留，可清理";
        residualClearable.push(o.pid);
      }
    }
    for (const o of foreign) { const r = analyzed.get(o.pid); if (r) { r.category = "port-foreign"; r.clearable = false; r.reason = "8188 被无关进程占用（仅报告，不清理）"; } }
    if (inWindow && comfyOwners.length) warnings.push("启动窗口内 8188 已有监听（自身），保持 self 不清理");
    if (!inWindow && busy.responded && comfyOwners.length) warnings.push("8188 有监听且 /system_stats 有响应（慢/忙），未标记为可清理");
    if (residualClearable.length) portBlockers.push({ kind: "port-residual", pids: residualClearable, reason: "8188 被监听且无响应：残留 ComfyUI，可清除后重启" });
    if (foreign.length) portBlockers.push({ kind: "port-foreign", pids: foreign.map((o) => o.pid), reason: "8188 被监听但不可达：占用者非 ComfyUI，仅报告不清理" });
  }

  // ── 4b. 汇总阻断项（端口探测后再定，避免把可达的自身误判为阻断）──
  const blockers = [];
  for (const rec of processes) {
    if (rec.category === "blocker") blockers.push({ kind: "compute", pid: rec.pid, name: rec.name, cmdline: rec.cmdline, reason: rec.reason || "GPU 计算进程：疑似其他模型/推理服务" });
  }
  for (const b of portBlockers) blockers.push(b);

  // ── 5. 一次性快照（clear 只认它）──
  const snapshotId = randomBytes(12).toString("hex");
  const entries = new Map();
  for (const rec of analyzed.values()) entries.set(rec.pid, { name: rec.name, cmdline: rec.cmdline, startedAtMs: rec.startedAtMs, category: rec.category, clearable: !!rec.clearable });
  envSnapshots.set(snapshotId, { at: Date.now(), entries });
  pruneSnapshots();

  return { ok: blockers.length === 0, warnings, blockers, processes, gpu, port, snapshotId };
}

// 只认快照的清理：复核 pid+启动时间+映像名；列表外或不可清理项全拒；清理后复查不循环杀。
async function confirmAndClean(snapshotId, pids) {
  const wanted = Array.isArray(pids) ? [...new Set(pids.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
  const cleared = [];
  const refused = [];
  const snap = envSnapshots.get(String(snapshotId || ""));
  if (!snap) return { ok: false, cleared, refused: wanted.map((pid) => ({ pid, reason: "快照不存在或已过期（全部拒绝）" })), recheck: { ran: false, note: "无有效快照" } };
  if (!wanted.length) return { ok: true, cleared, refused, recheck: { ran: false, note: "未指定进程" } };

  const live = queryProcessInfo(wanted);
  for (const pid of wanted) {
    const s = snap.entries.get(pid);
    if (!s) { refused.push({ pid, reason: "不在快照列表内（拒绝）" }); continue; }
    if (!s.clearable) { refused.push({ pid, reason: s.category === "port-foreign" ? "8188 占用者非 ComfyUI，仅报告不清理" : "快照标记为不可清理（自身/正常进程）" }); continue; }
    const cur = live.get(pid);
    if (!cur) { refused.push({ pid, reason: "进程已不存在" }); continue; }
    const sn = s.name ? basename(s.name).toLowerCase() : null;
    const cn = cur.name ? basename(cur.name).toLowerCase() : null;
    if (sn && cn && sn !== cn) { refused.push({ pid, reason: `映像名不匹配（快照 ${s.name} / 当前 ${cur.name}）` }); continue; }
    if (s.startedAtMs && cur.startedAtMs && Math.abs(s.startedAtMs - cur.startedAtMs) > 2000) { refused.push({ pid, reason: "启动时间不匹配（PID 已被复用）" }); continue; }
    const r = runExe("taskkill.exe", ["/PID", String(pid), "/T", "/F"], 20_000);
    if (r.code === 0) cleared.push(pid);
    else refused.push({ pid, reason: r.stderr || r.error || `taskkill exit ${r.code}` });
  }

  await new Promise((r) => setTimeout(r, CLEAR_RECHECK_MS));
  pidCache = { at: 0, pids: [] };
  const still = listeningPids();
  await probeBackend();
  const recheck = { ran: true, at: new Date().toISOString(), portPids: still, reachable: backend.reachable, note: "" };
  if (still.length) {
    const ri = queryProcessInfo(still);
    recheck.owners = still.map((pid) => { const i = ri.get(pid) || {}; return { pid, name: i.name || null, cmdline: i.cmdline || null }; });
    if (cleared.length === 0) recheck.note = "未执行清理（无通过复核的进程）";
    else recheck.note = backend.reachable ? "清理后 8188 可达" : "清理后 8188 仍被占用（被重新拉起或未终止），未再循环清理";
  } else {
    recheck.note = cleared.length ? "8188 已释放" : "8188 未被占用";
  }
  return { ok: true, cleared, refused, recheck };
}

// 等待就绪：单次 ≤25s，只报「仍在启动」+日志路径，不杀进程。
async function serviceWait() {
  const budget = 25_000;
  const t0 = Date.now();
  await probeBackend();
  if (backend.reachable) return waitReady(0);
  const listening = listeningPids();
  const dd = detectStarting();
  if (!dd.starting && listening.length === 0 && !backendProc.starting) {
    const err = backendProc.lastError ? `；最近错误：${backendProc.lastError}` : "";
    return { state: "failed", detail: `未检测到启动中的服务（8188 监听进程数：${listening.length}）${err}` };
  }
  while (Date.now() - t0 < budget) {
    await new Promise((r) => setTimeout(r, 2_000));
    await probeBackend();
    if (backend.reachable) return waitReady(Math.round(Date.now() - t0));
  }
  const overGrace = backendProc.startedAt && (Date.now() - Date.parse(backendProc.startedAt) >= START_GRACE_MS);
  if (overGrace) return { state: "timeout", detail: `启动超过 ${Math.round(START_GRACE_MS / 1000)}s 仍未就绪（不杀进程）；日志：${backendProc.logFile || "未知"}`, listeningPids: listening };
  return { state: "starting", detail: `仍在启动（本轮 ${budget}ms 未就绪）；日志：${backendProc.logFile || "未知"}`, listeningPids: listening };

  function waitReady(extraMs) {
    const readyInMs = backendProc.startedAt ? Math.max(0, Date.now() - Date.parse(backendProc.startedAt)) : extraMs;
    if (backendProc.starting) { backendProc.starting = false; saveBackendState(); }
    if (startInFlight) startInFlight = null;
    return { state: "ready", readyInMs, detail: `服务就绪（ComfyUI ${(backend.system && backend.system.comfyui_version) || "?"}）` };
  }
}

// ── 主题同步（跨源下的宿主主题跟随）─────────────────────────────────────────
// 背景：工作区 iframe 直连 8188 后变成跨源（见 UI 注释），壳页再也摸不到 contentWindow，
// 于是把「写样式」改成「写信给 ComfyUI 服务端」：
//   ① Comfy.CustomColorPalettes.hana = { colors: { comfy_base, litegraph_base } } —— 面板/DOM + 画布/节点/连线
//   ② Comfy.ColorPalette = "hana" —— 选中它
// ComfyUI 的 POST /settings 是 {**settings, **new_settings} 合并写（app/app_settings.py 实测），
// 不会碰用户其他设置；色板由前端下次加载时读取，因此无需强刷正在编辑的画布。
// 键名与壳页 HANA_CSS_MAP / HANA_JS_MAP 同源（comfy_base / litegraph_base），直接复用。
const THEME_PALETTE_ID = "hana";

async function backendJsonOrNull(path, method = "GET", body = null) {
  if (!backend.reachable) return null;
  try {
    const res = await fetch(`http://${backend.host}:${backend.port}${path}`, {
      method,
      signal: AbortSignal.timeout(10_000),
      headers: body ? { accept: "application/json", "content-type": "application/json" } : { accept: "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      log(`[theme] 后端 ${method} ${path} → HTTP ${res.status}`);
      return null;
    }
    // 注意：ComfyUI 的 POST /settings 成功时返回 **200 空 body**（app_settings.py 里是
    // web.Response(status=200)，不带 JSON）。不能假设响应体是 JSON——早前用 res.json()
    // 解析空体失败被当成“写入失败”，导致色板其实写成功了、壳页却收到 502 而没去重载界面
    // （2026-09-25 据 relay.log 定位）。所以：空体 / 非 JSON 都视为成功。
    const text = (await res.text()).trim();
    if (!text) return {};
    try { return JSON.parse(text); } catch { return {}; }
  } catch (e) {
    log(`[theme] 后端 ${method} ${path} 异常：${String((e && e.message) || e)}`);
    return null;
  }
}

async function applyThemeSettings(body) {
  if (!backend.reachable) {
    log("[theme] 写主题失败：后端不可达");
    return { ok: false, error: `后端 ${backend.host}:${backend.port} 不可达` };
  }
  const b = body && typeof body === "object" ? body : {};
  const colors = b.colors && typeof b.colors === "object" ? b.colors : null;
  const patch = {};
  if (colors) {
    const cur = await backendJsonOrNull("/api/settings");
    if (!cur) {
      log("[theme] 写主题失败：读取 /api/settings 未成功（后端未就绪 / 超时 / 非 2xx）");
      return { ok: false, error: "读取 ComfyUI 现有设置失败（后端未就绪或拒绝）" };
    }
    const existing = cur["Comfy.CustomColorPalettes"];
    const customs = existing && typeof existing === "object" ? { ...existing } : {};
    const def = {
      id: THEME_PALETTE_ID,
      name: "Hana（跟随宿主主题）",
      colors: {
        comfy_base: colors.comfy_base && typeof colors.comfy_base === "object" ? colors.comfy_base : {},
        litegraph_base: colors.litegraph_base && typeof colors.litegraph_base === "object" ? colors.litegraph_base : {},
        node_slot: colors.node_slot && typeof colors.node_slot === "object" ? colors.node_slot : {},
      },
    };
    if (typeof b.lightTheme === "boolean") def.light_theme = b.lightTheme;
    customs[THEME_PALETTE_ID] = def;
    patch["Comfy.CustomColorPalettes"] = customs;
    patch["Comfy.ColorPalette"] = THEME_PALETTE_ID;
  } else if (typeof b.palette === "string" && b.palette) {
    patch["Comfy.ColorPalette"] = b.palette; // 无细粒度配色时只跟随明暗（用 ComfyUI 内置色板）
  } else {
    return { ok: false, error: "需要 colors（自定义色板）或 palette（内置色板名）" };
  }
  const out = await backendJsonOrNull("/api/settings", "POST", patch);
  if (out === null) {
    log("[theme] 写主题失败：POST /api/settings 未接受（超时 / 非 2xx / 连接错误）");
    return { ok: false, error: "写入 ComfyUI 设置失败（后端未接受）" };
  }
  const d = colors && patch["Comfy.CustomColorPalettes"] ? patch["Comfy.CustomColorPalettes"][THEME_PALETTE_ID] : null;
  log(`主题已写入 ComfyUI 设置：palette=${patch["Comfy.ColorPalette"]}` +
    (d ? `（自定义色板 comfy_base=${Object.keys(d.colors.comfy_base).length} 项 litegraph_base=${Object.keys(d.colors.litegraph_base).length} 项）` : "（仅明暗）"));
  return {
    ok: true,
    applied: { palette: patch["Comfy.ColorPalette"], custom: !!d, comfyBaseKeys: d ? Object.keys(d.colors.comfy_base).length : 0 },
  };
}

// ── ComfyUI 本体更新（M11）──────────────────────────────────────────────
// 目标：源码安装的 ComfyUI 能在 App 里检查 / 执行更新（git pull 或切 tag + pip install -r requirements.txt）。
// 设计要点：
//   · 长任务（pip 可数分钟）必须后台跑 —— 用异步 spawn，绝不 spawnSync 卡住中继事件循环；
//   · 分支安装走 git pull --ff-only：不产生 merge commit；本地有未提交改动会明确失败，不擅自处理；
//   · 便携版（官方 update/update_comfyui_stable.bat 会 `git checkout <最新 v* tag>`）处于 detached HEAD，
//     pull 必定报 "not currently on a branch" —— 这种情况改走 fetch tags + checkout <最新 v* tag>；
//   · pip 走第三方镜像缺包时（如清华源缺 comfyui-workflow-templates-media-assets-02），
//     仅在输出命中「无匹配发行版 / 无满足版本」特征时回退官方 PyPI 重试一次，其它失败直接报错；
//   · 更新前记录旧 commit（更新后一并记录），失败时把成因与回退线索写清楚；
//   · 更新前先停服务（pip 覆盖文件时 8188 进程占用会失败）；更新后**不自动起服务**。
const UPDATE_LOG_TAIL_MAX = 60;
const GIT_TIMEOUT_MS = 120_000;
const PIP_TIMEOUT_MS = 30 * 60_000;
const PIP_ALL_RING = 200; // pip/git 全量环形缓冲行数：镜像缺包判据常在尾部之外（早滚出 tail）
const PYPI_OFFICIAL = "https://pypi.org/simple";
const TEMPLATES_PKG = "comfyui-workflow-templates";
const UPDATE_CHECK_TTL_MS = 60_000;

const updateProc = {
  running: false,
  phase: "idle",      // idle | stopping | fetching | pulling | installing | done | failed
  startedAt: null,
  finishedAt: null,
  before: null,       // { commit, describe, branch, dirty, dirtyDetail }
  after: null,
  steps: [],          // [{ name, ok, detail, at }]
  logTail: [],
  lastError: null,
};
let updateCheckCache = { at: 0, data: null };
let updateStateLoaded = false;

function updateStatePath() {
  const dir = logFilePath ? dirname(logFilePath) : process.cwd();
  return join(dir, "update-state.json");
}

function pushUpdateLog(line) {
  const s = String(line || "").replace(/\s+$/, "");
  if (!s) return;
  updateProc.logTail.push(s);
  if (updateProc.logTail.length > UPDATE_LOG_TAIL_MAX) {
    updateProc.logTail.splice(0, updateProc.logTail.length - UPDATE_LOG_TAIL_MAX);
  }
}

function saveUpdateState() {
  try {
    mkdirSync(dirname(updateStatePath()), { recursive: true });
    writeFileSync(updateStatePath(), JSON.stringify({ ...updateProc, savedAt: new Date().toISOString() }, null, 2), "utf8");
  } catch (e) { warn(`update-state 写入失败：${(e && e.message) || e}`); }
}

function loadUpdateState() {
  try {
    const raw = JSON.parse(readFileSync(updateStatePath(), "utf8"));
    Object.assign(updateProc, {
      running: false, // 进程已换，过期运行态不认
      phase: raw.phase === "done" || raw.phase === "failed" ? raw.phase : "idle",
      startedAt: raw.startedAt || null,
      finishedAt: raw.finishedAt || null,
      before: raw.before || null,
      after: raw.after || null,
      steps: Array.isArray(raw.steps) ? raw.steps.slice(-12) : [],
      logTail: Array.isArray(raw.logTail) ? raw.logTail.slice(-UPDATE_LOG_TAIL_MAX) : [],
      lastError: raw.lastError || null,
    });
  } catch { /* 首次运行没有状态文件，正常 */ }
}

// git 可执行文件：先 PATH，再常见安装位置（中继在宿主沙箱里，PATH 可能不全）
function resolveGit() {
  for (const exe of ["git.exe", "C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"]) {
    const r = runExe(exe, ["--version"], 8_000);
    if (r.code === 0) return { path: exe, version: r.stdout };
  }
  return null;
}

// 异步子进程（流式）：长任务专用。返回 { code, ok, tail, all? }
//   · tail：最后 12 行（人看的摘要）；
//   · all：仅当传入 all>0 时附加，最近 all 行的全量环形缓冲（判据用：镜像缺包/版本冲突的原始行
//     往往早在 tail 之前就滚出去了）。不传 all 时返回体与旧版完全一致（向后兼容）。
//   · envExtra：额外环境变量（pip 镜像回退要设 PIP_EXTRA_INDEX_URL），不传则用 CHILD_ENV。
function runStream(exe, args, { cwd = null, timeoutMs = GIT_TIMEOUT_MS, onLine = null, all = 0, envExtra = null } = {}) {
  return new Promise((resolve) => {
    const lines = [];
    const ring = all > 0 ? [] : null;
    const keep = (chunk) => {
      for (const raw of String(chunk || "").split(/\r?\n/)) {
        const s = raw.replace(/\s+$/, "");
        if (!s) continue;
        if (lines.length < 40) lines.push(s); else lines[lines.length - 1] = s;
        if (ring) {
          ring.push(s);
          if (ring.length > all) ring.splice(0, ring.length - all);
        }
        pushUpdateLog(s);
        if (onLine) onLine(s);
      }
    };
    const done = (code, tailText) => {
      const out = { code, ok: code === 0, tail: tailText };
      if (ring) out.all = ring.join("\n");
      resolve(out);
    };
    let child;
    try {
      child = spawn(exe, args, { cwd: cwd || undefined, windowsHide: true, env: envExtra ? { ...CHILD_ENV, ...envExtra } : CHILD_ENV });
    } catch (e) {
      return done(-1, String((e && e.message) || e));
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      pushUpdateLog(`[超时] ${basename(exe)} 超过 ${Math.round(timeoutMs / 1000)}s，已终止`);
    }, timeoutMs);
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (e) => { clearTimeout(timer); done(-1, String((e && e.message) || e)); });
    child.on("close", (code) => { clearTimeout(timer); done(code ?? -1, lines.slice(-12).join("\n")); });
  });
}

// ── 代理解析（2026-10-23）──────────────────────────────────────
// 实测事故：中继跑 git fetch 连续两次都在 21s 后报 "Could not connect to server"，
//   而同一台机上命令行 git ls-remote 只要 1.2s。
//   21s 是 Windows TCP SYN 重试耗尽的默认时间 → 说明流量在直连 github.com（被静默丢包），
//   根本没走代理。中继跑在宿主沙箱里，App 进程未必带 HTTP_PROXY/HTTPS_PROXY
//   （实测注册表用户级只有 NO_PROXY），中继的 git 也可能读不到 ~/.gitconfig。
// 对策：不依赖任何隐式配置，给网络类 git 命令显式带 -c http.proxy。
//   来源优先级：进程环境 → 系统代理（注册表 Internet Settings）→ 空（不加，保持原行为）。
let proxyCache = { at: 0, url: "", logged: false };
function resolveProxyUrl() {
  const now = Date.now();
  if (now - proxyCache.at < 30_000) return proxyCache.url;
  const pick = (v) => (typeof v === "string" && /^https?:\/\//i.test(v.trim()) ? v.trim() : "");
  let url = pick(process.env.HTTPS_PROXY) || pick(process.env.HTTP_PROXY)
    || pick(process.env.https_proxy) || pick(process.env.http_proxy) || "";
  if (!url) {
    try {
      const r = spawnSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings", "/v", "ProxyServer"], { windowsHide: true, encoding: "utf8", timeout: 4000 });
      const m = String((r && r.stdout) || "").match(/ProxyServer\s+REG_SZ\s+(\S+)/);
      if (m) {
        const v = m[1].trim();
        if (/^https?:\/\//i.test(v)) url = v;
        else if (/^[\w.-]+:\d+$/.test(v)) url = "http://" + v;
      }
    } catch { /* 忽略 */ }
  }
  proxyCache = { at: now, url, logged: proxyCache.logged && url === proxyCache.url };
  return url;
}

// 只给真正走网络的 git 子命令注入代理；本地命令（rev-parse / status …）不加。
const GIT_NET_SUBCMDS = new Set(["fetch", "pull", "push", "clone", "ls-remote", "submodule"]);
function withGitProxy(args) {
  if (!Array.isArray(args)) return args;
  if (!args.some((a) => typeof a === "string" && GIT_NET_SUBCMDS.has(a))) return args;
  const proxy = resolveProxyUrl();
  if (!proxy) return args;
  if (!proxyCache.logged) {
    proxyCache.logged = true;
    pushUpdateLog(`[代理] 网络类 git 命令显式走 ${proxy}`);
  }
  return ["-c", `http.proxy=${proxy}`, "-c", `https.proxy=${proxy}`, ...args];
}
const GIT_EXE_RE = /(^|[\\/])git(\.exe)?$/i;

// ── 网络类失败自动重试（2026-10-23）──────────────────────────────
// 背景：GitHub 链路会间歇性抖动。实测 2026-10-23 05:34：fetch 在
//   「Could not connect to server」上耗 21s 后判失败；而 20 秒后同样的 fetch 1.6s 就通了。
//   更新流程偏偏是「先停服务再 fetch」，一次抖动就把整个更新打成失败，还白停一次服务。
// 口径：只重试「网络类」失败（连接/解析/超时/TLS/传输中断）；
//   本地冲突、认证、权限类失败一律不重试——重试也过不去，只会把真因拖成超时。
const NET_RETRY_RE = /Could not connect|Failed to connect|Could not resolve host|Connection (reset|refused|timed out)|Operation timed out|early EOF|RPC failed|TLS handshake|SSL|i\/o timeout/i;
async function runStreamNet(exe, args, opts = {}, tries = 3) {
  const n = Math.max(1, Math.min(4, tries | 0));
  let last = null;
  for (let i = 1; i <= n; i += 1) {
    const effArgs = GIT_EXE_RE.test(String(exe || "")) ? withGitProxy(args) : args;
    last = await runStream(exe, effArgs, opts);
    if (last.ok) return last;
    const text = `${last.all || ""}\n${last.tail || ""}`;
    if (i >= n || !NET_RETRY_RE.test(text)) return last;
    const waitMs = 2000 * i;
    const lastLine = String(last.tail || "").split("\n").filter(Boolean).slice(-1)[0] || "";
    pushUpdateLog(`[重试] 网络类失败，${waitMs}ms 后重试（第 ${i + 1}/${n} 次）：${lastLine.slice(0, 160)}`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return last;
}

// ── 工作区状态分类（2026-11-04）─────────────────────────────────────────
// ComfyUI 运行时自己会删 / 建 output、input、models、custom_nodes 下的文件（典型：把占位文件
// output/_output_images_will_be_put_here 删掉），用户也常往仓库根丢工作流 json。这些与源码无关，
// 却让 `git status --porcelain` 永远非空：旧口径把它们一并算 dirty，于是 behind>0 也不亮「有更新」
// 星标、点更新被「本地有未提交改动」拦住。现按路径分三类：
//   noise      运行时目录 / 缓存 / 日志 —— 不算 dirty
//   untracked  未跟踪文件 —— `git pull --ff-only` 不拦，不算 dirty
//   dirty      其余已跟踪文件的 M/D/A/R/T —— 真正会让 pull 失败的改动
const GIT_NOISE_DIRS = ["output/", "input/", "user/", "models/", "temp/", "custom_nodes/", ".venv/", "venv/"];
const GIT_NOISE_BASENAME_RE = /^(?:\.DS_Store|.+\.pyc|.+\.log)$/i;

function isGitNoisePath(p) {
  const s = String(p || "").replace(/\\/g, "/").trim();
  if (!s) return false;
  const parts = s.split("/").filter(Boolean);
  if (parts.includes("__pycache__")) return true; // 任意层级的 __pycache__/
  if (GIT_NOISE_DIRS.some((d) => s === d.slice(0, -1) || s.startsWith(d))) return true;
  return GIT_NOISE_BASENAME_RE.test(parts[parts.length - 1] || "");
}

// 逐行拆 `git status --porcelain`：dirty 保留可读行（dirtyDetail 口径不变），noise / untracked 只放路径。
// 注意：runExe 对 stdout 做过整体 trim()，**首行前导空格会被吃掉**（" D output/x" → "D output/x"），
// 所以不能用固定偏移切路径；用容忍 0~2 个前导空格的 regex 取「状态码 + 路径」。
const PORCELAIN_RE = /^\s{0,2}([A-Z?!]{1,2})\s+(.*)$/;
function classifyPorcelain(status) {
  const dirty = [], noise = [], untracked = [];
  for (const raw of String(status || "").split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line) continue;
    const m = line.match(PORCELAIN_RE);
    if (!m) continue; // 解析不了就跳过，不误判为 dirty
    const code = m[1];
    if (code === "!!") continue; // ignored 条目（仅 --ignored 才出现）不参与判定
    const rest = m[2];
    const path = rest.includes(" -> ") ? rest.split(" -> ").pop() : rest; // 重命名取新路径
    if (code === "??") { // 未跟踪：噪音路径仍归 noise，其余进 untracked
      (isGitNoisePath(path) ? noise : untracked).push(path);
      continue;
    }
    (isGitNoisePath(path) ? noise : dirty).push(`${code} ${path}`);
  }
  return { dirty, noise, untracked };
}

// 仓库信息：dirty 只含真会被 pull 拦住的改动（噪音路径与未跟踪文件分别进 noise / untracked）。
function gitInfo(git, repoDir) {
  const g = (args) => runExe(git, ["-C", repoDir, ...args], 15_000);
  const status = String(g(["status", "--porcelain"]).stdout || "");
  const { dirty, noise, untracked } = classifyPorcelain(status);
  return {
    commit: g(["rev-parse", "--short", "HEAD"]).stdout || null,
    describe: g(["describe", "--tags", "--always"]).stdout || null,
    branch: g(["rev-parse", "--abbrev-ref", "HEAD"]).stdout || null,
    dirty: dirty.length > 0,
    dirtyDetail: dirty.slice(0, 5),
    dirtyCount: dirty.length,
    noise: noise.slice(0, 20),
    noiseCount: noise.length,
    untracked: untracked.slice(0, 20),
    untrackedCount: untracked.length,
  };
}

// dirty 的人话提示（只在真有源码改动时给，别让噪音把更新劝退）
function dirtyNoteOf(local) {
  if (!local || !local.dirty) return null;
  const n = Number(local.dirtyCount || (local.dirtyDetail || []).length) || 0;
  return n ? `本地有 ${n} 处未提交的源码改动，更新可能失败（可先用 git 处理）` : "本地有未提交的源码改动，更新可能失败（可先用 git 处理）";
}

// 仓库状态：detached HEAD 判定 + 最新 v* 标签。
// 便携版的更新脚本 update/update_comfyui_stable.bat 做的是 `git checkout <最新 v* tag>`，
// 所以便携版仓库常年处于 detached HEAD：此时 `git pull --ff-only` 必定报 "not currently on a branch"。
// 两个信号交叉确认：rev-parse --abbrev-ref HEAD == "HEAD"；symbolic-ref -q --short HEAD 退出码非 0。
function detectRepoState(git, repoDir) {
  const g = (args) => runExe(git, ["-C", repoDir, ...args], 15_000);
  const abbrev = String(g(["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "").trim();
  const sym = g(["symbolic-ref", "-q", "--short", "HEAD"]);
  const symOut = String(sym.stdout || "").trim();
  const detached = abbrev === "HEAD" || (sym.code !== 0 && !symOut);
  const tags = String(g(["tag", "--list", "v*", "--sort=-v:refname"]).stdout || "")
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return {
    detached,
    branch: detached ? null : (abbrev || symOut || null),
    latestTag: tags[0] || null,
  };
}

// 更新路径 + 人话说明（让用户点更新前就知道会走哪条）
function updatePathOf(repoState, isRepo) {
  if (!isRepo) return "none";
  return repoState && repoState.detached ? "checkout-tag" : "pull";
}

function updatePathNote(repoState, isRepo, extra = null) {
  if (!isRepo) {
    return "无 .git（便携包 tar 解压 / 手工解压）：没有版本基准点，只能盲装依赖，" +
      "反而可能把依赖升到比代码新，因此拒绝代为更新。请用官方 update/update_comfyui_stable.bat 更新。";
  }
  const tail = extra ? `；${extra}` : "";
  const tag = repoState && repoState.latestTag;
  if (repoState && repoState.detached) {
    return (tag
      ? `当前不在任何分支（detached HEAD，便携版常态）：会 fetch 标签后切到最新 tag ${tag}（等同官方 update/update_comfyui_stable.bat），不执行 pull。`
      : "当前不在任何分支（detached HEAD），但仓库里没找到 v* 标签，无法确定目标版本，更新会失败。") + tail;
  }
  const br = (repoState && repoState.branch) || "master";
  return `当前在分支 ${br}：会 git fetch 后 git pull --ff-only 快进到 origin/${br}` +
    (tag ? `（远端最新 tag ${tag} 不会自动切到，便携版请用官方脚本）` : "") + tail;
}

// ── pip 镜像回退判定 ───────────────────────────────────────────────────
// 回退特征：镜像缺包 / 固定版本不存在 / pip 依赖解析冲突。
// 编译错、权限错、磁盘满都不算（回退也没用，且会把症状掩盖成网络问题）。
// 说明：前三条是任务书指定的镜像缺包特征；后两条（ResolutionImpossible / conflicting dependencies）
// 是 pip「版本冲突」的固定措辞，镜像落后同样会造出这类冲突，按验收真值表一并纳入回退范围。
const PIP_MIRROR_MISS_RE = /No matching distribution found|Could not find a version that satisfies|ERROR: Could not find|ResolutionImpossible|conflicting dependencies/i;

function pipMirrorGap(res) {
  if (!res || res.ok) return false;
  const text = `${(res && res.all) || ""}\n${(res && res.tail) || ""}`;
  return PIP_MIRROR_MISS_RE.test(text);
}

// ── requirements 里的 comfyui-workflow-templates 主包约束 ───────────────
// 注意：requirements 里还有 comfyui-workflow-templates-media-assets-01/02 等子包行，
// 用 (?![\-\w]) 把它们排除，否则会抽错版本号。
const RE_TEMPLATES_LINE = /^comfyui-workflow-templates(?![\-\w])/i;

function readTemplatesConstraint(repoDir) {
  let text;
  try { text = readFileSync(join(repoDir, "requirements.txt"), "utf8"); }
  catch (e) { return { ok: false, error: `读 requirements.txt 失败：${(e && e.message) || e}` }; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line || !RE_TEMPLATES_LINE.test(line)) continue;
    const rest = line.replace(/^comfyui-workflow-templates\s*/i, "").replace(/^\[[^\]]*\]\s*/, "");
    const m = /^(==|>=|<=|~=|!=|>|<)\s*([0-9][0-9A-Za-z.\-+]*)/.exec(rest);
    if (!m) return { ok: false, error: `${TEMPLATES_PKG} 行未固定版本（${line}）` };
    return { ok: true, op: m[1], version: m[2], line };
  }
  return { ok: false, error: `requirements.txt 里没有 ${TEMPLATES_PKG} 约束行` };
}

function cmpVer(a, b) {
  const pa = String(a || "").split(/[.\-+]/).map((v) => parseInt(v, 10)).filter((n) => !Number.isNaN(n));
  const pb = String(b || "").split(/[.\-+]/).map((v) => parseInt(v, 10)).filter((n) => !Number.isNaN(n));
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function versionSatisfies(installed, op, want) {
  if (!installed) return false;
  if (op === "==") return installed === want;
  const c = cmpVer(installed, want);
  if (op === ">=") return c >= 0;
  if (op === "<=") return c <= 0;
  if (op === ">") return c > 0;
  if (op === "<") return c < 0;
  if (op === "!=") return c !== 0;
  if (op === "~=") {
    const pre = (v) => String(v).split(".").slice(0, 2).join(".");
    return c >= 0 && pre(installed) === pre(want);
  }
  return installed === want;
}

function pipShowVersion(python, pkg) {
  const r = runExe(python, ["-m", "pip", "show", pkg], 30_000);
  const m = /^Version:\s*(\S+)/im.exec(String(r.stdout || ""));
  return m ? m[1] : null;
}

// 主包版本校准（尽力而为）：requirements 要 0.11.89，pip 可能因为别的约束把它解成 0.11.6 —— 显式钉回去。
// 失败只 warn（soft step，不写 lastError、不使整体失败）。
async function calibrateTemplatesPkg(ctx, step) {
  try {
    const c = readTemplatesConstraint(ctx.repoDir);
    if (!c.ok) {
      pushUpdateLog(`依赖校准跳过：${c.error}`);
      step("依赖校准", true, `跳过：${c.error}`, { soft: true });
      return;
    }
    const installed = pipShowVersion(ctx.python, TEMPLATES_PKG);
    if (versionSatisfies(installed, c.op, c.version)) {
      step("依赖校准", true, `${TEMPLATES_PKG} 已满足 ${c.op}${c.version}（当前 ${installed}）`, { soft: true });
      return;
    }
    pushUpdateLog(`依赖校准：${TEMPLATES_PKG} 当前 ${installed || "未安装"}，要求 ${c.op}${c.version}，显式安装 …`);
    const r = await runStream(ctx.python, ["-m", "pip", "install", `${TEMPLATES_PKG}==${c.version}`], {
      cwd: ctx.repoDir, timeoutMs: PIP_TIMEOUT_MS, all: PIP_ALL_RING,
    });
    if (r.ok) {
      step("依赖校准", true, `${installed || "未安装"} → ${c.version}`, { soft: true });
    } else {
      step("依赖校准", false, `校准失败（不影响本次更新结论）：${r.tail}`, { soft: true });
      warn(`依赖校准失败：${TEMPLATES_PKG}==${c.version} 未装成，请人工处理：${r.tail}`);
    }
  } catch (e) {
    step("依赖校准", false, `校准异常（不影响更新结论）：${(e && e.message) || e}`, { soft: true });
    warn(`依赖校准异常：${(e && e.message) || e}`);
  }
}

// tag 路径：fetch 已带 --tags，取最新的 v* tag 并 checkout（不 pull）
async function updateByCheckoutTag(ctx, step) {
  const git = ctx.git.path, repoDir = ctx.repoDir;
  pushUpdateLog('git tag --list "v*" --sort=-v:refname …');
  const tl = await runStream(git, ["-C", repoDir, "tag", "--list", "v*", "--sort=-v:refname"], { timeoutMs: GIT_TIMEOUT_MS, all: PIP_ALL_RING });
  const tags = String(tl.all || tl.tail || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const latestTag = tags[0] || null;
  if (!latestTag) {
    step("切换 tag", false, "fetch --tags 后仍没有 v* 标签，无法确定目标版本");
    throw new Error("detached HEAD 且仓库内无 v* 标签，无法按标签更新（请人工处理）");
  }
  pushUpdateLog(`目标 tag：${latestTag}`);
  const ex = runExe(git, ["-C", repoDir, "describe", "--exact-match", "--tags", "HEAD"], 15_000);
  const cur = String(ex.stdout || "").trim();
  if (ex.code === 0 && cur === latestTag) {
    step("切换 tag", true, `已在最新 tag ${latestTag}，跳过 checkout`);
    return { latestTag, skipped: true };
  }
  pushUpdateLog(`git checkout ${latestTag} …`);
  const c = await runStream(git, ["-C", repoDir, "checkout", latestTag], { timeoutMs: GIT_TIMEOUT_MS, all: PIP_ALL_RING });
  step("切换 tag", c.ok, c.ok ? `→ ${latestTag}` : c.tail);
  if (!c.ok) throw new Error(`git checkout ${latestTag} 失败：${c.tail}`);
  return { latestTag, skipped: false };
}

// 分支路径：pull --ff-only。返回 false 表示「不在分支上」，调用方可改走 tag 路径重试；其它失败直接抛。
async function pullOnce(ctx, step) {
  const p = await runStreamNet(ctx.git.path, ["-C", ctx.repoDir, "pull", "--ff-only"], { timeoutMs: GIT_TIMEOUT_MS, all: PIP_ALL_RING }, 3);
  step("拉取更新", p.ok, p.tail);
  if (p.ok) return true;
  const text = `${p.all || ""}\n${p.tail || ""}`;
  if (/not currently on a branch|not on any branch/i.test(text)) return false;
  throw new Error("git pull --ff-only 失败：本地可能有未提交改动或历史分叉（不擅自 merge/reset，请人工处理后重试）");
}

// 代码更新总入口：detached → 切 tag；分支 → pull（pull 报「不在分支」则回退 tag 重试一次）
async function applyCodeUpdate(ctx, step) {
  const st = detectRepoState(ctx.git.path, ctx.repoDir);
  if (st.detached) {
    pushUpdateLog("检测到 detached HEAD（便携版常态）：走 tag 路径，不执行 git pull");
    const r = await updateByCheckoutTag(ctx, step);
    return { mode: "checkout-tag", fellBack: false, latestTag: r.latestTag };
  }
  pushUpdateLog(`当前在分支 ${st.branch || "?"}：走 git pull --ff-only`);
  const ok = await pullOnce(ctx, step);
  if (ok) return { mode: "pull", fellBack: false, latestTag: st.latestTag };
  pushUpdateLog("pull 提示「not currently on a branch」：自动回退 tag 路径重试一次");
  const r = await updateByCheckoutTag(ctx, step);
  updateProc.lastError = null; // 已用 tag 路径成功接上，清掉 pull 那次的失败标记
  return { mode: "checkout-tag", fellBack: true, latestTag: r.latestTag };
}

// 更新上下文：ComfyUI 源码目录（git 仓库）+ venv python
function resolveUpdateContext() {
  const t = resolveLaunchTarget(null);
  if (!t.ok) return { ok: false, error: "未找到可更新的 ComfyUI 安装（缺 main.py 或缺 venv python）" };
  const git = resolveGit();
  if (!git) return { ok: false, error: "本机未找到 git 可执行文件（更新需要 Git）" };
  const repoDir = dirname(t.mainPy); // main.py 所在目录即源码根
  return { ok: true, git, repoDir, python: t.python, install: t.install, isRepo: existsSync(join(repoDir, ".git")) };
}

// 画布桥 token：custom_nodes/hana_bridge/.token 由 Python 侧首次加载时生成，中继读同一文件比对。
// 缓存 5s（路径探测要碰文件系统，没必要每次调用都做）。
let bridgeTokenCache = { at: 0, token: null };
function readBridgeToken() {
  if (Date.now() - bridgeTokenCache.at < 5_000) return bridgeTokenCache.token;
  let token = null;
  try {
    const t = resolveLaunchTarget(null);
    if (t.ok && t.mainPy) {
      const p = join(dirname(t.mainPy), "custom_nodes", "hana_bridge", ".token");
      if (existsSync(p)) token = readFileSync(p, "utf8").trim() || null;
    }
  } catch (e) {
    warn(`[bridge] 读取 token 失败：${String((e && e.message) || e)}`);
  }
  bridgeTokenCache = { at: Date.now(), token };
  return token;
}

// 检查更新（fetch + 比较；带 TTL 缓存，避免 UI 反复触发网络）
// 返回体额外给 repoState / updatePath / pathNote：用户点更新前就知道会走哪条路径。
// 注意：这三项也随 TTL 缓存一起回（缓的是整个 out 对象），不会出现「命中缓存就丢字段」。
async function checkUpdate(force = false) {
  if (!force && updateCheckCache.data && Date.now() - updateCheckCache.at < UPDATE_CHECK_TTL_MS) return updateCheckCache.data;
  const ctx = resolveUpdateContext();
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const local = gitInfo(ctx.git.path, ctx.repoDir);
  if (!ctx.isRepo) {
    const repoState = { detached: false, branch: null, latestTag: null };
    const out = {
      ok: true, isGit: false,
      note: "该安装不是 Git 仓库（便携包 / 手工解压），App 无法代为更新",
      repoState,
      updatePath: "none",
      pathNote: updatePathNote(repoState, false),
      local,
      checkedAt: new Date().toISOString(),
    };
    updateCheckCache = { at: Date.now(), data: out };
    return out;
  }
  const rs = detectRepoState(ctx.git.path, ctx.repoDir);
  const repoState = { detached: rs.detached, branch: rs.branch, latestTag: rs.latestTag };
  const updatePath = updatePathOf(rs, true);
  const pathNote = updatePathNote(rs, true); // 干净时只说路径，不声称「本地有未提交改动」
  // detached 要拿标签，分支要 prunes 远端引用：都要 --tags（便携版靠 tag 定位版本）
  const f = await runStreamNet(ctx.git.path, ["-C", ctx.repoDir, "fetch", "--prune", "--tags", "origin"], { timeoutMs: GIT_TIMEOUT_MS }, 2);
  if (!f.ok) {
    const out = {
      ok: false, isGit: true, local,
      repoState, updatePath, pathNote,
      error: `git fetch 失败：${f.tail}`, checkedAt: new Date().toISOString(),
    };
    updateCheckCache = { at: Date.now(), data: out };
    return out;
  }
  // fetch 后标签可能更新（新 tag 刚推上去）
  const rs2 = detectRepoState(ctx.git.path, ctx.repoDir);
  const latestTag = rs2.latestTag || repoState.latestTag;
  const g = (args) => runExe(ctx.git.path, ["-C", ctx.repoDir, ...args], 20_000);
  let remoteRef, behind, ahead, upToDate;
  if (rs.detached) {
    // detached HEAD：没有上游分支，基准换成最新 tag
    remoteRef = latestTag;
    if (latestTag) {
      behind = Number(g(["rev-list", "--count", `HEAD..${latestTag}`]).stdout || 0) || 0;
      ahead = Number(g(["rev-list", "--count", `${latestTag}..HEAD`]).stdout || 0) || 0;
      upToDate = behind === 0 && ahead === 0;
    } else {
      behind = 0; ahead = 0; upToDate = false;
    }
  } else {
    const branch = local.branch || rs.branch || "master";
    remoteRef = `origin/${branch}`;
    behind = Number(g(["rev-list", "--count", `HEAD..${remoteRef}`]).stdout || 0) || 0;
    ahead = Number(g(["rev-list", "--count", `${remoteRef}..HEAD`]).stdout || 0) || 0;
    upToDate = behind === 0;
  }
  const out = {
    ok: true,
    isGit: true,
    repoDir: ctx.repoDir,
    git: { path: ctx.git.path, version: ctx.git.version },
    local,
    repoState: { ...repoState, latestTag },
    updatePath,
    pathNote: updatePathNote({ ...repoState, latestTag }, true, dirtyNoteOf(local)), // dirty 为假时不给该提示
    remote: {
      ref: remoteRef,
      commit: remoteRef ? (g(["rev-parse", "--short", remoteRef]).stdout || null) : null,
      describe: remoteRef ? (g(["describe", "--tags", "--always", remoteRef]).stdout || null) : null,
    },
    behind,
    ahead,
    upToDate,
    checkedAt: new Date().toISOString(),
  };
  updateCheckCache = { at: Date.now(), data: out };
  return out;
}

// 执行更新（后台；结果不在这里返回，进度看 status）
function startUpdateJob() {
  if (updateProc.running) return { accepted: false, reason: "already-running", phase: updateProc.phase };
  const ctx = resolveUpdateContext();
  if (!ctx.ok) return { accepted: false, reason: ctx.error };
  const rs = ctx.isRepo ? detectRepoState(ctx.git.path, ctx.repoDir) : { detached: false, branch: null, latestTag: null };
  const repoState = { detached: rs.detached, branch: rs.branch, latestTag: rs.latestTag };
  const updatePath = updatePathOf(rs, ctx.isRepo);
  const before = ctx.isRepo ? gitInfo(ctx.git.path, ctx.repoDir) : null; // 更新前快照（dirty 只含源码改动）
  const pathNote = updatePathNote(rs, ctx.isRepo, dirtyNoteOf(before));
  if (!ctx.isRepo) {
    // 便携版 tar 包（无 .git）：拒绝。拿不到版本基准点，唯一能做的 pip install 反而可能把依赖升到比代码新。
    return { accepted: false, reason: "该安装不是 Git 仓库（便携包 tar），无法代为更新；请用官方 update/update_comfyui_stable.bat", repoState, updatePath, pathNote };
  }

  updateProc.running = true;
  updateProc.phase = "stopping";
  updateProc.startedAt = new Date().toISOString();
  updateProc.finishedAt = null;
  updateProc.steps = [];
  updateProc.logTail = [];
  updateProc.lastError = null;
  updateProc.after = null;
  updateProc.before = before;
  updateStateLoaded = true;
  saveUpdateState();
  log(`开始更新 ComfyUI：repo=${ctx.repoDir} 当前=${updateProc.before.describe || updateProc.before.commit} 路径=${updatePath}`);

  // soft：尽力而为的步骤（依赖校准），失败只记 warn，不写 lastError、不影响整体结论
  const step = (name, ok, detail, opts = {}) => {
    const soft = !!(opts && opts.soft);
    updateProc.steps.push({ name, ok: !!ok, detail: detail ? String(detail).slice(0, 400) : null, at: new Date().toISOString(), ...(soft ? { soft: true } : {}) });
    if (!ok && !soft) updateProc.lastError = `${name}：${detail || "失败"}`;
    saveUpdateState();
  };

  void (async () => {
    try {
      // 1) 停服务：pip 覆盖文件时被占用会失败，务必先停
      if (backend.reachable) {
        pushUpdateLog("停 ComfyUI 服务（更新期间必须停止）…");
        const s = await stopBackendService({ source: "update" }); // 不带 force：更新前若正在启动，宽限闸应该拦住它
        step("停止服务", s.ok, s.ok ? null : `仍有进程存活：${JSON.stringify(s.failed || [])}`);
        if (!s.ok) throw new Error("停止服务失败，已中止更新（避免文件占用导致半更新）");
      } else {
        step("停止服务", true, "服务本来就没在跑");
      }
      // 2) fetch（--tags：便携版靠 tag 定位版本，必须把标签一起拉下来）
      updateProc.phase = "fetching"; saveUpdateState();
      pushUpdateLog("git fetch --prune --tags origin …");
      const f = await runStreamNet(ctx.git.path, ["-C", ctx.repoDir, "fetch", "--prune", "--tags", "origin"], { timeoutMs: GIT_TIMEOUT_MS, all: PIP_ALL_RING }, 3);
      step("抓取远端", f.ok, f.ok ? null : f.tail);
      if (!f.ok) throw new Error("git fetch 失败（网络或镜像不可用）");
      // 3) 代码更新：detached → 切最新 tag；分支 → pull（pull 报「不在分支」则回退 tag 重试一次）
      updateProc.phase = "pulling"; saveUpdateState();
      const code = await applyCodeUpdate(ctx, step);
      pushUpdateLog(`代码更新完成：路径=${code.mode}${code.fellBack ? "（pull 不可用后回退）" : ""} 目标=${code.latestTag || "-"}`);
      // 4) pip install -r requirements.txt（镜像缺包时回退官方 PyPI）
      updateProc.phase = "installing"; saveUpdateState();
      pushUpdateLog("pip install -r requirements.txt …（可能数分钟）");
      let i = await runStream(ctx.python, ["-m", "pip", "install", "-r", "requirements.txt"], {
        cwd: ctx.repoDir, timeoutMs: PIP_TIMEOUT_MS, all: PIP_ALL_RING,
      });
      if (i.ok) {
        step("安装依赖", true, i.tail);
      } else if (!pipMirrorGap(i)) {
        // 非镜像缺包（编译错 / 权限 / 磁盘…）：回退无意义，直接报错
        step("安装依赖", false, i.tail);
        throw new Error("pip install 失败（非镜像缺包类错因，不回退；依赖可能处于半更新状态，请按日志人工处理后再启动服务）");
      } else {
        // 镜像缺包：首次失败记为中间尝试（soft：不写 lastError），结论只认回退那次
        step("安装依赖", false, `镜像缺包，准备回退官方 PyPI：${i.tail}`, { soft: true });
        pushUpdateLog(`镜像缺包特征命中，回退官方 PyPI 重试：--extra-index-url ${PYPI_OFFICIAL}`);
        i = await runStream(ctx.python, ["-m", "pip", "install", "-r", "requirements.txt", "--extra-index-url", PYPI_OFFICIAL], {
          cwd: ctx.repoDir, timeoutMs: PIP_TIMEOUT_MS, all: PIP_ALL_RING,
          envExtra: { PIP_EXTRA_INDEX_URL: PYPI_OFFICIAL },
        });
        step("镜像回退：官方 PyPI", i.ok, i.ok ? `已用 ${PYPI_OFFICIAL} 补包` : i.tail);
        if (!i.ok) throw new Error("pip install 回退官方 PyPI 仍失败（依赖可能处于半更新状态，请按日志人工处理后再启动服务）");
      }
      // 5) 主包版本校准（尽力而为：失败只 warn，不算更新失败）
      await calibrateTemplatesPkg(ctx, step);
      updateProc.after = gitInfo(ctx.git.path, ctx.repoDir);
      updateProc.phase = "done";
      step("完成", true, `${updateProc.before?.describe || "?"} → ${updateProc.after?.describe || "?"}（${code.mode}）`);
      log(`ComfyUI 更新完成：${updateProc.before?.commit} → ${updateProc.after?.commit}（${code.mode}）`);
      updateCheckCache = { at: 0, data: null };
    } catch (e) {
      updateProc.phase = "failed";
      if (!updateProc.lastError) updateProc.lastError = String((e && e.message) || e);
      logErr(`ComfyUI 更新失败：${updateProc.lastError}`);
    } finally {
      updateProc.running = false;
      updateProc.finishedAt = new Date().toISOString();
      saveUpdateState();
    }
  })();

  return { accepted: true, phase: updateProc.phase, before: updateProc.before, repoDir: ctx.repoDir, python: ctx.python, repoState, updatePath, pathNote };
}

function updateStatusPayload() {
  if (!updateStateLoaded) { updateStateLoaded = true; loadUpdateState(); }
  return {
    ok: true,
    running: updateProc.running,
    phase: updateProc.phase,
    startedAt: updateProc.startedAt,
    finishedAt: updateProc.finishedAt,
    before: updateProc.before,
    after: updateProc.after,
    steps: updateProc.steps,
    lastError: updateProc.lastError,
    logTail: updateProc.logTail.slice(-24),
    hint: "失败后可人工在仓库目录用 git 处理；pip 装过的新依赖不会自动回退。更新完成后需要重新启动 ComfyUI 服务。",
  };
}

function backendProcPayload() {
  return {
    taskName: BACKEND_TASK_NAME,
    startedAt: backendProc.startedAt,
    install: backendProc.install,
    python: backendProc.python,
    mainPy: backendProc.mainPy,
    launcher: backendProc.launcher,
    logFile: backendProc.logFile,
    pids: listeningPids(), // 与其它调用点同一套语义：5s 缓存只防抖，过期即重算
    starting: backendProc.starting,
    lastStartResult: backendProc.lastStartResult,
    lastError: backendProc.lastError,
    lastStop: backendProc.lastStop,
  };
}

function startMetricsSampler() {
  sampleCpu(); // 建立首帧基线（下一次采样才有 usagePct）
  refreshGpu();
  const t = setInterval(() => {
    sampleCpu();
    if (Date.now() - gpuCache.at > GPU_CACHE_MS) refreshGpu();
  }, CPU_SAMPLE_MS);
  t.unref?.();
}

// ── 安装位置候选（盘位探测）─────────────────────────────────────────────────
// 供 App 引导弹窗：列出各盘剩余空间与可写性，给出推荐的 <盘>:\ComfyUI。
// fs.statfsSync 在 Windows 可用（Node 18+）；写权限用 accessSync(W_OK) 探。
const MIN_FREE_GB = 30; // ComfyUI 程序 + 依赖 ≈ 6GB，模型另算；低于此值不建议作为安装盘

function driveTargets() {
  const targets = [];
  const sysDrive = (process.env.SystemRoot || "C:\\").slice(0, 2).toUpperCase();
  if (process.platform === "win32") {
    for (const d of ["C", "D", "E", "F", "G", "H"]) {
      const root = `${d}:\\`;
      if (!existsSync(root)) continue;
      let freeGB = null, totalGB = null, writable = false;
      try {
        const st = statfsSync(root);
        freeGB = Math.round(((st.bsize * st.bavail) / 1073741824) * 10) / 10;
        totalGB = Math.round(((st.bsize * st.blocks) / 1073741824) * 10) / 10;
      } catch { /* 读不到空间 */ }
      try { accessSync(root, fsConstants.W_OK); writable = true; } catch { writable = false; }
      targets.push({
        path: `${d}:\\ComfyUI`,
        label: `${d} 盘`,
        freeGB, totalGB, writable,
        isSystem: root.slice(0, 2).toUpperCase() === sysDrive,
        exists: existsSync(`${d}:\\ComfyUI`),
      });
    }
  }
  // 用户目录候选（永远可写，兜底）
  const home = realHome();
  if (home) {
    const homeTarget = join(home, "ComfyUI");
    if (!targets.some((t) => t.path === homeTarget)) {
      let homeFree = null;
      try {
        const st = statfsSync(home);
        homeFree = Math.round(((st.bsize * st.bavail) / 1073741824) * 10) / 10;
      } catch { /* 忽略 */ }
      targets.push({ path: homeTarget, label: "用户目录", freeGB: homeFree, totalGB: null, writable: true, isSystem: false, exists: existsSync(homeTarget), fallback: true });
    }
  }
  // 推荐：可写 + 非系统盘 + 空间充足 → 空间最大者；否则退系统盘；再退用户目录
  const pick = (list) => list.filter((t) => t.writable && t.freeGB !== null && t.freeGB >= MIN_FREE_GB).sort((a, b) => b.freeGB - a.freeGB);
  let best = pick(targets.filter((t) => !t.isSystem && !t.fallback))[0];
  if (!best) best = pick(targets.filter((t) => !t.fallback))[0];
  if (!best) best = targets.find((t) => t.fallback);
  if (best) best.recommended = true;
  return { ok: true, platform: process.platform, minFreeGB: MIN_FREE_GB, targets };
}

// /queue 条目 → prompt_id 列表（纯函数，便于单测）。
// 真实结构（2026-10-21 本机 8188 实测）：每个 item 是数组
//   [number, prompt_id(UUID 字符串), prompt, extra_data, outputs_to_execute]
//   → prompt_id 在 item[1]；server.py 的 _remove_sensitive_from_queue 砍到 item[:5]。
// 容错：将来若改成对象形态（{prompt_id} / {id}）也能读；数组形态仍以 item[1] 为准。
function queueIdsFrom(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (typeof item === "string") {
      if (item) out.push(item);
      continue;
    }
    if (Array.isArray(item)) {
      const id = item[1];
      if (typeof id === "string" && id) out.push(id);
      continue;
    }
    if (item && typeof item === "object") {
      const id = typeof item.prompt_id === "string" ? item.prompt_id : (typeof item.id === "string" ? item.id : null);
      if (id) out.push(id);
    }
  }
  return out;
}

async function probeQueue() {
  if (Date.now() - queueAt < QUEUE_CACHE_MS && queueInfo) return;
  try {
    const res = await fetch(`http://${backend.host}:${backend.port}/queue`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (data && typeof data === "object") {
      const running = Array.isArray(data.queue_running) ? data.queue_running.length : Number(data.queue_running) || 0;
      const pending = Array.isArray(data.queue_pending) ? data.queue_pending.length : Number(data.queue_pending) || 0;
      queueInfo = { running, pending };
      queueAt = Date.now();
      // 只增：同一次探测顺带留 id 列表（数量语义一字不动）
      queueDetail = { running: queueIdsFrom(data.queue_running), pending: queueIdsFrom(data.queue_pending), at: queueAt };
    }
  } catch {
    /* 队列探测失败不影响状态出口（reachable 由 probeBackend 维护） */
  }
}

// /_relay/queue-detail 出口：known=true 才代表「探测成功且足够新」，调用方据此才能断言
// 「不在队列里」；known=false（后端不可达/探测失败/快照过期）时列表为空，调用方不得据此否定。
function queueDetailPayload() {
  const at = queueDetail ? queueDetail.at : 0;
  const known = Boolean(queueDetail) && Date.now() - at <= QUEUE_DETAIL_MAX_AGE_MS;
  return {
    ok: true,
    known,
    running: known ? queueDetail.running.slice() : [],
    pending: known ? queueDetail.pending.slice() : [],
    at: at ? new Date(at).toISOString() : null,
    ageMs: at ? Date.now() - at : null,
  };
}

// ── 进度事件缓存（订阅后端 /ws）─────────────────────────────────────────────
// 只做"最近事件 → prompt 状态"的只读聚合，供 App 侧轮询；不改变任何后端行为。
const promptStore = new Map(); // promptId -> record
const wsEvents = {
  connected: false, lastEventAt: 0, lastError: null, everConnected: false, queueRemaining: null,
  byType: Object.create(null), count: 0,
  // 预览帧计数（2026-10-30，issue #1 诊断，additive）：二进制帧不走 byType/count（那两个只统计文本事件）
  // 恒等式（正常路径）：previewReceived === previewAttributed + previewDropped + previewOversizeDropped + previewEmptyDropped
  //   —— 四条出口各自只计一次，且都只对「已计入 received」的帧计数（见 handleBackendBinary）
  previewReceived: 0,        // 收到的预览帧数（解析到 PREVIEW_IMAGE / PREVIEW_IMAGE_WITH_METADATA 即计）
  previewAttributed: 0,      // 成功归属并进环形缓冲的帧数
  previewAttributedBySole: 0, // attributed 的子集：「没带 prompt_id、靠唯一 running 记录兜底归属」的帧数（既有行为，可能归错，仅计数）
  previewDropped: 0,         // 因「判不出归属」被丢弃的帧数
  previewDroppedByReason: Object.create(null), // 按原因分桶：no-prompt-id / unknown-prompt-id / ambiguous-running
  previewOversizeDropped: 0, // 超过 PREVIEW_MAX_FRAME_BYTES 被丢弃的帧数
  previewEmptyDropped: 0,    // 图像字节为空被丢弃的帧数（仅帧头、无像素）
  previewLastAt: 0,          // 最后一帧到达时间（ms）
};
let wsRetryTimer = null;
let wsStopped = false;

function promptRec(id) {
  let r = promptStore.get(id);
  if (!r) {
    r = {
      promptId: id,
      state: "unknown", // unknown | running | completed | error | interrupted
      firstSeenAt: Date.now(),
      lastEventAt: 0,
      startedAt: null,
      finishedAt: null,
      nodesDone: 0,
      cached: 0,
      currentNode: null,
      progress: null,
      outputs: [],
      error: null,
      events: [],
      previewFrames: [],      // 最近预览帧（环形，≤ PREVIEW_MAX_FRAMES；元素为**裸 base64**，不含 data: 前缀）
      previewUpdatedAt: null, // 最后一帧到达时间（ms）
    };
    promptStore.set(id, r);
    prunePrompts();
  }
  return r;
}

function pushEvent(r, type, summary) {
  r.events.push({ t: Date.now(), type, ...(summary ? { summary } : {}) });
  if (r.events.length > 40) r.events.shift();
}

function prunePrompts() {
  if (promptStore.size <= PROMPT_MAX_RECORDS) return;
  const now = Date.now();
  const terminal = [];
  for (const r of promptStore.values()) {
    if (r.finishedAt && now - r.finishedAt > PROMPT_KEEP_TERMINAL_MS) terminal.push(r.promptId);
  }
  for (const id of terminal) promptStore.delete(id);
  while (promptStore.size > PROMPT_MAX_RECORDS) {
    let oldest = null;
    for (const r of promptStore.values()) {
      if (r.state === "running") continue;
      if (!oldest || r.lastEventAt < oldest.lastEventAt) oldest = r;
    }
    if (!oldest) break;
    promptStore.delete(oldest.promptId);
  }
}

function handleBackendEvent(text) {
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (!msg || typeof msg !== "object") return;
  const t = typeof msg.type === "string" ? msg.type : "unknown";
  wsEvents.count += 1;
  wsEvents.byType[t] = (wsEvents.byType[t] || 0) + 1;
  const d = msg.data && typeof msg.data === "object" ? msg.data : {};
  switch (t) {
    case "status": {
      const q = d.status && d.status.exec_info ? d.status.exec_info.queue_remaining : null;
      if (typeof q === "number") wsEvents.queueRemaining = q;
      break;
    }
    case "execution_start": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      r.state = "running";
      r.startedAt = r.startedAt || Date.now();
      r.lastEventAt = Date.now();
      pushEvent(r, "execution_start", "");
      break;
    }
    case "execution_cached": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      if (Array.isArray(d.nodes)) r.cached = d.nodes.length;
      r.lastEventAt = Date.now();
      pushEvent(r, "execution_cached", `${r.cached} 节点命中缓存`);
      break;
    }
    case "executing": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      r.lastEventAt = Date.now();
      if (d.node === null || d.node === undefined) {
        r.currentNode = null; // 主体执行结束，等待 history 收尾
      } else {
        r.currentNode = d.node;
        r.state = "running";
        r.startedAt = r.startedAt || Date.now();
      }
      break;
    }
    case "progress": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      if (typeof d.value === "number" && typeof d.max === "number") {
        r.progress = { value: d.value, max: d.max, node: d.node !== undefined ? d.node : null };
      }
      if (d.node !== undefined) r.currentNode = d.node;
      r.state = r.state === "unknown" ? "running" : r.state;
      r.lastEventAt = Date.now();
      break;
    }
    case "executed": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      r.nodesDone += 1;
      r.lastEventAt = Date.now();
      if (d.output && typeof d.output === "object") {
        for (const v of Object.values(d.output)) {
          if (!Array.isArray(v)) continue;
          for (const item of v) {
            if (item && typeof item === "object" && typeof item.filename === "string") {
              r.outputs.push({
                filename: item.filename,
                subfolder: typeof item.subfolder === "string" ? item.subfolder : "",
                type: typeof item.type === "string" ? item.type : "output",
                node: d.node !== undefined ? d.node : null,
              });
            }
          }
        }
      }
      break;
    }
    case "execution_error": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      r.state = "error";
      r.finishedAt = Date.now();
      r.lastEventAt = Date.now();
      r.error = {
        node: d.node_id !== undefined ? d.node_id : null,
        type: d.exception_type || null,
        message: d.exception_message || "执行错误",
      };
      pushEvent(r, "execution_error", String(r.error.message).slice(0, 200));
      break;
    }
    case "execution_interrupted": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      r.state = "interrupted";
      r.finishedAt = Date.now();
      r.lastEventAt = Date.now();
      pushEvent(r, "execution_interrupted", "");
      break;
    }
    case "execution_success": {
      if (typeof d.prompt_id !== "string") break;
      const r = promptRec(d.prompt_id);
      r.state = "completed";
      r.finishedAt = Date.now();
      r.lastEventAt = Date.now();
      pushEvent(r, "execution_success", "");
      break;
    }
    default:
      break;
  }
}

// ── 二进制预览帧解析（ComfyUI /ws）────────────────────────────────────────
// 帧格式（读 server.py / protocol.py 坐实，非 msgpack）：
//   [4B 大端 int32 事件类型] + payload
//   事件 4 = PREVIEW_IMAGE_WITH_METADATA：payload = [4B 大端 int32 元数据长度] + [元数据 JSON(UTF-8)] + [图像字节]
//   事件 1 = PREVIEW_IMAGE（旧）：payload = [4B 大端 int32 图像类型号（1=JPEG, 2=PNG）] + [图像字节]
//     ——实测帧头 `00000001 00000001 ffd8ffe0`（server.py send_image() 会先写 type_num）
// 归属：优先取元数据 prompt_id；取不到时用“唯一 running 记录”兜底。帧以**裸 base64** 存（卡片侧拼 data:image/jpeg;base64,）。
function pickPreviewOwner(promptId) {
  if (typeof promptId === "string" && promptId) {
    const r = promptStore.get(promptId);
    if (r) return r;
    return promptRec(promptId); // 帧先于 execution_start 到达时也能建记录
  }
  // 兜底：仅当存在唯一 running 记录时才归属（多个 running 时无法判定，丢弃）
  let found = null;
  for (const rec of promptStore.values()) {
    if (rec.state !== "running") continue;
    if (found) return null;
    found = rec;
  }
  return found;
}

// ── 预览帧无归属诊断（2026-10-30，issue #1）────────────────────────────────
// 背景：ComfyUI 只把预览帧发给「发起该 prompt 的 client_id」。画布执行（card 侧 canvas.queue）由前端
//   直接 POST /prompt，中继不是发起者 → 结构上收不到帧；后台直提（mode=backend）中继是发起者，所以有帧。
// 本段只做「让现象可见」：分类计数 + 每个原因一条 warnOnce + 暂存最后一帧。**不改链路、不改判定**：
//   pickPreviewOwner 该返回 null 仍返回 null，这里只在拿到 null 之后解释「为什么是 null」。
const PREVIEW_MISS = {
  NO_PROMPT_ID: "no-prompt-id",           // a) 帧本身没带 prompt_id（旧格式 type=1 就没有）
  UNKNOWN_PROMPT_ID: "unknown-prompt-id", // b) 带了 prompt_id 但 promptStore 里查不到
  AMBIGUOUS_RUNNING: "ambiguous-running", // c) 没带 prompt_id，且有多个 running 记录，无法判定归属
};

// 仅在 pickPreviewOwner 返回 null 后调用：只读 promptStore（不建记录、不改状态），复刻它的 running 计数口径。
// ⚠ 调用约定（请不要破坏）：本函数与 pickPreviewOwner 之间**不得插入 await / 任何异步边界**。
//   分类依赖「与归属判定读到的是同一份 promptStore 快照」；中间一旦有 await，running 集合可能在两次读取
//   之间变化，分桶就会静默失真（明明判的是多 running 歧义，却计成没带 prompt_id，反之亦然）。
// ⚠ 已知：b) 在当前实现里走不到 —— pickPreviewOwner 对「带 prompt_id 但查不到」会走 promptRec() 自动
//   补建记录并完成归属，因此不会返回 null。分支保留，以便将来归属策略改动后原因仍可区分（现为不可达）。
function previewMissReason(promptId) {
  if (typeof promptId === "string" && promptId) return PREVIEW_MISS.UNKNOWN_PROMPT_ID;
  let running = 0;
  for (const rec of promptStore.values()) if (rec.state === "running") running += 1;
  return running > 1 ? PREVIEW_MISS.AMBIGUOUS_RUNNING : PREVIEW_MISS.NO_PROMPT_ID;
}

// 最后一个无归属帧的**元信息**（模块级暂存，只留 1 条）。
// 刻意不存帧字节：进程内没有任何读出口，存下的 base64（≤512KB 单帧 → 约 683KB 常驻）是纯死状态；
//   诊断只需要「有没有、多大、为什么没归属」，不需要像素。也因此天然不会破 PREVIEW_MAX_FRAME_BYTES 内存防线。
let previewOrphanFrame = null;

function previewMissText(reason, promptId, bytes) {
  const head = `预览帧无归属被丢弃（reason=${reason}, ${bytes}B${promptId ? `, prompt_id=${promptId}` : ""}）`;
  if (reason === PREVIEW_MISS.UNKNOWN_PROMPT_ID) return `${head}：promptStore 里查不到该 prompt_id`;
  if (reason === PREVIEW_MISS.AMBIGUOUS_RUNNING) {
    return `${head}：存在多个 running 记录，无法判定归属（未带 prompt_id；中继不是任务发起者时属预期：ComfyUI 只把预览帧发给发起该 prompt 的 client_id）`;
  }
  return `${head}：帧没带 prompt_id（旧格式 PREVIEW_IMAGE 无元数据），且没有唯一 running 记录可兜底（中继不是任务发起者时属预期）`;
}

function noteOrphanPreview(promptId, image, reason) {
  const bytes = image ? image.length : 0;
  wsEvents.previewDropped += 1;
  wsEvents.previewDroppedByReason[reason] = (wsEvents.previewDroppedByReason[reason] || 0) + 1;
  previewOrphanFrame = {
    at: Date.now(),
    reason,
    promptId: typeof promptId === "string" && promptId ? promptId : null,
    bytes,
  };
  warnOnce(`preview-orphan:${reason}`, previewMissText(reason, previewOrphanFrame.promptId, bytes));
}

function pushPreviewFrame(rec, image) {
  if (!image || image.length === 0) return;
  if (image.length > PREVIEW_MAX_FRAME_BYTES) return; // 单帧超限→丢弃（内存防线）
  rec.previewFrames.push(image.toString("base64"));
  if (rec.previewFrames.length > PREVIEW_MAX_FRAMES) rec.previewFrames.shift(); // 环形：超了丢最旧
  rec.previewUpdatedAt = Date.now();
}

async function handleBackendBinary(data) {
  let buf = null;
  if (Buffer.isBuffer(data)) buf = data;
  else if (data instanceof ArrayBuffer) buf = Buffer.from(data);
  else if (typeof Blob !== "undefined" && data instanceof Blob) buf = Buffer.from(await data.arrayBuffer());
  else if (ArrayBuffer.isView(data)) buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (!buf || buf.length < 4) return;

  const type = buf.readUInt32BE(0);
  let image = null;
  let promptId = null;
  if (type === 4) { // PREVIEW_IMAGE_WITH_METADATA
    if (buf.length < 8) return;
    const mLen = buf.readUInt32BE(4);
    const metaStart = 8;
    const imgStart = metaStart + mLen;
    if (mLen > 0 && imgStart <= buf.length) {
      try {
        const meta = JSON.parse(buf.subarray(metaStart, imgStart).toString("utf8"));
        if (meta && typeof meta.prompt_id === "string") promptId = meta.prompt_id;
      } catch { /* 元数据解析失败：走 running 兜底 */ }
    }
    if (imgStart > buf.length) return;
    image = buf.subarray(imgStart);
  } else if (type === 1) { // PREVIEW_IMAGE（旧格式：[图像类型号 4B] + 图像字节）
    image = buf.subarray(8);
  } else {
    return; // 其它类型（含 TEXT=3）：忽略
  }

  // 已收到的预览帧计数（二进制帧此前不计入 wsEvents.count/byType）。
  // 以下四条出口互斥且穷尽，保证 received 恒等式成立：
  //   droppedNoOwner / oversizeDropped / emptyDropped / attributed
  wsEvents.previewReceived += 1;
  wsEvents.previewLastAt = Date.now();
  const rec = pickPreviewOwner(promptId);
  if (!rec) {
    // 拿不到归属：仍丢弃（归属策略不变），但不再静默 —— 分类计数 + 一条 warnOnce + 暂存最后一帧元信息
    noteOrphanPreview(promptId, image, previewMissReason(promptId));
    return;
  }
  // 空帧 / 超限帧：与 pushPreviewFrame 内部的守卫同口径，在调用前计清（pushPreviewFrame 自身的守卫保留不动）
  if (!image || image.length === 0) {
    wsEvents.previewEmptyDropped += 1;
    return;
  }
  if (image.length > PREVIEW_MAX_FRAME_BYTES) {
    wsEvents.previewOversizeDropped += 1;
    return;
  }
  wsEvents.previewAttributed += 1;
  // attributed 的子集：没带 prompt_id 却归属成功 —— 只可能是「唯一 running 记录兜底」这条路
  //   （既有行为，可能把帧归到错的任务上；不改判定，只让人能从计数看出「有多少帧是靠兜底归的」）
  if (!(typeof promptId === "string" && promptId)) wsEvents.previewAttributedBySole += 1;
  pushPreviewFrame(rec, image);
}

function startBackendEvents() {
  if (typeof WebSocket !== "function") {
    wsEvents.lastError = "global WebSocket unavailable";
    warn("当前 Node 无全局 WebSocket，跳过后端 /ws 事件订阅（进度聚合降级）");
    return;
  }
  const connect = () => {
    if (wsStopped) return;
    let ws;
    try {
      ws = new WebSocket(`ws://${backend.host}:${backend.port}/ws?clientId=${encodeURIComponent((config && config.clientId) || "comfyui-relay")}`);
    } catch (e) {
      wsEvents.lastError = String((e && e.message) || e);
      scheduleReconnect();
      return;
    }
    ws.addEventListener("open", () => {
      wsEvents.connected = true;
      wsEvents.lastError = null;
      if (!wsEvents.everConnected) {
        wsEvents.everConnected = true;
        log("已订阅后端 /ws（进度事件缓存就绪）");
      }
    });
    ws.addEventListener("message", async (ev) => {
      wsEvents.lastEventAt = Date.now();
      if (typeof ev.data === "string") {
        if (ev.data) {
          try { handleBackendEvent(ev.data); } catch { /* 单条消息解析失败不影响订阅 */ }
        }
        return;
      }
      // 二进制：预览帧（Node 全局 WebSocket 默认给 Blob；实测见 docs/施工-出图实时预览-20261013.md）
      try { await handleBackendBinary(ev.data); } catch { /* 单帧失败不影响订阅 */ }
    });
    ws.addEventListener("close", () => {
      wsEvents.connected = false;
      scheduleReconnect();
    });
    ws.addEventListener("error", () => {
      wsEvents.lastError = "websocket error";
      try { ws.close(); } catch { /* 忽略 */ }
    });
  };
  const scheduleReconnect = () => {
    if (wsStopped || wsRetryTimer) return;
    wsRetryTimer = setTimeout(() => {
      wsRetryTimer = null;
      connect();
    }, WS_RETRY_MS);
    wsRetryTimer.unref?.();
  };
  connect();
}

function promptRecordOut(r, { full = true } = {}) {
  return {
    promptId: r.promptId,
    state: r.state,
    firstSeenAt: r.firstSeenAt,
    lastEventAt: r.lastEventAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    nodesDone: r.nodesDone,
    cached: r.cached,
    currentNode: r.currentNode,
    progress: r.progress,
    outputs: r.outputs,
    error: r.error,
    events: r.events.slice(-20),
    // 裸 base64（不含 data: 前缀），卡片侧拼 data:image/jpeg;base64,
    // full=true（单条查询）：全量帧，供卡片回放；full=false（列表）：只带末帧，避免 active+recent 轮询体量炸裂
    previewFrames: full
      ? r.previewFrames.slice(-PREVIEW_MAX_FRAMES)
      : r.previewFrames.slice(-1),
    previewUpdatedAt: r.previewUpdatedAt,
  };
}

function promptsPayload() {
  const active = [];
  const recent = [];
  for (const r of promptStore.values()) {
    const out = promptRecordOut(r, { full: false });
    if (r.state === "running" || r.state === "unknown") active.push(out);
    else recent.push(out);
  }
  active.sort((a, b) => b.lastEventAt - a.lastEventAt);
  recent.sort((a, b) => (b.finishedAt || b.lastEventAt) - (a.finishedAt || a.lastEventAt));
  return {
    ok: true,
    ws: {
      connected: wsEvents.connected,
      lastEventAt: wsEvents.lastEventAt || null,
      lastError: wsEvents.lastError,
      queueRemaining: wsEvents.queueRemaining,
    },
    active: active.slice(0, 20),
    recent: recent.slice(0, 30),
    tracked: promptStore.size,
  };
}

function statusPayload(stuck = null) {
  return {
    ok: true,
    relay: {
      port: servingPort,
      mode: config ? config.mode : "unknown",
      pid: process.pid,
      startedAt: new Date(stats.startedAtMs).toISOString(),
      uptimeSec: Math.round(process.uptime()),
      ready: true,
      stripSurfaceCount,
      stripQueryCount,
      logFile: logFilePath,
    },
    backend: {
      url: `http://${backend.host}:${backend.port}`,
      reachable: backend.reachable,
      checkedAt: backend.checkedAt ? new Date(backend.checkedAt).toISOString() : null,
      lastError: backend.lastError,
      system: backend.system,
      proc: backendProcPayload(),
      // 可观测（2026-09-29，additive）：近 N 次探测耗时与「慢」类连续计数，供分离中继/后端责任
      probeTimeoutMs: PROBE_TIMEOUT_MS,
      probeSlowStreak: backend.probeSlowStreak,
      probeRecentMs: backend.probeRecentMs.slice(),
      // 端口占用诊断（additive，2026-11-26）：与 GET /_relay/backend/stuck 同一份结构，
      // 由状态组装处传入（5s 缓存、与 listeningPids 同频），这里不额外开探测。
      stuck,
    },
    queue: queueInfo,
    events: {
      connected: wsEvents.connected,
      lastEventAt: wsEvents.lastEventAt || null,
      promptsTracked: promptStore.size,
      count: wsEvents.count,
      byType: { ...wsEvents.byType },
      // 预览帧可观测（2026-10-30，issue #1，additive）：区分「中继压根没收到帧」与「收到但判不出归属」。
      // 两者都表现为「任务卡没有预览」，但处置完全不同：前者是链路/发起者问题，后者是归属问题。
      // 恒等式：received === attributed + droppedNoOwner + oversizeDropped + emptyDropped
      preview: {
        received: wsEvents.previewReceived,
        attributed: wsEvents.previewAttributed,
        // 其中靠「唯一 running 记录」兜底归属的（没带 prompt_id；既有行为，可能归错，仅计数）
        attributedBySoleRunning: wsEvents.previewAttributedBySole,
        droppedNoOwner: wsEvents.previewDropped,
        oversizeDropped: wsEvents.previewOversizeDropped,
        emptyDropped: wsEvents.previewEmptyDropped,
        droppedByReason: { ...wsEvents.previewDroppedByReason },
        lastReceivedAt: wsEvents.previewLastAt || null,
        // 最后一个无归属帧的元信息（不存帧字节：无读出口，见 previewOrphanFrame 注释）
        lastOrphan: previewOrphanFrame
          ? {
              at: new Date(previewOrphanFrame.at).toISOString(),
              reason: previewOrphanFrame.reason,
              promptId: previewOrphanFrame.promptId,
              bytes: previewOrphanFrame.bytes,
            }
          : null,
      },
    },
    requests: {
      total: stats.total,
      byMethod: { ...stats.byMethod },
      ws: stats.ws,
      wsActive: stats.wsActive,
      errors: stats.errors,
      active: stats.active,
    },
    // 安装探测：总是附带（TTL 15s 缓存，成本可忽略）。壳页用它分流「装了没跑 / 未检测到」；
    // App 用它取安装根做产物定位（不硬编码本机路径）。
    env: probeEnv(),
  };
}

// ── HTTP 反代 ──────────────────────────────────────────────────────────────
function bumpMethod(method) {
  const key = TRACKED_METHODS.has(method) ? method : "OTHER";
  stats.byMethod[key] = (stats.byMethod[key] || 0) + 1;
}

function jsonOut(res, status, body, method = "GET") {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  if (method === "HEAD") res.end(); else res.end(text);
}

function proxyHttp(req, res) {
  stats.total += 1;
  bumpMethod(req.method || "GET");
  stats.active += 1;
  const startedMs = Date.now();
  const target = sanitizeTarget(req.url);
  let finished = false;
  let clientGone = false;
  const done = () => {
    if (finished) return;
    finished = true;
    stats.active -= 1;
    if (config && config.logRequests) {
      log(`${req.method} ${key2(target)} → ${res.statusCode} ${Date.now() - startedMs}ms`);
    }
  };

  const headers = filterHeaders(req.rawHeaders, { backendHost: backend.host, backendPort: backend.port });
  const upstream = http.request({
    host: backend.host,
    port: backend.port,
    method: req.method,
    path: target,
    headers,
  });

  if (config && config.upstreamTimeoutMs > 0) {
    upstream.setTimeout(config.upstreamTimeoutMs, () => upstream.destroy(new Error(`upstream timeout ${config.upstreamTimeoutMs}ms`)));
  }

  upstream.on("response", (upRes) => {
    if (clientGone || res.destroyed) {
      upRes.destroy();
      done();
      return;
    }
    res.writeHead(upRes.statusCode || 502, copyResponseHeaders(upRes.rawHeaders));
    upRes.pipe(res);
    upRes.on("end", done);
    upRes.on("error", (e) => {
      stats.errors += 1;
      warn(`后端响应流错误：${e && e.message ? e.message : e}`);
      done();
    });
  });

  upstream.on("error", (e) => {
    stats.errors += 1;
    if (!clientGone) markBackendDown(String((e && e.code) || (e && e.message) || e));
    if (!clientGone && !res.destroyed) {
      if (!res.headersSent) {
        jsonOut(res, 502, {
          error: "comfy-relay: ComfyUI 后端不可达",
          code: "BACKEND_UNREACHABLE",
          detail: `${(e && e.code) || ""} ${(e && e.message) || ""}`.trim(),
        });
      } else {
        res.destroy();
      }
    }
    done();
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      try { upstream.destroy(); } catch { /* 忽略 */ }
    }
  });
  res.on("error", (e) => {
    // 客户端连接异常（如 iframe 被关）：不当成后端故障
    clientGone = true;
    warn(`客户端响应流出错：${e && e.message ? e.message : e}`);
    try { upstream.destroy(); } catch { /* 忽略 */ }
  });
  req.on("error", (e) => {
    clientGone = true;
    warn(`客户端请求流出错：${e && e.message ? e.message : e}`);
    try { upstream.destroy(); } catch { /* 忽略 */ }
  });

  req.pipe(upstream);
}

// ── WebSocket 升级反代 ─────────────────────────────────────────────────────
function proxyUpgrade(req, clientSocket, head) {
  stats.total += 1;
  stats.ws += 1;
  const target = sanitizeTarget(req.url);
  const openedAt = Date.now();
  let established = false;
  let closed = false;

  const upstream = net.connect(backend.port, backend.host);
  upstream.setNoDelay(true);
  clientSocket.setNoDelay(true);

  const bail = (why) => {
    if (closed) return;
    closed = true;
    if (established) {
      stats.wsActive = Math.max(0, stats.wsActive - 1);
      log(`WS ${key2(req.url)} 关闭（${Date.now() - openedAt}ms${why ? " · " + why : ""}，active ${stats.wsActive}）`);
    } else if (why) {
      warn(`WS ${key2(req.url)} 未建立：${why}`);
    }
    try { upstream.destroy(); } catch { /* 忽略 */ }
    try { clientSocket.destroy(); } catch { /* 忽略 */ }
  };

  const handshakeTimer = setTimeout(() => bail("上游握手超时"), WS_HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref?.();

  const headers = filterHeaders(req.rawHeaders, {
    forUpgrade: true,
    backendHost: backend.host,
    backendPort: backend.port,
  });
  const headerLines = [];
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) for (const v of value) headerLines.push(`${name}: ${v}`);
    else headerLines.push(`${name}: ${value}`);
  }

  upstream.on("connect", () => {
    upstream.write(`GET ${target} HTTP/1.1\r\n${headerLines.join("\r\n")}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
  });

  let buf = Buffer.alloc(0);
  const onUpstreamData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const idx = buf.indexOf("\r\n\r\n");
    if (idx < 0) {
      if (buf.length > 64 * 1024) bail("上游握手响应头过长");
      return;
    }
    upstream.off("data", onUpstreamData);
    clearTimeout(handshakeTimer);
    const headBytes = buf.subarray(0, idx + 4);
    const tailBytes = buf.subarray(idx + 4);
    const statusLine = headBytes.toString("latin1").split("\r\n", 1)[0];
    const is101 = /^HTTP\/1\.[01] 101(\s|$)/.test(statusLine);
    clientSocket.write(headBytes);
    if (tailBytes.length) clientSocket.write(tailBytes);
    if (is101) {
      established = true;
      stats.wsActive += 1;
      log(`WS ${key2(req.url)} 已建立（active ${stats.wsActive}）→ ${backend.host}:${backend.port}`);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      upstream.on("close", () => bail());
      clientSocket.on("close", () => bail());
      upstream.on("error", (e) => bail(`上游错误 ${(e && e.message) || e}`));
      clientSocket.on("error", (e) => bail(`客户端错误 ${(e && e.message) || e}`));
    } else {
      // 非 101：按普通响应透传并收尾
      warn(`WS ${key2(req.url)} 上游拒绝升级：${statusLine}`);
      upstream.pipe(clientSocket);
      upstream.on("close", () => { try { clientSocket.end(); } catch { /* 忽略 */ } });
      clientSocket.on("close", () => { try { upstream.destroy(); } catch { /* 忽略 */ } });
    }
  };
  upstream.on("data", onUpstreamData);
  upstream.on("error", (e) => bail(`上游连接错误 ${(e && e.message) || e}`));
  clientSocket.on("error", (e) => bail(`客户端错误 ${(e && e.message) || e}`));
  clientSocket.on("close", () => { if (!established) bail(); });
}

// ── 管理端点辅助 ────────────────────────────────────────────────────────────
function collectOutputs(outputsObj) {
  const out = [];
  if (!outputsObj || typeof outputsObj !== "object") return out;
  for (const [nodeId, v] of Object.entries(outputsObj)) {
    if (!v || typeof v !== "object") continue;
    for (const [kind, arr] of Object.entries(v)) {
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (item && typeof item === "object" && typeof item.filename === "string") {
          out.push({
            node: nodeId,
            kind,
            filename: item.filename,
            subfolder: typeof item.subfolder === "string" ? item.subfolder : "",
            type: typeof item.type === "string" ? item.type : "output",
          });
          if (out.length >= 200) return out;
        }
      }
    }
  }
  return out;
}

function trimHistoryEntry(promptId, entry) {
  const status = entry && entry.status && typeof entry.status === "object" ? entry.status : {};
  let error = null;
  if (Array.isArray(status.messages)) {
    for (const m of status.messages) {
      if (Array.isArray(m) && typeof m[0] === "string" && /error|interrupt/i.test(m[0])) {
        const info = m[1] && typeof m[1] === "object" ? m[1] : {};
        error = {
          type: m[0],
          message: typeof info.exception_message === "string" ? info.exception_message : (typeof info.message === "string" ? info.message : m[0]),
          node: info.node_id !== undefined ? info.node_id : null,
        };
      }
    }
  }
  return {
    promptId,
    completed: status.completed === true,
    status: typeof status.status_str === "string" ? status.status_str : null,
    error,
    outputs: collectOutputs(entry && entry.outputs),
  };
}

async function handleHistory(req, res) {
  const url = new URL(String(req.url || "/"), "http://relay.invalid");
  const id = url.searchParams.get("id");
  const max = Math.min(20, Math.max(1, Number(url.searchParams.get("max")) || 8));
  try {
    const target = id ? `http://${backend.host}:${backend.port}/history/${encodeURIComponent(id)}` : `http://${backend.host}:${backend.port}/history`;
    const up = await fetch(target, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
    if (!up.ok) return jsonOut(res, 502, { ok: false, error: `后端 /history HTTP ${up.status}` });
    const data = await up.json().catch(() => null);
    if (!data || typeof data !== "object") return jsonOut(res, 502, { ok: false, error: "后端 /history 返回非对象" });
    const entries = Object.entries(data).map(([pid, e]) => trimHistoryEntry(pid, e));
    return jsonOut(res, 200, { ok: true, count: entries.length, entries: id ? entries : entries.slice(0, max) });
  } catch (e) {
    return jsonOut(res, 502, { ok: false, error: String((e && e.message) || e) });
  }
}

// 管理端点鉴权闸（2026-12-14 fail-closed）：
// 未配置 controlKey 时默认拒绝，不再「未配置即开放」。唯一例外是显式开关 allowNoControlKey
// （standalone 加 --allow-no-control-key，默认关）。
// 依据：市场审核 CHANGES_REQUESTED 口径「扩展自建本机回环控制面必须校验调用方鉴权令牌」。
// 原「未配置就开放」分支会让本机任意进程调到管理端点（含停止服务、覆写 LLM 网关配置）。
function controlOk(req) {
  if (!config || !config.controlKey) return Boolean(config && config.allowNoControlKey === true);
  const got = req.headers["x-comfy-relay-key"];
  if (typeof got !== "string" || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(config.controlKey);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBodyJson(req, limit = JSON_BODY_MAX_BYTES) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw new Error(`请求体超过 ${Math.round(limit / 1024)} KiB 上限`);
    chunks.push(c);
  }
  if (n === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function safeStat(p) {
  try {
    const st = statSync(p);
    return { exists: true, isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
  } catch (e) {
    return { exists: false, isFile: false, isDirectory: false, size: null, mtimeMs: null, code: (e && e.code) || null };
  }
}

async function handleFsRead(req, res) {
  let body;
  try { body = await readBodyJson(req); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const p = typeof body.path === "string" ? body.path.trim() : "";
  if (!p) return jsonOut(res, 400, { ok: false, error: "需要 path" });
  const st = safeStat(p);
  if (!st.exists || !st.isFile) return jsonOut(res, 404, { ok: false, error: `文件不存在或不是普通文件：${p}`, stat: st });
  if (st.size > FS_READ_MAX_BYTES) return jsonOut(res, 413, { ok: false, error: `文件超过 ${Math.round(FS_READ_MAX_BYTES / 1024 / 1024)} MiB 上限（${FS_READ_MAX_BYTES} 字节；工作流文件通常 <200KB）`, size: st.size });
  try {
    const buf = readFileSync(p);
    const encoding = body.encoding === "base64" ? "base64" : "utf8";
    log(`fs/read ${key2(p)}（${st.size} B, ${encoding}）`);
    if (encoding === "base64") return jsonOut(res, 200, { ok: true, size: st.size, encoding, base64: buf.toString("base64") });
    return jsonOut(res, 200, { ok: true, size: st.size, encoding: "utf8", text: buf.toString("utf8") });
  } catch (e) {
    return jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
}

// ── fs/write：写入文本（T-fs 修复 2026-10-09）─────────────────────────────
// 动机：app 进程受宿主 --permission 沙箱限制（fs 白名单不含 ComfyUI 安装目录），
// 工作流文件的落盘由中继（local-machine，fs 全通）代做；与 fs/read 对称。
// body: {path, text}；原子写：写 <path>.tmp → rename 覆盖（防半写损坏）。
async function handleFsWrite(req, res) {
  let body;
  try { body = await readBodyJson(req, 40 * 1024 * 1024); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const p = typeof body.path === "string" ? body.path.trim() : "";
  if (!p) return jsonOut(res, 400, { ok: false, error: "需要 path" });
  if (typeof body.text !== "string") return jsonOut(res, 400, { ok: false, error: "需要 text（字符串内容）" });
  const bytes = Buffer.byteLength(body.text, "utf8");
  if (bytes > FS_WRITE_MAX_BYTES) {
    return jsonOut(res, 413, {
      ok: false,
      error: `内容超过 ${Math.round(FS_WRITE_MAX_BYTES / 1024 / 1024)} MiB 上限（${bytes} 字节；工作流文件通常 <200KB）`,
      size: bytes,
    });
  }
  try {
    writeFileAtomic(p, body.text);
  } catch (e) {
    log(`fs/write 失败 ${key2(p)}：${String((e && e.message) || e)}`);
    return jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
  log(`fs/write ${key2(p)}（${bytes} B）`);
  return jsonOut(res, 200, { ok: true, path: p, size: bytes });
}

async function handleFsStat(req, res) {
  let body;
  try { body = await readBodyJson(req); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const p = typeof body.path === "string" ? body.path.trim() : "";
  if (!p) return jsonOut(res, 400, { ok: false, error: "需要 path" });
  return jsonOut(res, 200, { ok: true, path: p, stat: safeStat(p) });
}

async function handleUpload(req, res) {
  let body;
  try { body = await readBodyJson(req); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const p = typeof body.path === "string" ? body.path.trim() : "";
  if (!p) return jsonOut(res, 400, { ok: false, error: "需要 path（本机图片文件）" });
  const st = safeStat(p);
  if (!st.exists || !st.isFile) return jsonOut(res, 404, { ok: false, error: `文件不存在或不是普通文件：${p}` });
  if (st.size > UPLOAD_MAX_BYTES) return jsonOut(res, 413, { ok: false, error: `文件超过 ${UPLOAD_MAX_BYTES} 字节上限`, size: st.size });
  let buf;
  try { buf = readFileSync(p); } catch (e) { return jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  const filename = basename(p);
  const mime = MIME_BY_EXT[extname(p).toLowerCase()] || "application/octet-stream";
  try {
    const form = new FormData();
    form.append("image", new Blob([buf], { type: mime }), filename);
    if (typeof body.subfolder === "string" && body.subfolder) form.append("subfolder", body.subfolder);
    form.append("type", typeof body.type === "string" && body.type ? body.type : "input");
    if (body.overwrite === true) form.append("overwrite", "true");
    const up = await fetch(`http://${backend.host}:${backend.port}/upload/image`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await up.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* 保留原文 */ }
    log(`upload ${key2(filename)}（${st.size} B → HTTP ${up.status}）`);
    return jsonOut(res, up.ok ? 200 : 502, {
      ok: up.ok,
      status: up.status,
      ...(parsed && typeof parsed === "object" ? { result: parsed } : { text: text.slice(0, 500) }),
    });
  } catch (e) {
    stats.errors += 1;
    return jsonOut(res, 502, { ok: false, error: `上传到后端失败：${String((e && e.message) || e)}` });
  }
}

// ── submit-file：中继侧直读直提（M13）───────────────────────────────────────
// 存在理由：宿主对「app → 受管 runtime」fetch 隧道有硬限（请求 1 MiB / 响应 4 MiB），
// 文件/template 形态的提交若把内容拉回 app 再送回，4MiB+ 工作流必挂（群友反馈）。
// 这里让「读文件 → UI→API 转换 → inputs 注入 → /prompt 提交」全在中继侧完成，
// 过隧道的只有小请求（路径/模板名）与小响应（prompt_id 等）。
async function fetchBackendJson(path, timeoutMs = 15_000) {
  const r = await fetch(`http://${backend.host}:${backend.port}${path}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 保留 null，调用方按 ok 判定 */ }
  return { status: r.status, ok: r.ok, data, text };
}

async function readBackendText(path, timeoutMs = 15_000) {
  const r = await fetch(`http://${backend.host}:${backend.port}${path}`, {
    headers: { accept: "*/*" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  return { status: r.status, ok: r.ok, text };
}

// 复刻 App 侧 loadTemplate 的查找与读取（同一 userdata/workflows 语义）
async function resolveTemplateContent(name) {
  const list = await fetchBackendJson("/userdata?dir=workflows&recurse=true&full_info=true", 15_000);
  const items = list.ok && Array.isArray(list.data) ? list.data : [];
  const target = items.find((i) => i && (
    String(i.path) === name ||
    String(String(i.path).split("/").pop()) === name ||
    String(i.path).toLowerCase() === name.toLowerCase()
  ));
  if (!target) {
    const avail = items.slice(0, 12).map((i) => i.path).join(" / ");
    throw new Error(`userdata 工作流里找不到「${name}」。可用：${avail || "（空——请先在 ComfyUI 里保存一个工作流，或用「导出 API 格式」的文件路径）"}`);
  }
  const p = String(target.path).replace(/\\/g, "/");
  const file = p.startsWith("workflows/") ? p : `workflows/${p}`;
  const read = await readBackendText(`/userdata/${encodeURIComponent(file)}`, 15_000);
  if (!read.ok) throw new Error(`读取模板内容失败（HTTP ${read.status}）：${target.path}`);
  return { content: read.text, path: target.path };
}

async function handleSubmitFile(req, res) {
  let body;
  try { body = await readBodyJson(req, 2 * 1024 * 1024); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const pathArg = typeof body.path === "string" ? body.path.trim() : "";
  const tplArg = typeof body.template === "string" ? body.template.trim() : "";
  if (!pathArg && !tplArg) return jsonOut(res, 400, { ok: false, error: "需要 path（本机工作流文件）或 template（userdata 工作流名）" });
  if (!backend.reachable) return jsonOut(res, 502, { ok: false, error: "backend_unreachable", detail: `ComfyUI ${backend.host}:${backend.port} 不可达` });

  // 1) 取内容（path=本机文件直读；template=userdata 代读；均不过宿主隧道）
  let raw = "";
  let sourceLabel = "";
  if (pathArg) {
    const st = safeStat(pathArg);
    if (!st.exists || !st.isFile) return jsonOut(res, 404, { ok: false, error: `文件不存在或不是普通文件：${pathArg}`, stat: st });
    if (st.size > SUBMIT_FILE_MAX_BYTES) return jsonOut(res, 413, { ok: false, error: `文件超过 ${Math.round(SUBMIT_FILE_MAX_BYTES / 1024 / 1024)} MiB 上限`, size: st.size });
    try { raw = readFileSync(pathArg, "utf8"); } catch (e) { return jsonOut(res, 500, { ok: false, error: `读取文件失败：${String((e && e.message) || e)}` }); }
    sourceLabel = `file:${pathArg}`;
  } else {
    try {
      const t = await resolveTemplateContent(tplArg);
      raw = t.content;
      sourceLabel = `userdata:${t.path}`;
    } catch (e) { return jsonOut(res, 502, { ok: false, error: String((e && e.message) || e) }); }
  }

  // 2) 解析
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { return jsonOut(res, 400, { ok: false, error: `工作流文件不是合法 JSON：${sourceLabel}（${String((e && e.message) || e)}）` }); }

  // 3) UI→API / API 直用
  let prompt = null;
  let source = "";
  try {
    if (Array.isArray(parsed.nodes)) {
      const oi = await fetchBackendJson("/object_info", 12_000);
      if (!oi.ok || !oi.data || typeof oi.data !== "object") throw new Error("读取 /object_info 失败（后端不可用）");
      prompt = convertUiToApi(parsed, oi.data, { adapters: await nodeAdaptersForConvert() });
      source = `${sourceLabel}（UI 格式已转换）`;
    } else if (isPlainObject(parsed)) {
      prompt = parsed;
      source = `${sourceLabel}（API 格式）`;
    } else {
      return jsonOut(res, 400, { ok: false, error: `工作流文件结构无法识别：${sourceLabel}` });
    }
  } catch (e) { return jsonOut(res, 422, { ok: false, error: String((e && e.message) || e) }); }

  if (!isPlainObject(prompt) || Object.keys(prompt).length === 0) {
    return jsonOut(res, 400, { ok: false, error: "工作流为空或结构无法识别（需要 API 格式：{ \"<node_id>\": { class_type, inputs } }）" });
  }

  // 4) inputs 注入
  let applied = [];
  try { applied = applyInputs(prompt, body.inputs); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }

  // 5) 提交后端（client_id 与 /ws 订阅一致，见 config.clientId）
  const promptReq = { prompt, client_id: (config && config.clientId) || "comfyui-relay" };
  if (body.front === true) promptReq.front = true;
  // 实时预览：仅在开且档位有效时带 extra_data（关着时不加，行为与既有完全一致、零开销）
  if (previewCfg.enabled && previewCfg.method) promptReq.extra_data = { preview_method: previewCfg.method };
  let up;
  try {
    up = await fetch(`http://${backend.host}:${backend.port}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(promptReq),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    stats.errors += 1;
    markBackendDown(String((e && e.code) || (e && e.message) || e));
    return jsonOut(res, 502, { ok: false, error: `提交到后端失败：${String((e && e.message) || e)}` });
  }
  const upText = await up.text();
  let upData = null;
  try { upData = JSON.parse(upText); } catch { /* 保留原文便于报错 */ }
  if (!up.ok || !upData || typeof upData.prompt_id !== "string") {
    stats.errors += 1;
    const errObj = upData && isPlainObject(upData.error) ? upData.error : null;
    const msg = errObj ? `${errObj.type || "error"}: ${String(errObj.message || "").slice(0, 400)}` : `后端 /prompt HTTP ${up.status}`;
    log(`submit-file 提交被拒（${key2(sourceLabel)}）：${msg}`);
    return jsonOut(res, 502, {
      ok: false,
      status: up.status,
      error: msg,
      ...(upData && upData.node_errors && Object.keys(upData.node_errors).length ? { node_errors: upData.node_errors } : {}),
    });
  }
  log(`submit-file ${key2(sourceLabel)} → prompt ${upData.prompt_id}（nodes=${Object.keys(prompt).length}${applied.length ? `，注入 ${applied.length} 项` : ""}）`);
  return jsonOut(res, 200, {
    ok: true,
    prompt_id: upData.prompt_id,
    source,
    nodeCount: Object.keys(prompt).length,
    applied,
    ...(upData.number !== undefined ? { number: upData.number } : {}),
  });
}

// ── validate：校验工作流（T3 2026-11-02）─────────────────────────────
// 收 {path | template | workflow, options?}（三选一，互斥），调 T2 validateWorkflow 原样回结果。
// 约定：URL 层面成功一律 200，校验不通过也 200（靠 ok/valid 区分，同官方 MCP 姿势）；
//   只有读不到文件/后端不可达/JSON 坏/内部异常才 4xx/5xx。objectInfo 只走 T1 缓存（oiEnsure），
//   不另拉后端；不落盘、不缓存校验结果（每次现算）；不触发 UI→API 转换副作用。
async function handleValidate(req, res) {
  let body;
  try { body = await readBodyJson(req, 2 * 1024 * 1024); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const pathArg = typeof body.path === "string" ? body.path.trim() : "";
  const tplArg = typeof body.template === "string" ? body.template.trim() : "";
  const wfArg = body.workflow;
  const given = [pathArg, tplArg, wfArg !== undefined].filter(Boolean).length;
  if (given === 0) return jsonOut(res, 400, { ok: false, error: "需要 path（本机工作流文件）/ template（userdata 工作流名）/ workflow（直接给对象）三选一" });
  if (given > 1) return jsonOut(res, 400, { ok: false, error: "path / template / workflow 三选一，互斥，不能同时给" });

  // 1) 取工作流对象与来源标签
  let wf = null;
  let sourceLabel = "";
  if (pathArg) {
    const st = safeStat(pathArg);
    if (!st.exists || !st.isFile) return jsonOut(res, 404, { ok: false, error: `文件不存在或不是普通文件：${pathArg}`, stat: st });
    if (st.size > SUBMIT_FILE_MAX_BYTES) return jsonOut(res, 413, { ok: false, error: `文件超过 ${Math.round(SUBMIT_FILE_MAX_BYTES / 1024 / 1024)} MiB 上限`, size: st.size });
    let raw = "";
    try { raw = readFileSync(pathArg, "utf8"); } catch (e) { return jsonOut(res, 500, { ok: false, error: `读取文件失败：${String((e && e.message) || e)}` }); }
    try { wf = JSON.parse(raw); } catch (e) { return jsonOut(res, 400, { ok: false, error: `工作流文件不是合法 JSON：${pathArg}（${String((e && e.message) || e)}）` }); }
    sourceLabel = `file:${pathArg}`;
  } else if (tplArg) {
    let t;
    try { t = await resolveTemplateContent(tplArg); } catch (e) { return jsonOut(res, 502, { ok: false, error: String((e && e.message) || e) }); }
    try { wf = JSON.parse(t.content); } catch (e) { return jsonOut(res, 400, { ok: false, error: `工作流不是合法 JSON：${t.path}（${String((e && e.message) || e)}）` }); }
    sourceLabel = `userdata:${t.path}`;
  } else {
    if (!isPlainObject(wfArg)) return jsonOut(res, 400, { ok: false, error: "workflow 需要对象（UI 或 API 格式）" });
    wf = wfArg;
    sourceLabel = "inline";
  }

  // 2) objectInfo 只走 T1 缓存；后端不可达在此暴露为 502
  let oi;
  try {
    oi = await oiEnsure();
  } catch (e) {
    return jsonOut(res, 502, { ok: false, error: "backend_unreachable", detail: String((e && e.message) || e).slice(0, 300) });
  }

  // 3) 调 T2 内核，结果原样回（不加工不过滤）；ok 与 valid 同义并存
  const result = validateWorkflow({ workflow: wf, objectInfo: oi, options: isPlainObject(body.options) ? body.options : undefined });
  log(`validate ${key2(sourceLabel)} → ok=${result.ok}（errors=${result.errors.length}, warnings=${result.warnings.length}）`);
  return jsonOut(res, 200, { ...result, ok: result.ok, valid: result.ok, source: sourceLabel });
}


// ── node-deps：缺包诊断（T9 2026-11-02）──────────────────────────────────
// 收 {classes:[类名]} 或 {workflow:{path|template|object}}（二选一），回三态诊断：
//   未装（notInstalled，建议安装清单）/ 装了没加载（installedNotLoaded，需重启或看日志）/ 表里查不到（unresolved）。
// 只读：扫 custom_nodes 仅读 .git\config 的 remote url；映射表只读不写。**不实现自动安装**（John 硬禁区）。
// 类名集合口径：调用方给的 classes（或从 workflow 递归提取，含 definitions.subgraphs）先与本机
//   object_info（只走 T1 的 oiEnsure，不另拉后端）求差，只对差集反查映射表。
// 映射表选取：user/__manager/cache 里 mtime 最新的 *_extension-node-map.json 优先；
//   读不到回落 venv site-packages 的 comfyui_manager/extension-node-map.json（随 pip 包，manager 未启用也在）。
//   两份都读不到 → ok:false error:"node_map_unavailable"，绝不静默返回空。
// 缓存：只缓存映射表解析结果，按（路径, mtime）失效——manager 刷了缓存立即生效；诊断结果不缓存。
// 返回给调用方的只有 resolutions/summary，绝不回传映射表本身（1.4~2.6 MB）。
const ND_WF_MAX_BYTES = 16 * 1024 * 1024;
const ND_MAP_MAX_BYTES = 32 * 1024 * 1024;
let ndMapCache = { path: null, mtimeMs: null, data: null };

function ndReadJsonFile(p, maxBytes) {
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size > maxBytes) return null;
    const obj = JSON.parse(readFileSync(p, "utf8"));
    return obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length ? obj : null;
  } catch { return null; }
}

// cache 目录里 mtime 最新的映射表文件；目录不存在/为空 → null
function ndNewestCacheMap(cacheDir) {
  let files;
  try { files = readdirSync(cacheDir); } catch { return null; }
  let best = null;
  for (const f of files) {
    if (!f.endsWith("extension-node-map.json")) continue;
    const p = join(cacheDir, f);
    try {
      const st = statSync(p);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { path: p, mtimeMs: st.mtimeMs };
    } catch { /* 单文件 stat 失败跳过 */ }
  }
  return best;
}

// 映射表加载（cache 优先，site-packages 兜底）。命中内存缓存的条件：同路径同 mtime。
// 返回 { map, source: "cache"|"site-packages", mtimeMs, path }；全部候选都读不到 → null。
function ndLoadNodeMap(comfyRoot, pyDir) {
  const cands = [];
  if (comfyRoot) {
    const hit = ndNewestCacheMap(join(comfyRoot, "user", "__manager", "cache"));
    if (hit) cands.push({ ...hit, source: "cache" });
  }
  // venv 兜底：python 在 <venv>/Scripts 下，site-packages 两种布局都试（与 useManager 探测同口径）
  for (const sp of [join(pyDir, "..", "Lib", "site-packages"), join(pyDir, "Lib", "site-packages")]) {
    const p = join(sp, "comfyui_manager", "extension-node-map.json");
    try {
      const st = statSync(p);
      if (st.isFile()) { cands.push({ path: p, mtimeMs: st.mtimeMs, source: "site-packages" }); break; }
    } catch { /* 下一个候选 */ }
  }
  for (const c of cands) {
    if (ndMapCache.path === c.path && ndMapCache.mtimeMs === c.mtimeMs && ndMapCache.data) {
      return { ...c, map: ndMapCache.data };
    }
    const map = ndReadJsonFile(c.path, ND_MAP_MAX_BYTES);
    if (map) {
      ndMapCache = { path: c.path, mtimeMs: c.mtimeMs, data: map };
      return { ...c, map };
    }
  }
  return null;
}

// 读 .git/config 的 remote url：优先 [remote "origin"] 段，缺 origin 时取全文第一个 url。
// 只认 origin/首个 url 是有意的近似：不做模糊匹配（任务书「不要强行匹配到看起来像的仓库」）。
function ndReadGitUrl(cfgPath) {
  try {
    const text = readFileSync(cfgPath, "utf8");
    const sec = text.match(/\[remote "origin"\]([\s\S]*?)(?=\n\[|$)/);
    const m = (sec ? sec[1] : text).match(/^\s*url\s*=\s*(.+)$/m);
    return m ? m[1].trim() : null;
  } catch { return null; }
}

// 扫 custom_nodes：逐目录读 .git\config（只读）。返回归一化前的原始 url 作键（normalizeInstalled 负责归一化）。
function ndScanInstalled(comfyRoot) {
  const dir = join(comfyRoot, "custom_nodes");
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return { installed: {}, count: 0, gitRepos: 0 }; }
  const installed = {};
  let count = 0;
  let gitRepos = 0;
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    count++;
    const url = ndReadGitUrl(join(dir, e.name, ".git", "config"));
    if (!url) continue;
    gitRepos++;
    installed[url] = { present: true, dir: `custom_nodes/${e.name}` };
  }
  return { installed, count, gitRepos };
}

// 从 UI/API 工作流对象递归收集节点类名（含 definitions.subgraphs 的嵌套节点）
function ndCollectClasses(wf, out) {
  if (!wf || typeof wf !== "object") return;
  if (Array.isArray(wf.nodes)) {
    for (const n of wf.nodes) {
      if (n && typeof n === "object" && typeof n.type === "string" && n.type) out.add(n.type);
    }
  }
  const defs = wf.definitions && typeof wf.definitions === "object" ? wf.definitions : null;
  if (defs && Array.isArray(defs.subgraphs)) {
    for (const sg of defs.subgraphs) ndCollectClasses(sg, out);
  }
}

async function handleNodeDeps(req, res) {
  let body;
  try { body = await readBodyJson(req, 2 * 1024 * 1024); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const hasClasses = Array.isArray(body.classes);
  const hasWf = body.workflow !== undefined;
  if (hasClasses && hasWf) return jsonOut(res, 400, { ok: false, error: "classes 与 workflow 二选一，不能同时给" });
  if (!hasClasses && !hasWf) return jsonOut(res, 400, { ok: false, error: "需要 classes（字符串数组）或 workflow（本机路径 / userdata 模板名 / 对象）" });

  let classesArg = null;
  let sourceLabel = "classes";
  if (hasClasses) {
    classesArg = body.classes.filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()).slice(0, 500);
    if (!classesArg.length) return jsonOut(res, 400, { ok: false, error: "classes 为空（需要至少一个类名）" });
  } else {
    const wfArg = body.workflow;
    let wf = null;
    if (typeof wfArg === "string") {
      const p = wfArg.trim();
      if (existsSync(p)) {
        const st = safeStat(p);
        if (!st.isFile) return jsonOut(res, 400, { ok: false, error: `不是普通文件：${p}` });
        if (st.size > ND_WF_MAX_BYTES) return jsonOut(res, 413, { ok: false, error: `文件超过 ${Math.round(ND_WF_MAX_BYTES / 1024 / 1024)} MiB 上限`, size: st.size });
        try { wf = JSON.parse(readFileSync(p, "utf8")); } catch (e) { return jsonOut(res, 400, { ok: false, error: `工作流文件不是合法 JSON：${String((e && e.message) || e)}` }); }
        sourceLabel = `file:${p}`;
      } else {
        // 不存在的本机路径 → 按 userdata 模板名处理（与 /_relay/validate 的 template 同一查找）
        try {
          const t = await resolveTemplateContent(p);
          wf = JSON.parse(t.content);
          sourceLabel = `userdata:${t.path}`;
        } catch (e) {
          return jsonOut(res, 404, { ok: false, error: String((e && e.message) || e) });
        }
      }
    } else if (isPlainObject(wfArg)) {
      wf = wfArg;
      sourceLabel = "inline";
    } else {
      return jsonOut(res, 400, { ok: false, error: "workflow 需要本机路径字符串或对象" });
    }
    const set = new Set();
    ndCollectClasses(wf, set);
    classesArg = [...set];
    if (!classesArg.length) return jsonOut(res, 400, { ok: false, error: "工作流里没有提取到任何节点类名" });
  }

  // 本机真实类集合：只走 T1 的 oiEnsure；后端不可达在此暴露为 502
  let oi;
  try { oi = await oiEnsure(); } catch (e) {
    return jsonOut(res, 502, { ok: false, error: "backend_unreachable", detail: String((e && e.message) || e).slice(0, 300) });
  }
  const known = oi && oi.classes && typeof oi.classes === "object" ? oi.classes : {};
  const unknown = classesArg.filter((c) => !Object.hasOwn(known, c));

  const t = resolveLaunchTarget(null);
  if (!t.ok || !t.mainPy) return jsonOut(res, 502, { ok: false, error: "install_not_found", detail: "本机 ComfyUI 安装探测失败，custom_nodes 与映射表无从读起" });
  const comfyRoot = dirname(t.mainPy);
  const pyDir = dirname(t.python);

  const loaded = ndLoadNodeMap(comfyRoot, pyDir);
  if (!loaded) return jsonOut(res, 503, { ok: false, error: "node_map_unavailable", detail: `cache 与 site-packages 的 extension-node-map.json 都读不到（探测根：${comfyRoot}）` });

  const scan = ndScanInstalled(comfyRoot);
  const reverseIndex = buildReverseIndex(loaded.map);
  const resolutions = unknown.length ? resolveMissing(unknown, reverseIndex, scan.installed) : [];
  const summary = summarize(resolutions);
  // 归一化命中率：已扫到的 git 仓库里有多少个能在映射表中找到同 owner/repo（诊断报告用，不参与判定）
  const repoSet = new Set();
  for (const list of Object.values(reverseIndex)) for (const c of list) repoSet.add(c.repo);
  let gitReposInMap = 0;
  for (const url of Object.keys(scan.installed)) {
    const repo = normalizeRepo(url);
    if (repo && repoSet.has(repo)) gitReposInMap++;
  }

  log(`node-deps ${key2(sourceLabel)}：checked=${classesArg.length} unknown=${unknown.length} map=${loaded.source}(${Math.round(loaded.mtimeMs ? (Date.now() - loaded.mtimeMs) / 3600000 : 0)}h) git=${scan.gitRepos}/${scan.count} inMap=${gitReposInMap}`);
  return jsonOut(res, 200, {
    ok: true,
    checked: classesArg.length,
    unknownCount: unknown.length,
    resolutions,
    summary,
    source: {
      map: loaded.source,
      mapAge: Math.max(0, Math.round((Date.now() - loaded.mtimeMs) / 1000)),
      customNodes: scan.count,
      gitRepos: scan.gitRepos,
      gitReposInMap,
      mapPath: loaded.path,
    },
  });
}


// ── object-info 裁剪与缓存（T1 2026-11-02）─────────────────────────────────
// 存在理由：宿主给 App 的网络响应体上限默认 5 MiB，而 /object_info 已 4.13 MiB（实测 4331637 B），
// 用户再装两个节点包 App 侧就拉不动了。中继走 node:http 不受限，在这里裁成「校验够用」的
// 精简结构并缓存（内存 + 落盘），App 经 /_relay/object-info 随时取；?digest=1 只回摘要。
// 裁剪口径：每个节点类只留 required/optional 的「输入名 → 类型」、COMBO 选项（enums）、outputs；
// 丢 tooltip/default/min/max/control_after_generate 等校验用不上的字段。
// COMBO 实测两种形态（2026-11-02 样本 2549 类普查）：
//   ① [["opt", ...], {tooltip?...}] —— v[0] 是选项数组（1779 处）
//   ② ["COMBO", {options:["opt",...], multiselect?...}] —— v1 前端 API（647 处带 options；1 处缺省只记类型）
// 失效判据：custom_nodes 目录 mtime 变了就重建；否则 TTL 24 小时。
// schema 2（2026-11-02，T3）：classes[类名] 增加 output_node:bool（取自 /object_info 同名字段，
//   本机实测 2549 类里 206 个为 true）；T2 校验内核的 no_output 判定靠它升级成 error。升版本
//   是为了让 TTL 内的 schema 1 落盘缓存立即作废重建，不是结构兼容性断裂。
// 落盘位置：<config.appDataDir>/object-info-cache.json（App 数据目录，不进仓库；standalone 无
// appDataDir 时退到 ~/.hanako/comfy-relay/，同样在仓库外）。
const OI_SCHEMA_VERSION = 2;
const OI_TTL_MS = 24 * 60 * 60 * 1000;
let oiCache = { built: null, building: null };

function oiCacheFilePath() {
  return join((config && config.appDataDir) || join(homedir(), ".hanako", "comfy-relay"), "object-info-cache.json");
}

function oiCustomNodesMtime() {
  try {
    const t = resolveLaunchTarget(null);
    if (t.ok && t.mainPy) return safeStat(join(dirname(t.mainPy), "custom_nodes")).mtimeMs;
  } catch { /* 探测不到 → 返回 null，只按 TTL 失效 */ }
  return null;
}

// 单输入提取：返回 {type, enums?}；两种 COMBO 形态之外的未知形态返回 null（该输入不进裁剪结果）
function oiExtractInput(spec) {
  if (typeof spec === "string") return { type: spec }; // 防御：极老版本可能直接给类型字符串
  if (!Array.isArray(spec) || !spec.length) return null;
  if (Array.isArray(spec[0])) return { type: "COMBO", enums: spec[0].filter((o) => typeof o === "string" || typeof o === "number") }; // 形态①
  if (spec[0] === "COMBO") {
    const opts = spec[1] && typeof spec[1] === "object" && Array.isArray(spec[1].options) ? spec[1].options : null;
    return opts ? { type: "COMBO", enums: opts } : { type: "COMBO" }; // 形态②（options 缺省只记类型）
  }
  if (typeof spec[0] === "string") return { type: spec[0] }; // 常规：["INT"/"STRING"/"MODEL"..., {min,max,...}]
  return null;
}

function oiBuildFromRaw(raw, comfyuiVersion, customNodesMtimeMs) {
  const classes = {};
  for (const [name, nodeRaw] of Object.entries(raw)) {
    if (!nodeRaw || typeof nodeRaw !== "object") continue;
    const entry = {};
    const enums = {};
    const inp = nodeRaw.input && typeof nodeRaw.input === "object" ? nodeRaw.input : null;
    for (const sec of ["required", "optional"]) {
      const src = inp && typeof inp[sec] === "object" ? inp[sec] : null;
      if (!src) continue;
      const types = {};
      for (const [inputName, spec] of Object.entries(src)) {
        const ex = oiExtractInput(spec);
        if (!ex) continue;
        types[inputName] = ex.type;
        if (ex.enums) enums[inputName] = ex.enums;
      }
      if (Object.keys(types).length) entry[sec] = types;
    }
    if (Object.keys(enums).length) entry.enums = enums;
    const outs = Array.isArray(nodeRaw.output) ? nodeRaw.output.filter((t) => typeof t === "string") : null;
    if (outs && outs.length) entry.outputs = outs;
    if (nodeRaw.output_node === true || nodeRaw.output_node === false) entry.output_node = nodeRaw.output_node; // schema 2（T2 no_output 判定）
    classes[name] = entry;
  }
  return {
    schema: OI_SCHEMA_VERSION,
    builtAt: new Date().toISOString(),
    source: { host: backend.host, port: backend.port, comfyuiVersion: comfyuiVersion || null, customNodesMtimeMs: customNodesMtimeMs ?? null },
    nodeCount: Object.keys(classes).length,
    digest: createHash("sha256").update(JSON.stringify(classes)).digest("hex").slice(0, 16),
    classes,
  };
}

function oiReadDiskCache() {
  try {
    const obj = JSON.parse(readFileSync(oiCacheFilePath(), "utf8"));
    if (obj && obj.schema === OI_SCHEMA_VERSION && typeof obj.digest === "string" && obj.classes && typeof obj.classes === "object") return obj;
  } catch { /* 无缓存或损坏 → 走重建 */ }
  return null;
}

async function oiEnsure() {
  const mtime = oiCustomNodesMtime();
  const stillFresh = (built) => built
    && Number.isFinite(Date.parse(built.builtAt))
    && Date.now() - Date.parse(built.builtAt) < OI_TTL_MS
    && (mtime === null || (built.source && built.source.customNodesMtimeMs === mtime));
  if (stillFresh(oiCache.built)) return oiCache.built;
  if (!oiCache.building) {
    oiCache.building = (async () => {
      const disk = oiReadDiskCache();
      if (disk && stillFresh(disk)) {
        oiCache.built = disk;
        log(`object-info 用落盘缓存（${disk.nodeCount} 类，digest=${disk.digest}）`);
        return disk;
      }
      const info = await fetchBackendJson("/object_info", 60_000);
      if (!info.ok || !info.data || typeof info.data !== "object") {
        throw new Error(`/object_info HTTP ${info.status}`);
      }
      let comfyuiVersion = null;
      try {
        const st = await fetchBackendJson("/system_stats", 5_000);
        comfyuiVersion = st.ok && st.data && st.data.system && typeof st.data.system.comfyui_version === "string" ? st.data.system.comfyui_version : null;
      } catch { /* 版本取不到不拦重建 */ }
      const built = oiBuildFromRaw(info.data, comfyuiVersion, mtime);
      oiCache.built = built;
      try {
        mkdirSync(dirname(oiCacheFilePath()), { recursive: true });
        writeFileAtomic(oiCacheFilePath(), JSON.stringify(built));
        log(`object-info 重建并落盘（${built.nodeCount} 类，digest=${built.digest}）`);
      } catch (e) {
        warn(`[object-info] 缓存落盘失败（不影响路由返回）：${String((e && e.message) || e)}`);
      }
      return built;
    })().finally(() => { oiCache.building = null; });
  }
  return oiCache.building;
}

// ── 官方模板库路由（T6 2026-11-02）───────────────────────────────────────
// 数据源：Comfy-Org/workflow_templates 的 index.mcp.json（英文/检索）与 index.zh.json（中文补充）。
// 固定三个地址模板（索引 ×2 + 单模板 ×1），只换 <name>；不是通用 HTTP 代理。
// raw 失败（超时/DNS/非 2xx）自动回落 jsDelivr 同路径镜像；两条都失败才报错。
// 缓存：中继数据目录 <appDataDir|~/.hanako/comfy-relay>/template-index-cache.json，
// 内存 + 落盘，If-None-Match 条件请求（304 用本地），24h 强刷，?refresh=1 手动强刷。
// ?refresh=1 走 stale-while-revalidate：立刻回当前缓存 + 后台单飞强刷，绝不阻塞本次请求（冷启动首拉除外）。
// 落盘（拉取路由）：默认写到 <安装根>/user/default/hui-templates/<分类子目录>/<name>.json ——
// 刻意避开 workflows/（John 拍板 2026-11-02：不污染 ComfyUI 工作流列表）；target:"tmp" 写系统临时目录。
const TEMPLATE_HUB_OWNER = "Comfy-Org/workflow_templates";
const TEMPLATE_HUB_BRANCH = "main";
const TEMPLATE_HUB_TTL_MS = 24 * 60 * 60 * 1000;
const TEMPLATE_FETCH_TIMEOUT_MS = 20_000;
const TEMPLATE_INDEX_MAX_BYTES = 20 * 1024 * 1024;
const TEMPLATE_JSON_MAX_BYTES = 20 * 1024 * 1024;

function templateHubUrl(path) {
  return `https://raw.githubusercontent.com/${TEMPLATE_HUB_OWNER}/${TEMPLATE_HUB_BRANCH}/templates/${path}`;
}
function templateHubMirrorUrl(path) {
  return `https://cdn.jsdelivr.net/gh/${TEMPLATE_HUB_OWNER}@${TEMPLATE_HUB_BRANCH}/templates/${path}`;
}
function templateIndexCacheFilePath() {
  return join((config && config.appDataDir) || join(homedir(), ".hanako", "comfy-relay"), "template-index-cache.json");
}

// 模板索引缓存（内存态；落盘在 templateIndexCacheFilePath()）。
// building 必须独立于缓存对象：缓存命中路径会同步重assign缓存对象，building 挂在上面会丢失引用（等者拿到 null）。
let tplIndexCache = null; // { data, etag, fetchedAt, source }
let tplIndexBuilding = null;

function tplNormalizeName(name) {
  const s = String(name || "").trim();
  // 白名单字符集 + 长度限制，拼 URL 与拼落盘路径都靠它兜底防目录穿越
  return /^[A-Za-z0-9._-]{1,120}$/.test(s) && !s.startsWith(".") ? s : null;
}

async function tplFetchWithMirror(path, { etag = null, binary = false } = {}) {
  const urls = [templateHubUrl(path), templateHubMirrorUrl(path)];
  const tried = [];
  for (const url of urls) {
    const headers = { accept: binary ? "application/octet-stream" : "application/json" };
    if (etag) headers["if-none-match"] = etag;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TEMPLATE_FETCH_TIMEOUT_MS), headers });
      if (res.status === 304) return { ok: true, notModified: true, source: new URL(url).host, tried };
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > TEMPLATE_INDEX_MAX_BYTES) throw new Error(`响应超过 ${TEMPLATE_INDEX_MAX_BYTES} 字节上限`);
        return {
          ok: true,
          notModified: false,
          source: new URL(url).host,
          etag: typeof res.headers.get("etag") === "string" ? res.headers.get("etag") : null,
          buf,
          tried,
        };
      }
      tried.push(`${new URL(url).host} HTTP ${res.status}`);
    } catch (e) {
      tried.push(`${new URL(url).host} ${(e && e.cause && e.cause.code) || (e && e.message) || e}`);
    }
  }
  return { ok: false, tried };
}

function tplIndexStale(info) {
  return !info.data || !Number.isFinite(info.fetchedAt) || Date.now() - info.fetchedAt >= TEMPLATE_HUB_TTL_MS;
}

function tplReadDiskCache() {
  try {
    const obj = JSON.parse(readFileSync(templateIndexCacheFilePath(), "utf8"));
    if (obj && obj.schema === 1 && obj.mcp && typeof obj.mcp === "object" && Array.isArray(obj.catalog)) return obj;
  } catch { /* 无缓存或损坏 → 走重拉 */ }
  return null;
}

// 索引就绪（缓存策略集中在这里；检索与拉取都走它）：
//   内存/落盘缓存未过期直接用 → 过期或缺失才重拉（If-None-Match 304 则沿用本地）。
async function tplEnsureIndex({ force = false } = {}) {
  if (!force && tplIndexCache && !tplIndexStale(tplIndexCache)) return tplIndexCache;
  if (!tplIndexBuilding) {
    tplIndexBuilding = (async () => {
      let disk = force ? null : tplReadDiskCache();
      if (disk && Date.now() - Number(disk.fetchedAt) < TEMPLATE_HUB_TTL_MS) {
        const wrapped = { data: disk, etag: disk.etag, fetchedAt: Number(disk.fetchedAt), source: disk.source || null };
        tplIndexCache = wrapped;
        log(`[templates] 用落盘索引缓存（${disk.catalog.length} 条，age ${Math.round((Date.now() - disk.fetchedAt) / 1000)}s，source=${disk.source || "?"}）`);
        return wrapped;
      }
      // 304/旧索引回退基准：盘上缓存优先，其次内存缓存（都是 entry 形状，含 mcp/zh/zhEtag/etag）
      const prevEntry = disk || (tplIndexCache ? tplIndexCache.data : null);
      const etag = prevEntry && prevEntry.etag ? prevEntry.etag : null;
      const r1 = await tplFetchWithMirror("index.mcp.json", { etag });
      if (!r1.ok) throw new Error(`两路模板索引都不可达：raw.githubusercontent.com 与 cdn.jsdelivr.net（${r1.tried.join("；") || "无尝试记录"}）`);
      let mcp = null;
      if (r1.notModified) {
        mcp = prevEntry && prevEntry.mcp ? prevEntry.mcp : null;
        if (!mcp) throw new Error("远端 304 但本地无 mcp 索引可用");
      } else {
        try { mcp = JSON.parse(r1.buf.toString("utf8")); } catch (e) { throw new Error(`index.mcp.json 解析失败：${(e && e.message) || e}`); }
      }
      // zh 索引只为补中文，拿不到/解析不动都不拦主流程（hasZh=false 回落英文）；304 策略与 mcp 一致
      let zh = prevEntry && prevEntry.zh ? prevEntry.zh : null;
      let zhEtag = prevEntry && prevEntry.zhEtag ? prevEntry.zhEtag : null;
      let source = r1.source;
      try {
        const r2 = await tplFetchWithMirror("index.zh.json", { etag: zhEtag });
        if (r2.notModified) {
          if (!zh) throw new Error("zh 304 但本地无 zh 索引");
        } else if (r2.ok) {
          try { zh = JSON.parse(r2.buf.toString("utf8")); } catch { zh = prevEntry && prevEntry.zh ? prevEntry.zh : null; }
          source += "+" + r2.source;
          zhEtag = r2.etag;
        }
      } catch { /* zh 拿不到不拦主流程：保留旧 zh 与旧 etag */ }
      if (!Array.isArray(mcp)) throw new Error("index.mcp.json 不是预期的分类数组结构");
      const catalog = buildCatalog({ mcpIndex: mcp, zhIndex: zh === undefined ? null : zh });
      const entry = { schema: 1, fetchedAt: Date.now(), etag: r1.notModified ? etag : r1.etag, source, mcp, zhEtag, zh, catalog };
      const wrapped = { data: entry, etag: entry.etag, fetchedAt: entry.fetchedAt, source };
      tplIndexCache = wrapped;
      try {
        mkdirSync(dirname(templateIndexCacheFilePath()), { recursive: true });
        writeFileAtomic(templateIndexCacheFilePath(), JSON.stringify(entry));
        log(`[templates] 索引拉取并落盘（${catalog.length} 条，source=${source}）`);
      } catch (e) {
        warn(`[templates] 索引缓存落盘失败（不影响路由返回）：${String((e && e.message) || e)}`);
      }
      return tplIndexCache;
    })().finally(() => { tplIndexBuilding = null; });
  }
  return tplIndexBuilding;
}

// 当前可用缓存（内存优先，其次落盘；不判过期）——refresh=1 的 stale-while-revalidate 用它立刻回，过期也照用。
function tplCachedEntry() {
  if (tplIndexCache) return tplIndexCache;
  const disk = tplReadDiskCache();
  if (!disk) return null;
  const wrapped = { data: disk, etag: disk.etag || null, fetchedAt: Number(disk.fetchedAt) || 0, source: disk.source || "disk" };
  tplIndexCache = wrapped; // 顺手暖内存，后续请求不必再读盘
  return wrapped;
}

// stale-while-revalidate 的后台强刷（refresh=1 用）：不等待，立刻返回。
// 单飞复用 tplEnsureIndex 的 tplIndexBuilding —— 已有在飞构建（含别人发起的首拉/强刷）就直接复用，不重复发请求；
// 后台失败只记日志，保持现有缓存不变，本次响应不受影响。
function tplKickRefresh() {
  if (tplIndexBuilding) return true;
  void tplEnsureIndex({ force: true }).catch((e) => {
    warn(`[templates] 后台强刷索引失败（本次仍回缓存，未落盘）：${String((e && e.message) || e)}`);
  });
  return true;
}

// 安装根（main.py 同级）与 hui-templates 落盘根；探测不到返回 null（路由会报 503）。
function templateInstallRoot() {
  try {
    const t = resolveLaunchTarget(null);
    if (t && t.ok && t.mainPy) return dirname(t.mainPy);
  } catch { /* 探测失败 → null */ }
  return null;
}
function templateHubDir(installRoot) {
  return join(installRoot, "user", "default", "hui-templates");
}
function tplSafeDirPart(text) {
  const s = String(text || "").trim();
  if (!s || s.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(s) || /[.]{2}/.test(s)) return null;
  return s;
}

// 扫 models/ 子目录文件名 → { "<子目录>": ["<文件名>", ...] }；diffModels 的 installed 参数形状。
function tplScanInstalledModels() {
  const root = templateInstallRoot();
  if (!root) return null;
  const modelsDir = join(root, "models");
  if (!existsSync(modelsDir)) return {};
  const out = {};
  let entries;
  try { entries = readdirSync(modelsDir, { withFileTypes: true }); } catch { return out; }
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    let names;
    try { names = readdirSync(join(modelsDir, d.name)); } catch { continue; }
    out[d.name] = names.filter((f) => f !== ".DS_Store");
  }
  return out;
}

async function handleTemplateFetch(req, res) {
  let body;
  try { body = await readBodyJson(req); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
  const name = tplNormalizeName(body && body.name);
  if (!name) return jsonOut(res, 400, { ok: false, error: '需要 name（限 [A-Za-z0-9._-]，不以 . 开头）' });
  const target = body && body.target !== undefined ? String(body.target) : "hub";
  if (target !== "hub" && target !== "tmp") return jsonOut(res, 400, { ok: false, error: 'target 只接受 "hub" 或 "tmp"' });
  let entry;
  try { entry = await tplEnsureIndex(); } catch (e) {
    return jsonOut(res, 502, { ok: false, error: `模板索引不可用：${String((e && e.message) || e)}` });
  }
  const row = entry.data.catalog.find((r) => r.name === name);
  if (!row) return jsonOut(res, 400, { ok: false, error: `name 不在模板索引中：${name}（拒绝拉取索引外的任意地址）` });
  const r = await tplFetchWithMirror(`${name}.json`);
  if (!r.ok || r.notModified) return jsonOut(res, 502, { ok: false, error: `模板下载失败（raw + jsDelivr 都试过）：${r.tried.join("；") || "无尝试记录"}` });
  let templateJson;
  try { templateJson = JSON.parse(r.buf.toString("utf8")); } catch (e) { return jsonOut(res, 502, { ok: false, error: `模板 JSON 解析失败：${String((e && e.message) || e)}` }); }
  let destPath;
  let bytes;
  if (target === "tmp") {
    destPath = join(tmpdir(), "hui-template-" + name + ".json");
  } else {
    const installRoot = templateInstallRoot();
    if (!installRoot) return jsonOut(res, 503, { ok: false, error: "未探测到本机 ComfyUI 安装（main.py），无法确定落盘位置" });
    const part = tplSafeDirPart(row.category) || "misc";
    destPath = join(templateHubDir(installRoot), part, name + ".json");
  }
  try {
    mkdirSync(dirname(destPath), { recursive: true });
    if (target !== "tmp" && existsSync(destPath)) {
      const bak = destPath + ".bak";
      try { rmSync(bak, { force: true }); } catch { /* 忽略 */ }
      renameSync(destPath, bak);
      log(`[template-fetch] 旧文件备份：${key2(bak)}`);
    }
    writeFileAtomic(destPath, r.buf);
    bytes = statSync(destPath).size;
  } catch (e) {
    return jsonOut(res, 500, { ok: false, error: `落盘失败：${String((e && e.message) || e)}`, path: destPath });
  }
  const required = collectRequiredModels(templateJson);
  const installed = tplScanInstalledModels();
  const diff = installed === null ? null : diffModels(required, installed);
  let runnable;
  const ver = backend.system && typeof backend.system.comfyui_version === "string" ? backend.system.comfyui_version : null;
  if (!row.minComfyUIVersion) runnable = true;
  else if (ver) runnable = runnableCheck(row, ver).runnable;
  else runnable = null; // 本机版本拿不到，无法断言
  log(`[template-fetch] ${name} → ${key2(destPath)}（${bytes} B，required ${required.length}，missing ${diff ? diff.missing.length : "?"}）`);
  return jsonOut(res, 200, {
    ok: true,
    name,
    path: destPath,
    bytes,
    models: { required, missing: diff ? diff.missing : null, present: diff ? diff.present : null },
    runnable,
    minComfyUIVersion: row.minComfyUIVersion || null,
    localComfyUIVersion: ver,
    source: r.source,
  }, req.method);
}

// ── OpenAI 兼容网关（HTTP + 队列；模型调用由 App 进程长轮询接管）──────────────
// 另起一只 http server（默认 127.0.0.1:8790，config.llmGatewayPort 可覆盖），与中继主服务并存。
// 事实约束：AppHost 子进程不开 --allow-net，App 内 listen 会带崩进程（ERR_ACCESS_DENIED 在内部
// microtask 里抛，拦不住），且宿主总线没有 model:stream —— 所以监听与队列都由中继做，
// App 经 /_relay/llm/* 桥取 job、回填增量。桥路由与其它 /_relay 控制面同口径，均校验 controlKey
// （原「沿用 loopback 信任模型、不校验 App 侧调用者」的假设已被市场审核否掉，2026-11-27 补上鉴权）。
const LLM_GATEWAY_VERSION = "0.1.0";
const LLM_JOB_TIMEOUT_MS = 30_000; // job 超时：30s 无任何 event/done 即失败收尾
const LLM_WAIT_DEFAULT_MS = 25_000; // /_relay/llm/jobs?wait= 缺省长轮询时长

const llmGateway = {
  server: null,
  token: null,          // Bearer token（App 经 /_relay/llm/config 下发）
  models: [],           // [{id, provider, modelId}]
  defaultModel: null,
  jobs: new Map(),      // id → job（入队到收尾全程保留，event/done 按 id 寻址）
  pending: [],          // 待取队列（job id；同一 job 只会被 shift 一次）
  waiters: [],          // 长轮询挂起的 { resolve, timer }
  workerSeenAt: 0,      // 最近一次 App 来取 job 的时间（workerOnline 判定）
};

function llmJobView(job) {
  return {
    id: job.id,
    model: job.model,
    messages: job.messages,
    stream: job.stream,
    temperature: job.temperature,
    maxTokens: job.maxTokens,
  };
}

function llmWakeWaiters() {
  while (llmGateway.waiters.length) {
    const w = llmGateway.waiters.shift();
    clearTimeout(w.timer);
    w.resolve();
  }
}

function llmSettleTimeout(job) {
  if (job.settled) return;
  job.settled = true;
  clearTimeout(job.timeoutTimer);
  llmGateway.jobs.delete(job.id);
  const msg = `LLM job ${job.id} 超时：${LLM_JOB_TIMEOUT_MS / 1000}s 内未收到任何 App 回填`;
  warn(`[llm-gateway] ${msg}`);
  try {
    if (job.stream) {
      llmStreamWriteError(job.res, msg);
      llmStreamFinish(job.res);
    } else if (!job.res.writableEnded) {
      jsonOut(job.res, 504, { error: { message: msg, type: "timeout" } }, "POST");
    }
  } catch (e) {
    warn(`[llm-gateway] job 超时收尾异常：${(e && e.message) || e}`);
  }
}

// 30s 无任何回填即超时；定时器从入队起贯穿全程（被取走也不取消），每次增量刷新
function llmArmTimeout(job) {
  clearTimeout(job.timeoutTimer);
  job.timeoutTimer = setTimeout(() => llmSettleTimeout(job), LLM_JOB_TIMEOUT_MS);
  job.timeoutTimer.unref?.();
}

function llmTakeJob() {
  while (llmGateway.pending.length) {
    const id = llmGateway.pending.shift();
    const job = llmGateway.jobs.get(id);
    if (job && !job.settled) return job;
  }
  return null;
}

function llmFindJob(id) {
  const job = typeof id === "string" ? llmGateway.jobs.get(id) : null;
  if (!job) warn(`[llm-gateway] 事件指向未知/已取走的 job：${String(id).slice(0, 64)}`);
  return job;
}

function llmStreamWriteDelta(res, key, text) {
  if (!res.writableEnded) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { [key]: text } }] })}\n\n`);
  }
}

function llmStreamWriteError(res, message) {
  if (!res.writableEnded) {
    res.write(`data: ${JSON.stringify({ error: { message, type: "gateway_error" } })}\n\n`);
  }
}

function llmStreamFinish(res) {
  if (!res.writableEnded) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

function llmIsBridgeRoute(pathOnly) {
  const p = String(pathOnly || "");
  return p === "/_relay/llm/config" || p === "/_relay/llm/jobs" || /^\/_relay\/llm\/jobs\/[^/]+\/(event|done)$/.test(p);
}

// scope="public"：独立网关 server（对外 OpenAI 客户端）；scope="bridge"：主中继 server（App 经
// ctx.runtime.fetch 代理，只到已注册 service 端口到不了 8790）。两处 server 共用本函数与同一队列。
async function llmGatewayHandler(req, res, scope = "public") {
  const pathOnly = String(req.url || "/").split("?", 1)[0];
  const method = req.method || "GET";
  // 路由守卫：bridge scope 只放行 /_relay/llm/*，public scope 只放行对外 OpenAI 面
  const isPublicRoute = pathOnly === "/healthz" || pathOnly === "/v1/models" || pathOnly === "/v1/chat/completions";
  if (scope === "bridge" ? !llmIsBridgeRoute(pathOnly) : !isPublicRoute) {
    return jsonOut(res, 404, { error: { message: `No such gateway route: ${method} ${pathOnly}`, type: "not_found_error" } });
  }
  const bearerOk = () => {
    if (!llmGateway.token) return false;
    const h = req.headers.authorization;
    if (typeof h !== "string") return false;
    const m = /^Bearer\s+(.+)$/.exec(h.trim());
    if (!m) return false;
    const a = Buffer.from(m[1]);
    const b = Buffer.from(llmGateway.token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  try {
    // — 对外 OpenAI 兼容面 —
    if (method === "GET" && pathOnly === "/healthz") {
      return jsonOut(res, 200, {
        ok: true,
        app: "comfyui-hana",
        role: "relay-gateway",
        version: LLM_GATEWAY_VERSION,
        workerOnline: llmGateway.waiters.length > 0 || Date.now() - llmGateway.workerSeenAt < 10_000,
        models: llmGateway.models.length,
      });
    }

    if (method === "GET" && pathOnly === "/v1/models") {
      if (!bearerOk()) return jsonOut(res, 401, { error: { message: "Missing or invalid bearer token", type: "authentication_error" } });
      return jsonOut(res, 200, {
        object: "list",
        data: llmGateway.models.map((m) => ({ id: m.id, object: "model", owned_by: "comfyui-hana" })),
      });
    }

    if (method === "POST" && pathOnly === "/v1/chat/completions") {
      if (!bearerOk()) return jsonOut(res, 401, { error: { message: "Missing or invalid bearer token", type: "authentication_error" } });
      if (llmGateway.waiters.length === 0) {
        return jsonOut(res, 503, { error: { message: "App worker not connected", type: "service_unavailable" } }, "POST");
      }
      let body;
      try {
        body = await readBodyJson(req, 4 * 1024 * 1024);
      } catch (e) {
        return jsonOut(res, 400, { error: { message: `Invalid JSON body: ${(e && e.message) || e}`, type: "invalid_request_error" } }, "POST");
      }
      const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : (llmGateway.defaultModel || (llmGateway.models[0] && llmGateway.models[0].id) || null);
      const messages = Array.isArray(body.messages) ? body.messages : null;
      if (!messages || messages.length === 0) {
        return jsonOut(res, 400, { error: { message: "messages must be a non-empty array", type: "invalid_request_error" } }, "POST");
      }
      const stream = body.stream === true;
      const temperature = typeof body.temperature === "number" && Number.isFinite(body.temperature) ? body.temperature : undefined;
      const maxTokens = Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : undefined;
      const job = {
        id: randomUUID(),
        model,
        messages,
        stream,
        temperature,
        maxTokens,
        createdAt: Date.now(),
        res,
        timeoutTimer: null,
        parts: [], // 非 stream 模式的增量累积
        settled: false, // 收尾只做一次（done / error / 超时三路互斥）
      };
      llmGateway.jobs.set(job.id, job);
      llmGateway.pending.push(job.id);
      llmArmTimeout(job);
      llmWakeWaiters();
      if (stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        // 立刻返回；增量经 event / done 路由续写，job 超时兜底
        return;
      }
      // 非 stream：挂起等 done；job 超时定时器兜底（504）
      return;
    }

    // — App 侧桥（与其它 /_relay 控制面同口径：四条路由一律先校验 controlKey）—
    // 校验放在最前：必须在任何状态变更（改 token/models、取 job、写回填、结算）之前。
    if (!controlOk(req)) {
      return jsonOut(res, 403, { ok: false, error: "comfy-relay: control key required" });
    }

    if (method === "POST" && pathOnly === "/_relay/llm/config") {
      let body;
      try {
        body = await readBodyJson(req);
      } catch (e) {
        return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }, "POST");
      }
      llmGateway.token = typeof body.token === "string" && body.token ? body.token : null;
      llmGateway.models = Array.isArray(body.models)
        ? body.models.filter((m) => m && typeof m.id === "string" && m.id).map((m) => ({ id: m.id, provider: m.provider ?? null, modelId: m.modelId ?? null }))
        : [];
      llmGateway.defaultModel = typeof body.defaultModel === "string" && body.defaultModel ? body.defaultModel : null;
      log(`[llm-gateway] config 已下发：token=${llmGateway.token ? "已设置" : "未设置"}，models ${llmGateway.models.length} 个，default=${llmGateway.defaultModel || "-"}`);
      return jsonOut(res, 200, { ok: true });
    }

    if (method === "GET" && pathOnly === "/_relay/llm/jobs") {
      llmGateway.workerSeenAt = Date.now(); // 长轮询 worker 在线证据（healthz 用）
      const uq = new URL(String(req.url || "/"), "http://relay.invalid");
      const waitMs = Math.min(60_000, Math.max(0, Number(uq.searchParams.get("wait")) || 0)) || LLM_WAIT_DEFAULT_MS;
      let job = llmTakeJob();
      if (!job && waitMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            const i = llmGateway.waiters.findIndex((w) => w.resolve === resolve);
            if (i >= 0) llmGateway.waiters.splice(i, 1);
            resolve();
          }, waitMs);
          timer.unref?.();
          llmGateway.waiters.push({ resolve, timer });
        });
        job = llmTakeJob();
      }
      if (!job) return jsonOut(res, 204, {}, method);
      // 定时器保留：取走后 30s 无回填仍要超时
      return jsonOut(res, 200, { job: llmJobView(job) }, method);
    }

    const evMatch = /^\/_relay\/llm\/jobs\/([^/]+)\/(event|done)$/.exec(pathOnly);
    if (evMatch) {
      const job = llmFindJob(evMatch[1]);
      if (!job) return jsonOut(res, 404, { ok: false, error: "unknown job" }, "POST");
      let body;
      try {
        body = await readBodyJson(req);
      } catch (e) {
        return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }, "POST");
      }
      // 收尾类请求（done / error 事件）先摘除 job，避免重复结算；settled 防超时双写
      const isDone = evMatch[2] === "done" || body.type === "error";
      if (isDone) {
        llmGateway.jobs.delete(job.id);
        if (job.settled) return jsonOut(res, 200, { ok: true, alreadySettled: true });
        job.settled = true;
        clearTimeout(job.timeoutTimer);
      } else {
        if (job.settled) return jsonOut(res, 200, { ok: true, alreadySettled: true });
        llmArmTimeout(job); // 增量刷新 30s 窗口
      }
      try {
        if (evMatch[2] === "event") {
          if (body.type === "text-delta" || body.type === "reasoning-delta") {
            const key = body.type === "text-delta" ? "content" : "reasoning_content";
            const delta = typeof body.delta === "string" ? body.delta : String(body.delta ?? "");
            if (job.stream) {
              llmStreamWriteDelta(job.res, key, delta);
            } else {
              job.parts.push(delta);
            }
          } else if (body.type === "error") {
            const msg = typeof body.message === "string" && body.message ? body.message : "App worker reported error";
            warn(`[llm-gateway] job ${job.id} App 报错：${msg}`);
            if (job.stream) {
              llmStreamWriteError(job.res, msg);
              llmStreamFinish(job.res);
            } else if (!job.res.writableEnded) {
              jsonOut(job.res, 502, { error: { message: msg, type: "upstream_error" } }, "POST");
            }
          } else {
            return jsonOut(res, 400, { ok: false, error: `unknown event type: ${String(body.type)}` }, "POST");
          }
        } else { // done
          if (body.ok === true) {
            if (job.stream) {
              llmStreamFinish(job.res);
            } else {
              const text = typeof body.text === "string" ? body.text : job.parts.join("");
              jsonOut(job.res, 200, {
                id: `chatcmpl-${job.id}`,
                object: "chat.completion",
                model: job.model,
                choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
              }, "POST");
            }
          } else {
            const msg = typeof body.error === "string" && body.error ? body.error : "App worker failed";
            warn(`[llm-gateway] job ${job.id} done ok=false：${msg}`);
            if (job.stream) {
              llmStreamWriteError(job.res, msg);
              llmStreamFinish(job.res);
            } else if (!job.res.writableEnded) {
              jsonOut(job.res, 502, { error: { message: msg, type: "upstream_error" } }, "POST");
            }
          }
        }
      } catch (e) {
        warn(`[llm-gateway] job 结算异常：${(e && e.stack) || e}`);
      }
      return jsonOut(res, 200, { ok: true });
    }

    return jsonOut(res, 404, { error: { message: `No such gateway route: ${method} ${pathOnly}`, type: "not_found_error" } });
  } catch (e) {
    warn(`[llm-gateway] ${method} ${pathOnly} 处理异常：${(e && e.stack) || e}`);
    try {
      if (!res.writableEnded) jsonOut(res, 500, { error: { message: "internal gateway error", type: "internal_error" } }, method);
    } catch { /* 已无法响应 */ }
  }
}

function startLlmGateway() {
  const gwPort = Number.isInteger(config?.llmGatewayPort) && config.llmGatewayPort > 0 && config.llmGatewayPort <= 65535
    ? config.llmGatewayPort : 8790;
  const gwServer = http.createServer((req, res) => {
    void llmGatewayHandler(req, res, "public").catch((e) => {
      warn(`[llm-gateway] handler 异常：${(e && e.stack) || e}`);
      try { if (!res.writableEnded) jsonOut(res, 500, { error: { message: "internal gateway error", type: "internal_error" } }, req.method || "GET"); } catch { /* 已无法响应 */ }
    });
  });
  gwServer.on("error", (e) => {
    warn(`[llm-gateway] 监听 127.0.0.1:${gwPort} 失败（网关不可用，不影响中继主服务）：${(e && e.stack) || e}`);
  });
  gwServer.listen(gwPort, "127.0.0.1", () => {
    llmGateway.server = gwServer;
    log(`[llm-gateway] OpenAI 兼容网关监听 127.0.0.1:${gwPort}（/healthz 免鉴权；/v1/* 需 Bearer token；/_relay/llm/* 为 App 桥）`);
  });
}

// ── 服务器 ─────────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const pathOnly = String(req.url || "/").split("?", 1)[0];
  // LLM 桥路由（App 经 ctx.runtime.fetch 代理到主 server；与 8790 网关共用同一 handler/队列）。
  // 放在最前：llmIsBridgeRoute 只匹配 /_relay/llm/*，不与任何既有路由重叠，其余路由行为不变。
  if (llmIsBridgeRoute(pathOnly)) {
    void llmGatewayHandler(req, res, "bridge").catch((e) => {
      warn(`[llm-gateway] bridge handler 异常：${(e && e.stack) || e}`);
      try { if (!res.writableEnded) jsonOut(res, 500, { error: { message: "internal gateway error", type: "internal_error" } }, req.method || "GET"); } catch { /* 已无法响应 */ }
    });
    return;
  }
  if (pathOnly === "/_relay/status") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    void (async () => {
      const force = /[?&]probe=1(&|$)/.test(String(req.url || ""));
      if (force || Date.now() - backend.checkedAt > PROBE_INTERVAL_MS) await probeBackend();
      if (backend.reachable) await probeQueue();
      // 僵死诊断复用同一轮的可达结论（reachable 传入 → 不重复打 /system_stats），5s 缓存与 listeningPids 同频
      const stuck = await diagnoseStuckPort({ reachable: backend.reachable });
      jsonOut(res, 200, statusPayload(stuck), req.method);
    })();
    return;
  }
  if (pathOnly === "/_relay/health") {
    jsonOut(res, 200, { ok: true, pid: process.pid, uptimeSec: Math.round(process.uptime()) }, req.method);
    return;
  }
  if (pathOnly === "/_relay/metrics") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    jsonOut(res, 200, metricsPayload(), req.method);
    return;
  }
  if (pathOnly === "/_relay/env") {
    // 诊断（只读）：受管 runtime 的环境被宿主裁剪/重写过，这里导出关键变量与推断结果供排错
    jsonOut(res, 200, {
      ok: true,
      platform: process.platform,
      homedir: homedir(),
      realHome: realHome(),
      userprofile: process.env.USERPROFILE || null,
      home: process.env.HOME || null,
      homedrive: process.env.HOMEDRIVE || null,
      homepath: process.env.HOMEPATH || null,
      appdata: process.env.APPDATA || null,
      localappdata: process.env.LOCALAPPDATA || null,
      cwd: process.cwd(),
      hanaHome: process.env.HANA_HOME || null,
      envHomeKeys: Object.keys(process.env).filter((k) => /HOME|USER|HANA/i.test(k)),
    }, req.method);
    return;
  }
  if (pathOnly === "/_relay/templates") {
    // 官方模板库检索（只读路由，与 /_relay/status、/_relay/userdata 同口径不强制 controlOk）
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    const uq = new URL(String(req.url || "/"), "http://relay.invalid");
    const q = Object.fromEntries(["q", "task", "model", "mediaType", "tag", "recommend"].map((k) => {
      const v = (uq.searchParams.get(k) || "").trim();
      return [k, v === "" ? null : v];
    }));
    const limit = Math.min(200, Math.max(1, Number(uq.searchParams.get("limit")) || 20));
    const offset = Math.max(0, Number(uq.searchParams.get("offset")) || 0);
    const wantRefresh = uq.searchParams.get("refresh") === "1";
    void (async () => {
      try {
        // stale-while-revalidate：refresh=1 时只要有任何缓存就立刻返回（过期也照用），另起后台强刷；
        // 真·冷启动（内存与落盘都没有）才等一次首拉，这是唯一例外。
        const entry = (wantRefresh && tplCachedEntry()) || await tplEnsureIndex();
        // 刚刷过（<5s：冷启动首拉、或并发请求刚完成的强刷）不再重复发——单飞之外的第二层去抖
        const justRefreshed = Number.isFinite(entry.fetchedAt) && Date.now() - entry.fetchedAt < 5_000;
        const refreshing = wantRefresh && !justRefreshed ? tplKickRefresh() : false;
        const found = searchCatalog(entry.data.catalog, { ...q, limit, offset });
        jsonOut(res, 200, {
          ok: true,
          ...found,
          indexAge: Math.round((Date.now() - entry.fetchedAt) / 1000),
          refreshing,
          source: entry.source,
          cacheFile: templateIndexCacheFilePath(),
        }, req.method);
      } catch (e) {
        jsonOut(res, 502, { ok: false, error: String((e && e.message) || e) }, req.method);
      }
    })();
    return;
  }
  if (pathOnly === "/_relay/template-fetch") {
    // 拉取指定模板落盘（管理端点，需 x-comfy-relay-key）：{name, target:"hub"|"tmp"}
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    void handleTemplateFetch(req, res).catch((e) => {
      try { jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }); } catch { /* 忽略 */ }
    });
    return;
  }
  if (pathOnly === "/_relay/userdata") {
    // 代读后端 userdata 文件。存在的理由：App 侧经宿主 ctx.runtime.fetch 发起请求，
    // 其校验禁止 pathname 含编码斜杠（/userdata/workflows%2Fxxx.json 会被拒），
    // 而 ComfyUI 的 /userdata/{file} 路由又必须把斜杠编成 %2F。中继走 node:http，不受此限。
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    const uq = new URL(String(req.url || "/"), "http://relay.invalid");
    const file = (uq.searchParams.get("file") || "").trim();
    if (!file) {
      jsonOut(res, 400, { ok: false, error: "缺少 file 参数" }, req.method);
      return;
    }
    const upPath = `/userdata/${encodeURIComponent(file)}`;
    void (async () => {
      try {
        const out = await new Promise((resolve, reject) => {
          const up = http.request({
            host: backend.host,
            port: backend.port,
            method: "GET",
            path: upPath,
            headers: { accept: "*/*", host: `${backend.host}:${backend.port}` },
          }, (r) => {
            const chunks = [];
            r.on("data", (c) => chunks.push(c));
            r.on("end", () => resolve({ status: r.statusCode, body: Buffer.concat(chunks) }));
          });
          up.on("error", reject);
          up.setTimeout(15_000, () => up.destroy(new Error("upstream timeout")));
          up.end();
        });
        if (out.status !== 200) {
          jsonOut(res, 502, { ok: false, error: `后端 /userdata HTTP ${out.status}` }, req.method);
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": out.body.length });
        if (req.method === "HEAD") res.end(); else res.end(out.body);
      } catch (e) {
        jsonOut(res, 502, { ok: false, error: String((e && e.message) || e) }, req.method);
      }
    })();
    return;
  }
  if (pathOnly === "/_relay/object-info") {
    // 只读路由：与 /_relay/status、/_relay/userdata、/_relay/drives 同口径，不强制 controlOk
    //（现有只读路由均无鉴权，2026-11-02 对源码核实）。
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { ok: false, error: "method not allowed" }, req.method);
      return;
    }
    const uq = new URL(String(req.url || "/"), "http://relay.invalid");
    const digestOnly = uq.searchParams.get("digest") === "1" || uq.searchParams.get("digest") === "true";
    void (async () => {
      try {
        const built = await oiEnsure();
        if (digestOnly) {
          jsonOut(res, 200, { ok: true, digest: built.digest, nodeCount: built.nodeCount, builtAt: built.builtAt }, req.method);
          return;
        }
        log(`object-info 返回全量（${built.nodeCount} 类，digest=${built.digest}）`);
        jsonOut(res, 200, { ok: true, ...built }, req.method);
      } catch (e) {
        // 新路由异常只经 jsonOut 返回，不外抛（不影响主服务）；后端不可达按现有约定 502 + backend_unreachable
        jsonOut(res, 502, { ok: false, error: "backend_unreachable", detail: String((e && e.message) || e).slice(0, 300) }, req.method);
      }
    })();
    return;
  }
  if (pathOnly === "/_relay/validate") {
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    void handleValidate(req, res).catch((e) => {
      try { jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }); } catch { /* 忽略 */ }
    });
    return;
  }
  if (pathOnly === "/_relay/node-deps") {
    // 缺包诊断（T9 2026-11-02）：只 POST；扫 custom_nodes + 读映射表，属管理面，需 controlKey
    if (req.method !== "POST") {
      jsonOut(res, 405, { ok: false, error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    void handleNodeDeps(req, res).catch((e) => {
      try { jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }); } catch { /* 忽略 */ }
    });
    return;
  }
  if (pathOnly === "/_relay/drives") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    jsonOut(res, 200, driveTargets(), req.method);
    return;
  }
  if (pathOnly === "/_relay/custom-roots") {
    if (req.method === "GET" || req.method === "HEAD") {
      jsonOut(res, 200, { ok: true, roots: customRoots }, req.method);
      return;
    }
    if (req.method === "POST") {
      if (!controlOk(req)) {
        jsonOut(res, 403, { error: "comfy-relay: control key required" });
        return;
      }
      void (async () => {
        try {
          const body = await readBodyJson(req);
          const roots = Array.isArray(body && body.roots)
            ? body.roots.filter((r) => typeof r === "string" && r.trim()).slice(0, 8).map((r) => r.trim())
            : [];
          customRoots = roots;
          envProbe.at = 0; // 立即失效探测缓存，下一次状态读取就能看到新位置
          log(`custom-roots 更新：${customRoots.length ? customRoots.join(" | ") : "（清空）"}`);
          jsonOut(res, 200, { ok: true, roots: customRoots }, req.method);
        } catch (e) {
          jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) });
        }
      })();
      return;
    }
    jsonOut(res, 405, { error: "method not allowed" }, req.method);
    return;
  }
  if (pathOnly === "/_relay/preview-config") {
    // 出图实时预览配置（管理端点，需 x-comfy-relay-key）：{ enabled, method }
    if (req.method === "GET" || req.method === "HEAD") {
      jsonOut(res, 200, { ok: true, ...previewCfg }, req.method);
      return;
    }
    if (req.method === "POST") {
      if (!controlOk(req)) {
        jsonOut(res, 403, { error: "comfy-relay: control key required" });
        return;
      }
      void (async () => {
        let body;
        try { body = await readBodyJson(req); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
        previewCfg = normalizePreviewCfg(body);
        savePreviewCfg(); // 落盘（runtime 日志目录 / standalone cwd；失败仅告警、内存仍生效）
        log(`preview-config 更新：enabled=${previewCfg.enabled} method=${previewCfg.method || "null"}`);
        jsonOut(res, 200, { ok: true, ...previewCfg }, req.method);
      })();
      return;
    }
    jsonOut(res, 405, { error: "method not allowed" }, req.method);
    return;
  }
  if (pathOnly === "/_relay/launch-config") {
    // 启动参数配置（管理端点，需 x-comfy-relay-key）：{ extraArgs, env }
    // env 规范形态 [{k,v}]；POST 也接受 "K=V\nK2=V2" 文本，成功后回读一律是数组形态。
    // 校验失败 → 400 且不写盘（已有配置保持原样，不被半截输入污染）。
    if (req.method === "GET" || req.method === "HEAD") {
      jsonOut(res, 200, { ok: true, ...launchCfg }, req.method);
      return;
    }
    if (req.method === "POST") {
      if (!controlOk(req)) {
        jsonOut(res, 403, { error: "comfy-relay: control key required" });
        return;
      }
      void (async () => {
        let body;
        try { body = await readBodyJson(req); } catch (e) { return jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) }); }
        const v = validateLaunchConfig(body);
        if (!v.ok) {
          log(`launch-config 拒绝（未写盘）：${v.error}`);
          jsonOut(res, 400, { ok: false, error: v.error }, req.method);
          return;
        }
        launchCfg = v.cfg;
        saveLaunchCfg(); // 落盘（失败仅告警、内存仍生效）
        // 只记条数，不记 VALUE：代理 URL 可能带凭据
        log(`launch-config 更新：extraArgs=${launchCfg.extraArgs ? JSON.stringify(launchCfg.extraArgs) : "无"}，env ${launchCfg.env.length} 项`);
        jsonOut(res, 200, { ok: true, ...launchCfg }, req.method);
      })();
      return;
    }
    jsonOut(res, 405, { error: "method not allowed" }, req.method);
    return;
  }
  if (pathOnly === "/_relay/bridge") {
    // 画布桥（只读阶段）：转发到 ComfyUI 里 hana_bridge 注册的同源路由。
    // 为何不直连前端：ComfyUI 的 CSP 是 connect-src 'self' data:（server.py），前端连不出 8188。
    // 所以链路是：中继 → 8188 /api/hana_bridge/call → send_sync → 前端扩展 → 同源回传。
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    void (async () => {
      try {
        if (!backend.reachable) {
          jsonOut(res, 502, { ok: false, error: "backend_unreachable", detail: `ComfyUI ${backend.host}:${backend.port} 不可达` }, req.method);
          return;
        }
        const body = await readBodyJson(req).catch(() => ({}));
        const op = String((body && body.op) || "").trim();
        if (!op) {
          jsonOut(res, 400, { ok: false, error: "missing_op" }, req.method);
          return;
        }
        const token = readBridgeToken();
        if (!token) {
          jsonOut(res, 502, {
            ok: false,
            error: "bridge_not_deployed",
            detail: "未找到 custom_nodes/hana_bridge/.token（桥未部署，或 ComfyUI 尚未加载过它）",
          }, req.method);
          return;
        }
        // P4 修复（附加发现 A）：定向字段 workflow 藏在 args 里，而 Python 侧只读顶层 body.workflow
        // （__init__.py 的 _hana_call）——不提升则定向丢失、退化为广播。此一处最小改。
        // 修订 1.2（2026-10-09）：同名提升 args.sid（「放入 hui 画布」定向直发按精确 sid 单发；
        // Python 侧同样只读顶层 body.sid）。
        const fwdArgs = (body && body.args) || {};
        const fwd = { op, args: fwdArgs };
        // issue #1（2026-11-27）：画布执行收不到实时预览帧。
        //   根因：ComfyUI 只把预览帧 / execution 事件发给**发起该 prompt 的 client_id**；画布执行由页面前端
        //   自己 POST /prompt（client_id = 页面 uuid），与中继 /ws 订阅用的 config.clientId 不同 → 中继一条也收不到。
        //   修法：把中继自己的 clientId 与当前预览档位随这次 bridge 调用下发，由桥在**那一条** /prompt 体里写入
        //   （不动前端全局 api.clientId）。只对 canvas.queue 注入：其它 op 不提交，也不该带这份载荷。
        //   注入值全部取运行时配置：clientId = config.clientId，档位 = previewCfg（未开启不带）。
        if (op === "canvas.queue" && fwdArgs && typeof fwdArgs === "object" && !Array.isArray(fwdArgs)) {
          fwdArgs.clientId = (config && config.clientId) || "comfyui-relay";
          if (previewCfg.enabled && previewCfg.method) fwdArgs.previewMethod = previewCfg.method;
        }
        const fwdWf = fwdArgs && typeof fwdArgs === "object" ? String(fwdArgs.workflow == null ? "" : fwdArgs.workflow).trim() : "";
        if (fwdWf) fwd.workflow = fwdWf;
        const fwdSid = fwdArgs && typeof fwdArgs === "object" ? String(fwdArgs.sid == null ? "" : fwdArgs.sid).trim() : "";
        if (fwdSid) fwd.sid = fwdSid;
        const upstream = await fetch(`http://${backend.host}:${backend.port}/api/hana_bridge/call`, {
          method: "POST",
          signal: AbortSignal.timeout(20_000),
          headers: { accept: "application/json", "content-type": "application/json", "x-hana-token": token },
          body: JSON.stringify(fwd),
        });
        const text = (await upstream.text()).trim();
        let data;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = { ok: false, error: `桥返回非 JSON（HTTP ${upstream.status}）` };
        }
        // 画布执行的预览回执（桥侧按次改写 + 解码器反查的结果）落一行日志：
        //   「有没有帧 / 用的哪个解码器」事后能在 _relay-log 里对得上（回执本身也随 payload 原样返回）。
        if (op === "canvas.queue" && data && typeof data === "object") {
          const pv = data.preview || (data.data && typeof data.data === "object" ? data.data.preview : null);
          if (pv && typeof pv === "object") {
            log(`画布执行预览：提交体改写=${pv.applied === true ? "是" : "否"} client_id=${pv.clientId || "未下发"} method=${pv.method || "null"} 解码器=${pv.file || "未定"}（via=${pv.via || "?"}）${pv.reason ? ` ${pv.reason}` : ""}`);
          }
        }
        jsonOut(res, upstream.ok ? 200 : 502, data, req.method);
      } catch (e) {
        jsonOut(res, 502, { ok: false, error: String((e && e.message) || e) }, req.method);
      }
    })();
    return;
  }
  if (pathOnly === "/_relay/backend/start" || pathOnly === "/_relay/backend/stop") {
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    void (async () => {
      try {
        const body = await readBodyJson(req).catch(() => ({}));
        const out = pathOnly.endsWith("/start")
          ? await startBackendService(typeof body.path === "string" ? body.path.trim() : null)
          : await stopBackendService({
              force: body && body.force === true,
              source: body && typeof body.source === "string" ? body.source : undefined,
            });
        jsonOut(res, out.ok ? 200 : 502, out);
      } catch (e) {
        jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
    })();
    return;
  }
  if (pathOnly === "/_relay/backend/proc") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    jsonOut(res, 200, { ok: true, reachable: backend.reachable, proc: backendProcPayload() }, req.method);
    return;
  }
  // 8188 僵死进程诊断（只读，与 /_relay/status 同口径，不需 controlKey）
  // port 口径与 POST /_relay/backend/kill-stuck 对齐：诊断只对 backend.port 成立，
  //   传别的端口不能静默当 8188 用（会让调用方误以为查的是 8198），直接 400 说明。
  if (pathOnly === "/_relay/backend/stuck") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    const uqStuck = new URL(String(req.url || "/"), "http://relay.invalid");
    const portQ = (uqStuck.searchParams.get("port") || "").trim();
    if (portQ !== "" && Number(portQ) !== backend.port) {
      jsonOut(res, 400, {
        ok: false, port: backend.port,
        error: `只支持中继当前后端端口 ${backend.port}（收到：${portQ}）`,
      }, req.method);
      return;
    }
    void (async () => {
      try {
        jsonOut(res, 200, await diagnoseStuckPort({ force: true }), req.method);
      } catch (e) {
        jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }, req.method);
      }
    })();
    return;
  }
  // 清理僵死进程（POST，需 controlKey）：业务结论一律 200，成败由 ok / verdict 表达
  //   （refused-live、foreign-only、not-needed 都不是传输错误，调用方要读 note）
  if (pathOnly === "/_relay/backend/kill-stuck") {
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    void (async () => {
      try {
        const body = await readBodyJson(req).catch(() => ({}));
        const portRaw = body && body.port !== undefined && body.port !== null ? Number(body.port) : null;
        if (portRaw !== null && portRaw !== backend.port) {
          // listeningPids 只按 backend.port 枚举，别的端口给不了可信结论 —— 直说，不猜
          jsonOut(res, 400, {
            ok: false, port: backend.port, dryRun: body.dryRun === true,
            source: typeof body.source === "string" ? body.source : "unknown",
            error: `只支持中继当前后端端口 ${backend.port}（收到：${body.port}）`,
          }, req.method);
          return;
        }
        const out = await killStuckBackend({
          dryRun: body && body.dryRun === true,
          source: body && typeof body.source === "string" ? body.source : undefined,
        });
        jsonOut(res, 200, out, req.method);
      } catch (e) {
        jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
    })();
    return;
  }
  // 拉起服务·T1：环境检查 / 等待就绪 / 快照清理（均需 controlKey）
  if (pathOnly === "/_relay/backend/envcheck" || pathOnly === "/_relay/backend/wait" || pathOnly === "/_relay/backend/clear") {
    if (pathOnly === "/_relay/backend/clear") {
      if (req.method !== "POST") { jsonOut(res, 405, { error: "method not allowed" }, req.method); return; }
    } else if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method); return;
    }
    if (!controlOk(req)) { jsonOut(res, 403, { error: "comfy-relay: control key required" }); return; }
    void (async () => {
      try {
        if (pathOnly === "/_relay/backend/envcheck") {
          jsonOut(res, 200, await serviceEnvCheck(), req.method);
        } else if (pathOnly === "/_relay/backend/wait") {
          jsonOut(res, 200, await serviceWait(), req.method);
        } else {
          const body = await readBodyJson(req).catch(() => ({}));
          jsonOut(res, 200, await confirmAndClean(body.snapshotId, body.pids), req.method);
        }
      } catch (e) {
        jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }, req.method);
      }
    })();
    return;
  }
  // 宿主主题 → ComfyUI 服务端设置（跨源下的主题跟随；键名同 HANA_CSS_MAP / HANA_JS_MAP）
  if (pathOnly === "/_relay/theme") {
    if (req.method === "GET" || req.method === "HEAD") {
      void (async () => {
        try {
          const cur = await backendJsonOrNull("/api/settings");
          const customs = cur && cur["Comfy.CustomColorPalettes"];
          jsonOut(res, 200, {
            ok: !!cur,
            reachable: backend.reachable,
            palette: cur ? cur["Comfy.ColorPalette"] || null : null,
            hasHanaPalette: !!(customs && typeof customs === "object" && customs[THEME_PALETTE_ID]),
          }, req.method);
        } catch (e) {
          jsonOut(res, 502, { ok: false, error: String((e && e.message) || e) }, req.method);
        }
      })();
      return;
    }
    if (req.method === "POST") {
      if (!controlOk(req)) {
        jsonOut(res, 403, { error: "comfy-relay: control key required" });
        return;
      }
      void (async () => {
        try {
          const body = await readBodyJson(req).catch(() => ({}));
          const out = await applyThemeSettings(body);
          jsonOut(res, out.ok ? 200 : 502, out);
        } catch (e) {
          jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) });
        }
      })();
      return;
    }
    jsonOut(res, 405, { error: "method not allowed" }, req.method);
    return;
  }
  // ComfyUI 本体更新（M11）：check=检查（带缓存）/ apply=后台执行 / status=进度
  if (pathOnly === "/_relay/update" || pathOnly === "/_relay/update/status") {
    const wantStatus = pathOnly.endsWith("/status");
    if (wantStatus) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        jsonOut(res, 405, { error: "method not allowed" }, req.method);
        return;
      }
      jsonOut(res, 200, updateStatusPayload(), req.method);
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const url = new URL(String(req.url || "/"), "http://relay.invalid");
      const force = url.searchParams.get("force") === "1";
      void (async () => {
        try {
          const out = await checkUpdate(force);
          jsonOut(res, out.ok ? 200 : 502, out, req.method);
        } catch (e) {
          jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }, req.method);
        }
      })();
      return;
    }
    if (req.method === "POST") {
      if (!controlOk(req)) {
        jsonOut(res, 403, { error: "comfy-relay: control key required" });
        return;
      }
      void (async () => {
        try {
          const body = await readBodyJson(req).catch(() => ({}));
          const op = String((body && body.op) || "apply");
          if (op === "check") {
            const out = await checkUpdate(true);
            jsonOut(res, out.ok ? 200 : 502, out);
            return;
          }
          if (op !== "apply") {
            jsonOut(res, 400, { ok: false, error: 'op 只支持 "check" / "apply"' });
            return;
          }
          const out = startUpdateJob();
          jsonOut(res, out.accepted ? 202 : 409, out);
        } catch (e) {
          jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) });
        }
      })();
      return;
    }
    jsonOut(res, 405, { error: "method not allowed" }, req.method);
    return;
  }
  if (pathOnly === "/_relay/prompts") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    void (async () => {
      if (backend.reachable && Date.now() - queueAt > QUEUE_CACHE_MS) await probeQueue();
      jsonOut(res, 200, promptsPayload(), req.method);
    })();
    return;
  }
  if (pathOnly.startsWith("/_relay/prompts/")) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    let id = "";
    try { id = decodeURIComponent(pathOnly.slice("/_relay/prompts/".length)); } catch { id = ""; }
    const r = id ? promptStore.get(id) : null;
    jsonOut(res, 200, r ? { ok: true, found: true, record: promptRecordOut(r) } : { ok: true, found: false, promptId: id }, req.method);
    return;
  }
  if (pathOnly === "/_relay/history") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    void handleHistory(req, res);
    return;
  }
  if (pathOnly === "/_relay/queue-detail") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    void (async () => {
      // 缓存策略与 probeQueue 一致（QUEUE_CACHE_MS），不按请求频率打后端
      if (backend.reachable && Date.now() - queueAt > QUEUE_CACHE_MS) await probeQueue();
      jsonOut(res, 200, queueDetailPayload(), req.method);
    })();
    return;
  }
  if (pathOnly === "/_relay/history/commit") {
    // 画布提交快照落盘（P1-B1）：接一次提交上报 → 写快照文件 + 追一行索引。
    // 逻辑全在 history-commit.mjs（纯模块，可单测）；此处只做注册/读体/解析目录/拆状态码。
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    void (async () => {
      try {
        const body = await readBodyJson(req, 40 * 1024 * 1024).catch((e) => {
          jsonOut(res, 400, { ok: false, error: String((e && e.message) || e) });
          return null;
        });
        if (!body) return;
        const workflowsDir = resolveWorkflowsDir();
        const out = handleHistoryCommit(body, { workflowsDir });
        const { status, ...payload } = out;
        jsonOut(res, status || (out.ok ? 200 : 500), payload, req.method);
      } catch (e) {
        jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }, req.method);
      }
    })();
    return;
  }
  if (pathOnly === "/_relay/submit-file") {
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    void handleSubmitFile(req, res).catch((e) => {
      try { jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }); } catch { /* 忽略 */ }
    });
    return;
  }
  if (pathOnly === "/_relay/fs/read" || pathOnly === "/_relay/fs/stat" || pathOnly === "/_relay/fs/write" || pathOnly === "/_relay/upload") {
    if (req.method !== "POST") {
      jsonOut(res, 405, { error: "method not allowed" }, req.method);
      return;
    }
    if (!controlOk(req)) {
      jsonOut(res, 403, { error: "comfy-relay: control key required" });
      return;
    }
    const handler = pathOnly === "/_relay/fs/read" ? handleFsRead : pathOnly === "/_relay/fs/stat" ? handleFsStat : pathOnly === "/_relay/fs/write" ? handleFsWrite : handleUpload;
    void handler(req, res).catch((e) => {
      try { jsonOut(res, 500, { ok: false, error: String((e && e.message) || e) }); } catch { /* 忽略 */ }
    });
    return;
  }
  proxyHttp(req, res);
});

server.on("upgrade", (req, socket, head) => {
  const pathOnly = String(req.url || "/").split("?", 1)[0];
  if (pathOnly.startsWith("/_relay/")) {
    socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  proxyUpgrade(req, socket, head);
});

server.on("error", (e) => {
  const code = (e && e.code) || "";
  if (code === "EADDRINUSE" || code === "EACCES") {
    logErr(`监听失败（${code}）：127.0.0.1:${config ? config.port : "?"}`);
    process.exit(EXIT.PORT);
  }
  logErr(`服务器错误：${(e && e.message) || e}`);
  process.exit(EXIT.INTERNAL);
});

// ── 启动 ───────────────────────────────────────────────────────────────────
async function waitBackendOrExit(cfg) {
  const deadline = Date.now() + cfg.backendWaitMs;
  for (;;) {
    await probeBackend();
    if (backend.reachable) return;
    if (Date.now() >= deadline) {
      logErr(`requireBackend：后端 ${cfg.backend.host}:${cfg.backend.port} 在 ${cfg.backendWaitMs}ms 内不可达（${backend.lastError || "unknown"}）`);
      process.exit(EXIT.BACKEND);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

function startProbeTimer() {
  const t = setInterval(() => {
    if (Date.now() - backend.checkedAt >= PROBE_INTERVAL_MS) void probeBackend();
  }, PROBE_INTERVAL_MS);
  t.unref?.();
}

async function main() {
  // 诊断开关：打印本机安装探测结果（JSON）后退出，不启动服务器（供 agent / 人工排查）
  if (process.argv.includes("--probe-env")) {
    try {
      process.stdout.write(JSON.stringify(probeEnv(true), null, 2) + "\n");
      process.exit(EXIT.OK);
    } catch (e) {
      logErr(`--probe-env 失败：${(e && e.message) || e}`);
      process.exit(EXIT.INTERNAL);
    }
    return;
  }
  try {
    config = loadConfig(process.argv.slice(2));
  } catch (e) {
    logErr((e && e.message) || e);
    process.exit(EXIT.USAGE);
    return;
  }
  backend.host = config.backend.host;
  backend.port = config.backend.port;

  if (config.logFile) {
    if (initLogFile(config.logFile)) log(`日志落盘：${config.logFile}`);
  }
  loadBackendState(); // 服务进程状态（上次由哪个入口拉起、日志位置）跨中继重启保留
  loadPreviewCfg();    // 出图实时预览配置（落盘回读；默认关）
  loadLaunchCfg();     // 启动参数与启动前环境变量（落盘回读；默认空 = 改造前行为）
  if (!config.controlKey && config.mode === "managed") {
    warn("受管模式未配置 controlKey：/_relay 管理端点一律 403（fail-closed）。应由 App 下发 controlKey。");
  }
  // standalone（手动调试）：无密钥同样 fail-closed；要无鉴权跑必须显式加 --allow-no-control-key。
  if (!config.controlKey && config.mode !== "managed") {
    if (config.allowNoControlKey) {
      warn("standalone 已显式开启 --allow-no-control-key：/_relay 管理端点（含停止服务）**无鉴权开放**。" +
           "仅限本机调试，不要暴露到外部网络，调试完请去掉该开关或改用 --control-key。");
    } else {
      warn("standalone 未配置 controlKey：/_relay 管理端点一律 403（fail-closed）。" +
           "请传 --control-key（≥16 字符）；确需无鉴权调试再显式加 --allow-no-control-key。");
    }
  }

  if (config.requireBackend) await waitBackendOrExit(config);
  else void probeBackend();

  await new Promise((resolve) => {
    server.listen(config.port, "127.0.0.1", () => {
      const addr = server.address();
      servingPort = addr && typeof addr === "object" ? addr.port : config.port;
      resolve();
    });
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  const marker = config.readyMarker || `COMFY_RELAY_READY:${servingPort}`;
  process.stdout.write(`${marker}\n`); // 就绪标记：独占一行，精确匹配
  log(`中继监听 127.0.0.1:${servingPort} → http://${backend.host}:${backend.port}（mode=${config.mode}${config.requireBackend ? " requireBackend" : ""}）`);
  startProbeTimer();
  startMetricsSampler();
  startBackendEvents();
  try {
    startLlmGateway(); // 网关起不来只 warn（gwServer error 事件），绝不影响上面已就绪的中继主服务
  } catch (e) {
    warn(`[llm-gateway] 启动失败（忽略，不影响中继主服务）：${(e && e.stack) || e}`);
  }
}

process.on("SIGINT", () => { log("收到 SIGINT，退出"); server.close(() => process.exit(EXIT.OK)); setTimeout(() => process.exit(EXIT.OK), 1000).unref?.(); });
process.on("SIGTERM", () => { log("收到 SIGTERM，退出"); server.close(() => process.exit(EXIT.OK)); setTimeout(() => process.exit(EXIT.OK), 1000).unref?.(); });
process.on("uncaughtException", (e) => { logErr(`uncaughtException：${(e && e.stack) || e}`); process.exit(EXIT.INTERNAL); });
process.on("unhandledRejection", (e) => { logErr(`unhandledRejection：${(e && e.stack) || e}`); process.exit(EXIT.INTERNAL); });

main().catch((e) => {
  logErr(`启动失败：${(e && e.stack) || e}`);
  process.exit(EXIT.INTERNAL);
});
