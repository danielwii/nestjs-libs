---
tpdd: 1
schema_version: 2
id: LIBS-SPEC-004
name: oops-i18n-error-localization
title: Oops 錯誤多語言兩層契約與 modx i18n 插件重構：無源語假設、有限錯誤碼集合、靜態目錄優先與內容指紋快取
keywords: [i18n, oops, modx, error-localization, default-target-locale, source-hash, async-cache-dedupe, any-exception-filter]
author:
  role: nestjs-libs/modx-maintainer
  session: m3/s-3b04f07b-9133-4cd0-9841-585315cf3d0c
mode: full
current_step: null
status: Proposal
proposal_stage: Design convergence
serves: 所有基於 nestjs-libs（Oops 錯誤架構）與 modx i18n 插件建構的服務（Calo、Unee 與未來專案），消除跨倉源語種衝突、漏翻、掛庫漏原文與跨請求串句。
priority:
  level: 1
  state: set
  set_by: Daniel
  matters: "框架內建中文 Oops 與專案混寫語種導致英文用戶看到中文、未知 500 繞過翻譯直接吐英文、共用錯誤碼（GN01/GN02/VALIDATION_ERROR/AI04）造成快取串句風險，且 Calo 與 modx 並存兩套分叉翻譯實作。"
  why_now: "Daniel 於 #7785d5dc 選 A 開設 modx-maintainer 專席承接 NESTLIBS-TASK-40，完成兩輪拍板（de666873 / b4dd75f1 / bb624cc3 / 5ec38b6a / #1c600f67 選 A），並於 #07647985 選 A（inbound:2a768d49）核定架構席 64da462b 的修訂方向與存量長碼 deprecated 棘輪清債（NESTLIBS-TASK-41）。"
  interrupts: false
  revisit: null
efforts:
  open: true
  note: "Design convergence R2：已依架構席 64da462b 與 Daniel #07647985 A 完成修訂（含 3 項架構阻擋與 5 項非架構細節），送回 nestjs-libs/architect 複核 S1 公開介面與相容性後再估點（Schema 預設未估）。"
depends_on:
  - ref: CALO-SPEC-122
    scope: "S0 (@app/utils/locale)"
    state: "Draft (#1066 @13bca6e1)"
decisions:
  - id: "#7785d5dc"
    kind: cited
    source: "card #7785d5dc A / inbound:3b830b67-060c-45b5-9b36-906d549ce7cd"
    decided_by: Daniel
  - id: "#1c600f67"
    kind: cited
    source: "card #1c600f67 A / inbound:c70d4efc-8b44-4d34-be60-989a1a063bdc"
    decided_by: Daniel
  - id: "#07647985"
    kind: cited
    source: "card #07647985 A / inbound:2a768d49-e060-4a68-870d-a1be9d107d90 + inbound:df140aff + inbound:be3cc05b"
    decided_by: Daniel
  - id: "inbound:de666873"
    kind: cited
    source: "inbound:de666873-fd44-4fb6-8719-8b8ac4261037 (不偵測語言、對外有限錯誤碼集合、內部錯照常走日誌與 Sentry)"
    decided_by: Daniel
  - id: "inbound:bb624cc3"
    kind: cited
    source: "inbound:bb624cc3-a55a-47fb-993d-4d663691e7db + inbound:5ec38b6a-2496-4701-8681-693cdc025eaa (維持 libs 契約層與 modx 插件層分工，沿用 modx 收斂)"
    decided_by: Daniel

problem:
  goal: "任何導入 nestjs-libs（Oops 錯誤架構）與 modx i18n 插件的服務，只需宣告沒傳語言時的預設目標語（defaultTargetLocale）與自己的靜態雙語錯誤表（顯式列舉有限錯誤集合，保留存量長碼並對新增碼啟用 8 位棘輪門禁），即可在 HTTP／GraphQL 出口將所有已登錄錯誤碼（12 個單一語意內建碼 1-to-1 靜態翻譯、3 個共用內建碼 GN01/GN02/AI04 核准通用文案優先且禁動態快取、未知 500 固定兜底）無源語假設地正確顯示為目標語；內部錯誤照常打日誌與進 Sentry，gRPC 內部契約不受影響。"
  xyp:
    surface_symptom_y: "各專案設定單一「預設源語言」、執行 `if (target === assumedSource) return raw` 直返捷徑，並用 CJK 字元正則猜源語言（如 modx main 與 PR #28）。"
    root_cause_x: "三種正交語言概念（原文寫的語種／無語言頭預設目標語／當次請求目標語）被混為一談，框架內建中文 Oops 與專案英文文案混寫，加上 0x0101GN01/0x0101GN02/0x0101VALIDATION_ERROR/0x0305AI04 同碼異文共用與未知 500 繞過翻譯，破壞了對外有限集不變量，且 Calo 未套用 modx 造成兩套實作分叉。"
    why_not_y:
      - "單靠 `if (target === defaultLocale) return raw` 遇混寫中文（如 libs GN09 或漏改產品文案）時，英文用戶仍直接看到中文。"
      - "靠字元正則猜語言對混合文字（如含中文產品名的英文錯句）必然誤判，寫入錯誤快取槽位。"
      - "將 DB/LLM 翻譯引擎塞進 nestjs-libs 會打破 libs（契約／攔截／純工具）與 modx（帶儲存與應用的插件）既有分層（Daniel bb624cc3 / 5ec38b6a）。"
  scope: |
    In-Scope:
      - S1（nestjs-libs）：保留 PR #156 的 Fetch Headers 讀取與去除 II18nService Prisma 耦合；私有化不可按碼動態快取清單（0x0101GN01、0x0101GN02、0x0101VALIDATION_ERROR、0x0305AI04）並僅匯出純判斷函式 `isCodeCacheableErrorKey(key)`；新增 optional `cacheableByCode`（僅能額外收緊為 false、絕不可解禁黑名單）；新增 `UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99'`（僅作內部翻譯鍵，非 wire code）；維持 gRPC 不翻譯、內部細節照常進日誌與 Sentry。
      - S2（modx registry/addons/i18n）：重構為無源語假設、無直返捷徑之新版 i18n 插件；L1 記憶體靜態目錄永遠優先查詢 → 未命中才檢 `isCodeCacheableErrorKey(key) && cacheableByCode !== false` → L2 `async-cache-dedupe` 併發合併與快取 → L3 Prisma `i18n_messages`（新增可空 `source_hash`）→ L4 Singleflight LLM 補譯與 fail-soft 保底；徹底移除 `detectLanguage` 正則與 `error-source.ts` 依賴；宣告最低相容 `nestjs-libs` 版本；附 CI 8 位錯誤碼只減不增棘輪門禁範本。
      - S3（calo-server）：保留產品雙語靜態錯誤表（含 150 個標記 `deprecated: true` 之存量長碼、不改 wire code）、工單 `translateTemplate(work_order.result.*)` 與契約鎖定 gRPC 原文，補套新版 modx i18n 插件並配套鎖版 `nestjs-libs`，驗收功能等價後移除重複自寫翻譯服務（266 行）；對齊 CALO-SPEC-122 的 `@app/utils/locale`（Phase 1）與 `zh-Hant` 靜態目錄（Phase 2）。
      - S4（unee-server）：配套鎖版升級新版 libs 與 modx 插件，移除硬寫死中文直返與正則，並評估遷移既有 AST 實掃之 1 處 `Oops.Block.NotFound`（0x0101GN02）與 8 處 `Oops.Validation`（0x0101GN01）。
    Out-of-Scope:
      - 內部服務間 gRPC 錯誤訊息翻譯（如 calo-server `proposal-refusal.ts` 8 處受契約鎖定字串）。
      - 存量 150 個 Calo 超長碼與 2 個 Unee 超長碼的 Wave 1 換碼與 Wave 2 客戶端雙收退場（已獨立立項 NESTLIBS-TASK-41）。
      - 一般 AI 對話輸出與非錯誤業務文案多語（歸 CALO-SPEC-122 Phase 1/2 與各產品線）。
      - 本規格不包含 PR 合併、發布、生產環境部署或變更 GitHub 帳單／Actions 額度設定。
    Costliest Mistake: |
      1) 在資料庫或 AI 服務同時故障（如 GN09 / AI01）時依賴 DB 查詢或即時翻譯，導致用戶在系統故障當下看到未翻譯原文甚至二次崩潰。
      2) 把「禁按碼動態快取」誤放在 L1 靜態目錄查詢之前，造成 `Oops.Block.NotFound`（0x0101GN02）核准通用英文文案倒退成中文原文。
      3) 誤以為「新 libs filter ＋ 舊插件」即可防串句，未配套鎖版啟用新版插件，導致舊插件忽略 hint 或先讀 DB 污染列而跨請求串句洩漏個資。

