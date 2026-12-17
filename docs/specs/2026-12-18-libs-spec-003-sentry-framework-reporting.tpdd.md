---
tpdd: 1
schema_version: 2
id: LIBS-SPEC-003
name: sentry-framework-reporting
title: Sentry 錯誤上報框架契約：全入口約定捕獲、零配置元數據、退出必刷出與真回執連通探針
keywords: [sentry, error-reporting, convention-over-configuration, flush, sentry-debug, afterSendEvent, task-registry, lifecycle, any-exception-filter]
author:
  role: nestjs-libs/architect
  session: m3/s-6a31f59c-193b-47f8-b5b1-2339866170d5
mode: full
current_step: null
status: Proposal
proposal_stage: Design convergence
serves: 所有基於 nestjs-libs 建構之服務（Unee、Calo、mai-mcp 及未來專案）的開箱即用 Sentry 錯誤上報與端到端可驗收契約。
priority:
  level: 1
  state: proposed
  set_by: null
  matters: "欠費／限流無感、cron 吞錯、崩潰退出丟包、空字串環境變數遮蔽 release 與假陽性 /sentry-debug 導致線上服務無法證明 Sentry 確實能報錯。"
  why_now: "Daniel 於 inbound d9e3e970 / 563158dd / ff52510b 與 #ab1258cc 明確要求先鎖定具魯棒性、約定大於配置的跨專案框架契約再實作。"
  interrupts: false
  revisit: null
efforts:
  open: false
  note: "S1（2 點）＋S2（2 點）共 4 點。對照 LIBS-SPEC-002（單模組 flush 契約＋本地實線測試為 2 點）：S1 新增共享 sentry-runtime 模組、instrument.ts 掛載與 /sentry-debug 真回執探針及本地 Bun.serve 實線測試（2 點）；S2 接入 AnyExceptionFilter、TaskRegistryService 與 lifecycle.ts 三條入口及回歸測試（2 點）。"
depends_on: []
decisions:
  - id: "#ab1258cc"
    kind: cited
    source: "card #ab1258cc / inbound d9e3e970, 563158dd, ff52510b, 048db9c9"
    decided_by: Daniel
problem:
  goal: "任何導入 nestjs-libs（preload instrument.ts ＋ bootstrap() ＋ BootModule）的現有或未來服務，只需設定 SENTRY_DSN 即可依約定自動具備完整元數據、非 2xx 傳輸顯性告警、全入口強制捕獲、退出必刷出與真回執 /sentry-debug 驗收探針。"
  xyp:
    surface_symptom_y: "逐倉補 Helm/K8s 環境變數、在各業務服務手寫 Sentry.captureException／flush、或靠人工猜測 0 事件專案是否斷線。"
    root_cause_x: "nestjs-libs 缺乏單一真理源的 Sentry 執行期契約：env 解析未過濾空字串、未監聽 @sentry/core afterSendEvent 傳輸結果、TaskRegistryService／AnyExceptionFilter 兜底分支與 lifecycle.ts 未接入統一上報與退出 flush、GET /sentry-debug 假陽性回傳 success: true。"
    why_not_y:
      - "各倉手寫 Helm 變數（如補 SENTRY_RELEASE）無法防止未來新服務或空字串環境變數（如 mai-mcp SENTRY_RELEASE=\"\" 遮蔽 GITHUB_SHA）重演。"
      - "只補單點 filter 或只改 /sentry-debug 無法攔截 @Cron/TaskRegistryService 靜默吞錯、程序崩潰/退出前未 flush 丟包，以及 Sentry 403/429 欠費拒收在 Loki 無跡可尋的問題。"
      - "若不把五項能力下沉為 nestjs-libs 的「約定大於配置」預設行為，unee、calo 與未來新專案每開一個服務就要重複踩坑並人工對賬。"
  scope: |
    In-Scope:
    - nest/src/sentry/sentry-runtime.ts（新共享單一真理源模組，透過 @app/nest/sentry/sentry-runtime 供 preload 與所有消費倉引用，零 NestJS 頂層依賴）
    - instrument.ts（改用 resolveSentryConfig、DSN 啟動契約守衛與 attachSentryTransportMonitor）
    - nest/src/sentry-debug/sentry-debug.controller.ts（@LocalOnly() GET /sentry-debug 改用 sendSentryProbe 回傳真回執）
    - nest/src/exceptions/any-exception.filter.ts（補誤接線 rpc 與 handleHttp 內部 catch 上報，HTTP/GraphQL fatal 附帶 user.id scope）
    - nest/src/task/task-registry.service.ts（任務超時與非預期失敗走 captureFatalException，尊重 Oops 4xx 不進 Sentry）
    - nest/src/boot/lifecycle.ts（uncaughtException / unhandledRejection 不分 EXIT_ON_ERROR 一律上報，崩潰與優雅關閉退出前強制 await flushSentry(2000)）
    - 對應之 $0 單元測試與本地 Bun.serve 真實 HTTP 傳輸整合測試

    Out-of-Scope:
    - Sentry SaaS 帳務核對與結清（須 Daniel 親查 Sentry Billing UI）
    - Sentry 雲端專案建立（如 mai-mcp）、Alert Rules 補配（如 calo-voice）、Org Webhook 訂閱盤查（歸 ein + coordinator）
    - 下游 6 服務升鎖滾版與 STG 實打閉環驗收（歸各業務線 + ein，於 S1/S2 合入後執行）
    - 修改 sentry-structure.ts 的結構化零 PII 過濾契約、重新啟用 Dedupe 或設定 tracesSampleRate

    Costliest Mistake:
    讓假陽性探針（拒收仍回 success: true）或靜默丟包（403/429 無告警、cron 吞錯、崩潰退出未 flush）繼續留在共用底座，導致各服務誤以為 Sentry 正常報錯直到線上出事無告警。
