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
status: Accepting
proposal_stage: null
serves: 所有基於 nestjs-libs 建構之服務（Unee、Calo、mai-mcp 及未來專案）的開箱即用 Sentry 錯誤上報與端到端可驗收契約。
priority:
  level: 1
  state: set
  set_by: Daniel
  matters: "欠費／限流無感、cron 吞錯、崩潰退出丟包、空字串環境變數遮蔽 release 與假陽性 /sentry-debug 導致線上服務無法證明 Sentry 確實能報錯。"
  why_now: "Daniel 於 inbound d9e3e970 / 563158dd / ff52510b、#ab1258cc、#d24eeb83 與 #0485499a 要求固化高魯棒性、約定大於配置之框架契約並與 ein 雲端配置並行開工，於 PR #147 一次性交 m1 連實碼審查。"
  interrupts: false
  revisit: null
efforts:
  open: false
  note: "S1（2 點）＋S2（2 點）共 4 點。對照 LIBS-SPEC-002（單模組 flush 契約＋本地實線測試為 2 點）：S1 建立共享 sentry-runtime 模組（RxJS 分桶節流、std URL 校驗、單一進程錯誤接管入口、精確 eventId/beforeSend 探針追蹤）、重構 instrument.ts 無條件啟動決策入口與 /sentry-debug 真回執探針及 Bun.serve 實線／子程序測試（2 點）；S2 將 AnyExceptionFilter 漏報分支與 user.id、TaskRegistryService 與 lifecycle.ts 全 6 處崩潰／關閉出口統一接入有界退出 flush 與重複異常／多路徑退出回歸測試（2 點）。"
depends_on: []
decisions:
  - id: "#ab1258cc"
    kind: cited
    source: "card #ab1258cc / inbound d9e3e970, 563158dd, ff52510b, 048db9c9"
    decided_by: Daniel
  - id: "#d24eeb83"
    kind: cited
    source: "card #d24eeb83 / inbound 760627fd, 521f7254 (PR #147 R1 review triage)"
    decided_by: Daniel
  - id: "#7124317b"
    kind: cited
    source: "card #7124317b / inbound d711f16c (A1: keep stdlib new URL() pre-check; do not add custom strict Sentry DSN regex)"
    decided_by: Daniel
  - id: "#654427d9"
    kind: cited
    source: "card #654427d9 / inbound 520398d0 (A2: use @sentry/bun default transport; 302 redirect false positive out-of-scope)"
    decided_by: Daniel
  - id: "#24cfb3fb"
    kind: cited
    source: "card #24cfb3fb / inbound ab17da5d (A3: keep flush timeout timer ref'd and clearTimeout in finally to preserve exit codes)"
    decided_by: Daniel
  - id: "#ca7a64d4"
    kind: cited
    source: "card #ca7a64d4 / inbound 7da2bbfd (A4: filter SDK OnUncaughtException/OnUnhandledRejection and unify on framework single listener)"
    decided_by: Daniel
  - id: "#946c10f4"
    kind: cited
    source: "card #946c10f4 / inbound 3654a698 (implement S1+S2 now and run m1 review at PR stage)"
    decided_by: Daniel
  - id: "#0485499a"
    kind: cited
    source: "card #0485499a / inbound 88ae9e62 (dispatch ein/team-leader cloud config + drop investigation in parallel)"
    decided_by: Daniel
  - id: "#37ec9f55"
    kind: cited
    source: "card #37ec9f55 + inbound 95ce37c0 (PR #147 R3 Q1: unified 4xx exclusion for normal entries; rpc miswiring always reports Oops.Panic.Config without leaking raw 4xx)"
    decided_by: Daniel
  - id: "#c6cc61ad"
    kind: cited
    source: "card #c6cc61ad / inbound 22c7a86a (PR #147 R3 Q2: add @sentry/core to devDependencies for parseEnvelope test helper; eliminate global drop cache via per-probe observer)"
    decided_by: Daniel
  - id: "#f2cd7279"
    kind: cited
    source: "card #f2cd7279 / inbound 807e8b5f (PR #147 R3 Q3: fix A5 probe reading initialized client.getOptions(); keep A6 global LOG_LEVEL deferred)"
    decided_by: Daniel
  - id: "#92d497f0"
    kind: cited
    source: "card #92d497f0 / inbound e1fa71e6 (PR #147 R3 Q4: re-run 1 round of m1 review after green CI before merge)"
    decided_by: Daniel
  - id: "#d758b2e0"
    kind: cited
    source: "card #d758b2e0 / inbound 6c627dc6 (Daniel ruling on R4 review: require @sentry/bun as static mandatory dependency; unify error filter reporting, harden T2-T10 specs, defer legacy gRPC dependency cleanup, re-run final m1 review)"
    decided_by: Daniel
  - id: "#e6d633f4"
    kind: cited
    source: "card #e6d633f4 / inbound 984f7008 (PR #147 R5 Q1: fix all R5 verified findings + green CI and merge directly into main to unblock STG E2E without R6 review)"
    decided_by: Daniel
  - id: "#0d7d596b"
    kind: cited
    source: "card #0d7d596b / inbound 4aa85cb1 (PR #147 R5 Q2: shield SENTRY_TRACES_SAMPLE_RATE during Sentry.init alongside explicit empty release so SDK never re-reads raw env to trigger VercelAI tracing OOM or blank release)"
    decided_by: Daniel