evidence:
  baselines:
    - repo: nestjs-libs
      ref: "main@3d4db5f"
    - repo: modx
      ref: "main@23ee41d"
    - repo: calo-server
      ref: "PR#1178@246c1d227a5edad26734c4f7e22b74ae4fdb99b6 (remote dev@d91b69cc)"
    - repo: unee-server
      ref: "remote dev@750eb686"
    - repo: unee-ai-persona
      ref: "remote dev@98e49235"
    - repo: calo-voice
      ref: "remote dev@c36de303"
    - repo: calo-agents
      ref: "remote dev@95d5bdfc"
    - repo: calo-contract
      ref: "CALO-SPEC-122 PR#1066@13bca6e1"
  notes: |
    - nestjs-libs `nest/src/exceptions/oops.ts:157-351`：內建全部 15 個 Oops 工廠（GN01–GN11、AI01/AI02/AI04/AI05）的 `userMessage` 全為中文；其中 `0x0305AI04`（`oops.ts:68-72, 279-280`）將 `length`／`content-filter`／`error` 同碼異文映射在同一錯誤碼；`any-exception.filter.ts:519` 之 `SysEnv.I18N_EXCEPTION_ENABLED` 預設 `false`；`:587` 以物件索引讀 `headers['x-locale']` 會遺失 GraphQL Fetch `Headers`。
    - nestjs-libs `nest/src/exceptions/any-exception.filter.ts:147,226-235,316`：未識別 500 異常統一回 `UNKNOWN_ERROR_PUBLIC_MESSAGE = 'Internal server error'`，與 `toErrorDescriptor` 映射異常（401/404 等）皆未經翻譯層。
    - nestjs-libs `nest/src/exceptions/oops-error.ts:51` 與 `oops.ts:61`：`getCombinedCode()` 為 `{errorCode}{oopsCode}` 直接字串拼接，僅檢查非空、未限制後段長度。
    - 架構席 `64da462b` 實掃 `ERROR_MESSAGES` TS AST：`calo-server` dev 共 105 個不同鍵中 **90 個**長於 8 位；`#1178@246c1d22` 為 **150/166 個**（含 `:619 READ_UNAVAILABLE`、`:809 PROPOSAL_MEMBER_ID_REQUIRED`、`0x0106DEVICE_NAME_TAKEN`、`0x0106IDEMPOTENCY_IN_PROGRESS`）；且 `calo-ios` `IdempotencyInProgressRetry.swift:29` 寫死 `code.hasSuffix("IDEMPOTENCY_IN_PROGRESS")`。gRPC 歷史碼 `VALIDATION_ERROR` 亦非 `GN01`（`libs grpc-exception.filter.ts:181-188`、`calo-contract d087efcd exceptions/grpc-error.ts:223-232`）。
    - `errors.0x0405GN99` 占用核查（架構席 `64da462b`）：五倉 dev、鎖定 libs/contract/core、libs 基線與 #156、modx 基線及 #28 皆未見靜態占用；`0x0405` 已是 `SYSTEM_INTERNAL_ERROR`。
    - 五倉 13:51Z 遠端 dev `src/**/*.ts`（排除 `*.spec.ts`/`*.test.ts`）TS AST 直接呼叫 `Oops.Validation` / `Oops.Block.NotFound` 數（含 CLI 等，非線上流量）：`unee-server@750eb686` **8/1**、`unee-ai-persona@98e49235` **20/0**、`calo-voice@c36de303` **0/0**、`calo-server@d91b69cc` **14/7**、`calo-agents@95d5bdfc` **19/0**。其中 `unee-ai-persona`／`calo-agents` 為 gRPC 啟動、`calo-voice` 為 `cli.runApp`，三者未見直接 i18n provider。
    - 既有消費面相容性（架構席 `64da462b`）：`II18nService` 移除 `prisma` 對三個舊實作可賦給新介面，但反向賦值 `TS2741`、讀 `.prisma` `TS2339`（五倉未見讀者）；`#156@aa289b35` `any-exception.filter.spec.ts:718-720` 的 `errorSourceLocale` 若拿掉會 `TS2353`；`unee-server` `i18n.service.ts:696-727`、`controller:66` 回傳巢狀物件而非平面表；`calo-server` 服務檔實為 **266 行**，工單 `result-text.ts:400-423` 依賴 `translateTemplate(work_order.result.*)`（委派 `translateErrorMessage :218-232`，`#1178` 回歸 `:356-382`）。
    - 三倉依賴實查：`modx`、`calo-server`、`unee-server` 的 `package.json` 皆已安裝 `async-cache-dedupe: ^3.4.0`；`modx` 的 redis/weatherapi/flight 插件已使用該套件。
    - 與 `calo:output-designer` 對齊回覆（`4b82264a`）：`CALO-SPEC-122` Phase 1（`#1066 @13bca6e1`）提供 `@app/utils/locale` `canonicalizeLocaleTag`（刻意拒收裸 `'zh'`／`en_US`、補齊 5 個中文區書寫體）；`zh-Hant` 靜態錯誤目錄已移至 Phase 2（`CALO-LANGUAGE-PHASE2-PASSTHROUGH-COPY`），要求維持 `en`/`zh-Hans`/`zh-Hant` 三套獨立目錄。
    - 存量超長碼本地樣本分桶（已立項 `NESTLIBS-TASK-41`）：Unee 正式碼僅 2 處（`VALIDATION_ERROR`、`DeviceCommandFailed`）；Calo 本地 51 條樣本對 `calo-ios` 實掃為 40 純展示／11 iOS 綁定。

alternatives: |
  已查過之業界與本倉現成做法（依 seat-sop #19 預設禁止自寫通用機制）：
  - **目標語正規化**：直接復用平台內建 `Intl.Locale` 與 `CALO-SPEC-122` S0 規劃之 `@app/utils/locale`（`canonicalizeLocaleTag`）；若日後需多語系權重協商再評估 `@formatjs/intl-localematcher`。不自寫標籤解析器。
  - **記憶體快取＋併發去重（Singleflight）**：直接復用 `modx`/`calo-server`/`unee-server` 三倉已安裝的 `async-cache-dedupe@^3.4.0`（對齊 Go `singleflight` 語義），淘汰 `modx` 與 `calo-server` 兩份各自手寫的 `Map` 鎖與 60s TTL 邏輯。
  - **原文指紋雜湊**：直接用 Node/Bun 內建 `node:crypto` `createHash('sha256')`，不裝額外套件。
  - **存量命名債務收斂**：採業界標準「棄用標記（deprecation）＋基準清單棘輪（ratchet）＋客戶端雙收（Expand-and-Contract）」，獨立追蹤於 `NESTLIBS-TASK-41`；不於本輪強改 150 個既有 wire code，也不讓新模組繼續新增超長碼。
  - **參數化訊息**：固定文案沿用 `calo-server` 既有的平面靜態目錄結構；若錯誤訊息含動態變數／複數，採用業界標準 `intl-messageformat`（ICU MessageFormat），不手寫佔位符替換。
  - **不採用 `i18next` / `@formatjs/intl` 整套框架**：本規格僅涵蓋伺服器端「有限錯誤集合對照＋表外 LLM 補譯快取」，引入整套前端 i18n runtime 與抽提 CLI 反而增加 bundle 與概念冗餘；僅需在 CI 加靜態覆蓋與 8 位棘輪門禁（復用 `calo-server#1178` 模式）。
  - **不將翻譯引擎收進 `nestjs-libs`**：依 Daniel 拍板（`bb624cc3` / `5ec38b6a`），`nestjs-libs` 維持契約／攔截／純工具層，帶 DB 與快取的翻譯引擎留在 `modx` 插件層；不保留 PR #28 的 `error-source.ts` 單一源語假設方案。