evidence:
  baselines:
    - repo: danielwii/nestjs-libs
      ref: "origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90"
  notes: |
    - instrument.ts:231-257：release 直接用 process.env.SENTRY_RELEASE ?? RENDER_GIT_COMMIT ?? GITHUB_SHA（空字串 "" 會遮蔽後續 fallback）；未驗證 dsn 格式、prod/stg 缺 DSN 或 release 無顯性提示、未註冊 afterSendEvent 監聽。
    - nest/src/sentry-debug/sentry-debug.controller.ts:40-59：同步呼叫 Sentry.captureException(error) 後立即回傳 { success: true, message: 'Test error sent to Sentry' }，既未 await Sentry.flush() 也未檢查傳輸狀態碼或 beforeSend 丟棄。
    - nest/src/exceptions/any-exception.filter.ts:167-174, 254-269, 379-381：誤接線 rpc 分支（L167-174）與 handleHttp 內部 catch 分支（L254-269）僅寫 logger.error 未上報 Sentry；captureExceptionBySentry（L379-381）未設定 scope.setUser({ id })。
    - nest/src/task/task-registry.service.ts:75-88：逾時回呼（L76）與 fn().catch（L86）只寫 logger.error，未上報 Sentry。
    - nest/src/boot/lifecycle.ts:85-97, 116-128, 256-267：uncaughtException / unhandledRejection 僅在 SysEnv.EXIT_ON_ERROR 為真時上報 Sentry，且 process.exit(1/2) 與 gracefulShutdown Phase 5 process.exit(exitCode) 前皆無 await flushSentry()。
    - @sentry/core@11.27.0 實碼核對（fetch.js:942, 1001-1013；client.d.ts:158, 324；dsn.d.ts:19）：client.sendEvent 經 this.sendEnvelope(env).then((sendResponse) => this.emit("afterSendEvent", event, sendResponse)) 發出送出結果（HTTP 回應帶 statusCode；傳輸拋錯或被限流則 sendResponse 為 {}），且若事件在 beforeSend 被丟棄則不會觸發 sendEvent／afterSendEvent。
    - ein/team-leader（message 62b58d58-98ac-53f6-a268-0fa25ef65cbb）現場實查：mai-mcp/prod SENTRY_RELEASE=EMPTY、calo-voice/staging SENTRY_RELEASE=MISSING、unee-ai-persona/prod（cf97a6b9）24h accepted=1238 / dropped=2840、issues/024 unee-server gRPC 邊界漏報、issues/021 logger.error 吞錯。