problem:
  goal: "任何導入 nestjs-libs（preload instrument.ts ＋ bootstrap() ＋ BootModule）的現有或未來服務，只需設定 SENTRY_DSN 即可依約定自動具備完整元數據、非 2xx 傳輸顯性告警（stderr）、全入口強制捕獲、全崩潰與關閉出口有界 flush，以及真實送達 2xx 才回 success: true 的 /sentry-debug 驗收探針。"
  xyp:
    surface_symptom_y: "逐倉補 Helm/K8s 環境變數、在各業務服務手寫 Sentry.captureException／flush、或靠人工猜測 0 事件專案是否斷線。"
    root_cause_x: "nestjs-libs 缺乏單一真理源的 Sentry 執行期契約：env 解析未過濾空字串且缺乏無洩漏 DSN 預檢；bootstrapTracing() 以原始 env 閘控而繞過守衛；未監聽 @sentry/core afterSendEvent 傳輸結果；AnyExceptionFilter 兜底分支、TaskRegistryService 與 lifecycle.ts 退出點未納入統一捕獲與有界退出 flush；GET /sentry-debug 未隔離事件與真實送達狀態而假陽性回傳 success: true。"
    why_not_y:
      - "各倉手寫 Helm 變數（如補 SENTRY_RELEASE）無法防止未來新服務或空字串環境變數（如 mai-mcp SENTRY_RELEASE=\"\" 遮蔽 GITHUB_SHA）重演。"
      - "只補單點 filter 或只改 /sentry-debug 無法攔截 @Cron/TaskRegistryService 靜默吞錯、程序崩潰/關閉失敗出口直接 process.exit(1) 丟包，以及 Sentry 403/429 欠費拒收在 Loki 無跡可尋的問題。"
      - "若不把五項能力下沉為 nestjs-libs 的「約定大於配置」預設行為，unee、calo 與未來新專案每開一個服務就要重複踩坑並人工對賬。"
  scope: |
    In-Scope:
    - package.json（移除 peerDependenciesMeta.@sentry/bun.optional，明確宣告 @sentry/bun 為必選依賴；devDependencies 補齊 @sentry/core）
    - nest/src/sentry/sentry-runtime.ts（新共享單一真理源模組，透過 @app/nest/sentry/sentry-runtime 供 preload 與所有消費倉引用，頂層靜態導入 @sentry/bun、零 @nestjs/* 頂層依賴）
    - instrument.ts（頂層靜態導入 @sentry/bun；移除外層 if (process.env.SENTRY_DSN) 繞過閘門，無條件進入統一設定決策與守衛；濾除 Dedupe、OnUncaughtException 與 OnUnhandledRejection；包裹 sentryStructureOptions().beforeSend 通知單次探針 drop observer；掛載 unref'd RxJS 分桶冷卻之 attachSentryTransportMonitor 與單一進程錯誤接管 installSentryProcessErrorHandlers）
    - nest/src/sentry-debug/sentry-debug.controller.ts（@LocalOnly() GET /sentry-debug 改用 async sendSentryProbe 回傳 Discriminated Union 真回執、優先讀已初始化 client.getOptions() 元數據並保留向下相容 message 欄位）與 nest/src/sentry-debug/sentry-debug.module.ts（normalizeEnvValue）
    - nest/src/exceptions/error-descriptor.ts 與 nest/src/exceptions/any-exception.filter.ts（抽出統一 4xx 排除函式 shouldReportDescriptorToSentry 與 shouldReportExceptionToSentry；Normal 6 分支共用 captureNormalExceptionIfReportable；誤接線 rpc 分支固定上報 Oops.Panic.Config 接線故障且僅對 fatal 錯誤附帶 cause；修正 GraphQL 僅透過 GqlExecutionContext 解析 caller request；補齊 handleHttp 內部 catch 上報）
    - nest/src/task/task-registry.service.ts（Promise.resolve().then 統一捕獲同步與非同步異常、任務超時與非預期失敗走 captureFatalException，共用 shouldReportExceptionToSentry 排除 4xx）
    - nest/src/boot/lifecycle.ts（透過 registerAppProcessErrorPolicy 接管單一進程錯誤入口、全 6 處崩潰與優雅關閉出口共用 exitWithSentryFlush、移除阻塞退出的 .unref()；SIGHUP/disconnect/exit handler 維持強制退出）
    - package.json（僅 devDependencies 補宣告 @sentry/core: ^11.27.0 供共用測試 helper nest/src/sentry/sentry-test-receiver.fixture.ts 呼叫官方 parseEnvelope）
    - 對應之 $0 單元測試、Bun.serve 真實 HTTP 傳輸整合測試與 Bun.spawn 子程序測試

    Out-of-Scope:
    - HTTP 302 轉跳（如錯誤 DSN 指向會重導向回 200 登入頁的網址）：依 #654427d9 選 B，維持 `@sentry/bun` 預設 transport 不自包 `redirect: 'manual'`，探針只驗證直接非 2xx、網路斷線與超時。
    - `@sentry/core` `dsn.js` 對 `new URL()` 合法但 SDK 不相容語法（如尾斜線或帶密碼 DSN）的內部 `stderr` 輸出：依 #7124317b 選 B，保留 `new URL()` 預檢不自寫嚴格 DSN 正則；本框架自身日誌與異常嚴禁輸出 DSN 原文。
    - features/llm/clients/llm.class.ts:1514 與 nest/src/exceptions/grpc-exception.filter.ts:117,124（已有各自領域/跨節點 scope 上報邏輯，維持現狀，後續可選對齊）
    - bootstrap.ts:667 與 otel-trace.middleware.ts:79 的 `process.env.SENTRY_DSN` 既有檢查（僅判是否由 Sentry 接管 OTel trace header，與錯誤上報契約無關，維持現狀）
    - Sentry SaaS 帳務核對與結清（須 Daniel 親查 Sentry Billing UI）
    - Sentry 雲端專案建立（如 mai-mcp）、Alert Rules 補配（如 calo-voice）、Org Webhook 訂閱盤查與 SENTRY_RELEASE 配置／unee-ai-persona 丟包排查（已並行派單給 ein + coordinator）
    - 下游 6 服務升鎖滾版與 STG 實打閉環驗收（歸各業務線 + ein，於 S1/S2 合入後執行）
    - 修改 sentry-structure.ts 本身的結構化零 PII 過濾契約、重新啟用 Dedupe 或設定 tracesSampleRate

    Costliest Mistake:
    讓假陽性探針（拒收或過濾仍回 success: true）、DSN 解析原文洩漏、啟動守衛被繞過或退出前丟包繼續存在，導致各服務誤以為 Sentry 正常報錯直到線上出事無告警。
evidence:
  baselines:
    - repo: danielwii/nestjs-libs
      ref: "origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90"
  notes: |
    - instrument.ts:231-262, 378-382：release 直接用 ?? 會被空字串 "" 遮蔽；bootstrapTracing() 先用 if (process.env.SENTRY_DSN) 才呼叫 bootstrapSentry()，導致缺 DSN 時啟動守衛與 SENTRY_REQUIRED=true 完全沒機會執行，且 bootstrapSentry() 內層 catch 吞掉所有錯只寫 sentryLogger.error。
    - @sentry/core@11.27.0 utils/dsn.js:30-59,71-99,126-129 與 client.js:116（由 PR #147 R1 實測揭露）：dsnFromString 對非數字 project ID 與 ftp:// 仍回成功而 makeDsn 拒絕；且格式不匹配時 dsn.js 直接 console.error 輸出原始未脫敏 DSN 字串至 stderr。因此 S1 嚴禁將未經預檢之字串交給 SDK 原生解析器，必須先以 stdlib new URL() 無副作用檢驗。
    - @sentry/core@11.27.0 transports/base.js:20-26、utils/ratelimit.js:76（由 PR #147 R1 實測揭露）：收到 HTTP 429 後 transport 預設將對應類別本地封鎖 60 秒；封鎖期間第二次送件不發 HTTP 請求，afterSendEvent 收到 statusCode=undefined 的空物件 {}。
    - nest/src/logging/configure.ts:56-66 與 LogTape 2.4.3（R1 實測核對）：getConsoleSink() 將 warning / error 輸出至 stderr（console.warn / console.error），由容器執行期統一採集進 Loki，並非 stdout。
    - @sentry/bun@11.27.0 sdk.js:22-40（R1 實測反證）：SDK 預設啟用 OnUncaughtException 與 OnUnhandledRejection（Node SDK onuncaughtexception.js 具首次捕獲鎖）；EXIT_ON_ERROR=false 下第一次未捕獲異常會由 SDK 自動送出，第二次起 SDK 不再送（除非框架主動補捉）。
    - @sentry/core@11.27.0 fetch.js:942, 1001-1013 與 client.js:241-248, 481-488, 592-612：beforeSend 回傳 null 時直接結束、不觸發 sendEvent / afterSendEvent，但 Sentry.flush() 仍會回傳 true；sendEnvelope 在傳輸異常與限流時回 {}；client.flush(timeout) 分兩階段等待，非單一保證牆鐘上限。
    - nest/src/sentry-debug/sentry-debug.controller.ts:40-59：現狀同步呼叫 Sentry.captureException(error) 即回傳 { success: true, message: 'Test error sent to Sentry' }。
    - nest/src/exceptions/any-exception.filter.ts:167-174, 254-269, 379-381：誤接線 rpc 分支與 handleHttp 內部 catch 僅寫 logger.error 未上報 Sentry；captureExceptionBySentry 未設 scope.setUser({ id })。
    - nest/src/task/task-registry.service.ts:75-88：逾時與失敗僅寫 logger.error 未上報 Sentry。
    - nest/src/boot/lifecycle.ts:85-97, 116-128, 256-301：全檔共 9 處 process.exit()（L95, L126, L266, L272, L279, L285, L291, L295, L300）；其中 L95/L126 僅於 EXIT_ON_ERROR 為真時上報且直接退出未 flush；L266/L272/L279/L285 四條 graceful shutdown 成功／catch 失敗出口皆直接退出未 flush。
    - ein/team-leader（62b58d58-98ac-53f6-a268-0fa25ef65cbb）現場查證：mai-mcp/prod SENTRY_RELEASE=EMPTY、calo-voice/staging SENTRY_RELEASE=MISSING、unee-ai-persona/prod 24h dropped=2840、issues/024 unee-server gRPC 邊界漏報、issues/021 logger.error 吞錯。
    - 作者型別實跑與導出盤點（N5 / R4 · 2026-12-18，TypeScript Version 6.0.3）：`nest/src/sentry/sentry-runtime.ts` 共計 **30 個公開宣告**（`rg -c '^export (type|interface|class|(async )?function)' nest/src/sentry/sentry-runtime.ts` = 30，與本規格 Interfaces 區塊 `rg -c '^  export (type|interface|declare)'` 逐一對齊，並經全倉 `bun run typecheck` 與 `bun run typecheck:tsc` 驗證零錯誤）。
      先前 R1 實測正例（exit 0）與反例 `{ success: true, eventId: 'e1', httpStatus: 403, flushed: false, message: 'contradiction' }`（`bunx tsc --ignoreConfig --noEmit --strict ...` exit 2、`TS2322`）已於該輪證實。
alternatives: |
  選用：以 nest/src/sentry/sentry-runtime.ts 作為單一真理源，復用 @sentry/bun@11.27.0 / @sentry/core 原生 API（afterSendEvent、flush、withScope）與已裝套件 rxjs（throttleTime）＋標準庫 new URL()。
  - 為何放 nest/src/sentry/ 而非倉根目錄：tsconfig.json 的 @/* 映射在消費倉會與消費倉自身 src/* 碰撞；@app/nest/sentry/sentry-runtime 可安全被 instrument.ts、NestJS 模組及所有下游服務引用，且不頂層 import @nestjs/* 避免污染 --preload 啟動階段。
  - 為何不把 DSN 交給 @sentry/core dsnFromString / makeDsn 預檢：實測 dsnFromString 會放行 ftp:// 與非數字 projectId，且 @sentry/core dsn.js:32-35 格式錯誤時直接 console.error 原文 DSN 到 stderr。改以標準庫 new URL() 靜態校驗（http/https + username + path 尾段純數字）；依 #7124317b 選 B 不複製 SDK 嚴格正則（僅由我方程式確保絕不輸出任何 DSN 原文）。
  - 為何不自包 transport 攔截 302 轉跳（#654427d9 選 B）：沿用 @sentry/bun 預設傳輸，避免偏離 SDK 升級路徑；302 轉登入頁假陽性列入 Out-of-Scope。
  - 為何由框架單一監聽器接管並關閉 SDK OnUncaughtException / OnUnhandledRejection（#ca7a64d4 選 A）：保留 SDK 預設監聽會讓 lifecycle 忽略規則失效（被 SDK 搶先上報）並污染第 1 次異常行為；改由 sentry-runtime.ts 統一註冊單一 process 監聽器，獨立腳本預設直接上報並在唯一監聽者時 flush 後退出，runApp() 透過 registerAppProcessErrorPolicy 接管為忽略規則＋全量上報＋有界退出 flush。
  - 告警節流現成方案比較（seat-sop 第 19 條）：
    | 來源 | 評估結果 | 處置 |
    |---|---|---|
    | 標準庫（Map + timer） | 可自行追蹤時間戳，缺乏現成節流取消與虛擬時鐘排程原語 | 僅用於無第三方選擇時，本案已有 rxjs 可用故不自寫 |
    | 已安裝套件 radash@12.1.1（curry.mjs:71-88 throttle） | 使用內部未 unref 之 setTimeout、不提供 cancel() 清理計時器，亦無依狀態桶分組與測試排程器注入能力 | 不採用 |
    | 已安裝依賴 rxjs@7.8.2（package.json peerDependencies:76 與 devDependencies:249 已宣告） | 原生 Subject + groupBy(bucket) + throttleTime(cooldownMs, scheduler, { leading: true, trailing: false })，支援 Subscription.unsubscribe() 清潔釋放與 SchedulerLike 測試注入 | 採用（零新增依賴） |
design: |
  ### Consumer Chain
  ```text
  Preload Entry:
    All Services (--preload ./libs/instrument.ts)
      -> instrument.ts#bootstrapTracing() [no outer env gate]
      -> sentry-runtime.ts#resolveSentryConfig + evaluateSentryStartupContract
      -> (fatal && required) throw SentryStartupContractError [rethrow out of try/catch -> non-zero exit]
      -> (valid dsn) Sentry.init({ ...wrappedBeforeSend, integrations - Dedupe - OnUncaughtException - OnUnhandledRejection })
      -> attachSentryTransportMonitor (rxjs groupBy + throttleTime -> LogTape stderr)
      -> installSentryProcessErrorHandlers() [default CLI/script fallback until runApp takes over]

  Runtime App Entry (BootModule + bootstrap + lifecycle):
    HTTP / GraphQL / Miswired RPC -> AnyExceptionFilter -> captureFatalException (+ userId from req.user.uid / RequestContext)
    @Cron / Background Task       -> TaskRegistryService.run -> captureFatalException (skips non-fatal OopsError)
    Process Crash / Shutdown      -> lifecycle.ts#runApp -> registerAppProcessErrorPolicy + exitWithSentryFlush (ref'd Promise.race wall-clock bound)
    Health / Probe Verification   -> SentryDebugController GET /sentry-debug (@LocalOnly) -> sendSentryProbe
    Existing Domain Paths (S1/S2 Unchanged): GrpcExceptionFilter (:117,124), LLM (:1514) -> Sentry.captureException directly
  ```

  ### Interfaces (`nest/src/sentry/sentry-runtime.ts`)
  ```ts
  import type { SchedulerLike } from 'rxjs';

  /** Env lookup source injected by instrument.ts (`process.env`) or unit tests. */
  export type EnvMap = Record<string, string | undefined>;

  /** Package metadata fallback source read from app root package.json (optional at runtime). */
  export interface PackageMetadata {
    readonly name?: string;
    readonly version?: string;
  }

  /** Canonical Sentry runtime settings consumed by instrument.ts bootstrap and probe metadata. */
  export interface SentryResolvedConfig {
    readonly dsn?: string;
    readonly environment: string;
    readonly release?: string;
    readonly serverName?: string;
    readonly required: boolean;
  }

  export type SentryStartupDiagnosticCode =
    | 'SENTRY_SKIPPED'
    | 'SENTRY_DSN_INVALID'
    | 'SENTRY_DSN_MISSING_IN_DEPLOYED_ENV'
    | 'SENTRY_RELEASE_MISSING'
    | 'SENTRY_INIT_FAILED';

  /** Startup contract finding emitted to LogTape stderr/stdout or thrown via SentryStartupContractError. */
  export interface SentryStartupDiagnostic {
    readonly level: 'info' | 'warning' | 'error';
    readonly code: SentryStartupDiagnosticCode;
    readonly message: string;
    readonly fatal: boolean;
  }

  /** Minimal structural subset of @sentry/core TransportMakeRequestResponse. */
  export interface SentryTransportResponse {
    readonly statusCode?: number;
  }

  /** Minimal structural subset of @sentry/core Event used by afterSendEvent tracking. */
  export interface SentryEventLike {
    readonly event_id?: string;
  }

  /** Structural Sentry Client contract satisfied by @sentry/bun / @sentry/core Client without importing SDK runtime at type level. */
  export interface SentryMonitorableClient {
    getDsn(): unknown;
    on(
      hook: 'afterSendEvent',
      callback: (event: SentryEventLike, sendResponse: SentryTransportResponse) => void,
    ): () => void;
  }

  /** Sanitized transport failure event emitted by attachSentryTransportMonitor (zero DSN/PII). */
  export interface SentryTransportFailure {
    readonly bucket: `http_${number}` | 'transport_or_ratelimited';
    readonly statusCode?: number;
    readonly reason: 'http_rejected' | 'transport_or_ratelimited';
    readonly eventId?: string;
  }

  /** Options for RxJS-throttled Sentry transport monitor. */
  export interface SentryTransportMonitorOptions {
    readonly cooldownMs?: number;
    readonly scheduler?: SchedulerLike;
    readonly onFailure?: (failure: SentryTransportFailure) => void;
  }

  /** Optional domain attribution attached via Sentry.withScope before captureException. */
  export interface SentryFatalContext {
    readonly userId?: string;
    readonly tags?: Readonly<Record<string, string>>;
  }

  /** Outcome of wall-clock bounded flushSentry() consumed by lifecycle exit and sendSentryProbe. */
  export interface SentryFlushResult {
    readonly flushed: boolean;
    readonly timedOut: boolean;
  }

  export type SentryProbeFailureReason =
    | 'dsn_not_set'
    | 'dsn_invalid'
    | 'client_not_initialized'
    | 'filtered_by_before_send'
    | 'http_rejected'
    | 'flush_timeout'
    | 'delivery_unconfirmed';

  export interface SentryProbeMetadata {
    readonly release?: string;
    readonly environment?: string;
    readonly serverName?: string;
  }

  /** App-level process error policy registered by lifecycle.ts#runApp() to replace standalone script fallback. */
  export interface SentryProcessErrorPolicy {
    readonly onUncaughtException: (err: unknown) => void;
    readonly onUnhandledRejection: (err: unknown) => void;
  }

  /**
   * Discriminated union returned by sendSentryProbe() and HTTP GET /sentry-debug.
   * Source: sentry-runtime.ts; Consumer: SentryDebugController & Ops curl probes (includes `message` for backward compatibility).
   * Invariant: `success: true` requires non-empty `eventId`, `flushed: true` from `flushSentry()`, and HTTP `200..299` in `afterSendEvent`.
   */
  export type SentryProbeResult =
    | (SentryProbeMetadata & {
        readonly success: true;
        readonly eventId: string;
        readonly httpStatus: number;
        readonly flushed: true;
        readonly message: string;
      })
    | (SentryProbeMetadata & {
        readonly success: false;
        readonly reason: SentryProbeFailureReason;
        readonly flushed: boolean;
        readonly eventId?: string;
        readonly httpStatus?: number;
        readonly message: string;
      });

  /** Typed fatal startup error rethrown out of bootstrapSentry() when SENTRY_REQUIRED=true. */
  export declare class SentryStartupContractError extends Error {
    readonly code: SentryStartupDiagnosticCode;
    constructor(code: SentryStartupDiagnosticCode, message: string);
  }

  export declare function normalizeEnvValue(value: string | undefined): string | undefined;
  export declare function isValidSentryDsn(dsn: string): boolean;
  export declare function resolveSentryConfig(env?: EnvMap, pkg?: PackageMetadata): SentryResolvedConfig;
  export declare function evaluateSentryStartupContract(
    config: SentryResolvedConfig,
  ): readonly SentryStartupDiagnostic[];
  export declare function attachSentryTransportMonitor(
    client: SentryMonitorableClient,
    options?: SentryTransportMonitorOptions,
  ): () => void;
  export declare function recordBeforeSendDrop(eventId: string | undefined): void;
  export declare function wrapSentryBeforeSend<TEvent extends SentryEventLike, THint>(
    beforeSend?: (event: TEvent, hint?: THint) => TEvent | null,
  ): (event: TEvent, hint?: THint) => TEvent | null;
  export declare function captureFatalException(error: unknown, context?: SentryFatalContext): string | undefined;
  export declare function flushSentry(timeoutMs?: number): Promise<SentryFlushResult>;
  export declare function exitWithSentryFlush(exitCode: number, timeoutMs?: number): Promise<never>;
  export declare function installSentryProcessErrorHandlers(): () => void;
  export declare function registerAppProcessErrorPolicy(policy: SentryProcessErrorPolicy): () => void;
  export declare function sendSentryProbe(options?: { readonly timeoutMs?: number }): Promise<SentryProbeResult>;
  ```

  ### Rules & Conventions
  1. 空字串與純空白正規化（`normalizeEnvValue`）：`trim()` 後為空回 `undefined`；所有元數據欄位、DSN 與 `SENTRY_REQUIRED` 一律先經此正規化。
  2. 回退鏈（優先順序由左至右）：
     - `release`: `SENTRY_RELEASE` -> `GIT_COMMIT` -> `COMMIT_SHA` -> `RENDER_GIT_COMMIT` -> `GITHUB_SHA` -> `${pkg.name}@${pkg.version}`（僅當兩者皆非空）
     - `serverName`: `APP_NAME` -> `SENTRY_SERVER_NAME` -> `SERVICE_NAME` -> `OTEL_SERVICE_NAME` -> `pkg.name`
     - `environment`: `SENTRY_ENVIRONMENT` -> `APP_ENV` -> `NODE_ENV` -> `'development'`
     - `required`: `normalizeEnvValue(env.SENTRY_REQUIRED) === 'true'`
  3. DSN 預檢與啟動守衛（`isValidSentryDsn` / `evaluateSentryStartupContract`）：
     - `isValidSentryDsn(dsn)` 僅使用標準庫 `new URL(dsn)` 靜態驗證：`dsn` 不含空白、`protocol` 為 `'http:'` 或 `'https:'`、`hostname.length > 0`、`username.length > 0`、`pathname` 去除尾斜線後最後一段符合 `/^\d+$/`。依 `#7124317b` 選 B 不自寫嚴格 Sentry DSN 正則；我方日誌與 `SentryStartupContractError` 仍嚴禁印出任何 DSN 字串。
     - `instrument.ts#bootstrapTracing()` **無條件**呼叫 `bootstrapSentry()`（移除外層 `if (process.env.SENTRY_DSN)` 閘門）。
     - `evaluateSentryStartupContract(config)`：
       - `dsn` 非空但 `isValidSentryDsn` 為 false：`level: 'error'`, `code: 'SENTRY_DSN_INVALID'`, `fatal: config.required`（日誌與錯誤訊息絕不含任何 DSN 字串）。
       - `dsn` 為空且 `environment`（不分大小寫）為 `production` / `prod` / `staging` / `stg`：`level: 'warning'`, `code: 'SENTRY_DSN_MISSING_IN_DEPLOYED_ENV'`, `fatal: config.required`。
       - `dsn` 合法但 `release` 為空：`level: 'warning'`, `code: 'SENTRY_RELEASE_MISSING'`, **`fatal: false`（永遠非 fatal，即使 `SENTRY_REQUIRED=true` 亦然）**。
     - `@sentry/bun` 為框架必選靜態依賴（`#d758b2e0` 裁決：`instrument.ts` 與 `sentry-runtime.ts` 統一頂層 `import * as Sentry from '@sentry/bun'`，並移除 `package.json` `peerDependenciesMeta` 之 `optional: true`）。`instrument.ts` 呼叫 `Sentry.init` 時顯式傳入 `release: config.release ?? ''` 阻斷 `@sentry/node` `getRelease()` 重讀純空白 `SENTRY_RELEASE`（`@sentry/core` `prepareEvent` 對空字串不附加 `event.release`），同時依 `#0d7d596b` 於 `init` 期間暫時屏蔽 `process.env.SENTRY_TRACES_SAMPLE_RATE`（外層非空時記 warning）徹底防止任何服務誤開 tracing OOM。`package.json` 元數據讀取統一經 `zod` schema（`PackageMetadataSchema.safeParse`）完成入境驗證與缺檔降級。若存在任一 `fatal: true` 診斷（或 `required === true` 時 `client.getDsn()` 為空），`bootstrapSentry()` 拋出 `SentryStartupContractError` 且外層必須重拋中斷進程（非 0 退出）。預設 `SENTRY_REQUIRED=false` 維持降級警告、不阻斷進程啟動。
  4. 傳輸失敗顯性告警（`attachSentryTransportMonitor`）：
     - 訂閱 `client.on('afterSendEvent', (event, sendResponse) => ...)`。
     - 僅透過共用 `isSentrySuccessStatus(statusCode)`（`typeof statusCode === 'number' && statusCode >= 200 && statusCode < 300`）視為成功（包含 3xx/4xx/5xx 在內的所有非 2xx HTTP 回應均歸為 `'http_rejected'`、bucket `'http_<statusCode>'`；`statusCode === undefined` 即網路失敗或 SDK 收到首次 429 後 60 秒本地封鎖丟棄歸為 `'transport_or_ratelimited'`、bucket `'transport_or_ratelimited'`）。
     - 使用 `rxjs` `Subject` + `groupBy((f) => f.bucket)` + `mergeMap((g) => g.pipe(throttleTime(cooldownMs, scheduler, { leading: true, trailing: false })))` 按 bucket 節流（預設 `cooldownMs = 60_000`、`scheduler = unrefTimeoutScheduler` 即帶 `.unref?.()` 之 `setTimeout` 避免遇 403 拖住短生命週期腳本 60 秒才退出），透過 LogTape 輸出至 **`stderr`**（`warning`/`error`，只記錄狀態碼、bucket 與脫敏 eventId，絕無 DSN 或請求原文）；回傳之 teardown 函式呼叫 `off()`、`subscription.unsubscribe()` 與 `failures$.complete()`。
  5. 入口捕獲與全退出有界 Flush：
     - 正常業務邊界共約定（#37ec9f55 + 95ce37c0）：`error-descriptor.ts` 導出 `shouldReportDescriptorToSentry(descriptor)` 與 `shouldReportExceptionToSentry(exception)`（`OopsError` 僅 `isFatal()` 為真上報、`toErrorDescriptor` 僅 `isServerError(httpStatus)` 上報、未知異常上報），由 HTTP / GraphQL 與 `TaskRegistryService` 共用，確保一切 4xx（含 `Oops` 422、`Oops.Block` 4xx、`HttpException` 4xx、`ZodError`）不進 Sentry。
     - `AnyExceptionFilter`：HTTP / GraphQL 6 條常規分支收口於單一 `captureNormalExceptionIfReportable` 輔助函式；誤接線 `rpc` 分支（`GRPC_STATUS_INTERNAL`）固定上報一筆結構化 `Oops.Panic.Config('gRPC boundary misconfigured: AnyExceptionFilter cannot map RPC exceptions')`（僅當 `shouldReportExceptionToSentry(exception)` 為真時附 `{ cause: exception }`，絕不透傳原始 4xx）；`handleHttp` 內部 `catch` 上報確切 `internalError`；請求使用者歸因透過 `resolveRequest(host)` 嚴格依協議拆開，**`graphql` 僅從 `GqlExecutionContext.getContext()` 讀取 `req/request/expressReq`、嚴禁呼叫 `switchToHttp().getRequest()`**（避免把 resolver `args[0]` 的 `parent.user.uid` 誤當呼叫者）。
     - `TaskRegistryService.run`：以 `Promise.resolve().then(() => fn({ signal: controller.signal }))` 確保同步 `throw` 與非同步 rejection 皆走 `.catch/.finally` 並清理超時計時器；逾時與通過 `shouldReportExceptionToSentry(err)` 之失敗走 `captureFatalException(err, { tags: { task: name, reason: 'timeout' | 'unhandled' } })`。
     - `lifecycle.ts` & `instrument.ts`（#ca7a64d4 選 A）：`instrument.ts` 濾除 SDK 預設 `OnUncaughtException` 與 `OnUnhandledRejection`，改由 `sentry-runtime.ts#installSentryProcessErrorHandlers()` 掛載單一進程錯誤監聽器；未執行 `runApp()` 的獨立腳本自動上報並在唯一監聽者時 flush 後退出，`runApp()` 呼叫 `registerAppProcessErrorPolicy` 後完整接管忽略規則（`'request closed'`、`callback is not a function`、`AI_NoOutputGeneratedError`）與每次未忽略異常上報（含第 2 次起與 `EXIT_ON_ERROR=false`）。
     - 共用 `exitWithSentryFlush(exitCode, timeoutMs = 2000)`：統一取代 `lifecycle.ts` 的 L100（exit 1）、L131（exit 2）、L272（exit exitCode）、L278（SIGINT catch, exit 1）、L285（SIGUSR1 catch, exit 1）、L291（SIGTERM catch, exit 1）。內部呼叫 `flushSentry(timeoutMs)`，以 `Promise.race`＋**保留 ref（禁止 `.unref?.()`，#24cfb3fb 選 A）**且於 `finally` `clearTimeout` 的 `setTimeout` 保證嚴格牆鐘上限（絕不拋出、不覆蓋 `42` 等原 `exitCode`）。`L297 SIGHUP`、`L301 disconnect` 與 `L306 exit` handler fallback 明確維持立即退出不等待 async flush。
  6. 真回執探針（`sendSentryProbe` & `GET /sentry-debug`，保留 `@LocalOnly()`）：
     - 先檢查設定是否有效 DSN 與 `Sentry.getClient()?.getDsn()` 是否已初始化；任一不符回傳對應 `success: false, flushed: false` 結果。已初始化後，`activeMetadata` 優先讀取 `client.getOptions()`（`release`、`environment`、`serverName`），未設時退回 env/package 設定（#f2cd7279 選 A）。
     - `instrument.ts` 包裹 `sentryStructureOptions().beforeSend`，若 `structureOfEvent(event, hint)` 回 `null` 且 `event?.event_id` 存在則呼叫 `recordBeforeSendDrop(event.event_id)`（通知當次進行中的探針 observer，**無全域有界快取與淘汰演算法**，探針結束後於 `finally` 移除 observer，#c6cc61ad）。
     - `sendSentryProbe` 先註冊針對該次探針之 `activeProbeDropObservers` 暫時監聽與 `afterSendEvent` 暫時監聽（以觸發後取得之 `probeEventId` 精確過濾，忽略其他併發請求的事件），接著呼叫 `Sentry.captureException(probeError)` 取得 `probeEventId`，然後 `const flushResult = await flushSentry(timeoutMs)`，最後於 `finally` 解除監聽並清理暫存紀錄。
     - 判別樹：`if (droppedInProbe.has(probeEventId)) -> reason: 'filtered_by_before_send'`；`else if (flushResult.timedOut || !flushResult.flushed) -> reason: 'flush_timeout'`；`else if (isSentrySuccessStatus(receipt?.statusCode)) -> success: true, flushed: true, eventId, httpStatus`；`else if (receipt && receipt.statusCode !== undefined) -> reason: 'http_rejected'`；`else -> reason: 'delivery_unconfirmed'`。所有分支皆填充可讀 `message`。

  ### 協議語義與失敗契約
  - `afterSendEvent` 不發起額外 HTTP 請求；HTTP 狀態碼直接取自當次 `@sentry/core` `Transport.send(envelope)` 解析結果。
  - `/sentry-debug` 只驗「本地服務能否把結構化錯誤送達配置之 Sentry DSN 並收到 HTTP 2xx」，**不代表** Sentry SaaS Alert Rule 或 Telegram Webhook 必然有訂閱（該部分屬於 `## 去向` 中 `ein` 盤查與 STG 一跳閉環驗收）。