design: |
  ### 消費者鏈（Consumer Chain）
  ```text
  終端用戶（HTTP / GraphQL 客戶端）
  ← 對外錯誤回應（HTTP JSON body.message / GraphQL GraphQLError.message & extensions）
  ← 協議邊界攔截層（nestjs-libs AnyExceptionFilter：僅 HTTP/GraphQL 翻譯；gRPC 原樣保留；內部明細照常進 Logger/Sentry）
  ← 翻譯契約介面（nestjs-libs II18nService.translateErrorMessage + 單一純判斷函式 isCodeCacheableErrorKey）
  ← 翻譯引擎插件（modx registry/addons/i18n I18nService：L1 靜態目錄永遠最先 → 禁動態快取守衛 → L2 async-cache-dedupe → L3 Prisma source_hash → L4 Singleflight LLM）
  ← 原始生產者（Oops 15 個內建工廠：12 個單義碼 + 3 個共用碼 GN01/GN02/AI04 / 業務 OopsError（存量長碼標 deprecated，新增強制 8 位）/ 未知 500 兜底 UNKNOWN_ERROR_I18N_KEY）
  ```

  ### 鍵空間與有限集不變量（對齊架構席 `64da462b` A2 與 Daniel `#07647985 A`）
  - **執行期查詢鍵（非 8 位長度白名單）**：`AnyExceptionFilter` 接受既有 `OopsError.getCombinedCode()` 產生之任意非空 `errors.<combinedCode>`，完整保留既有 `code`、`businessCode`、gRPC 契約碼（如 `VALIDATION_ERROR`）與 Calo 存量 150 個超長鍵（如 `0x0106DEVICE_NAME_TAKEN`、`0x0106IDEMPOTENCY_IN_PROGRESS`、`READ_UNAVAILABLE`、`PROPOSAL_MEMBER_ID_REQUIRED`）。不截短、不改線上協議，亦不對表外未知鍵放寬自動補譯。
  - **「對外有限集合」權威**：由各服務 `staticCatalog` 顯式列舉定義；表外動態補譯僅限 `isCodeCacheableErrorKey(key) === true` 且非 `cacheableByCode: false` 之鍵。
  - **CI 8 位命名棘輪門禁（Ratchet，零執行期破壞）**：新增錯誤碼一律強制 8 位唯一出處格式（`^0x[0-9A-Fa-f]{4}[A-Z0-9]{4}$`）；既有超長碼顯式標記 `deprecated: true` 鎖進只減不增名單，CI 測試攔截任何新增超長碼；後續 Wave 1／Wave 2 清債追蹤於 `NESTLIBS-TASK-41`。

  ### 核心介面宣告（TypeScript，Zero `any`，附 source / consumer / degrade）
  ```ts
  // nestjs-libs: nest/src/common/i18n.interface.ts

  /**
   * 私有不可變之「禁止按錯誤碼讀寫動態快取」鍵清單（不對外匯出可變 Set，消除雙頭權威）。
   * 涵蓋同碼異文共用鍵：
   * - errors.0x0101GN01 (Oops.Validation)
   * - errors.0x0101GN02 (Oops.Block.NotFound)
   * - errors.0x0101VALIDATION_ERROR (gRPC 歷史校驗碼)
   * - errors.0x0305AI04 (oops.ts:68-72,279-280: length / content-filter / error 同碼異文)
   */
  const NON_CODE_CACHEABLE_ERROR_KEYS: ReadonlySet<string> = new Set([
    'errors.0x0101GN01',
    'errors.0x0101GN02',
    'errors.0x0101VALIDATION_ERROR',
    'errors.0x0305AI04',
  ]);

  /**
   * 單一權威純判斷函式：某錯誤鍵是否允許按單一錯誤碼讀寫 L2/L3/L4 動態翻譯快取。
   * 注意：僅控制 L2/L3/L4 動態快取／併發合併／LLM 補譯與寫庫，絕不阻擋 L1 已核准靜態目錄查詢！
   * source: libs 私有不可變清單 NON_CODE_CACHEABLE_ERROR_KEYS
   * consumer: AnyExceptionFilter 與新版 modx I18nService
   * degrade: 回傳 false 時呼叫端在 L1 靜態目錄未命中後直接回傳 sourceMessage
   */
  export function isCodeCacheableErrorKey(key: string): boolean {
    return !NON_CODE_CACHEABLE_ERROR_KEYS.has(key);
  }

  /**
   * 系統未知 500 錯誤兜底之內部穩定翻譯鍵（對應 UNKNOWN_ERROR_PUBLIC_MESSAGE）。
   * 僅作翻譯鍵使用，非新增 wire code（HTTP 保持 500 + { statusCode, message }，
   * GraphQL 保持 code=0x0405 / httpStatus=500）。五倉 dev 與基線已核查無 GN99 靜態占用。
   * source: AnyExceptionFilter 未知異常分支（原始異常僅進 Logger 與 Sentry）
   * consumer: AnyExceptionFilter 呼叫 II18nService.translateErrorMessage & 各服務靜態目錄
   * degrade: 翻譯關閉、未註冊、拋錯或回傳空值時一律回退 UNKNOWN_ERROR_PUBLIC_MESSAGE
   */
  export const UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99';

  export interface ErrorTranslationRequest {
    /**
     * 穩定錯誤鍵，接受任意非空 `errors.<combinedCode>` 或 UNKNOWN_ERROR_I18N_KEY（不做 8 位長度拒收）。
     * source: AnyExceptionFilter 從 OopsError.getCombinedCode() 或未知 500 常量產生
     * consumer: I18nService L1 靜態目錄 / L2 async-cache-dedupe / L3 DB 查詢
     * degrade: 空鍵或非字串直接回退 sourceMessage
     */
    key: string;
    /**
     * 呼叫點提供之可展示原文（不假設為中文或英文）。
     * source: OopsError.userMessage 或 UNKNOWN_ERROR_PUBLIC_MESSAGE
     * consumer: L3 source_hash 計算、L4 LLM 補譯輸入、降級最終回退值
     * degrade: 永不回傳空字串；空值由邊界守衛攔截
     */
    sourceMessage: string;
    /**
     * 請求端語言標籤（原始 HTTP/GraphQL 標頭或 request.user.preferredLocale）。
     * source: AnyExceptionFilter.getLocaleFromRequest（含 Fetch Headers 支援）
     * consumer: I18nService 經 canonicalizeLocaleTag 與 defaultTargetLocale 協商
     * degrade: null / undefined / 非法標籤 / 裸 'zh' 依過渡規則退回 defaultTargetLocale
     */
    targetLanguage?: string | null;
    /**
     * 可選的額外收緊提示，僅控制 L2/L3/L4 動態補譯快取（不擋 L1 核准靜態目錄）。
     * 只能收緊為 false；缺省或顯式傳 true 絕不可推翻 isCodeCacheableErrorKey(key) === false。
     * 實際條件：allowDynamicCodeCache = isCodeCacheableErrorKey(key) && cacheableByCode !== false
     * source: AnyExceptionFilter 或呼叫端按動態參數風險傳入 false
     * consumer: 新版 modx I18nService（僅在 L1 靜態目錄未命中後生效）
     * degrade: 舊版插件會忽略此欄位，故防串句須靠 libs＋新版插件配套鎖版啟用
     */
    cacheableByCode?: boolean;
  }

  export interface II18nService {
    /**
     * 讀取指定目標語之訊息結構。
     * 注意：不承諾所有既有舊實作皆為平面表（例：unee-server:696-727、controller:66 回傳巢狀物件）。
     * source: 各服務之 I18nService 實作
     * consumer: 相容既有呼叫方與管理後台
     * degrade: DB 異常時仍回傳 L1 記憶體靜態表內容
     */
    getMessagesByLocale(locale: string): Promise<Record<string, unknown>>;

    /**
     * 無源語假設、無直返捷徑之錯誤文案翻譯主入口。
     * 不再要求暴露 Prisma delegates（屬公開型別破壞：反向賦值 TS2741、讀 .prisma TS2339；五倉已核無讀者）。
     * source: AnyExceptionFilter（HTTP / GraphQL 出口）
     * consumer: 對外錯誤回應 message 欄位
     * degrade: 任何異常（DB 斷線、LLM 失敗、逾時）皆 fail-soft 回傳 sourceMessage，絕不二次拋錯
     */
    translateErrorMessage(options: ErrorTranslationRequest): Promise<string>;
  }

  // modx: registry/addons/i18n/files/src/common/i18n/error-catalog.interface.ts
  export type StaticErrorCatalogEntry = {
    /** 穩定錯誤鍵，如 `errors.0x0401GN09` 或標記 deprecated 之存量長碼 */
    key: string;
    /** 目標語閉集對照表（例如 { en: '...', 'zh-Hans': '...', 'zh-Hant'?: '...' }） */
    messages: Readonly<Record<string, string>>;
    /**
     * 存量超長碼棄用標記（搭配 CI 只減不增棘輪名單）。
     * true 時執行期照常於 L1 查詢，但禁止新增未在基線內之超長鍵。
     */
    deprecated?: boolean;
  };

  export interface I18nPluginConfig {
    /**
     * 無請求語言頭時之預設目標語（僅作目標語兜底，絕不作為原文語種假設）。
     * source: 服務 env `I18N_DEFAULT_LOCALE`（如 'en' 或 'zh-Hans'）
     * consumer: resolveTargetLocale
     * degrade: 啟動期 Fail-Fast 校驗必為已啟用之合法目標語
     */
    defaultTargetLocale: string;
    /**
     * 啟用之閉集靜態目錄語系（例：['en', 'zh-Hans'] 或 ['en', 'zh-Hans', 'zh-Hant']）。
     * source: 專案設定檔（user-files）
     * consumer: L1 靜態表載入與三語投影
     * degrade: 未知目標語退回 defaultTargetLocale
     */
    enabledLocales: readonly string[];
    /**
     * 隨程式碼打包的記憶體靜態錯誤目錄（涵蓋框架 12 個單義碼＋經人工核准通用文案之共用碼＋未知 500 兜底＋產品有限碼）。
     * source: 專案 `src/common/i18n/error-messages.ts` + 框架預設種子
     * consumer: I18nService L1 零 I/O 查詢（永遠優先執行）
     * degrade: 找不到時先檢查 allowDynamicCodeCache，可快取者才記 `catalog_miss` 並進 L2/L3/L4
     */
    staticCatalog: readonly StaticErrorCatalogEntry[];
  }
  ```

  ### 內部偽碼與分層執行順序（modx `I18nService.translateErrorMessage`）
  ```text
  1. resolveTargetLocale(req.targetLanguage):
     - 若為裸 'zh'（過渡期相容 CALO-SPEC-122 S1b 前之存量）：顯式依服務過渡策略處理並記告警；其餘走 @app/utils/locale canonicalizeLocaleTag。
     - 投影至 enabledLocales（複用 calo-contract resolveDisplayLocale 或 modx 閉集投影）；未命中則退回 defaultTargetLocale。
     - 【關鍵不變量】：絕不執行 `if (resolvedLocale === sourceLocale) return sourceMessage` 直返捷徑！
  2. L1 記憶體靜態目錄查詢（永遠最先查！0 DB、0 模型、掛庫亦生效）：
     hit = staticMap.get(resolvedLocale)?.get(req.key)
     if hit: return hit
     // 例如 Calo #1178 已核准之 errors.0x0101GN02 通用文案「The requested resource was not found.」/「请求的内容不存在」在此命中，不會倒退回「Calendar event不存在」！
  3. 動態補譯快取守衛（單一權威，僅在 L1 未命中後阻擋 L2/L3/L4 讀寫）：
     allowDynamicCodeCache = isCodeCacheableErrorKey(req.key) && req.cacheableByCode !== false
     if !allowDynamicCodeCache:
       return req.sourceMessage  // 禁止進 L2/L3 DB、singleflight、L4 LLM 或寫庫（即使 DB 已有舊污染列也絕不讀取！）
  4. 記結構化告警 fallback/catalog_miss { key, locale: resolvedLocale }（低基數錯誤鍵，不含原文與個資）
  5. 若未配置 I18N_TRANSLATION_MODEL：return req.sourceMessage
  6. sourceHash = createHash('sha256').update(req.sourceMessage).digest('hex').slice(0, 16)
     cacheKey = `${req.key}:${resolvedLocale}:${sourceHash}`
  7. L2/L3/L4 透過 async-cache-dedupe（內建 TTL + Singleflight 併發合併）：
     - 先查 Prisma `i18nMessage.findUnique({ where: { key_languageCode: { key: req.key, languageCode: resolvedLocale } } })`
     - 僅當 `row.sourceHash === sourceHash && row.content` 時命中回傳（舊列 `sourceHash === null` 視為需重翻或回退 req.sourceMessage）
     - 未命中則呼叫 LLM 補譯（帶逾時上限，如 3000ms；失敗即 catch 記 warn 並回退 req.sourceMessage）
     - 成功寫回 Prisma（upsert `i18nTranslationKey` + `i18nMessage` 並記錄 `sourceHash` 與 `isAIGenerated: true`，不覆蓋人工 `isAIGenerated: false` 列）
  ```

  ### AI Context Engineering（L4 表外長尾 LLM 補譯 Prompt 契約）
  - **觸發條件與決策**：僅在 L1 靜態表未命中、`allowDynamicCodeCache === true`、且 L2/L3 無匹配 `sourceHash` 時觸發；模型唯一決策是「將輸入錯誤文案準確譯為指定目標語」。
  - **Context Slot 盤點**：
    - `targetLocale`（source: 協商後固定標籤；epistemic: observed；authority: executable truth；lifetime: turn）
    - `key`（source: 錯誤鍵；epistemic: observed；authority: descriptive context；lifetime: turn）
    - `sourceMessage`（source: 呼叫點原文；epistemic: observed；authority: descriptive context；lifetime: turn）
    - （刻意**不傳**「sourceLanguage」猜測欄位、**不傳**用戶請求標頭或個資、**不傳**現在時間錨點）
  - **Prompt 注意力與維護註釋分離**：
    - 模型可見指令只留當次生成可執行的要求：「將下列錯誤提示準確翻譯為 `{targetLocaleDisplayName}`；若原文已是該語言則維持自然表達且不可改意；完整保留所有 `{placeholder}` 佔位符；只輸出譯文，不加引號或解釋。」
    - 維護緣由（為何不假設源語言、為何不傳用戶資訊、下游將以 `sourceHash` 快取且人工目錄會覆蓋）只留在程式碼註釋，不塞入模型 Prompt。
  - **輸出邊界校驗**：譯文去除前後多餘空白與引號；若為空或遺失原 `{placeholder}` 集合，視同翻譯失敗 fail-soft 回退 `sourceMessage` 且不寫入快取。

  ### 協議語義、鎖版升級與回滾順序（Deployment Ordering & Rollback）
  - **gRPC**：完全不經過錯誤翻譯，維持原 `GrpcExceptionFilter` 與 `x-oops-error-bin` 傳播契約。
  - **HTTP / GraphQL**：只替換對外展示 `message`（及 GraphQL `extensions.userMessage` 保持一致），不更動 HTTP 狀態碼／GraphQL `code`／`httpStatus`、`internalDetails` 與 Sentry 上報條件；保留 `toErrorDescriptor`、HTTP filter 自身失敗兜底、`ws` 與同步 RPC 分支。
  - **混跑風險誠實邊界**：舊版 `unee-server`（`i18n.service.ts:475-519`）與舊版 `modx@23ee41d`（`:492-524`）會忽略 `cacheableByCode` 提示（`zh-Hans` 直回英文 `Internal server error`，`en` 仍按 key 合併與落庫）；舊版 `calo-server`（`:173-190`）會先讀按碼 DB 才查排除表。因此**「新 `libs` filter ＋ 舊插件」僅能保證呼叫不崩潰，絕不可宣稱已防串句或已翻譯未知 500**。
  - **正式鎖版啟用順序**：
    1. **S1（`nestjs-libs`）**：匯出 `isCodeCacheableErrorKey`、`UNKNOWN_ERROR_I18N_KEY` 與 optional `cacheableByCode`；移除 `II18nService.prisma`（遷移說明：`TS2741`/`TS2339`；同步更新 `#156@aa289b35` `any-exception.filter.spec.ts:718-720, 745-751` 移除 `errorSourceLocale`）。
    2. **S2（`modx`）**：宣告最低相容 `nestjs-libs` 版本（因直接 import `isCodeCacheableErrorKey` 與 `UNKNOWN_ERROR_I18N_KEY`）；Prisma `i18n_messages` 新增可空 `source_hash String? @map("source_hash")`；移除 `detectLanguage` 與 `error-source.ts`。
    3. **S3（`calo-server`）與 S4（`unee-server`）**：透過各服務既有鎖版機制，**將新版 `nestjs-libs` 與對應新版 `modx` 插件配套升級啟用**。`calo-server` 保留 `ERROR_MESSAGES`（存量 150 個長碼標記 `deprecated: true`）與工單 `translateTemplate(work_order.result.*)` 單次插值入口（勿套錯誤碼限制），驗收功能等價後拆除舊 266 行 `I18nService`。
  - **回滾方式**：線上緊急止血設 `I18N_EXCEPTION_ENABLED=false`（立即退回原始提示且不中斷服務）；完整回滾須同步回退服務鎖定之 `libs` 與 `modx` 插件版本（可空 `source_hash` 欄位保留於 DB，無須破壞性 schema 回滾）。