alternatives: |
  選用：以 nest/src/sentry/sentry-runtime.ts 作為單一真理源，復用 @sentry/bun@11.27.0 / @sentry/core 內建 API（dsnFromString、client.on('afterSendEvent')、Sentry.withScope、Sentry.flush），由 instrument.ts 與各 NestJS 邊界薄接呼叫。
  - 為何放 nest/src/sentry/ 而非倉根目錄：tsconfig.json 的 @/* 映射在消費倉會與消費倉自身 src/* 碰撞；@app/nest/sentry/sentry-runtime 可安全被 instrument.ts、NestJS 模組及所有下游服務引用，且不頂層 import @nestjs/* 避免污染 --preload 啟動階段。
  - 為何不自寫 HTTP transport 或重試佇列（seat-sop 第 19 條）：@sentry/core Client 已內建 envelope 序列、限流解析與 afterSendEvent / flush() 生命週期事件，直接訂閱與等待 flush 即可精確取得真實送出回執與 HTTP 狀態碼。
  - 為何 prod/stg 缺 DSN 預設 WARNING 而非強制 crash（可透過 SENTRY_REQUIRED=true 啟用 Fail-Fast）：保留工具型 CLI、Worker 或測試環境在無 Sentry 時仍能運行，同時保證線上 Loki 啟動即顯性告警不靜默。
design: |
  ### Consumer Chain
  All Services (Unee / Calo / mai-mcp / future apps)
    -> preload `instrument.ts` -> `resolveSentryConfig` + `validateSentryStartupContract` + `Sentry.init` + `attachSentryTransportMonitor`
    -> `bootstrap()` -> `GrpcExceptionFilter` / `AnyExceptionFilter` (HTTP/GraphQL/miswired-RPC) / `BootModule` (`SentryDebugController`, `TaskModule`) / `runApp` (`lifecycle.ts`)
    -> `nest/src/sentry/sentry-runtime.ts` (`captureFatalException`, `flushSentry`, `sendSentryProbe`)
    -> `@sentry/bun` (`@sentry/core` `Client`) -> Sentry SaaS (envelope) -> Webhook -> `mini/triage` -> `coordinator`

  ### Interfaces (`nest/src/sentry/sentry-runtime.ts`)
  ```ts
  export type EnvMap = Record<string, string | undefined>;

  export interface PackageMetadata {
    readonly name?: string;
    readonly version?: string;
  }

  export interface SentryResolvedConfig {
    readonly dsn?: string;
    readonly environment: string;
    readonly release?: string;
    readonly serverName?: string;
    readonly required: boolean;
  }

  export interface SentryStartupDiagnostic {
    readonly level: 'info' | 'warning' | 'error';
    readonly code:
      | 'SENTRY_ENABLED'
      | 'SENTRY_SKIPPED'
      | 'SENTRY_DSN_INVALID'
      | 'SENTRY_DSN_MISSING_IN_DEPLOYED_ENV'
      | 'SENTRY_RELEASE_MISSING';
    readonly message: string;
    readonly fatal: boolean;
  }

  export interface SentryFatalContext {
    readonly userId?: string;
    readonly tags?: Readonly<Record<string, string>>;
  }

  export interface SentryFlushResult {
    readonly flushed: boolean;
    readonly timedOut: boolean;
    readonly durationMs: number;
  }

  export interface SentryProbeResult {
    readonly success: boolean;
    readonly eventId?: string;
    readonly httpStatus?: number;
    readonly flushed: boolean;
    readonly droppedReason?: string;
    readonly release?: string;
    readonly environment?: string;
    readonly serverName?: string;
    readonly error?: string;
  }

  export function normalizeEnvValue(value: string | undefined): string | undefined;
  export function resolveSentryConfig(env?: EnvMap, pkg?: PackageMetadata): SentryResolvedConfig;
  export function evaluateSentryStartupContract(config: SentryResolvedConfig): readonly SentryStartupDiagnostic[];
  export function isValidSentryDsn(dsn: string): boolean; // uses @sentry/core dsnFromString
  export function attachSentryTransportMonitor(
    client: unknown,
    options?: {
      cooldownMs?: number;
      now?: () => number;
      onFailure?: (failure: { statusCode?: number; reason: string }) => void;
    },
  ): () => void;
  export function captureFatalException(error: unknown, context?: SentryFatalContext): string | undefined;
  export function flushSentry(timeoutMs?: number): Promise<SentryFlushResult>;
  export function sendSentryProbe(options?: { timeoutMs?: number }): Promise<SentryProbeResult>;
  ```

  ### Rules & Conventions
  1. 空字串與純空白環境變數一律視同未設定（`normalizeEnvValue`）：根治 `SENTRY_RELEASE=""` 遮蔽 `GITHUB_SHA` 的靜默缺失。
  2. 回退鏈（優先順序由左至右）：
     - `release`: `SENTRY_RELEASE` -> `GIT_COMMIT` -> `COMMIT_SHA` -> `RENDER_GIT_COMMIT` -> `GITHUB_SHA` -> `${pkg.name}@${pkg.version}`（僅當兩者皆非空）
     - `serverName`: `APP_NAME` -> `SENTRY_SERVER_NAME` -> `SERVICE_NAME` -> `OTEL_SERVICE_NAME` -> `pkg.name`
     - `environment`: `SENTRY_ENVIRONMENT` -> `APP_ENV` -> `NODE_ENV` -> `'development'`
  3. 啟動守衛（`evaluateSentryStartupContract`）：
     - `dsn` 非空但 `dsnFromString(dsn)` 失敗：`level: 'error'`, `code: 'SENTRY_DSN_INVALID'`, `fatal: config.required`。
     - `dsn` 為空且 `environment` 屬於部署環境（`production` / `staging` / `prod` / `stg`，不分大小寫）：`level: 'warning'`, `code: 'SENTRY_DSN_MISSING_IN_DEPLOYED_ENV'`, `fatal: config.required`。
     - `dsn` 合法但 `release` 為空：`level: 'warning'`, `code: 'SENTRY_RELEASE_MISSING'`, `fatal: false`。
     - 當任一診斷為 `fatal: true`（即顯式開啟 `SENTRY_REQUIRED=true`）：`bootstrapSentry()` 應拋出顯式設定錯誤阻斷啟動；預設 `SENTRY_REQUIRED=false` 維持軟降級不擋工具型進程。
  4. 傳輸失敗顯性告警（`attachSentryTransportMonitor`）：
     - 訂閱 `@sentry/core` `client.on('afterSendEvent', (event, sendResponse) => ...)`。
     - 若 `typeof sendResponse?.statusCode === 'number'` 且 `sendResponse.statusCode >= 200 && sendResponse.statusCode < 300`，視為送出成功不告警。
     - 若 `statusCode` 為 `>= 400`（如 `403` 欠費停用、`429` 限流、`5xx`）或 `undefined`（網路連線失敗 / Transport disabled），按狀態桶（如 `http_403`、`http_429`、`transport`）以預設 `60_000ms` 冷卻視窗節流輸出 `WARNING` / `ERROR` 至 LogTape stdout（只含狀態碼與事件 ID 摘要，絕不輸出 DSN、Authorization header、請求內文或 PII）。
  5. 入口捕獲與退出 Flush 契約：
     - `AnyExceptionFilter`：補齊誤接線 `rpc`（L167）與 `handleHttp` 內部 `catch`（L254）走 `captureExceptionBySentry`；HTTP / GraphQL fatal 路徑自動將 `request?.user?.uid` 或 `RequestContext.get<string>('userId')` 寫入 `captureFatalException(exception, { userId })`。
     - `TaskRegistryService.run`：任務超時與非預期例外走 `captureFatalException(err, { tags: { task: name, reason: 'timeout' | 'unhandled' } })`；`err instanceof OopsError && !err.isFatal()`（如預期 422 `Oops` / 4xx `Oops.Block`）只記 warning／error 不送 Sentry。
     - `lifecycle.ts`：`uncaughtException` 與 `unhandledRejection`（含預設分流後的 fatal rejection）無論 `SysEnv.EXIT_ON_ERROR` true/false 皆呼叫 `captureFatalException`；且 `process.exit(1/2)` 以及 `gracefulShutdown` Phase 5 `process.exit(exitCode)` 執行前必須 `await flushSentry(2000)`（含超時保護與錯誤不拋出，確保不卡死退出）。
  6. 真回執探針（`GET /sentry-debug`，保留 `@LocalOnly()`）：
     - 呼叫 `sendSentryProbe({ timeoutMs: 5000 })`。
     - 透過單次獨立 `beforeSend` 事件比對或 `afterSendEvent` 追蹤該次 `eventId`：
       - 若事件在 `beforeSend`（含 `structureOfEvent`）被丟棄：`success: false, droppedReason: 'filtered_by_before_send'`。
       - 執行 `await flushSentry(timeoutMs)`；取得該 `eventId` 對應之 `httpStatus`。
       - **僅當** `flushed === true && httpStatus >= 200 && httpStatus < 300` 時回傳 `success: true`；遇到 `403`/`429`/`5xx`、網路錯誤、timeout 或未安裝／未初始化 Sentry 時一律回傳 `success: false` 並帶具體 `httpStatus` / `droppedReason` / `error`。
architecture_review:
  readers_writers:
    - target: "nest/src/sentry/sentry-runtime.ts (new)"
      role: writer
      impact: "單一真理源：提供 env 元數據解析、啟動契約校驗、afterSendEvent 監控、統一 fatal 上報、flushSentry 與 sendSentryProbe"
    - target: "instrument.ts (:227-263)"
      role: writer
      impact: "改用 resolveSentryConfig、evaluateSentryStartupContract 與 attachSentryTransportMonitor；保留 sentryStructureOptions() 與移除 Dedupe"
    - target: "nest/src/sentry-debug/sentry-debug.controller.ts (:38-60)"
      role: writer
      impact: "改為 async testSentry()，回傳 sendSentryProbe() 真實回執 JSON"
    - target: "nest/src/exceptions/any-exception.filter.ts (:167-174, 254-269, 379-381)"
      role: writer
      impact: "補齊 rpc 誤接線與 handleHttp 內部 catch 上報，captureExceptionBySentry 接入 captureFatalException 並附帶 userId"
    - target: "nest/src/task/task-registry.service.ts (:75-88)"
      role: writer
      impact: "任務逾時與非預期失敗走 captureFatalException，跳過 non-fatal OopsError"
    - target: "nest/src/boot/lifecycle.ts (:84-98, 114-129, 256-267)"
      role: writer
      impact: "崩潰處理不分 EXIT_ON_ERROR 一律上報並 await flushSentry(2000)；gracefulShutdown Phase 4->5 退出前 await flushSentry(2000)"
  notes: |
    - Clean Architecture：nest/src/sentry/sentry-runtime.ts 屬於框架基礎設施共享層，只依賴 @sentry/bun、@sentry/core（dsnFromString）、@logtape/logtape 與標準庫，零依賴 @nestjs/* 或 Express/GraphQL，確保 --preload instrument.ts 可於 Nest DI 初始化前安全載入。
    - 嚴守 [DOC-01 / DEF-10 C1]：instrument.ts 絕對不得傳入 tracesSampleRate: 0，亦不得更動 sentry-structure.ts 的零 PII 結構過濾行為。
    - 嚴守靜默零洩漏原則：afterSendEvent 告警日誌與 /sentry-debug 回應僅輸出 HTTP 狀態碼、eventId、環境與脫敏失敗類型，絕不輸出 DSN、key 或請求原文。
phases:
  - id: P1
    goal: "在 nestjs-libs 固化五支柱 Sentry 框架契約並通過 $0 本地實線與回歸測試"
    not_in_phase:
      - "Sentry SaaS 帳務方案與欠費狀態確認（Daniel 到後台檢查）"
      - "ein 雲端側補齊 mai-mcp 專案、calo-voice 告警規則與 Org Webhook 盤查"
      - "下游 6 服務升鎖滾版與 STG 端到端 /sentry-debug -> Sentry -> mini/triage 實測"
    status: planned
requirements:
  - id: R1
    text: "env 解析必須忽略空字串與純空白，依約定回退鏈自動產出 release、serverName、environment 並在部署環境缺失或 DSN 非法時啟動顯性告警（支援 SENTRY_REQUIRED Fail-Fast）"
    level: Must
    state: phase
    phase: P1
    source: "card #ab1258cc；inbound ff52510b；ein 62b58d58（mai-mcp SENTRY_RELEASE=\"\" 遮蔽問題）"
    who: code
    scenario: "新舊服務於 STG/Prod 啟動時 SENTRY_RELEASE=\"\" 或僅設 GITHUB_SHA / package.json，或 SENTRY_DSN 格式錯誤"
    why: "目前 instrument.ts 使用 ?? 會被空字串遮蔽，且缺失時無顯性啟動守衛，造成 release=EMPTY 與靜默失明"
  - id: R2
    text: "Sentry HTTP 傳輸返回非 2xx（如 403 欠費、429 限流、5xx）或連線失敗時，必須透過 @sentry/core afterSendEvent 以限流日誌打至 stdout（零 DSN/PII），不得靜默丟棄"
    level: Must
    state: phase
    phase: P1
    source: "card #ab1258cc；inbound d9e3e970"
    who: code
    scenario: "Sentry SaaS 欠費拒收（403）或觸發速率限制（429），或網路中斷無法送達"
    why: "目前 SDK 內部吞掉非 2xx 與輸送失敗，Loki 零紀錄導致線上失明卻誤以為運作正常"
  - id: R3
    text: "AnyExceptionFilter 誤接線 rpc 與 handleHttp 內部 catch 分支必須上報 Sentry，HTTP/GraphQL fatal 路徑須自動附加 user.id（request.user.uid 或 RequestContext）"
    level: Must
    state: phase
    phase: P1
    source: "ein 62b58d58（issues/024）；any-exception.filter.ts 審計"
    who: code
    scenario: "gRPC 微服務漏掛 GrpcExceptionFilter 落入 AnyExceptionFilter，或 HTTP filter 自身異常，或已登入請求觸發 500"
    why: "目前該兩條分支漏報且 HTTP/GraphQL 5xx 缺少影響用戶歸因，迫使排障人員人工反查 Loki"
  - id: R4
    text: "TaskRegistryService 任務逾時與非預期失敗（非 4xx OopsError）及 lifecycle.ts 的崩潰與優雅關閉路徑必須上報並於 process.exit 前 await flushSentry(2000)"
    level: Must
    state: phase
    phase: P1
    source: "ein 62b58d58（issues/021）；card #ab1258cc"
    who: code
    scenario: "@Cron 背景任務拋出系統異常或超時、進程遭遇 uncaughtException / unhandledRejection 或收到 SIGTERM 優雅關閉"
    why: "目前背景任務異常只打日誌不進 Sentry，且進程直接退出未等待事件送出導致最後一刻崩潰事件丟失"
  - id: R5
    text: "GET /sentry-debug（維持 @LocalOnly）必須等待 flush 並讀取真實傳輸結果，僅在 flushed 且收到 Sentry 2xx 時回傳 success: true，否則回 success: false 並附具體原因與中繼標籤"
    level: Must
    state: phase
    phase: P1
    source: "card #ab1258cc；ein 62b58d58 建議補齊低風險上線驗收探針"
    who: code
    scenario: "Ops 在 STG/Prod Pod 內執行 curl http://127.0.0.1:3000/sentry-debug 驗證 Sentry 連通性與發版標籤"
    why: "目前版本拒收（403/429）或斷線時仍回 success: true，會製造假陽性驗收"
  - id: R6
    text: "所有改動必須維持 sentry-structure.ts 結構化零 PII 脫敏、保留移除 Dedupe 與禁設 tracesSampleRate，並不得改動既有 4xx Oops/Block 不進 Sentry 之語義"
    level: Must
    state: phase
    phase: P1
    source: "instrument.ts:241-256；sentry-structure.ts:1-21"
    who: code
    scenario: "任何業務錯誤（Oops 422 / Oops.Block 4xx）或含敏感訊息之 5xx 例外經過新接線路徑"
    why: "防止補齊上報盲區時破壞既有的零 PII 安全邊界、造成告警噪音或重新引入 VercelAI 序列化錯誤"
promises:
  - id: M1
    slice: S1
    title: 約定元數據回退鏈與啟動守衛正確運作
    statement: resolveSentryConfig 在空白環境變數下仍能逐層回退至後備環境變數與 package.json；evaluateSentryStartupContract 對非法 DSN 產生 error、對 deployed env 缺 DSN 或缺少 release 產生 warning，並在 required=true 時標記 fatal。
  - id: M2
    slice: S1
    title: 非 2xx 傳輸失敗會以冷卻節流輸出無 PII 告警
    statement: 透過真實 @sentry/bun client 連接本地 Bun.serve 回傳 403/429/5xx 或連線失敗時，attachSentryTransportMonitor 會依冷卻視窗節流觸發失敗回調與日誌，且不含 DSN 憑證或敏感原文。
  - id: M5
    slice: S1
    title: GET /sentry-debug 只在真實送達 2xx 時回報成功
    statement: sendSentryProbe 與 SentryDebugController 連接本地 Bun.serve 模擬端點，200 時回 success:true 與 httpStatus:200；403、429、連線被拒、超時或無 DSN 時一律回 success:false 與真實錯誤狀態。
  - id: M6
    slice: S1
    title: 保留零 PII 過濾與不影響既有 Dedupe/OTel 契約
    statement: instrument.ts 仍套用 sentryStructureOptions()、排除 Dedupe、未設定 tracesSampleRate，且正常送出後 PII 欄位仍被清除。
  - id: M3
    slice: S2
    title: AnyExceptionFilter 漏報分支與 user.id 歸因補齊
    statement: AnyExceptionFilter 對誤接線 rpc 分支、handleHttp 內部 catch 分支與 HTTP/GraphQL fatal 例外皆觸發上報並帶入 request.user.uid 或 RequestContext userId，同時維持 4xx Oops/Block 與 HttpException 4xx 不進 Sentry。
  - id: M4
    slice: S2
    title: TaskRegistryService 上報與 lifecycle 退出前強制 flush
    statement: TaskRegistryService.run 在逾時與系統失敗時上報 Sentry（non-fatal OopsError 除外）；lifecycle.ts 在 uncaughtException / unhandledRejection（不分 EXIT_ON_ERROR）與 gracefulShutdown 退出前皆呼叫 Sentry 上報並等待 flushSentry。
tests:
  - id: T1
    covers: [M1]
    slice: S1
    negative: true
    check: "resolveSentryConfig 單元測試：傳入 SENTRY_RELEASE='   ' 與 GITHUB_SHA='abc123'、APP_NAME='' 與 pkg={name:'svc',version:'1.0.0'}，必須回傳 release='abc123' 與 serverName='svc'；若未去空白即會誤回空字串而變紅。"
  - id: T2
    covers: [M1]
    slice: S1
    negative: true
    check: "evaluateSentryStartupContract 單元測試：非法 DSN 必產出 SENTRY_DSN_INVALID(error)，production/staging 缺 DSN 必產出 SENTRY_DSN_MISSING_IN_DEPLOYED_ENV(warning)，SENTRY_REQUIRED=true 時 fatal=true；刪除守衛分支必變紅。"
  - id: T3
    covers: [M2]
    slice: S1
    negative: true
    check: "$0 本地 Bun.serve 實線測試：建立真實 Sentry NodeClient/BunClient 指向返回 HTTP 403 與 429 的本地端點，同一冷卻視窗內連打 2 次只記錄 1 次含狀態碼的脫敏告警且絕不含 DSN secret，跨視窗後再記 1 次；拿掉 afterSendEvent 監聽或放行 PII/DSN 即變紅。"
  - id: T4
    covers: [M5]
    slice: S1
    negative: false
    check: "$0 本地 Bun.serve 實線測試：SentryDebugController 指向回傳 200 OK 的本地端點，呼叫 testSentry() 回傳 { success: true, httpStatus: 200, flushed: true, release, environment, serverName } 與非空 eventId。"
  - id: T5
    covers: [M5]
    slice: S1
    negative: true
    check: "$0 本地 Bun.serve 實線負向測試：分別對 HTTP 403、HTTP 429、127.0.0.1 未開埠連線拒接、以及未設 SENTRY_DSN 呼叫 testSentry()，4 種情況都必須回傳 success: false 與對應 httpStatus/error；回到舊版直接回 true 的邏輯必變紅。"
  - id: T6
    covers: [M6]
    slice: S1
    negative: true
    check: "instrument.ts 與 sentry-structure 驗證：載入預載選項或實線送出含 user message / Bearer secret 的例外到本地 Bun.serve，驗證封包內不含原文 message 且 integrations 不含 Dedupe、options 不含 tracesSampleRate。"
  - id: T7
    covers: [M3]
    slice: S2
    negative: true
    check: "AnyExceptionFilter 測試：分別觸發 hostType='rpc' 與 handleHttp response.status 拋錯落入內部 catch，驗證上報處理器均收到對應異常；拿掉兩分支的上報呼叫即變紅。"
  - id: T8
    covers: [M3]
    slice: S2
    negative: true
    check: "AnyExceptionFilter 歸因與不誤報測試：HTTP 500 與 GraphQL Oops.Panic 分別帶 request.user.uid 與 RequestContext userId 時，Sentry scope 收到對應 user.id；同路徑觸發 Oops(422) 與 Oops.Block(403) 時絕不呼叫 Sentry 上報。"
  - id: T9
    covers: [M4]
    slice: S2
    negative: true
    check: "TaskRegistryService.run 測試：任務拋出一般 Error 與超過 timeoutMs 觸發逾時中斷時，皆帶 task tag 上報 Sentry；任務拋出 non-fatal Oops(422) 時不呼叫 Sentry 上報。"
  - id: T10
    covers: [M4]
    slice: S2
    negative: true
    check: "lifecycle.ts 崩潰與關閉 flush 測試：在 EXIT_ON_ERROR=false 下觸發 uncaughtException/unhandledRejection 仍上報 Sentry；EXIT_ON_ERROR=true 與 SIGTERM gracefulShutdown 在觸發 process.exit 前必先完成 await flushSentry；若撤除 EXIT_ON_ERROR=false 上報或把 flush 移到 exit 之後（或移除）必變紅。"
slices:
  - id: S1
    phase: P1
    kind: core
    stage: Design convergence
    merge_mode: auto
    impl_paths:
      - "nest/src/sentry/sentry-runtime.ts"
      - "instrument.ts"
      - "nest/src/sentry-debug/sentry-debug.controller.ts"
    condition: null
    depends_on: []
    note: "2 點：建立 sentry-runtime.ts 單一真理源、instrument.ts 接入元數據約定與傳輸監控、/sentry-debug 改為真回執探針並補全 $0 本地 Bun.serve 實線測試。"
    tasks:
      - id: S1.1
        text: "實作 sentry-runtime.ts、接入 instrument.ts 與 /sentry-debug 真回執探針及實線測試"
        points: 2
        requirements: [R1, R2, R5, R6]
        done: false
  - id: S2
    phase: P1
    kind: core
    stage: Design convergence
    merge_mode: auto
    depends_on: [S1]
    impl_paths:
      - "nest/src/exceptions/any-exception.filter.ts"
      - "nest/src/task/task-registry.service.ts"
      - "nest/src/boot/lifecycle.ts"
    condition: null
    depends_on_notes: "依賴 S1 提供 captureFatalException 與 flushSentry。"
    note: "2 點：將 AnyExceptionFilter 漏報分支與 user.id 歸因、TaskRegistryService 背景任務與 lifecycle 崩潰/關閉 flush 全數接入 sentry-runtime 並補回歸測試。"
    tasks:
      - id: S2.1
        text: "接入 AnyExceptionFilter、TaskRegistryService 與 lifecycle.ts 並完成回歸測試"
        points: 2
        requirements: [R3, R4, R6]
        done: false
destinations:
  - item: "ein / coordinator 補齊 mai-mcp 獨立 Sentry 專案與綁定 mini/triage、calo-voice 高優先告警規則、Org Webhook 訂閱清單盤查，以及 unee-ai-persona 24h 70% client_discard 原因核查"
    kind: 延后
    to: "task:EIN-SENTRY-CLOUD-CONFIG"
    detector: "本規格 S1/S2 合入啟動並行對接或 Daniel 批准派工時追縱結案"
  - item: "下游 6 服務升鎖滾版並於 STG 執行 curl /sentry-debug -> Sentry 實收 -> mini/triage 實接端到端閉環驗收"
    kind: 验收
    to: "validation:LIBS-SPEC-003-E2E-STG"
    detector: "LIBS-SPEC-003 S1/S2 PR 合入 main 後，首個升鎖服務推上 STG 跑通真回執探針與 triage 接收"
  - item: "Daniel 至 Sentry Billing 後台確認帳號方案與欠費狀態（Sentry API 無法讀取 SaaS 帳務原文）"
    kind: 验收
    to: "validation:SENTRY-BILLING-OWNER-CHECK"
    detector: "Daniel 於 Sentry Billing 後台確認結算／方案狀態後回報或解除疑慮"
verdicts: []
---

# LIBS-SPEC-003 · Sentry 錯誤上報框架契約：全入口約定捕獲、零配置元數據、退出必刷出與真回執連通探針

狀態：Proposal（Design convergence）。涵蓋 `S1`（2 點）＋`S2`（2 點），共 4 點。

## 現狀事實

| 事實 | 位置 | 基線 | probe |
| --- | --- | --- | --- |
| 空字串 env 遮蔽 release 且無 DSN/release 啟動守衛與 afterSendEvent 監控 | `instrument.ts#bootstrapSentry` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `instrument.ts:231-257` + `ein` `62b58d58` 實測 `mai-mcp/prod` `SENTRY_RELEASE=EMPTY` |
| `/sentry-debug` 未等 flush 或送出回執即一律回 `success: true` | `nest/src/sentry-debug/sentry-debug.controller.ts#SentryDebugController` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `sentry-debug.controller.ts:40-59` |
| `AnyExceptionFilter` 誤接線 `rpc`、`handleHttp` 內部 `catch` 漏報且未附 `user.id` | `nest/src/exceptions/any-exception.filter.ts#AnyExceptionFilter` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `any-exception.filter.ts:167-174, 254-269, 379-381` + `ein` 台帳 `024` |
| `@Cron` / 背景任務逾時與失敗只寫 `logger.error` 不進 Sentry | `nest/src/task/task-registry.service.ts#TaskRegistryService` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `task-registry.service.ts:75-88` + `ein` 台帳 `021` |
| 崩潰退出與優雅關閉前未 `await flush`，`EXIT_ON_ERROR=false` 不報 | `nest/src/boot/lifecycle.ts#runApp` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `lifecycle.ts:85-97, 116-128, 256-267` |
| `@sentry/core` 原生提供 `afterSendEvent`、`flush` 與 `dsnFromString` | `@sentry/core@11.27.0#Client` | `node_modules/.bun/@sentry+core@11.27.0` | 實讀 `fetch.js:942,1001-1013` 與 `client.d.ts:158,324`、`dsn.d.ts:19` |

## 需求條目

<!-- spec-header:tables begin (generated: spec_header.py tables --write) -->

| Phase | Goal | Not in phase | Points | Status |
| --- | --- | --- | --- | --- |
| P1 | 在 nestjs-libs 固化五支柱 Sentry 框架契約並通過 $0 本地實線與回歸測試 | Sentry SaaS 帳務方案與欠費狀態確認（Daniel 到後台檢查）；ein 雲端側補齊 mai-mcp 專案、calo-voice 告警規則與 Org Webhook 盤查；下游 6 服務升鎖滾版與 STG 端到端 /sentry-debug -> Sentry -> mini/triage 實測 | 4 | planned |

| ID | 需求 | Level | State／Phase | Revisit／Reason | 出處 | 誰做 | 場景 | 為什麼 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | env 解析必須忽略空字串與純空白，依約定回退鏈自動產出 release、serverName、environment 並在部署環境缺失或 DSN 非法時啟動顯性告警（支援 SENTRY_REQUIRED Fail-Fast） | Must | phase P1 | — | card #ab1258cc；inbound ff52510b；ein 62b58d58（mai-mcp SENTRY_RELEASE="" 遮蔽問題） | code | 新舊服務於 STG/Prod 啟動時 SENTRY_RELEASE="" 或僅設 GITHUB_SHA / package.json，或 SENTRY_DSN 格式錯誤 | 目前 instrument.ts 使用 ?? 會被空字串遮蔽，且缺失時無顯性啟動守衛，造成 release=EMPTY 與靜默失明 |
| R2 | Sentry HTTP 傳輸返回非 2xx（如 403 欠費、429 限流、5xx）或連線失敗時，必須透過 @sentry/core afterSendEvent 以限流日誌打至 stdout（零 DSN/PII），不得靜默丟棄 | Must | phase P1 | — | card #ab1258cc；inbound d9e3e970 | code | Sentry SaaS 欠費拒收（403）或觸發速率限制（429），或網路中斷無法送達 | 目前 SDK 內部吞掉非 2xx 與輸送失敗，Loki 零紀錄導致線上失明卻誤以為運作正常 |
| R3 | AnyExceptionFilter 誤接線 rpc 與 handleHttp 內部 catch 分支必須上報 Sentry，HTTP/GraphQL fatal 路徑須自動附加 user.id（request.user.uid 或 RequestContext） | Must | phase P1 | — | ein 62b58d58（issues/024）；any-exception.filter.ts 審計 | code | gRPC 微服務漏掛 GrpcExceptionFilter 落入 AnyExceptionFilter，或 HTTP filter 自身異常，或已登入請求觸發 500 | 目前該兩條分支漏報且 HTTP/GraphQL 5xx 缺少影響用戶歸因，迫使排障人員人工反查 Loki |
| R4 | TaskRegistryService 任務逾時與非預期失敗（非 4xx OopsError）及 lifecycle.ts 的崩潰與優雅關閉路徑必須上報並於 process.exit 前 await flushSentry(2000) | Must | phase P1 | — | ein 62b58d58（issues/021）；card #ab1258cc | code | @Cron 背景任務拋出系統異常或超時、進程遭遇 uncaughtException / unhandledRejection 或收到 SIGTERM 優雅關閉 | 目前背景任務異常只打日誌不進 Sentry，且進程直接退出未等待事件送出導致最後一刻崩潰事件丟失 |
| R5 | GET /sentry-debug（維持 @LocalOnly）必須等待 flush 並讀取真實傳輸結果，僅在 flushed 且收到 Sentry 2xx 時回傳 success: true，否則回 success: false 並附具體原因與中繼標籤 | Must | phase P1 | — | card #ab1258cc；ein 62b58d58 建議補齊低風險上線驗收探針 | code | Ops 在 STG/Prod Pod 內執行 curl http://127.0.0.1:3000/sentry-debug 驗證 Sentry 連通性與發版標籤 | 目前版本拒收（403/429）或斷線時仍回 success: true，會製造假陽性驗收 |
| R6 | 所有改動必須維持 sentry-structure.ts 結構化零 PII 脫敏、保留移除 Dedupe 與禁設 tracesSampleRate，並不得改動既有 4xx Oops/Block 不進 Sentry 之語義 | Must | phase P1 | — | instrument.ts:241-256；sentry-structure.ts:1-21 | code | 任何業務錯誤（Oops 422 / Oops.Block 4xx）或含敏感訊息之 5xx 例外經過新接線路徑 | 防止補齊上報盲區時破壞既有的零 PII 安全邊界、造成告警噪音或重新引入 VercelAI 序列化錯誤 |

<!-- spec-header:tables end -->

## 判斷機制表

| 判斷事項 | 決策者 | 輸入（固定格式 / 開放文本） | 判斷機制 |
| --- | --- | --- | --- |
| 空字串 env 過濾與 `release` / `serverName` / `environment` 解析 | code | 固定鍵名環境變數與 `package.json` `{ name, version }` | 確定性 trim + 順序回退鏈（`normalizeEnvValue`） |
| `SENTRY_DSN` 格式合法性與部署環境缺失告警 | code | `SENTRY_DSN` 字串、`environment`、`SENTRY_REQUIRED` | `@sentry/core` `dsnFromString` + 確定性條件表 |
| `@Cron` / HTTP / GraphQL / RPC 異常是否上報 Sentry | code | 例外實例型別（`OopsError` `isFatal()`、HTTP status descriptor） | 確定性契約：`Oops` 422 / `Oops.Block` 4xx / 4xx `HttpException` 排除；5xx 與未識別例外上報 |
| `afterSendEvent` 傳輸告警與節流判定 | code | `TransportMakeRequestResponse.statusCode`（數字或 `undefined`）與狀態桶冷卻時間 | 確定性狀態碼範圍判斷（非 `200..299`）+ `Map<bucket, lastLoggedAt>` 時間差節流 |
| `/sentry-debug` 探針成功或失敗 | code | `eventId`、`afterSendEvent` HTTP `statusCode`、`beforeSend` 命中旗標、`flush` 完成布林值 | 確定性布林條件：`flushed && statusCode >= 200 && statusCode < 300` |