architecture_review:
  readers_writers:
    - target: "nest/src/sentry/sentry-runtime.ts (new)"
      role: writer
      impact: "單一真理源：env 正規化、new URL() DSN 檢驗、啟動契約診斷、RxJS 節流 afterSendEvent 監控、beforeSend drop 追蹤、單一進程錯誤接管入口、captureFatalException、有界 ref'd 牆鐘 flushSentry / exitWithSentryFlush 與 sendSentryProbe"
    - target: "instrument.ts (:227-263, :374-383)"
      role: writer
      impact: "無條件執行 bootstrapSentry()、對 required fatal 重拋阻斷啟動、包裝 beforeSend 紀錄 drop eventId、掛載 attachSentryTransportMonitor 與 installSentryProcessErrorHandlers；濾除 Dedupe、OnUncaughtException 與 OnUnhandledRejection；維持 sentryStructureOptions()、不設 tracesSampleRate"
    - target: "nest/src/sentry-debug/sentry-debug.controller.ts (:38-60)"
      role: writer
      impact: "改為 async testSentry(): Promise<SentryProbeResult>，回傳真回執與向後相容 message"
    - target: "nest/src/sentry-debug/sentry-debug.module.ts (:12)"
      role: writer
      impact: "改以 normalizeEnvValue(process.env.SENTRY_DSN) 判斷是否列印 debug endpoint 就緒訊息"
    - target: "nest/src/exceptions/error-descriptor.ts & any-exception.filter.ts"
      role: writer
      impact: "抽出 shouldReportDescriptorToSentry 與 shouldReportExceptionToSentry 收口 Normal 6 分支；rpc 誤接線固定上報結構化 Oops.Panic.Config（僅 fatal 帶 cause），GraphQL 嚴禁讀 switchToHttp()、僅由 GqlExecutionContext 取 caller user.id，補齊 handleHttp 內部 catch 上報"
    - target: "nest/src/task/task-registry.service.ts (:68-100)"
      role: writer
      impact: "Promise.resolve().then 統一捕獲同步與非同步異常、任務逾時與非預期失敗走 captureFatalException，共用 shouldReportExceptionToSentry 排除 4xx"
    - target: "nest/src/boot/lifecycle.ts (:80-135, :260-310)"
      role: writer
      impact: "改用 registerAppProcessErrorPolicy 接入單一進程錯誤入口（不分 EXIT_ON_ERROR 一律上報）；全 6 處崩潰與關閉出口共用 exitWithSentryFlush（保留 ref 避免吞掉 exit 42）"
    - target: "nest/src/boot/bootstrap.ts (:667)"
      role: reader-unchanged
      impact: "僅列印啟動日誌 middleware mounted (sentry=boolean)，非 Sentry 上報路徑，維持不變"
    - target: "nest/src/middleware/otel-trace.middleware.ts (:79)"
      role: reader-unchanged
      impact: "僅判定 OTel header middleware 是否由 Sentry 接管，維持不變"
    - target: "nest/src/exceptions/grpc-exception.filter.ts (:12, :117, :124)"
      role: reader-unchanged
      impact: "既有 gRPC 領域 scope 上報入口，本規格不修改"
    - target: "features/llm/clients/llm.class.ts (:76, :1514)"
      role: reader-unchanged
      impact: "既有 LLM 診斷 scope 上報入口，本規格不修改"
    - target: "nest/src/logging/configure.ts (:56-66)"
      role: reader-contract
      impact: "LogTape getConsoleSink() 將 warning/error 寫至 stderr，R2 日誌斷言據此對齊"
  notes: |
    - 完整 13 檔 Reader/Writer Census 命令：`rg -l "captureException|@sentry|SENTRY_DSN|captureFatalException|sendSentryProbe|exitWithSentryFlush|shouldReportExceptionToSentry|shouldReportDescriptorToSentry" nest/ features/ utils/ instrument.ts sentry-structure.ts --glob '!*.spec.*' --glob '!*.fixture.*' | sort` 與 `rg -n "process\.exit\(|exitWithSentryFlush\(" nest/src/boot/lifecycle.ts`。
    - Clean Architecture：`nest/src/sentry/sentry-runtime.ts` 只依賴 `rxjs`（已宣告於 `package.json` `peerDependencies:76` 與 `devDependencies`）、`zod`、`@logtape/logtape`、強制必選 `@sentry/bun`（`package.json` `peerDependencies` 且已移除 `peerDependenciesMeta.optional`）與 Node/Bun 內建模組（`node:fs`/`node:path`/`URL`），零依賴 `@nestjs/*`，可安全於 `--preload` 階段載入；測試共用接收器 `nest/src/sentry/sentry-test-receiver.fixture.ts` 僅使用宣告於 `devDependencies` 的 `@sentry/core@^11.27.0` 官方 `parseEnvelope`。
    - 嚴守 [DOC-01 / DEF-10 C1]：絕不設 `tracesSampleRate: 0`、不更動 `sentry-structure.ts` 脫敏邏輯，絕不印出 DSN 或請求原文。