architecture_review:
  readers_writers:
    - target: "nestjs-libs: nest/src/common/i18n.interface.ts"
      role: writer
      impact: "移除 prisma delegate 要求；私有化不可變清單並僅匯出 isCodeCacheableErrorKey(key)；新增 UNKNOWN_ERROR_I18N_KEY 與只能收緊之 optional cacheableByCode"
    - target: "nestjs-libs: nest/src/exceptions/any-exception.filter.ts"
      role: writer
      impact: "保留 Fetch Headers 讀取；未知 500 固定兜底接翻譯鍵（非 wire code）；傳遞 cacheableByCode；保留 descriptor/ws/sync-RPC/HTTP 自毀兜底、gRPC 不翻譯與 Sentry/日誌不變"
    - target: "nestjs-libs: nest/src/exceptions/any-exception.filter.spec.ts"
      role: writer
      impact: "承接 #156@aa289b35 時移除 :718-720 errorSourceLocale（防 TS2353）並更新 :745-751 精準參數斷言"
    - target: "modx: registry/addons/i18n/files/prisma/schema/i18n.prisma"
      role: writer
      impact: "i18n_messages 新增可空 source_hash 欄位（維持既有 @@unique([key, languageCode]) 與外鍵不變）"
    - target: "modx: registry/addons/i18n/files/src/generic/i18n/i18n.service.ts"
      role: writer
      impact: "移除 detectLanguage 與直返捷徑；L1 靜態目錄最先查詢 → 禁動態快取守衛（isCodeCacheableErrorKey && cacheableByCode !== false）→ L2 async-cache-dedupe → L3 DB sourceHash → L4 Singleflight LLM"
    - target: "modx: registry/addons/i18n/addon.config.ts"
      role: writer
      impact: "宣告 async-cache-dedupe 與最低相容 nestjs-libs 版本，新增靜態錯誤目錄 user-files 範本（含 deprecated 與 8 位棘輪門禁範本）"
    - target: "calo-server: src/infrastructure/i18n/i18n.service.ts & error-messages.ts"
      role: writer
      impact: "S3 配套鎖版補套新版 modx 插件並驗證功能等價後拆除舊 266 行自寫服務；保留 ERROR_MESSAGES（150 個長碼標 deprecated）、translateTemplate(work_order.result.*) 與 proposal-refusal.ts"
    - target: "unee-server: src/generic/i18n/i18n.service.ts"
      role: writer
      impact: "S4 配套鎖版升級，消除中文直返與正則，保留既有巢狀 getMessagesByLocale 行為，評估遷移 AST 實掃 1 處 NotFound 與 8 處 Validation"
  notes: |
    - CFT-01 / DEF-02：目標語在入境邊界即由 canonicalizeLocaleTag 與 defaultTargetLocale 正規化，未知標籤不拋錯也不猜測語種。
    - DEF-01 / DEF-09：L1 靜態目錄永遠最先查詢，保證掛庫／掛 AI 時 12 個單義內建碼、已核准通用文案之共用碼與 UNKNOWN_ERROR_I18N_KEY 仍輸出目標語；表外 LLM 翻譯僅作長尾補位且記 catalog_miss 告警。
    - 既有 Prisma 唯一鍵 `@@unique([key, languageCode])` 保留不變：因不允許同碼異文進入動態快取，同碼改字時更新 `source_hash` 覆蓋舊 AI 譯文（保留人工 `isAIGenerated: false` 列權威）。

phases:
  - id: P1
    goal: "完成兩層契約與插件改造（nestjs-libs S1 + modx S2），並以離線故障注入、混合版本邊界測試與 8 位棘輪門禁驗證無源語假設與 3 破口收口。"
    not_in_phase:
      - "calo-server 與 unee-server 實際補套升級（見 P2）"
      - "存量超長碼（Calo 150／Unee 2）Wave 1 換碼與 Wave 2 客戶端雙收退場（見 NESTLIBS-TASK-41）"
      - "CALO-SPEC-122 Phase 2 繁體產品文案編寫"
      - "GitHub Billing & plans 帳單修復與 modx 遠端 CI 重跑"
    status: planned
  - id: P2
    goal: "完成 calo-server 配套鎖版補套 modx 插件收斂重複實作（S3）與 unee-server 升級及 GN01/GN02 清債評估（S4）。"
    not_in_phase:
      - "gRPC 內部契約翻譯"
      - "一般 AI 對話與非錯誤業務文案"
    status: planned