phases:
  - id: P1
    goal: "在 nestjs-libs 固化五支柱 Sentry 框架契約並通過 $0 本地實線與子程序回歸測試"
    not_in_phase:
      - "Sentry SaaS 帳務方案與欠費狀態確認（Daniel 到後台檢查）"
      - "ein 雲端側補齊 mai-mcp 專案、calo-voice 告警規則與 Org Webhook 盤查"
      - "下游 6 服務升鎖滾版與 STG 端到端 /sentry-debug -> Sentry -> mini/triage 實測"
    status: planned
requirements:
  - id: R1
    text: "env 解析必須忽略空字串與空白，依回退鏈解析 release/serverName/environment；以 stdlib new URL() 預檢 DSN（我方程式絕不輸出原文 DSN），並從 bootstrapTracing() 無條件進入啟動守衛（prod/stg 缺 DSN 或非法 DSN 於 SENTRY_REQUIRED=true 時重拋中斷；缺 release 僅 warning 永不 fatal）"
    level: Must
    state: phase
    phase: P1
    source: "card #ab1258cc；#d24eeb83 (R1 A1/A2/N3)；#7124317b (選 B)；ein 62b58d58（mai-mcp SENTRY_RELEASE=\"\" 遮蔽問題）"
    who: code
    scenario: "新舊服務於 STG/Prod 啟動時 SENTRY_RELEASE=\"\" 或僅設 GITHUB_SHA / package.json，或 SENTRY_DSN 格式非法、或部署環境缺 DSN 且開啟 SENTRY_REQUIRED=true"
    why: "目前 instrument.ts 使用 ?? 會被空字串遮蔽、外層 if (SENTRY_DSN) 繞過守衛，且需對常見誤填（ftp://、非數字 ID）先由 stdlib URL 預檢攔截"
  - id: R2
    text: "Sentry HTTP 傳輸返回任何直接非 2xx（含 403/429/5xx）或傳輸／本地限流失敗（statusCode=undefined）時，必須透過 @sentry/core afterSendEvent 與 RxJS 分桶冷卻將脫敏告警寫至 stderr（零 DSN/PII；302 轉跳沿用 SDK 預設為 Out-of-Scope）"
    level: Must
    state: phase
    phase: P1
    source: "card #ab1258cc；#d24eeb83 (R1 A3)；#654427d9 (選 B)；inbound d9e3e970"
    who: code
    scenario: "Sentry SaaS 欠費拒收（403）、速率限制（429 含 SDK 60s 本地封鎖期）、服務端 5xx 或網路斷線無法送達"
    why: "目前 SDK 內部吞掉非 2xx 與輸送失敗，Loki（採集 stderr）零紀錄導致線上失明；同時修正 429 60s 本地鎖與 stderr/stdout 模型"
  - id: R3
    text: "AnyExceptionFilter 誤接線 rpc 與 handleHttp 內部 catch 分支必須上報 Sentry，HTTP/GraphQL fatal 路徑須自動附加 user.id（request.user.uid 或 RequestContext），且保留 4xx Oops/Block 與 4xx HttpException 不上報"
    level: Must
    state: phase
    phase: P1
    source: "ein 62b58d58（issues/024）；#d24eeb83 (R1 N2)"
    who: code
    scenario: "gRPC 微服務漏掛 GrpcExceptionFilter 落入 AnyExceptionFilter，或 HTTP filter 自身異常，或已登入請求觸發 500"
    why: "目前該兩條分支漏報且 HTTP/GraphQL 5xx 缺少影響用戶歸因，迫使排障人員人工反查 Loki"
  - id: R4
    text: "TaskRegistryService 任務逾時與非預期失敗（非 4xx OopsError）必須上報 Sentry；instrument.ts 濾除 SDK OnUncaughtException/OnUnhandledRejection 並由框架單一監聽器統一接管（純腳本保留預設上報，runApp 套用忽略規則與全異常上報），全 6 處崩潰／關閉出口退出前經由 ref'd 牆鐘上限 helper await flushSentry(2000) 保留原退出碼"
    level: Must
    state: phase
    phase: P1
    source: "ein 62b58d58（issues/021）；#d24eeb83 (R1 A4/A6)；#24cfb3fb (選 A)；#ca7a64d4 (選 A)"
    who: code
    scenario: "@Cron 背景任務拋出異常或超時、進程連續遭遇多次未捕獲異常、被忽略之清理雜訊不誤報、或 SIGTERM/SIGUSR1 關閉成功／失敗"
    why: "目前背景任務異常只打日誌、SDK 雙頭監聽洩漏已忽略雜訊且 .unref() 會使關閉退出碼 42 提前變 0 並丟失 flush"
  - id: R5
    text: "GET /sentry-debug（維持 @LocalOnly）必須回傳 Discriminated Union 型別之真實回執（含向下相容 message）：精確配對該次 probeEventId 之 beforeSend drop 與 afterSendEvent 回應，僅 flushed 且 2xx 時 success: true，未收妥回執不得偽稱 filtered_by_before_send"
    level: Must
    state: phase
    phase: P1
    source: "card #ab1258cc；#d24eeb83 (R1 A5/A7/A8)；ein 62b58d58"
    who: code
    scenario: "Ops 在 STG/Prod Pod 內執行 curl http://127.0.0.1:3000/sentry-debug 驗證 Sentry 連通性，同時存在其他併發異常或拒收／過濾情況"
    why: "beforeSend 丟棄或斷線時 SDK flush 仍回 true，必須嚴格區分 filtered_by_before_send、http_rejected、flush_timeout 與 delivery_unconfirmed"
  - id: R6
    text: "所有改動必須維持 sentry-structure.ts 結構化零 PII 脫敏、保留移除 Dedupe 與禁設 tracesSampleRate，並不得改動既有 4xx Oops/Block/HttpException 不進 Sentry 之語義"
    level: Must
    state: phase
    phase: P1
    source: "instrument.ts:241-256；sentry-structure.ts:1-21；#d24eeb83"
    who: code
    scenario: "任何業務錯誤或含敏感訊息之 5xx 例外經過新接線路徑或探針事件"
    why: "防止補齊上報盲區時破壞零 PII 安全邊界、造成告警噪音或重新引入 VercelAI 序列化錯誤"