requirements:
  - id: R1
    text: "取消錯誤原文源語言假設與 `if (target === source) return raw` 直返捷徑；`I18N_DEFAULT_LOCALE` 僅作為無請求語言頭時之預設目標語，任何目標語（含 en）皆一律先走 L1 靜態目錄查詢流程。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:46892b82, 7a07c1c3, de666873"
    who: code
    scenario: "英文用戶請求遇見 nestjs-libs 內建中文 Oops.Panic.Database (0x0401GN09) 或產品漏改的中文錯句，發生於每次混寫錯誤觸發時。"
    why: "原本直返捷徑把假設源語當成目標語，導致混寫或漏寫直接洩漏錯誤語種給終端用戶。"
  - id: R2
    text: "維持 nestjs-libs（契約、攔截、純工具）與 modx（帶儲存與快取之 i18n 插件實作）兩層分工；II18nService 移除 Prisma delegate 要求（列公開型別破壞 TS2741/TS2339 遷移說明，且不承諾所有舊 getMessagesByLocale 為平面表），翻譯引擎不得塞進 nestjs-libs。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:bb624cc3, 5ec38b6a + architect 64da462b"
    who: code
    scenario: "Calo、Unee 與未來專案引用同一份 libs 與 modx 插件，不因 libs 強綁 Prisma 而無法單測或迫使消費倉另寫一套。"
    why: "保護既有分層邊界，讓無 DB 的單測與自訂儲存仍可消費 libs 契約。"
  - id: R3
    text: "執行順序固定為：目標語正規化 → L1 記憶體靜態目錄永遠最先命中（12 個單義內建碼 1-to-1 + 已核准通用文案之共用碼 + UNKNOWN_ERROR_I18N_KEY）→ 未命中才檢 `isCodeCacheableErrorKey(key) && cacheableByCode !== false` → 可動態快取之表外鍵改用 async-cache-dedupe 與 Prisma `source_hash`（sha256 前 16 hex）補譯快取，徹底移除 detectLanguage 字元正則。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:de666873, b4dd75f1 + architect 64da462b A1/A3"
    who: code
    scenario: "資料庫離線（GN09）或 AI 模型故障（AI01）當下用戶觸發報錯；產品改寫某錯誤碼文案但不改碼；以及 Oops.Block.NotFound（0x0101GN02）命中 Calo 核准之通用英文文案。"
    why: "系統故障時 DB 與 LLM 同時不可用，必須靠 L1 靜態表永遠最先保底；先攔禁快取再查 L1 會造成既有英文提示倒退。"
  - id: R4
    text: "AnyExceptionFilter 保留 Fetch Headers x-locale 讀取（PR #156），並將系統未知 500 固定兜底（UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99'，僅作內部翻譯鍵、非 wire code）接入翻譯層與靜態目錄；HTTP 維持 500 + {statusCode,message}、GraphQL 維持 message===extensions.userMessage 且 code=0x0405/httpStatus=500，保留 toErrorDescriptor、HTTP filter 自身失敗兜底、ws 與同步 RPC 分支，內部細節照常進 Logger 與 Sentry。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel #1c600f67 A / inbound:c70d4efc + PR #156 + architect 64da462b N1"
    who: code
    scenario: "GraphQL Fetch 請求帶 X-Locale，或中文／繁體用戶觸發未捕捉的未知 500 異常，或翻譯服務拋錯／回傳空值時。"
    why: "堵住現有 GraphQL Fetch 漏讀語言頭與未知 500 繞過翻譯直接吐英文 Internal server error 的破口，且不破壞既有協議欄位。"
  - id: R5
    text: "libs 私有化不可變清單（涵蓋 0x0101GN01、0x0101GN02、0x0101VALIDATION_ERROR、0x0305AI04），僅匯出純判斷函式 `isCodeCacheableErrorKey(key)`；可選 `cacheableByCode` 只能收緊為 false、缺省或顯式 true 絕不可解禁黑名單鍵；執行期保留任意非空 `errors.<combinedCode>` 不做 8 位長度拒收，另設 CI 8 位命名棘輪門禁（新增強制 8 位，存量超長碼標 deprecated 只減不增）。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel #1c600f67 A + #07647985 A + architect 64da462b A1/A2/A3"
    who: code
    scenario: "0x0101GN01／0x0101GN02（無核准通用文案時）／0x0305AI04（length vs content-filter 同碼異文）進入翻譯層，或 Calo 既有 150 個超長鍵（如 READ_UNAVAILABLE、0x0106IDEMPOTENCY_IN_PROGRESS）查表時。"
    why: "消除公開可變 Set 雙頭權威與同碼異文快取串句風險，同時保護線上既有長碼與客戶端比對，並從 CI 結構擋住新增超長碼。"
  - id: R6
    text: "僅在對外 HTTP／GraphQL 出口執行錯誤翻譯，內部服務間 gRPC 錯誤傳播契約（GrpcExceptionFilter、x-oops-error-bin 與契約鎖定字串）保持原樣不動；L4 補譯 Prompt 不含源語假設與個資，且校驗譯文佔位符守恆，任何失敗皆 fail-soft 回退原文。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:de666873 + calo-server proposal-refusal.ts"
    who: code
    scenario: "服務間 gRPC 呼叫回傳契約鎖定拒絕原因，或表外新錯觸發 LLM 翻譯超時／吐壞佔位符。"
    why: "避免翻譯破壞服務間狀態機比對契約，並保證翻譯故障絕不導致二次崩潰。"
  - id: R7
    text: "P2 階段完成 calo-server 配套鎖版補套新版 modx i18n 插件並移除舊 266 行自寫翻譯服務（保留雙語靜態表、deprecated 標記與工單 translateTemplate(work_order.result.*) 單次插值入口），以及 unee-server 升級並評估遷移既有 1 處 NotFound 與 8 處 Validation；目標語正規化複用 CALO-SPEC-122 S0 之 @app/utils/locale（對裸 'zh' 做過渡守衛）。"
    level: Need
    state: phase
    phase: P2
    source: "Daniel inbound:bb624cc3, 5ec38b6a + calo:output-designer 4b82264a + architect 64da462b N3/N4"
    who: code
    scenario: "Calo 與 Unee 兩套產品正式收斂至單一 modx 插件實作，後續接入 CALO-SPEC-122 Phase 2 繁體目錄。"
    why: "清掉當初未套用 modx 留下的雙套實作分叉債，並保護 Calo 工單模板翻譯與 Unee 巢狀回傳不相容面。"

promises:
  - id: M1
    slice: S1
    title: libs 無源語假設翻譯契約、單一判斷函式與 Fetch Headers 讀取
    statement: II18nService 移除 Prisma delegate 依賴（附 TS2741/TS2339 遷移說明），僅匯出純判斷函式 isCodeCacheableErrorKey(key) 並約束 optional cacheableByCode 只能收緊；AnyExceptionFilter 完整支援 HTTP 與 GraphQL Fetch Headers 讀取 x-locale，接受任意非空 errors.<combinedCode>，保持 gRPC 隔離與 Sentry／日誌不變。
  - id: M2
    slice: S1
    title: 堵住未知 500 兜底與共用碼（GN01/GN02/VALIDATION_ERROR/AI04）禁動態快取
    statement: 未知 500 固定兜底僅透過內部翻譯鍵 UNKNOWN_ERROR_I18N_KEY='errors.0x0405GN99' 進入翻譯層且維持原 HTTP/GraphQL wire 結構；四個共用碼在私有不可變清單內，isCodeCacheableErrorKey 固定回傳 false。
  - id: M3
    slice: S2
    title: modx 新版 i18n 插件（L1 最先、無直返、指紋快取、去正則、8 位棘輪範本）
    statement: modx i18n 插件徹底移除 detectLanguage 與 target===source 直返捷徑，固定順序為 L1 靜態目錄最先 → 禁動態快取守衛 → L2 async-cache-dedupe → L3 Prisma source_hash → L4 Singleflight LLM（含佔位符校驗與 fail-soft 保底），並提供 CI 8 位錯誤碼棘輪門禁範本。
  - id: M4
    slice: S2
    title: 鎖版配套啟用、混合版本安全邊界與舊列相容性
    statement: 新版 modx 宣告最低相容 libs 版本，i18n_messages 新增可空 source_hash 欄位，舊列 null 不崩潰且人工列（isAIGenerated=false）永不被 AI 覆蓋；明定防串句須由 libs＋新版插件配套鎖版啟用，且新版插件絕不讀取共用碼之舊污染快取列。
  - id: M5
    slice: S3
    title: calo-server 配套鎖版補套 modx 插件收斂重複引擎
    statement: calo-server 保留既有靜態 ERROR_MESSAGES（存量 150 長碼標 deprecated）、工單 translateTemplate(work_order.result.*) 單次插值入口與 gRPC proposal-refusal.ts 契約，配套接入新版 libs＋modx 插件並通過功能等價回歸後移除舊 266 行 I18nService。
  - id: M6
    slice: S4
    title: unee-server 配套升級並清理既有混寫與共用碼
    statement: unee-server 配套升級新版 libs＋modx 插件，移除硬寫死中文直返與正則，保留既有巢狀 getMessagesByLocale 行為，並完成 1 處 NotFound（0x0101GN02）與 8 處 Validation 遷移評估／更新。

tests:
  - id: T1
    covers: [M1]
    slice: S1
    negative: false
    check: "HTTP Express headers 與 GraphQL Fetch Request Headers 攜帶 X-Locale: en 遇 Oops.Panic.Database (0x0401GN09) → 均傳入相同 key/targetLanguage='en' 並輸出英文；同步確認 #156 any-exception.filter.spec.ts:718-720 已移除 errorSourceLocale 且 :745-751 斷言更新；刪除 Fetch Headers 讀取即轉紅。"
  - id: T2
    covers: [M2]
    slice: S1
    negative: true
    check: "未捕捉未知 Error 進入 HTTP/GraphQL 出口（翻譯開啟、x-locale: zh-Hans）→ 僅送固定 UNKNOWN_ERROR_PUBLIC_MESSAGE 與 UNKNOWN_ERROR_I18N_KEY='errors.0x0405GN99'（原始例外僅進 Logger/Sentry）；HTTP 保持 500+{statusCode,message}、GraphQL message===extensions.userMessage 且 code=0x0405/httpStatus=500；翻譯拋錯/回空值/不可用仍回固定安全文案；保留 toErrorDescriptor、HTTP filter 自身失敗兜底、ws 與同步 RPC 分支。"
  - id: T3
    covers: [M2]
    slice: S1
    negative: true
    check: "isCodeCacheableErrorKey 對 errors.0x0101GN01、errors.0x0101GN02、errors.0x0101VALIDATION_ERROR、errors.0x0305AI04 一律回傳 false；模組無公開可變 Set；任意非空存量長鍵（如 errors.0x0106DEVICE_NAME_TAKEN、errors.READ_UNAVAILABLE）不被長度檢查拒收。"
  - id: T4
    covers: [M1]
    slice: S1
    negative: true
    check: "gRPC 攔截器遇契約鎖定 OopsError（含中文或英文原文，含 VALIDATION_ERROR）→ 不呼叫 II18nService，x-oops-error-bin 原樣傳遞；若誤將 gRPC 接入翻譯即轉紅。"
  - id: T5
    covers: [M3]
    slice: S2
    negative: false
    check: "請求 targetLanguage='en'（等於 defaultTargetLocale='en'）但 sourceMessage 為中文（0x0401GN09 或漏寫中文）→ 不直返中文，最先命中 L1 靜態表輸出英文；且 Oops.Block.NotFound('Calendar event')（0x0101GN02）在有核准通用文案之 L1 目錄下輸出 'The requested resource was not found.' / '请求的内容不存在'（不得倒退為原文）。"
  - id: T6
    covers: [M3]
    slice: S2
    negative: true
    check: "注入 DB 離線與 LLM 失敗／逾時 → L1 命中之 12 個單義內建碼、已登錄通用文案之共用碼與 UNKNOWN_ERROR_I18N_KEY 仍輸出目標語且零拋錯；未登錄 L1 之共用碼與表外碼 fail-soft 回 sourceMessage；把動態禁快取攔截移至 L1 之前或把 DB 移至 L1 之前即轉紅。"
  - id: T7
    covers: [M3, M4]
    slice: S2
    negative: false
    check: "可動態快取之表外碼並發 5 次相同請求 → async-cache-dedupe 僅觸發 1 次 LLM 呼叫；隨後變更 sourceMessage（key 不變）→ sourceHash 改變觸發重翻並更新 DB，不回舊譯文；移除 sourceHash 比對即轉紅。"
  - id: T8
    covers: [M4]
    slice: S2
    negative: true
    check: "涵蓋 6 類邊界與混跑場景：(a) 新 filter 配舊插件呼叫不崩潰（明註舊插件未防串句）；(b) I18N_EXCEPTION_ENABLED=false 關閉直回原文；(c) 未註冊 II18nService 安全回退；(d) 同碼異文連續與併發（GN01、無 L1 通用表之 GN02、AI04 length vs content-filter）絕不互串且零 LLM/寫庫；(e) DB 已存在共用碼舊污染快取列時新版插件絕不讀取或回傳；(f) 缺省或顯式傳 cacheableByCode=true 皆不可解禁黑名單鍵，而對一般鍵傳 cacheableByCode=false 可額外收緊。"
  - id: T9
    covers: [M3]
    slice: S2
    negative: true
    check: "L4 LLM 補譯吐出空字串或遺失 `{name}` 佔位符 → 拒絕寫入快取並 fail-soft 回 sourceMessage；同時驗證 Prompt 文字不含源語假設與用戶個資；CI 8 位棘輪門禁遇未列入 deprecated 基線之新增超長錯誤碼即轉紅。"
  - id: T10
    covers: [M5, M6]
    slice: S3
    negative: false
    check: "calo-server 配套鎖版補套新版 modx 插件並移除舊 266 行自寫 I18nService 後，通過原有雙語目錄／gRPC 邊界回歸、工單 translateTemplate(work_order.result.*) 單次插值回歸（#1178 :356-382）與靜態覆蓋＋8 位棘輪門禁。"