promises:
  - id: M1
    slice: S1
    title: 約定元數據回退鏈與無洩漏啟動守衛正確運作
    statement: resolveSentryConfig 正確執行空白正規化、全部 env 優先序與 package.json 回退（含缺檔降級）；isValidSentryDsn 拒絕 ftp://、空白與非數字 projectId 且我方錯誤訊息零 DSN；bootstrapTracing 無條件執行守衛，SENTRY_REQUIRED=true 在非法 DSN 或 deployed env 缺 DSN 時以非 0 退出（缺 release 永遠只 warn）。
  - id: M2
    slice: S1
    title: 非 2xx 與限流／斷線失敗以 RxJS 分桶節流輸出脫敏告警至 stderr
    statement: 透過真實 @sentry/bun Client 搭配本地 Bun.serve 與測試排程器，HTTP 403/500 及連線失敗（statusCode=undefined）分別按 bucket 在冷卻視窗內輸出脫敏 stderr 告警（零 DSN/PII），HTTP 429 觸發 http_429 後續發送命中 SDK 60s 本地封鎖並歸入 transport_or_ratelimited。
  - id: M5
    slice: S1
    title: GET /sentry-debug 以 Discriminated Union 回傳隔離後的真實送達結果
    statement: 透過實際 @LocalOnly() HTTP 端點與 sendSentryProbe，僅在該次 probeEventId 確實 flushed 且收到 2xx 時回 success:true（附 eventId/httpStatus/message）；並發無關事件不得污染結果；403/429/beforeSend drop/flush timeout/斷線/未初始化/缺 DSN 各回精確 reason 與 message。
  - id: M6
    slice: S1
    title: 保留零 PII 過濾與不影響既有 Dedupe/OTel 契約
    statement: instrument.ts 仍套用 sentryStructureOptions()、排除 Dedupe、未設定 tracesSampleRate；含敏感原文與憑證之真實例外經完整結構過濾後，傳入本地接收端之封包不含敏感原文同時保留白名單標籤，且探針保留向後相容 message 欄位。
  - id: M3
    slice: S2
    title: AnyExceptionFilter 漏報分支與 user.id 歸因補齊且排除 4xx
    statement: AnyExceptionFilter 對誤接線 rpc 分支、handleHttp 內部 catch（headersSent=false）與 HTTP/GraphQL fatal 例外皆觸發上報並帶入 request.user.uid 或 RequestContext userId，同時維持 Oops(422)、Oops.Block(403) 與 HttpException(400/404) 不進 Sentry。
  - id: M4
    slice: S2
    title: TaskRegistryService 上報、單一進程錯誤接管與 lifecycle 全 6 退出點保留退出碼 flush
    statement: TaskRegistryService.run 在逾時與系統失敗上報 Sentry（non-fatal OopsError 除外）；instrument.ts 濾除 SDK OnUncaughtException/OnUnhandledRejection 並由框架單一監聽接管，runApp() 忽略已知雜訊不進 Sentry、在 EXIT_ON_ERROR=false 連續第 2 次起仍上報，且 6 條崩潰／關閉退出點皆經 ref'd 牆鐘有界 flush 後保留原 exit code（含 SIGUSR1 42 與外層 .catch() 1）退出。