slices:
  - id: S1
    phase: P1
    kind: core
    stage: Design convergence
    merge_mode: timing
    impl_paths:
      - nest/src/common/i18n.interface.ts
      - nest/src/exceptions/any-exception.filter.ts
      - nest/src/exceptions/any-exception.filter.spec.ts
    condition: "待 nestjs-libs/architect 複核 R2 公開介面與相容性放行；合併時機須對齊 PR #156 收尾"
    depends_on: []
    note: "承接並擴展 PR #156，保留 Fetch Headers、去除 Prisma 耦合、匯出 isCodeCacheableErrorKey 與 UNKNOWN_ERROR_I18N_KEY"
    tasks:
      - { id: S1.1, text: "更新 II18nService、私有不可變清單＋isCodeCacheableErrorKey 與 UNKNOWN_ERROR_I18N_KEY（僅翻譯鍵）", requirements: [R1, R2, R5], done: false }
      - { id: S1.2, text: "更新 AnyExceptionFilter 與 #156 any-exception.filter.spec.ts:718-720,745-751，補齊 T1-T4 測試", requirements: [R4, R5, R6], done: false }
  - id: S2
    phase: P1
    kind: core
    stage: Design convergence
    merge_mode: timing
    impl_paths:
      - registry/addons/i18n/addon.config.ts
      - registry/addons/i18n/files/prisma/schema/i18n.prisma
      - registry/addons/i18n/files/src/generic/i18n/i18n.service.ts
      - registry/addons/i18n/files/src/common/i18n/
    condition: "待 S1 介面鎖定；遠端 Actions 驗證另受 modx GitHub Billing & plans 額度恢復影響"
    depends_on: [S1]
    note: "承接並重構 modx PR #28（移除 error-source.ts 單一源語設計）；宣告最低相容 libs 版本"
    tasks:
      - { id: S2.1, text: "i18n.prisma 新增可空 source_hash 與 addon.config.ts 宣告 async-cache-dedupe + 最低 libs 版本 + 靜態目錄／棘輪範本", requirements: [R2, R3, R5], done: false }
      - { id: S2.2, text: "重寫 I18nService（L1 最先→禁動態快取守衛→L2/L3/L4＋舊列與人工列保護）與 T5-T9 測試", requirements: [R1, R3, R5, R6], done: false }
  - id: S3
    phase: P2
    kind: core
    stage: Design convergence
    merge_mode: timing
    impl_paths:
      - src/infrastructure/i18n/
      - src/common/exceptions/calo-exception.filter.ts
    condition: "待 S1+S2 準備就緒且與 calo/output-designer（CALO-SPEC-122 S0/Phase 2）對齊後開工；配套鎖版升級並需產品驗收"
    depends_on: [S1, S2]
    note: "calo-server 配套鎖版補套 modx 插件、保留 translateTemplate 與 deprecated 存量長碼，驗證等價後移除舊 266 行自寫服務"
    tasks:
      - { id: S3.1, text: "calo-server 配套接入新版 libs＋modx 插件、遷移靜態 ERROR_MESSAGES（150 長碼標 deprecated）並驗證 T10", requirements: [R7], done: false }
  - id: S4
    phase: P2
    kind: debt
    stage: Design convergence
    merge_mode: timing
    impl_paths:
      - src/generic/i18n/
    condition: "待 S1+S2 穩定並與 unee/developer 對齊配套升級窗口；不阻塞 P1 驗收"
    depends_on: [S1, S2]
    note: "unee-server 配套升級，保留巢狀 getMessagesByLocale 並評估遷移 AST 實掃 1 處 NotFound 與 8 處 Validation"
    tasks:
      - { id: S4.1, text: "unee-server 配套升級新版 libs＋modx 插件並盤點遷移 GN01/GN02 共用碼", requirements: [R7], done: false }

destinations:
  - item: "modx PR #28 遠端 Actions run 50672627238 帳單／額度阻塞（需 Daniel 於 GitHub Billing & plans 處理）"
    kind: 待决定
    to: "task:NESTLIBS-TASK-40"
    detector: "Daniel 處理付款／額度上限後，於 modx PR #28 重跑 5 項 test-templates (*) 並記回 NESTLIBS-TASK-40"
  - item: "存量超長錯誤碼（Calo 150／Unee 2）標記 deprecated、Wave 1 純展示碼換 8 位與 Wave 2 客戶端雙收遷移"
    kind: 延后
    to: "task:NESTLIBS-TASK-41"
    detector: "NESTLIBS-TASK-41 完成全量分桶、Wave 1 純展示換碼與 Wave 2 calo-ios／硬體端雙收發版並拆除 deprecated 名單"
  - item: "CALO-SPEC-122 Phase 2 繁體（zh-Hant）靜態錯誤目錄內容（歸 calo/output-designer）"
    kind: 延后
    to: "spec:CALO-SPEC-122"
    detector: "CALO-SPEC-122 Phase 1 R4 過審且進入 Phase 2（CALO-LANGUAGE-PHASE2-PASSTHROUGH-COPY）時對齊"
  - item: "MODX-I18N-HANDOFF 首次跨倉協作效果復核（歸 nestjs-libs/architect）"
    kind: 验收
    to: "validation:MODX-I18N-HANDOFF"
    detector: "NESTLIBS-TASK-40 首次跨倉驗收時主動通知 nestjs-libs/architect 復核"

verdicts: []
---

# LIBS-SPEC-004 · Oops 錯誤多語言兩層契約與 modx i18n 插件重構：無源語假設、有限錯誤碼集合、靜態目錄優先與內容指紋快取

狀態：Proposal（`Design convergence` · **R2 修訂版**）。已吸收架構席 `64da462b` 全部 3 項架構阻擋與 5 項非架構項目，以及 Daniel `#07647985` 選 **A**（保留存量長碼標 `deprecated`、新增強制 8 位棘輪門禁、存量清債獨立歸 `NESTLIBS-TASK-41`）。待 `nestjs-libs/architect` 複核 R2 放行與估點確認後，才進入 `Ready` 審查與實作。本文件不授權合併、發布或部署。

## 現狀事實

| 事實 | 位置 | 基線 | probe |
| --- | --- | --- | --- |
| 框架內建 15 個 Oops 工廠 `userMessage` 皆硬寫死中文；其中 `0x0305AI04` 為同碼異文（`length`/`content-filter`/`error`） | `nest/src/exceptions/oops.ts:68-72,157-351` | `main@3d4db5f` | `64da462b` 實測工廠 |
| `getCombinedCode()` 直接字串拼接、僅驗非空未限長度 | `nest/src/exceptions/oops-error.ts:51`、`oops.ts:61` | `main@3d4db5f` | `64da462b` 實讀 |
| `calo-server` 既有 `ERROR_MESSAGES` 約九成為超長鍵且 `calo-ios` 寫死比對 | dev `105` 鍵中 **90** 個 >8 位；`#1178` **150/166**；`IdempotencyInProgressRetry.swift:29` | `dev@d91b69cc` / `#1178@246c1d22` | `64da462b` TS AST 掃描＋本地 `rg` |
| `I18N_EXCEPTION_ENABLED` 預設關閉且讀 `headers['x-locale']` 遺失 Fetch Headers | `nest/src/exceptions/any-exception.filter.ts:519,587` | `main@3d4db5f` | 實讀與 PR #156 |
| 未知 500 固定回 `'Internal server error'` 且繞過翻譯層；`GN99` 五倉無靜態占用 | `nest/src/exceptions/any-exception.filter.ts:147,226-235,316` | `main@3d4db5f` | `64da462b` 五倉＋libs/modx 基線與 PR 掃描 |
| `modx` 主幹硬寫死中文直返並以正則猜源語言；舊 `unee-server`/`modx` 忽略 hint，舊 `calo-server` 先讀 DB 再查排除表 | `modx@23ee41d:492-524`、`unee-server:475-519`、`calo-server:173-190` | 遠端基線 | `64da462b` 實讀 |
| `calo-server` 未套 `modx`，自寫服務實為 **266 行**，含工單 `translateTemplate` 依賴 | `calo-server/src/infrastructure/i18n/i18n.service.ts`、`result-text.ts:400-423` | `dev@d91b69cc` / `#1178` | `64da462b` 實讀 |
| `unee-server` `getMessagesByLocale` 回傳巢狀物件而非平面表 | `unee-server/src/generic/i18n/i18n.service.ts:696-727`、`controller:66` | `dev@750eb686` | `64da462b` 實讀 |
| 三倉皆已安裝 `async-cache-dedupe: ^3.4.0` | `modx` / `calo-server` / `unee-server` `package.json` | 本機工作樹 | Python 掃描並確認 `modx` redis/weather/flight 已使用 |
| 五倉 13:51Z 遠端 dev `Oops.Validation` / `Oops.Block.NotFound` TS AST 直接呼叫數（排除 spec，含 CLI 非流量） | `unee-server` **8/1**、`unee-ai-persona` **20/0**、`calo-voice` **0/0**、`calo-server` **14/7**、`calo-agents` **19/0** | 遠端 dev 固定提交 | `64da462b` TS AST 掃描 |