tests:
  - id: T1
    covers: [M1]
    slice: S1
    negative: true
    check: "resolveSentryConfig 單元測試：覆蓋 (a) SENTRY_RELEASE='  ' 遮蔽後仍依序回退 GIT_COMMIT -> COMMIT_SHA -> RENDER_GIT_COMMIT -> GITHUB_SHA -> package.json name@version；(b) serverName 優先序 APP_NAME -> SENTRY_SERVER_NAME -> SERVICE_NAME -> OTEL_SERVICE_NAME -> pkg.name；(c) environment 優先序 SENTRY_ENVIRONMENT -> APP_ENV -> NODE_ENV -> 'development'；(d) package.json 不存在時安全略過不拋錯。停用去空白或打亂優先序必變紅。"
  - id: T2
    covers: [M1]
    slice: S1
    negative: true
    check: "DSN 預檢與 Bun.spawn 預載子程序啟動測試：(a) isValidSentryDsn 拒絕 ftp://k@h/1、帶空白 DSN 與 https://k@h/abc；(b) CLEAN_SENTRY_ENV 清空繼承環境（含 SENTRY_ENVIRONMENT、LOG_LEVEL='info'、SENTRY_TRACES_SAMPLE_RATE=''）後，SENTRY_REQUIRED=true + 無效 DSN 或 NODE_ENV=production 缺 DSN 時，真實 preload 子程序必以非 0 退出且我方診斷無 DSN 原文；(c) SENTRY_REQUIRED=true + 合法 DSN + 純空白 SENTRY_RELEASE（無 package.json 且無 SHA）時，子程序正常啟動、stderr 輸出 SENTRY_RELEASE_MISSING 且接收端事件 release 為 undefined（含 LOG_LEVEL=debug 下 SENTRY_SKIPPED 驗證）。"
  - id: T3
    covers: [M2]
    slice: S1
    negative: true
    check: "$0 本地 Bun.serve 實線（以官方 parseEnvelope 過濾非 event envelope）與 RxJS VirtualTimeScheduler 測試：(a) 帶合成憑證之測試 DSN 指向本地 HTTP 403 與 HTTP 500，分別驗證 60,000ms 預設冷卻與 VirtualTimeScheduler(undefined, 59_999) 邊界內不重複發送（59,999ms 內僅 1 次、跨越 60,000ms 後第 2 次輸出）並精確斷言 strippedStderrLines 行數 [2, 2, 1, 2]；(b) 本地回傳 HTTP 429 觸發 http_429 告警後，於 SDK 60s 封鎖期內送出第 2 筆確認未發出第 2 條 HTTP 請求並改觸發 transport_or_ratelimited；(c) 指向關閉埠觸發 transport_or_ratelimited；(d) CLEAN_SENTRY_ENV 隔離子程序與所有 stderr/stdout 均不含 DSN secret 與請求原文，撤除監聽即變紅。"
  - id: T4
    covers: [M5]
    slice: S1
    negative: false
    check: "$0 真實 NestJS LocalOnly HTTP 整合測試：啟動含 SentryDebugController 與 @LocalOnly() 的測試應用，192.0.2.1 IP 被拒而 127.0.0.1 / ::1 / ::ffff:127.0.0.1 放行；確定性測試 Phase A（背景 403 先於探針 200 完成 afterSendEvent）與 Phase B（探針 200 先於背景 403 完成，且於探針 2 觀察者有效期間從接收端注入無關 recordBeforeSendDrop），驗證回傳必為 { success: true, httpStatus: 200, flushed: true, release, environment, serverName, message }、非空 eventId 且 probe.eventId === receivedProbeEnvelopeEventId，證明嚴格按 probeEventId 隔離。"
  - id: T5
    covers: [M5]
    slice: S1
    negative: true
    check: "$0 本地 Bun.serve 與生命週期負向測試矩陣：依序測 dsn_not_set、dsn_invalid、client_not_initialized、HTTP 403（reason='http_rejected', httpStatus=403，且 res403.eventId 與接收封包一致；隨後在 HTTP 200 探針發包進入接收端處理期間注入無關 recordBeforeSendDrop 不污染探針 200）、HTTP 429（reason='http_rejected', httpStatus=429）、關閉埠（reason='delivery_unconfirmed'）、beforeSend 回 null（reason='filtered_by_before_send'）與本地延遲超時（reason='flush_timeout', flushed=false）；全部非成功情境皆回 success:false 且附 message。"
  - id: T6
    covers: [M6]
    slice: S1
    negative: true
    check: "端到端結構過濾回歸測試（正面注入 + 負面剝除）：先斷言原始 Error 物件確實含敏感 Bearer token 與用戶文字，透過真實預載 Sentry.init（同時顯式傳入 SENTRY_TRACES_SAMPLE_RATE='0' 驗證被 instrument.ts 屏蔽且 stderr 打 warning）送至本地 Bun.serve；斷言接收端收妥之 JSON 封包無原始敏感字串與 user 文字，同時保留合法 exception 類名、release、environment、serverName、tag；驗證真實 preload sendSentryProbe() 命中 MISSING_ENV_FILE 之 beforeSend 過濾；並斷言 integrations 無 Dedupe / VercelAI 且 init options 無 tracesSampleRate / tracesSampler。"
  - id: T7
    covers: [M3]
    slice: S2
    negative: true
    check: "AnyExceptionFilter 漏報分支測試：分別觸發 (a) hostType='rpc'（驗證 originals[0..2] 皆為 oopsCode === 'GN11' 之 Oops.Panic.Config，僅 fatal 錯誤附帶 cause）與 (b) 以 4xx Oops 輸入觸發 response.status() 拋出具辨識性的 internalError（headersSent=false）落入 handleHttp 內部 catch，驗證 captureFatalException 收到確切 internalError 實例（絕非原 4xx 例外）且 stderr logger 收到異常；拿掉任一分支的上報呼叫必變紅。"
  - id: T8
    covers: [M3]
    slice: S2
    negative: true
    check: "AnyExceptionFilter 歸因與 4xx 排除測試：HTTP 500（request.user.uid）與 GraphQL Oops.Panic（僅透過 GqlExecutionContext 取 caller RequestContext userId，不讀 args[0] parent.user.uid）分別帶出正確 scope user.id；同組驗證 HTTP 與真實 GraphQL（realGqlHostWithParent）下 Oops(422)、Oops.Block(403)、HttpException(400) 與 NotFoundException(404) 全部不觸發 Sentry 上報。"
  - id: T9
    covers: [M4]
    slice: S2
    negative: true
    check: "TaskRegistryService.run 測試：任務拋出一般 Error 與超過 timeoutMs 觸發 abort 時，皆帶 task 與 reason tag 上報 Sentry；任務拋出 non-fatal Oops(422) 與 Oops.Block(403) 時不觸發 Sentry 上報。"
  - id: T10
    covers: [M4]
    slice: S2
    negative: true
    check: "lifecycle.ts Bun.spawn 真實子程序生命週期測試：(a) CLEAN_SENTRY_ENV 隔離下 EXIT_ON_ERROR=false 先觸發應忽略之 TypeError('callback is not a function') 與 'request closed' 斷言 0 事件（驗證 SDK 預設監聽已關閉），再連續觸發 2 次不同 uncaughtException 與 1 次 unhandledRejection 斷言 3 筆全送達，並測無 runApp() 純腳本崩潰仍上報與退出；(b) EXIT_ON_ERROR=true uncaughtException/unhandledRejection 分別在收到完整請求後以 exit 1/2 退出；(c) SIGTERM(0)、SIGUSR1(42) 保留正確退出碼並斷言 __APP_CLOSE_CALLED__ stdout（ref'd timer 不會使 42 變 0），且分別測 SIGTERM／SIGUSR1 下 app.close() 拋錯（內層 catch -> 0/42）與 getHttpServer() 拋錯（外層 .catch() -> exit 1）皆完成 flush；(d) hangForever 驗收 getArrivedRequestsCount() >= 1 與 elapsedMs >= 1500，並增補無其他保活事件源之純閒置 Bun 子程序以實際 fire-and-forget 形態 void exitWithSentryFlush(42, 180) 搭配永不 settle 之 client.flush，驗證 exitCode === 42 且 140 <= elapsedMs < 1500。"
slices:
  - id: S1
    phase: P1
    kind: core
    stage: Done
    merge_mode: auto
    impl_paths:
      - "nest/src/sentry/sentry-runtime.ts"
      - "instrument.ts"
      - "nest/src/sentry-debug/sentry-debug.controller.ts"
      - "nest/src/sentry-debug/sentry-debug.module.ts"
    condition: null
    depends_on: []
    note: "2 點：建立 sentry-runtime.ts 單一真理源（RxJS 分桶節流、std URL 預檢、單一進程錯誤接管入口、ref'd 有界 flush 與 Discriminated Union 探針）、重構 instrument.ts 無條件啟動決策入口、/sentry-debug 改為真回執並補齊 T1–T6。"
    tasks:
      - id: S1.1
        text: "實作 sentry-runtime.ts、接入 instrument.ts 與 /sentry-debug 真回執探針及 T1–T6 實線／子程序測試"
        points: 2
        requirements: [R1, R2, R5, R6]
        done: true
  - id: S2
    phase: P1
    kind: core
    stage: Done
    merge_mode: auto
    depends_on: [S1]
    impl_paths:
      - "nest/src/exceptions/error-descriptor.ts"
      - "nest/src/exceptions/any-exception.filter.ts"
      - "nest/src/task/task-registry.service.ts"
      - "nest/src/boot/lifecycle.ts"
    condition: null
    depends_on_notes: "依賴 S1 提供 captureFatalException、flushSentry 與 exitWithSentryFlush。"
    note: "2 點：將 AnyExceptionFilter 漏報分支與 user.id 歸因、TaskRegistryService 背景任務與 lifecycle 全 6 退出點接入 sentry-runtime 並補齊 T7–T10 回歸／子程序測試。"
    tasks:
      - id: S2.1
        text: "接入 AnyExceptionFilter、TaskRegistryService 與 lifecycle.ts 並完成 T7–T10 測試"
        points: 2
        requirements: [R3, R4, R6]
        done: true