## 假設與讀寫盤點

| 類別 | 項目 | 狀態／驗證依據 | 失效時退路／風險 |
| --- | --- | --- | --- |
| 假設（已查） | `@app/utils/locale` 的 `canonicalizeLocaleTag` 拒收裸 `'zh'`／`en_US` 並補齊 5 個中文區書寫體 | `calo:output-designer` 回覆 `4b82264a`（`CALO-SPEC-122 #1066 @13bca6e1`） | 若 `LIBS-SPEC-004` 早於 `S1b` 上線，呼叫端過渡層自行處理裸 `'zh'`，不假設函式自動轉 `'zh-Hans'` |
| 假設（已查） | 五倉皆無讀 `II18nService.prisma` 之讀者；移除後舊三實作仍可賦給新介面 | `64da462b` 記憶體 TS strict 探針與五倉靜態掃描 | 反向賦值 `TS2741`、讀 `.prisma` `TS2339` 已列入遷移說明 |
| 假設（未查） | Calo 與 Unee 線上資料庫既有 `i18n_messages` 歷史列總數、污染列數與人工覆寫比例 | 尚未查詢線上 DB（僅確認 schema） | S3/S4 遷移前先唯讀盤點；新版插件對共用碼不讀不寫 DB 且絕不覆蓋 `isAIGenerated: false` 列 |
| 假設（未查） | `calo-server#1178` 完整 150 條長碼對硬體端（`calo-device`/`calo-subscreen`）的引用分桶 | 目前僅掃本地 51 條樣本對 `calo-ios`（40/11） | 列入 `NESTLIBS-TASK-41` 開工前全量補掃，不阻塞 `LIBS-SPEC-004` |

## 熵與債務表

| 債務／熵增來源 | 本規格處置 | 歸屬／去向 |
| --- | --- | --- |
| `if (target === source) return raw` 直返捷徑與 `detectLanguage` 字元正則 | `S2` 徹底刪除，改採無源語假設＋L1 最先＋`source_hash`（C1） | `modx`（`S2` 清零） |
| `II18nService` 暴露 Prisma delegates 與 Fetch Headers 漏讀 | `S1` 承接 PR #156 移除並修復（C1） | `nestjs-libs`（`S1` 清零） |
| 未知 500 繞過翻譯、公開可變 `Set` 雙頭權威與 `GN01`/`GN02`/`VALIDATION_ERROR`/`AI04` 動態快取串句風險 | `S1` 改匯出 `isCodeCacheableErrorKey` 與僅作翻譯鍵之 `UNKNOWN_ERROR_I18N_KEY`（C1/C4） | `nestjs-libs`（`S1` 清零） |
| 手寫 `Map` 快取與 `inflight` 併發鎖重複造輪子 | `S2` 改直接復用既有依賴 `async-cache-dedupe` | `modx`（`S2` 清零） |
| Calo 自寫 266 行翻譯服務與 `modx` 分叉 | `S3` 配套鎖版補套新版 `modx` 插件並功能等價驗收後刪除 | `calo-server`（`S3` 清零） |
| 存量超長錯誤碼（Calo 150／Unee 2）命名混用債務 | 本規格落 CI 8 位棘輪門禁＋標 `deprecated: true`；Wave 1/Wave 2 清零獨立追蹤 | `NESTLIBS-TASK-41` |
| `modx` 遠端 Actions 帳單／額度阻塞（run `50672627238`） | 獨立列於 `destinations`，不擋規格設計 | Daniel（GitHub `Billing & plans`） |

## 需求條目

<!-- spec-header:tables begin (generated: spec_header.py tables --write) -->

| Phase | Goal | Not in phase | Points | Status |
| --- | --- | --- | --- | --- |
| P1 | 完成兩層契約與插件改造（nestjs-libs S1 + modx S2），並以離線故障注入、混合版本邊界測試與 8 位棘輪門禁驗證無源語假設與 3 破口收口。 | calo-server 與 unee-server 實際補套升級（見 P2）；存量超長碼（Calo 150／Unee 2）Wave 1 換碼與 Wave 2 客戶端雙收退場（見 NESTLIBS-TASK-41）；CALO-SPEC-122 Phase 2 繁體產品文案編寫；GitHub Billing & plans 帳單修復與 modx 遠端 CI 重跑 | 未估 | planned |
| P2 | 完成 calo-server 配套鎖版補套 modx 插件收斂重複實作（S3）與 unee-server 升級及 GN01/GN02 清債評估（S4）。 | gRPC 內部契約翻譯；一般 AI 對話與非錯誤業務文案 | 未估 | planned |

| ID | 需求 | Level | State／Phase | Revisit／Reason | 出處 | 誰做 | 場景 | 為什麼 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | 取消錯誤原文源語言假設與 `if (target === source) return raw` 直返捷徑；`I18N_DEFAULT_LOCALE` 僅作為無請求語言頭時之預設目標語，任何目標語（含 en）皆一律先走 L1 靜態目錄查詢流程。 | Must | phase P1 | — | Daniel inbound:46892b82, 7a07c1c3, de666873 | code | 英文用戶請求遇見 nestjs-libs 內建中文 Oops.Panic.Database (0x0401GN09) 或產品漏改的中文錯句，發生於每次混寫錯誤觸發時。 | 原本直返捷徑把假設源語當成目標語，導致混寫或漏寫直接洩漏錯誤語種給終端用戶。 |
| R2 | 維持 nestjs-libs（契約、攔截、純工具）與 modx（帶儲存與快取之 i18n 插件實作）兩層分工；II18nService 移除 Prisma delegate 要求（列公開型別破壞 TS2741/TS2339 遷移說明，且不承諾所有舊 getMessagesByLocale 為平面表），翻譯引擎不得塞進 nestjs-libs。 | Must | phase P1 | — | Daniel inbound:bb624cc3, 5ec38b6a + architect 64da462b | code | Calo、Unee 與未來專案引用同一份 libs 與 modx 插件，不因 libs 強綁 Prisma 而無法單測或迫使消費倉另寫一套。 | 保護既有分層邊界，讓無 DB 的單測與自訂儲存仍可消費 libs 契約。 |
| R3 | 執行順序固定為：目標語正規化 → L1 記憶體靜態目錄永遠最先命中（12 個單義內建碼 1-to-1 + 已核准通用文案之共用碼 + UNKNOWN_ERROR_I18N_KEY）→ 未命中才檢 `isCodeCacheableErrorKey(key) && cacheableByCode !== false` → 可動態快取之表外鍵改用 async-cache-dedupe 與 Prisma `source_hash`（sha256 前 16 hex）補譯快取，徹底移除 detectLanguage 字元正則。 | Must | phase P1 | — | Daniel inbound:de666873, b4dd75f1 + architect 64da462b A1/A3 | code | 資料庫離線（GN09）或 AI 模型故障（AI01）當下用戶觸發報錯；產品改寫某錯誤碼文案但不改碼；以及 Oops.Block.NotFound（0x0101GN02）命中 Calo 核准之通用英文文案。 | 系統故障時 DB 與 LLM 同時不可用，必須靠 L1 靜態表永遠最先保底；先攔禁快取再查 L1 會造成既有英文提示倒退。 |
| R4 | AnyExceptionFilter 保留 Fetch Headers x-locale 讀取（PR #156），並將系統未知 500 固定兜底（UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99'，僅作內部翻譯鍵、非 wire code）接入翻譯層與靜態目錄；HTTP 維持 500 + {statusCode,message}、GraphQL 維持 message===extensions.userMessage 且 code=0x0405/httpStatus=500，保留 toErrorDescriptor、HTTP filter 自身失敗兜底、ws 與同步 RPC 分支，內部細節照常進 Logger 與 Sentry。 | Must | phase P1 | — | Daniel #1c600f67 A / inbound:c70d4efc + PR #156 + architect 64da462b N1 | code | GraphQL Fetch 請求帶 X-Locale，或中文／繁體用戶觸發未捕捉的未知 500 異常，或翻譯服務拋錯／回傳空值時。 | 堵住現有 GraphQL Fetch 漏讀語言頭與未知 500 繞過翻譯直接吐英文 Internal server error 的破口，且不破壞既有協議欄位。 |
| R5 | libs 私有化不可變清單（涵蓋 0x0101GN01、0x0101GN02、0x0101VALIDATION_ERROR、0x0305AI04），僅匯出純判斷函式 `isCodeCacheableErrorKey(key)`；可選 `cacheableByCode` 只能收緊為 false、缺省或顯式 true 絕不可解禁黑名單鍵；執行期保留任意非空 `errors.<combinedCode>` 不做 8 位長度拒收，另設 CI 8 位命名棘輪門禁（新增強制 8 位，存量超長碼標 deprecated 只減不增）。 | Must | phase P1 | — | Daniel #1c600f67 A + #07647985 A + architect 64da462b A1/A2/A3 | code | 0x0101GN01／0x0101GN02（無核准通用文案時）／0x0305AI04（length vs content-filter 同碼異文）進入翻譯層，或 Calo 既有 150 個超長鍵（如 READ_UNAVAILABLE、0x0106IDEMPOTENCY_IN_PROGRESS）查表時。 | 消除公開可變 Set 雙頭權威與同碼異文快取串句風險，同時保護線上既有長碼與客戶端比對，並從 CI 結構擋住新增超長碼。 |
| R6 | 僅在對外 HTTP／GraphQL 出口執行錯誤翻譯，內部服務間 gRPC 錯誤傳播契約（GrpcExceptionFilter、x-oops-error-bin 與契約鎖定字串）保持原樣不動；L4 補譯 Prompt 不含源語假設與個資，且校驗譯文佔位符守恆，任何失敗皆 fail-soft 回退原文。 | Must | phase P1 | — | Daniel inbound:de666873 + calo-server proposal-refusal.ts | code | 服務間 gRPC 呼叫回傳契約鎖定拒絕原因，或表外新錯觸發 LLM 翻譯超時／吐壞佔位符。 | 避免翻譯破壞服務間狀態機比對契約，並保證翻譯故障絕不導致二次崩潰。 |
| R7 | P2 階段完成 calo-server 配套鎖版補套新版 modx i18n 插件並移除舊 266 行自寫翻譯服務（保留雙語靜態表、deprecated 標記與工單 translateTemplate(work_order.result.*) 單次插值入口），以及 unee-server 升級並評估遷移既有 1 處 NotFound 與 8 處 Validation；目標語正規化複用 CALO-SPEC-122 S0 之 @app/utils/locale（對裸 'zh' 做過渡守衛）。 | Need | phase P2 | — | Daniel inbound:bb624cc3, 5ec38b6a + calo:output-designer 4b82264a + architect 64da462b N3/N4 | code | Calo 與 Unee 兩套產品正式收斂至單一 modx 插件實作，後續接入 CALO-SPEC-122 Phase 2 繁體目錄。 | 清掉當初未套用 modx 留下的雙套實作分叉債，並保護 Calo 工單模板翻譯與 Unee 巢狀回傳不相容面。 |

<!-- spec-header:tables end -->

## 判斷機制表

| 判斷事項 | 決策者 | 輸入（固定格式 / 開放文本） | 判斷機制 |
| --- | --- | --- | --- |
| 請求目標語正規化與預設目標語兜底 | code | 原始 `x-locale` / `preferredLocale` 字串（可空） | 過渡期裸 `'zh'` 顯式守衛＋`canonicalizeLocaleTag`＋閉集投影（`enabledLocales`），未命中退回 `defaultTargetLocale` |
| 是否命中核准靜態文案（L1） | code | 正規化後 `resolvedLocale` 與任意非空 `req.key` | 確定性優先查詢記憶體 `staticMap`（永遠最先執行，不受動態快取開關影響） |
| 某錯誤鍵是否允許按單碼讀寫 L2/L3/L4 動態快取 | code | `req.key` 與可選 `req.cacheableByCode` | 單一權威純函式＋收緊公式：`isCodeCacheableErrorKey(req.key) && req.cacheableByCode !== false`（缺省或 `true` 絕不可解禁黑名單） |
| 是否需要觸發 L4 LLM 補譯 | code | `key`、`resolvedLocale`、`sourceHash`（sha256 前 16 hex）、DB 查詢結果 | L1 未命中且 `allowDynamicCodeCache === true` → 無 model 設定則回原文 → L3 `row.sourceHash === sourceHash` 則命中 → 否則經 `async-cache-dedupe` singleflight 補譯 |
| L4 LLM 譯文是否可接受並寫入快取 | code | 原始 `sourceMessage` 佔位符集合、LLM 輸出文本 | 確定性檢查：非空、去引號後 `{placeholder}` 集合與原文完全一致；不符合則拒寫快取並 fail-soft 回原文 |
| 是否執行錯誤翻譯（協議邊界分流） | code | `ArgumentsHost.getType()` | 確定性分流：僅 HTTP／GraphQL 進入翻譯層；gRPC 原樣透傳 `x-oops-error-bin` |
| 新增錯誤碼是否符合命名規範（CI） | code | 錯誤鍵字串與 `deprecated` 基線清單 | 確定性棘輪門禁：符合 `^0x[0-9A-Fa-f]{4}[A-Z0-9]{4}$` 或列於只減不增 `deprecated` 基線 |

## 介面與實作切片總覽（Slice Matrix & Surface-Landing Index）

### Slice Matrix

| Slice | Order | Stage | Impl Paths | Owner | PR & Merge Mode | Points |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | 1 | Design convergence | `nest/src/common/i18n.interface.ts`, `nest/src/exceptions/any-exception.filter.ts`, `nest/src/exceptions/any-exception.filter.spec.ts` | `nestjs-libs/modx-maintainer`（介面由 `nestjs-libs/architect` 把關） | 承接 `nestjs-libs#156`（`timing`） | 未估 |
| S2 | 2 | Design convergence | `registry/addons/i18n/addon.config.ts`, `registry/addons/i18n/files/prisma/schema/i18n.prisma`, `registry/addons/i18n/files/src/generic/i18n/i18n.service.ts`, `registry/addons/i18n/files/src/common/i18n/` | `nestjs-libs/modx-maintainer` | 承接 `modx#28`（`timing`） | 未估 |
| S3 | 3 | Design convergence | `src/infrastructure/i18n/`, `src/common/exceptions/calo-exception.filter.ts` | `nestjs-libs/modx-maintainer`＋Calo 產品驗收 | 新 PR（`timing`） | 未估 |
| S4 | 4 | Design convergence | `src/generic/i18n/` | `nestjs-libs/modx-maintainer`＋`unee/developer` | 新 PR（`timing`） | 未估 |

### Surface-Landing Index

| Surface | Landing Slice | Order |
| --- | --- | --- |
| `nest/src/common/i18n.interface.ts#II18nService` | S1 | 1 |
| `nest/src/common/i18n.interface.ts#isCodeCacheableErrorKey` | S1 | 1 |
| `nest/src/common/i18n.interface.ts#UNKNOWN_ERROR_I18N_KEY` | S1 | 1 |
| `nest/src/exceptions/any-exception.filter.ts#AnyExceptionFilter` | S1 | 1 |
| `registry/addons/i18n/files/prisma/schema/i18n.prisma#I18nMessage` | S2 | 2 |
| `registry/addons/i18n/files/src/generic/i18n/i18n.service.ts#I18nService` | S2 | 2 |
| `src/infrastructure/i18n/error-messages.ts#ERROR_MESSAGES` | S3 | 3 |

## 驗收條件（單元測試以外之交付判準）

除 Test Plan A 的自動化測試（T1–T10）外，各切片須通過以下可觀測交付判準方視為符合需求：

1. **S1（`nestjs-libs`）**：
   - `bun run typecheck`、`bun run typecheck:tsc` 與 lint 通過（零新增 `any`、零未授權破壞性型別變更，並明註移除 `II18nService.prisma` 之 `TS2741`/`TS2339` 遷移說明）。
   - `nestjs-libs/architect` 完成 R2 複核放行（確認 A1–A3 與 N1–N5 皆已關閉）。
   - 本地真實 Nest HTTP + GraphQL Yoga（Fetch Headers）端到端請求實測：英文請求遇 `0x0401GN09` 回英文、中文請求遇未知 500 回中文（且 wire 欄位不變）、gRPC 端點 `x-oops-error-bin` 位元組完全不變、且原 Sentry 上報事件仍送達。
2. **S2（`modx`）**：
   - 本地建置 `modx` CLI 後對 5 個模板（`contract`、`monolith`、`nestjs-ddd`、`nestjs-full`、`grpc-service`）執行模板產生與 `modx doctor` 全數通過。
   - Prisma schema 遷移 diff 核對：僅新增可空 `source_hash` 欄，保留既有 `@@unique([key, languageCode])` 與外鍵，對既有 `source_hash = null` 舊列查詢零異常，且驗證 `addon.config.ts` 已宣告最低相容 `nestjs-libs` 版本。
   - 遠端 GitHub Actions 恢復後（待 Daniel 處置帳單），重跑 `test-templates (*)` 5 項全綠。
3. **S3（`calo-server`）與 S4（`unee-server`）**：
   - 確認服務鎖版檔同時升級 `nestjs-libs` 與新版 `modx` 插件（禁止只升 `libs` 卻跑舊插件宣稱防串句）；以功能等價確認 `calo-server` 舊 266 行 `I18nService` 已刪除、`ERROR_MESSAGES`（150 長碼標 `deprecated: true`）與工單 `translateTemplate(work_order.result.*)` 單次插值入口完整保留，並由 Calo 產品側完成端到端驗收。
   - 首次跨倉驗收完成時主動通知 `nestjs-libs/architect` 復核 `MODX-I18N-HANDOFF`。
   - 交付前以實際 Rendered Prompt 檢查 `L4` LLM 補譯輸入：確認僅含可執行生成指令與 `targetLocale`/`key`/`sourceMessage`，不含維護註釋、源語言假設與用戶個資（遵循 `ai-context-engineering`「原始碼註釋與模型可見請求分離」不變量）。

## 作者 Ready 前 `spec-review` 自檢紀錄

- **2026-12-21（R1 · Proposal / Design convergence 初檢）**：
  - 已補齊「驗收條件（單元測試以外之交付判準）」與 `ai-context-engineering` L4 Prompt 契約；送 `nestjs-libs/architect` 把關（回執 `64da462b`）。
- **2026-12-21（R2 · 依架構席 `64da462b` 與 Daniel `#07647985 A` 全量修訂）**：
  - **已關閉 A1**：修正執行順序為 L1 靜態目錄永遠最先查詢，之後才檢查動態快取禁用；納入 `errors.0x0305AI04`，消除「15 碼全譯」與「無條件直返」矛盾（12 單義碼 + 3 共用碼 `GN01`/`GN02`/`AI04`）。
  - **已關閉 A2**：移除執行期 8 位長度拒收，區分「有限集由目錄顯式列舉」與「CI 8 位命名棘輪門禁」，存量長碼標 `deprecated: true` 並獨立立項 `NESTLIBS-TASK-41`。
  - **已關閉 A3**：移除公開可變 `Set` 改匯出純函式 `isCodeCacheableErrorKey(key)`；約束 `cacheableByCode` 只能收緊；誠實明定防串句須 `libs`＋新版插件配套鎖版啟用並補齊回滾方式與 6 場景 `T8`。
  - **已關閉 N1–N5**：`GN99` 僅作內部翻譯鍵並補 `T2` wire 斷言；補 `TS2741`/`TS2339` 遷移與 `#156` 測試行號；補 Unee 巢狀回傳與 Calo `translateTemplate` 保留；更新五倉 AST 精準數（含 `calo-voice 0/0`）、Calo **266 行**與 `bun run typecheck`／`typecheck:tsc`。
  - **驗證邊界誠實聲明**：截至 R2，已執行之驗證包含架構席 `64da462b` 的工廠實測、記憶體 TS strict 探針與五倉靜態 AST 掃描，以及本地樣本 `calo-ios` 引用掃描與 TPDD schema 校驗；**尚未執行**五倉整包建置、新舊實作連網測試、真實 DB/LLM 驗證或任何部署動作。
  - **尚待補齊後才可送 `Ready`**：`nestjs-libs/architect` 對 R2 之複核放行、各切片點數估算、以及 `calo-server`／`unee-server` 線上 DB 歷史列唯讀盤點（S3/S4 執行前）。