destinations:
  - item: "ein / coordinator 補齊 mai-mcp 獨立 Sentry 專案與綁定 mini/triage、calo-voice 高優先告警規則、Org Webhook 訂閱清單盤查，以及 unee-ai-persona 24h 70% client_discard 原因核查"
    kind: 延后
    to: "task:EIN-SENTRY-CLOUD-CONFIG"
    detector: "Daniel 批准啟動並行對接或本規格 S1/S2 PR 開出時跟進結案"
  - item: "下游 6 服務升鎖滾版並於 STG 執行 curl /sentry-debug -> Sentry 實收 -> mini/triage 實接端到端閉環驗收（含盤查是否有外部腳本解析舊 /sentry-debug message 欄位）"
    kind: 验收
    to: "validation:LIBS-SPEC-003-E2E-STG"
    detector: "LIBS-SPEC-003 S1/S2 PR 合入 main 後，首個升鎖服務推上 STG 跑通真回執探針與 triage 接收"
  - item: "Daniel 至 Sentry Billing 後台確認帳號方案與欠費狀態（Sentry API 無法讀取 SaaS 帳務原文）"
    kind: 验收
    to: "validation:SENTRY-BILLING-OWNER-CHECK"
    detector: "Daniel 於 Sentry Billing 後台確認結算／方案狀態後回報或解除疑慮"
verdicts:
  - scope: all
    step: review
    status: FAIL
    condition: "解決 R1 審查提出之 A1–A6 與 N1 BLOCKER（並補齊 A7/A8 與 N2–N4）後方可重送複審。"
    sha: fa9205e9de42e3d4d6797a5f18562697408043d9
    reviewer: temporary-codex-review
    date: 2026-12-17
    src: "gh-review:7824428953"
    summary: "PR #147 R1 FAIL: 7 BLOCKERs (A1-A6, N1), 4 CORRECTIONs (A7, N2-N4), 1 DEFERRED (A8); S1/S2 stay Design convergence."
  - scope: all
    step: review
    status: FAIL
    condition: "依 Daniel 6 項當面拍板（#7124317b/#654427d9/#24cfb3fb/#ca7a64d4/#946c10f4/#0485499a）完成 A1–A5 與 N1–N4 修訂，直接實作 S1+S2 後連實碼於 PR #147 交 m1 審查。"
    sha: b262149f1886bebdfd40990e28d06b5698b9674b
    reviewer: temporary-codex-review
    date: 2026-12-18
    src: "gh-review:7824884701"
    summary: "PR #147 R2 FAIL: 4 Arch BLOCKERs (A1-A4), 2 Non-Arch BLOCKERs (N1-N2), 3 CORRECTIONs (A5, N3-N4); resolved via owner grilling #7124317b-#0485499a."
  - scope: all
    step: review
    status: FAIL
    condition: "依 Daniel Q1–Q4 裁決（#37ec9f55＋95ce37c0／#c6cc61ad／#f2cd7279／#92d497f0）完成 A1–A5、N1–N3 與 N5 修正並通過 CI 後重跑 1 輪 m1 複審。"
    sha: 6af800e1e6721a091e59c84eae2b64762fa17da3
    reviewer: temporary-codex-review
    date: 2026-12-18
    src: "gh-review:7839440543"
    summary: "PR #147 R3 FAIL: 4 Arch BLOCKERs (A1-A4), 3 Non-Arch BLOCKERs (N1-N3), 1 CORRECTION (N5), 3 DEFERRED (A5, A6, N4); Daniel ruled fixing A1-A5 + N1-N3 + N5 (A6/N4 remain deferred) and re-running m1 review."
  - scope: all
    step: review
    status: FAIL
    condition: "依 Daniel #d758b2e0 裁決強制靜態導入 @sentry/bun、統一 AnyExceptionFilter 6 分支至 shouldReportDescriptorToSentry/shouldReportExceptionToSentry、補齊 T2-T10 測試鑑別力與規格 N8 同步後重跑 m1 審查。"
    sha: 72aabc72c298c5ffc4d3feab0dd7bde6aff7ee7e
    reviewer: temporary-codex-review
    date: 2026-12-18
    src: "gh-review:7840771393"
    summary: "PR #147 R4 FAIL: A1 (AnyExceptionFilter 6 normal branches + error-descriptor.ts), A2 (@sentry/bun static vs dynamic ruled mandatory by Daniel #d758b2e0), N1-N3/N5 test discriminators, N8 spec alignment, plus N9 cleanup; legacy grpc dep cleanup deferred."
  - scope: all
    step: review
    status: FAIL
    condition: "依 Daniel Q1 (#e6d633f4) 與 Q2 (#0d7d596b) 裁決修完 R5 全數 BLOCKER（A1/A2/N1-N4/N7＋屏蔽 SENTRY_TRACES_SAMPLE_RATE＋A3 2xx helper），本機驗證與變異覆檢並過綠 CI 後直接合入投入 STG 驗收（免跑 R6）。"
    sha: a2359abab27e50a163cf6924c1de28a3a6c1c5c3
    reviewer: temporary-codex-review
    date: 2026-12-18
    src: "gh-review:7841420481"
    summary: "PR #147 R5 FAIL: A1 (SDK re-reads whitespace SENTRY_RELEASE when omitted), A2 (manual package.json parsing instead of Zod), N1 (mid-probe drop timing in T4/T5), N2 (top-level void exitWithSentryFlush in T10d), N3 (GraphQL 404 & SIGTERM close_throws), N4 (LOG_LEVEL/SENTRY_TRACES_SAMPLE_RATE env isolation), plus N7 comment sync & A3 2xx helper."
---

# LIBS-SPEC-003 · Sentry 錯誤上報框架契約：全入口約定捕獲、零配置元數據、退出必刷出與真回執連通探針

狀態：Accepting（S1＋S2 實作與 $0 本地測試完成，推上 PR #147 待 CI 與 `m1` 審查後接續 STG 端到端驗收）。涵蓋 `S1`（2 點）＋`S2`（2 點），共 4 點。

作者送審前自審紀錄（2026-12-18）：`problem`（XYP 根因、跨專案範圍與不採用局部補丁理由）已核對；`requirement`（R1–R6 全數覆蓋、4xx 排除與實體場景具名）已核對；`architecture`（`new URL()` 無洩漏 DSN、無條件啟動守衛、RxJS 節流與 stderr 模型、SDK vs lifecycle 雙捕獲邊界、Discriminated Union 探針、6 退出點牆鐘 flush、TypeScript 6.0.3 宣告編譯實跑）已核對。

## 現狀事實

| 事實 | 位置 | 基線 | probe |
| --- | --- | --- | --- |
| 空字串 env 遮蔽 release；外層 `if (SENTRY_DSN)` 繞過守衛且 `catch` 吞錯 | `instrument.ts#bootstrapTracing` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `instrument.ts:231-262, 378-382`；倉外實跑 `NODE_ENV=production SENTRY_REQUIRED=true` 缺 DSN 仍正常啟動（PR #147 R1） |
| `@sentry/core` `dsnFromString` 放行 `ftp://`／非數字 ID 且 `dsn.js` 解析失敗向 `stderr` 印出原文 | `@sentry/core@11.27.0#dsn` | `node_modules/.bun/@sentry+core@11.27.0` | PR #147 R1 實測 `dsnFromString=true`、`makeDsn=false` 且含合成憑證之 DSN 完整出現在 stderr |
| LogTape `getConsoleSink()` 將 `warning` / `error` 寫至 `stderr` 而非 `stdout` | `nest/src/logging/configure.ts#configureLogging` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `configure.ts:56-66` + LogTape `dist/sink.js:280-298` 實測進 stderr |
| `@sentry/core` 收到首次 `429` 後本地封鎖 60s，期間重發不走 HTTP 且 `afterSendEvent` 得 `{}` | `@sentry/core@11.27.0#Client` | `node_modules/.bun/@sentry+core@11.27.0` | PR #147 R1 實測 `transports/base.js:20-26`、`utils/ratelimit.js:76`；`beforeSend` 丟棄亦使 `flush()` 回 true |
| `/sentry-debug` 未等 flush 或送出回執即一律回 `success: true` | `nest/src/sentry-debug/sentry-debug.controller.ts#SentryDebugController` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `sentry-debug.controller.ts:40-59` |
| `AnyExceptionFilter` 誤接線 `rpc`、`handleHttp` 內部 `catch` 漏報且未附 `user.id` | `nest/src/exceptions/any-exception.filter.ts#AnyExceptionFilter` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `any-exception.filter.ts:167-174, 254-269, 379-381` + `ein` 台帳 `024` |
| `@Cron` / 背景任務逾時與失敗只寫 `logger.error` 不進 Sentry | `nest/src/task/task-registry.service.ts#TaskRegistryService` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `task-registry.service.ts:75-88` + `ein` 台帳 `021` |
| `lifecycle.ts` `EXIT_ON_ERROR=false` 第 2 次起框架不捕獲且 6 條退出出口缺牆鐘 flush（SDK 預設整合只捕首發） | `nest/src/boot/lifecycle.ts#runApp` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | 實讀 `lifecycle.ts:85-97, 116-128, 256-301`（9 處 `process.exit`）＋ R1 雙次異常反證 |
| 既有領域直接上報點維持不變（`GrpcExceptionFilter` 與 `LLM`） | `nest/src/exceptions/grpc-exception.filter.ts#captureFatalToSentry`、`features/llm/clients/llm.class.ts#logErrorEvent` | `origin/main@84f5498cc1b40264cd4d9906ea1f715750592e90` | `rg -n "captureException\|@sentry"`: `grpc-exception.filter.ts:117,124`、`llm.class.ts:1514` |

## 假設與讀寫盤點

| 類別 | 項目 | 狀態／驗證依據 | 失效時退路／風險 |
| --- | --- | --- | --- |
| 讀寫（已查） | 全倉 `@sentry` / `captureException` / `SENTRY_DSN` / `shouldReport*` 呼叫點涵蓋 11 個既有原始碼檔（`instrument.ts`、`sentry-structure.ts`、`error-descriptor.ts`、`any-exception.filter.ts`、`grpc-exception.filter.ts`、`lifecycle.ts`、`sentry-debug.controller.ts`、`sentry-debug.module.ts`、`bootstrap.ts`、`otel-trace.middleware.ts`、`llm.class.ts`），連同新接點 `task-registry.service.ts` 與新模組 `sentry-runtime.ts` 共 13 檔 | 已用 `rg` 列全核實行號 | 前述領域入口與 OTel 旗標讀取保持不變，其餘納入 `S1`/`S2` |
| 假設（已查） | `rxjs@^7.8.2` 已宣告於 `package.json` `peerDependencies:76` 與 `devDependencies:249` | 已實讀 `package.json:76, 249` | 不會觸發未宣告依賴告警 |
| 假設（已查） | `@sentry/bun` 為框架必選靜態依賴（Daniel `#d758b2e0` 裁決移除 `peerDependenciesMeta.optional`） | 已讀 `package.json`、`instrument.ts` 與 `sentry-runtime.ts` | 統一頂層 `import * as Sentry from '@sentry/bun'`；缺乏初始化時由 `SENTRY_REQUIRED=true` 或探針回 `client_not_initialized` 攔截 |
| 假設（未查） | 各下游消費倉 Docker image 執行目錄是否保留含 `name`/`version` 之 `package.json` | 尚未逐倉檢視所有 Dockerfile | `resolveSentryConfig` 將讀取 `package.json` 視為可選最終層 fallback；缺檔或讀取失敗靜默退回 `undefined` 並由啟動契約輸出 `SENTRY_RELEASE_MISSING` warning |

## 熵與債務表

| 債務／熵增來源 | 本規格處置 | 歸屬／去向 |
| --- | --- | --- |
| 空字串 env 遮蔽與 `SENTRY_DSN` 非法輸入洩漏 | `S1` 以 `normalizeEnvValue` + `new URL()` 根除（C1） | `nestjs-libs`（`S1` 清零） |
| 403/429 傳輸靜默吞錯與假陽性 `/sentry-debug` | `S1` 以 `afterSendEvent` + RxJS 分桶告警 + Discriminated Union 探針根除（C2/C4） | `nestjs-libs`（`S1` 清零） |
| 多重退出出口漏 flush 與 `EXIT_ON_ERROR=false` 第 2 次異常漏報 | `S2` 抽出 `exitWithSentryFlush` 統管全 6 處崩潰／關閉出口並接管多次異常（C1/C4） | `nestjs-libs`（`S2` 清零） |
| 領域側重複直呼 `Sentry.captureException`（`grpc-exception.filter.ts`、`llm.class.ts`） | 本次不擴範圍，列為後續結構收斂候選 | 留待後續技術債評估（現由 `captureException` 各自帶領域 scope） |
| 外部雲端配置與 6 服務升鎖驗證 | 明列 `## 去向`，不混入本倉 PR | `ein` / 各業務線 / Daniel Billing |

## 需求條目

<!-- spec-header:tables begin (generated: spec_header.py tables --write) -->

| Phase | Goal | Not in phase | Points | Status |
| --- | --- | --- | --- | --- |
| P1 | 在 nestjs-libs 固化五支柱 Sentry 框架契約並通過 $0 本地實線與子程序回歸測試 | Sentry SaaS 帳務方案與欠費狀態確認（Daniel 到後台檢查）；ein 雲端側補齊 mai-mcp 專案、calo-voice 告警規則與 Org Webhook 盤查；下游 6 服務升鎖滾版與 STG 端到端 /sentry-debug -> Sentry -> mini/triage 實測 | 4 | planned |

| ID | 需求 | Level | State／Phase | Revisit／Reason | 出處 | 誰做 | 場景 | 為什麼 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | env 解析必須忽略空字串與空白，依回退鏈解析 release/serverName/environment；以 stdlib new URL() 預檢 DSN（我方程式絕不輸出原文 DSN），並從 bootstrapTracing() 無條件進入啟動守衛（prod/stg 缺 DSN 或非法 DSN 於 SENTRY_REQUIRED=true 時重拋中斷；缺 release 僅 warning 永不 fatal） | Must | phase P1 | — | card #ab1258cc；#d24eeb83 (R1 A1/A2/N3)；#7124317b (選 B)；ein 62b58d58（mai-mcp SENTRY_RELEASE="" 遮蔽問題） | code | 新舊服務於 STG/Prod 啟動時 SENTRY_RELEASE="" 或僅設 GITHUB_SHA / package.json，或 SENTRY_DSN 格式非法、或部署環境缺 DSN 且開啟 SENTRY_REQUIRED=true | 目前 instrument.ts 使用 ?? 會被空字串遮蔽、外層 if (SENTRY_DSN) 繞過守衛，且需對常見誤填（ftp://、非數字 ID）先由 stdlib URL 預檢攔截 |
| R2 | Sentry HTTP 傳輸返回任何直接非 2xx（含 403/429/5xx）或傳輸／本地限流失敗（statusCode=undefined）時，必須透過 @sentry/core afterSendEvent 與 RxJS 分桶冷卻將脫敏告警寫至 stderr（零 DSN/PII；302 轉跳沿用 SDK 預設為 Out-of-Scope） | Must | phase P1 | — | card #ab1258cc；#d24eeb83 (R1 A3)；#654427d9 (選 B)；inbound d9e3e970 | code | Sentry SaaS 欠費拒收（403）、速率限制（429 含 SDK 60s 本地封鎖期）、服務端 5xx 或網路斷線無法送達 | 目前 SDK 內部吞掉非 2xx 與輸送失敗，Loki（採集 stderr）零紀錄導致線上失明；同時修正 429 60s 本地鎖與 stderr/stdout 模型 |
| R3 | AnyExceptionFilter 誤接線 rpc 與 handleHttp 內部 catch 分支必須上報 Sentry，HTTP/GraphQL fatal 路徑須自動附加 user.id（request.user.uid 或 RequestContext），且保留 4xx Oops/Block 與 4xx HttpException 不上報 | Must | phase P1 | — | ein 62b58d58（issues/024）；#d24eeb83 (R1 N2) | code | gRPC 微服務漏掛 GrpcExceptionFilter 落入 AnyExceptionFilter，或 HTTP filter 自身異常，或已登入請求觸發 500 | 目前該兩條分支漏報且 HTTP/GraphQL 5xx 缺少影響用戶歸因，迫使排障人員人工反查 Loki |
| R4 | TaskRegistryService 任務逾時與非預期失敗（非 4xx OopsError）必須上報 Sentry；instrument.ts 濾除 SDK OnUncaughtException/OnUnhandledRejection 並由框架單一監聽器統一接管（純腳本保留預設上報，runApp 套用忽略規則與全異常上報），全 6 處崩潰／關閉出口退出前經由 ref'd 牆鐘上限 helper await flushSentry(2000) 保留原退出碼 | Must | phase P1 | — | ein 62b58d58（issues/021）；#d24eeb83 (R1 A4/A6)；#24cfb3fb (選 A)；#ca7a64d4 (選 A) | code | @Cron 背景任務拋出異常或超時、進程連續遭遇多次未捕獲異常、被忽略之清理雜訊不誤報、或 SIGTERM/SIGUSR1 關閉成功／失敗 | 目前背景任務異常只打日誌、SDK 雙頭監聽洩漏已忽略雜訊且 .unref() 會使關閉退出碼 42 提前變 0 並丟失 flush |
| R5 | GET /sentry-debug（維持 @LocalOnly）必須回傳 Discriminated Union 型別之真實回執（含向下相容 message）：精確配對該次 probeEventId 之 beforeSend drop 與 afterSendEvent 回應，僅 flushed 且 2xx 時 success: true，未收妥回執不得偽稱 filtered_by_before_send | Must | phase P1 | — | card #ab1258cc；#d24eeb83 (R1 A5/A7/A8)；ein 62b58d58 | code | Ops 在 STG/Prod Pod 內執行 curl http://127.0.0.1:3000/sentry-debug 驗證 Sentry 連通性，同時存在其他併發異常或拒收／過濾情況 | beforeSend 丟棄或斷線時 SDK flush 仍回 true，必須嚴格區分 filtered_by_before_send、http_rejected、flush_timeout 與 delivery_unconfirmed |
| R6 | 所有改動必須維持 sentry-structure.ts 結構化零 PII 脫敏、保留移除 Dedupe 與禁設 tracesSampleRate，並不得改動既有 4xx Oops/Block/HttpException 不進 Sentry 之語義 | Must | phase P1 | — | instrument.ts:241-256；sentry-structure.ts:1-21；#d24eeb83 | code | 任何業務錯誤或含敏感訊息之 5xx 例外經過新接線路徑或探針事件 | 防止補齊上報盲區時破壞零 PII 安全邊界、造成告警噪音或重新引入 VercelAI 序列化錯誤 |

<!-- spec-header:tables end -->

## 判斷機制表

| 判斷事項 | 決策者 | 輸入（固定格式 / 開放文本） | 判斷機制 |
| --- | --- | --- | --- |
| 空字串 env 過濾與 `release` / `serverName` / `environment` 解析 | code | 固定鍵名環境變數與 `package.json` `{ name, version }` | 確定性 `trim()` + 順序回退鏈（`normalizeEnvValue`） |
| `SENTRY_DSN` 合法性預檢與啟動契約（含 `SENTRY_REQUIRED`） | code | `SENTRY_DSN` 字串、`environment`、`SENTRY_REQUIRED` | 標準庫 `new URL()` 無副作用結構檢驗 + 確定性規則表（不交 SDK 解析錯誤字串） |
| `@Cron` / HTTP / GraphQL / RPC 異常是否上報 Sentry | code | 例外實例型別（`OopsError` `isFatal()`、HTTP status descriptor） | 確定性契約：`Oops` 422 / `Oops.Block` 4xx / 4xx `HttpException` 排除；5xx 與未識別例外上報 |
| `afterSendEvent` 傳輸告警、本地 429 鎖窗與節流判定 | code | `TransportMakeRequestResponse.statusCode`（數字或 `undefined`）與事件桶 | 確定性狀態分類（非 `200..299` -> `http_<code >`，`undefined` -> `transport_or_ratelimited`）+ `rxjs` `groupBy`/`throttleTime` |
| `/sentry-debug` 探針狀態歸因與結果構建 | code | `probeEventId` 匹配之 `beforeSend` drop 紀錄、`afterSendEvent` `statusCode` 與 `flushSentry` 結果 | 確定性分流：先查 `filtered_by_before_send` -> 再查 `!flushed` -> 再核對 `200..299` `statusCode` -> 未收妥則為 `delivery_unconfirmed` |
