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
  matters: "框架內建中文 Oops 與專案混寫語種導致英文用戶看到中文、未知 500 繞過翻譯直接吐英文、0x0101GN01/0x0101GN02 共用 8 位碼造成快取串句風險，且 Calo 與 modx 並存兩套分叉翻譯實作。"
  why_now: "Daniel 於 #7785d5dc 選 A 開設 modx-maintainer 專席承接 NESTLIBS-TASK-40，並於 2026-12-21 完成兩輪拍板（de666873 / b4dd75f1 / bb624cc3 / 5ec38b6a / #1c600f67 選 A），要求維持 libs/modx 兩層分工、無源語假設並一次堵住 3 處有限集破口。"
  interrupts: false
  revisit: null
efforts:
  open: true
  note: "尚在 Design convergence，待 nestjs-libs/architect 核對 S1 共用庫公開介面相容性與實測確認後再估點（Schema 預設未估）。"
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
  - id: "inbound:de666873"
    kind: cited
    source: "inbound:de666873-fd44-4fb6-8719-8b8ac4261037 (不偵測語言、對外有限錯誤碼集合、內部錯照常走日誌與 Sentry)"
    decided_by: Daniel
  - id: "inbound:bb624cc3"
    kind: cited
    source: "inbound:bb624cc3-a55a-47fb-993d-4d663691e7db + inbound:5ec38b6a-2496-4701-8681-693cdc025eaa (維持 libs 契約層與 modx 插件層分工，沿用 modx 收斂)"
    decided_by: Daniel

problem:
  goal: "任何導入 nestjs-libs（Oops 錯誤架構）與 modx i18n 插件的服務，只需宣告沒傳語言時的預設目標語（defaultTargetLocale）與自己的靜態雙語錯誤表，即可在 HTTP／GraphQL 出口將所有有限 8 位錯誤碼（含框架內建 15 碼與未知 500 兜底）無源語假設地正確顯示為目標語；內部錯誤照常打日誌與進 Sentry，gRPC 內部契約不受影響。"
  xyp:
    surface_symptom_y: "各專案設定單一「預設源語言」、執行 `if (target === assumedSource) return raw` 直返捷徑，並用 CJK 字元正則猜源語言（如 modx main 與 PR #28）。"
    root_cause_x: "三種正交語言概念（原文寫的語種／無語言頭預設目標語／當次請求目標語）被混為一談，框架內建中文 Oops 與專案英文文案混寫，加上 0x0101GN01/0x0101GN02 共用 8 位碼與未知 500 繞過翻譯，破壞了對外有限集不變量，且 Calo 未套用 modx 造成兩套實作分叉。"
    why_not_y:
      - "單靠 `if (target === defaultLocale) return raw` 遇混寫中文（如 libs GN09 或漏改產品文案）時，英文用戶仍直接看到中文。"
      - "靠字元正則猜語言對混合文字（如含中文產品名的英文錯句）必然誤判，寫入錯誤快取槽位。"
      - "將 DB/LLM 翻譯引擎塞進 nestjs-libs 會打破 libs（契約／攔截／純工具）與 modx（帶儲存與應用的插件）既有分層（Daniel bb624cc3 / 5ec38b6a）。"
  scope: |
    In-Scope:
      - S1（nestjs-libs）：保留 PR #156 的 Fetch Headers 讀取與去除 II18nService Prisma 耦合；新增 optional `cacheableByCode` 提示、`NON_CODE_CACHEABLE_ERROR_KEYS`（0x0101GN01、0x0101GN02）、`UNKNOWN_ERROR_I18N_KEY`（系統未知 500 固定兜底接進翻譯層）；維持 gRPC 不翻譯、內部細節照常進日誌與 Sentry。
      - S2（modx registry/addons/i18n）：重構為無源語假設、無直返捷徑之新版 i18n 插件；L1 記憶體靜態目錄優先 → L2 `async-cache-dedupe` 併發合併與快取 → L3 Prisma `i18n_messages`（新增可空 `source_hash`）→ L4 Singleflight LLM 補譯與 fail-soft 保底；徹底移除 `detectLanguage` 正則與 `error-source.ts` 依賴。
      - S3（calo-server）：保留產品雙語靜態錯誤表與契約鎖定 gRPC 原文，補套新版 modx i18n 插件，驗收後移除重複自寫翻譯引擎；對齊 CALO-SPEC-122 的 `@app/utils/locale`（Phase 1）與 `zh-Hant` 靜態目錄（Phase 2）。
      - S4（unee-server）：升級新版 libs 與 modx 插件，移除硬寫死中文直返與字元正則，並清查既有 3 處 `Oops.Block.NotFound`（0x0101GN02）與 9 處 `Oops.Validation`（0x0101GN01）。
    Out-of-Scope:
      - 內部服務間 gRPC 錯誤訊息翻譯（如 calo-server `proposal-refusal.ts` 8 處受契約鎖定字串）。
      - 一般 AI 對話輸出與非錯誤業務文案多語（歸 CALO-SPEC-122 Phase 1/2 與各產品線）。
      - 本規格不包含 PR 合併、發布、生產環境部署或變更 GitHub 帳單／Actions 額度設定。
    Costliest Mistake: |
      1) 在資料庫或 AI 服務同時故障（如 GN09 / AI01）時依賴 DB 查詢或即時翻譯，導致用戶在系統故障當下看到未翻譯原文甚至二次崩潰。
      2) 允許 0x0101GN01（Validation）或 0x0101GN02（NotFound）按單一 8 位碼寫入全域快取，導致不同錯誤原因或含用戶參數的錯句跨請求串句洩漏個資。

evidence:
  baselines:
    - repo: nestjs-libs
      ref: "main@3d4db5f"
    - repo: modx
      ref: "main@23ee41d"
    - repo: calo-server
      ref: "PR#1178@246c1d227a5edad26734c4f7e22b74ae4fdb99b6"
    - repo: unee-server
      ref: "local-working-tree (2026-12-21 inspection)"
    - repo: calo-contract
      ref: "CALO-SPEC-122 PR#1066@13bca6e1"
  notes: |
    - nestjs-libs `nest/src/exceptions/oops.ts:157-351`：內建全部 15 個 Oops 工廠（GN01..GN11、AI01/AI02/AI04/AI05）的 `userMessage` 全為中文；`any-exception.filter.ts:519` 之 `SysEnv.I18N_EXCEPTION_ENABLED` 預設 `false`；`:587` 以物件索引讀 `headers['x-locale']` 會遺失 GraphQL Fetch `Headers`。
    - nestjs-libs `nest/src/exceptions/any-exception.filter.ts:147,226-235,316`：未識別 500 異常統一回 `UNKNOWN_ERROR_PUBLIC_MESSAGE = 'Internal server error'`，與 `toErrorDescriptor` 映射異常（401/404 等）皆未經翻譯層。
    - nestjs-libs `nest/src/exceptions/oops-error.ts:51`：`getCombinedCode()` 為完整 8 位碼 `{errorCode}{oopsCode}`（前 4 位如 `0x0101` 為類型碼，後 4 位如 `GN01`/`US01` 為業務細節碼）。
    - modx `registry/addons/i18n/files/src/generic/i18n/i18n.service.ts:498-553`：硬寫死 `if (resolvedLang === LanguageCode.ZhHans) return sourceMessage` 並以 `/[\u4e00-\u9fff]/` `detectLanguage` 猜源語言；`i18n.prisma` 既有表無 `source_hash` 欄。
    - unee-server `src/env.ts:24-25` 設 `APP_I18N_DEFAULT_LOCALE = LanguageCode.En`，但 `src/generic/i18n/i18n.service.ts:487-490` 硬寫死中文直返。
    - calo-server `src/infrastructure/i18n/i18n.service.ts:1-193`：未套 modx，自寫精簡目錄優先服務（`SOURCE_LOCALE = 'en'`、`ENABLED_LOCALES = ['en', 'zh-Hans']`、手寫 `Map` 60s 快取與 `inflight`）。
    - 三倉依賴實查：`modx`、`calo-server`、`unee-server` 的 `package.json` 皆已安裝 `async-cache-dedupe: ^3.4.0`；`modx` 的 redis/weatherapi/flight 插件已使用該套件。
    - 四服務實掃 `Oops.Validation(` / `Oops.Block.NotFound(`：`unee-server` 9/3、`unee-ai-persona` 5/0、`calo-server` 14/0、`calo-agents` 13/0（`calo-voice` 未在本機）。
    - 與 `calo:output-designer` 對齊回覆（4b82264a）：`CALO-SPEC-122` Phase 1（#1066 @13bca6e1）提供 `@app/utils/locale` `canonicalizeLocaleTag`（刻意拒收裸 `'zh'`／`en_US`、補齊 5 個中文區書寫體）；`zh-Hant` 靜態錯誤目錄已移至 Phase 2（`CALO-LANGUAGE-PHASE2-PASSTHROUGH-COPY`），要求維持 `en`/`zh-Hans`/`zh-Hant` 三套獨立目錄。

alternatives: |
  已查過之業界與本倉現成做法（依 seat-sop #19 預設禁止自寫通用機制）：
  - **目標語正規化**：直接復用平台內建 `Intl.Locale` 與 `CALO-SPEC-122` S0 規劃之 `@app/utils/locale`（`canonicalizeLocaleTag`）；若日後需多語系權重協商再評估 `@formatjs/intl-localematcher`。不自寫標籤解析器。
  - **記憶體快取＋併發去重（Singleflight）**：直接復用 `modx`/`calo-server`/`unee-server` 三倉已安裝的 `async-cache-dedupe@^3.4.0`（對齊 Go `singleflight` 語義），淘汰 `modx` 與 `calo-server` 兩份各自手寫的 `Map` 鎖與 60s TTL 邏輯。
  - **原文指紋雜湊**：直接用 Node/Bun 內建 `node:crypto` `createHash('sha256')`，不裝額外套件。
  - **參數化訊息**：固定文案沿用 `calo-server` 既有的平面靜態目錄結構；若錯誤訊息含動態變數／複數，採用業界標準 `intl-messageformat`（ICU MessageFormat），不手寫佔位符替換。
  - **不採用 `i18next` / `@formatjs/intl` 整套框架**：本規格僅涵蓋伺服器端「有限 8 位錯誤碼對照＋表外 LLM 補譯快取」，引入整套前端 i18n runtime 與抽提 CLI 反而增加 bundle 與概念冗餘；僅需在 CI 加靜態掃描門禁（復用 `calo-server#1178` 模式）。
  - **不將翻譯引擎收進 `nestjs-libs`**：依 Daniel 拍板（`bb624cc3` / `5ec38b6a`），`nestjs-libs` 維持契約／攔截／純工具層，帶 DB 與快取的翻譯引擎留在 `modx` 插件層；不保留 PR #28 的 `error-source.ts` 單一源語假設方案。

design: |
  ### 消費者鏈（Consumer Chain）
  ```text
  終端用戶（HTTP / GraphQL 客戶端）
  ← 對外錯誤回應（HTTP JSON body.message / GraphQL GraphQLError.message & extensions）
  ← 協議邊界攔截層（nestjs-libs AnyExceptionFilter：僅 HTTP/GraphQL 翻譯；gRPC 原樣保留；內部明細照常進 Logger/Sentry）
  ← 翻譯契約介面（nestjs-libs II18nService.translateErrorMessage）
  ← 翻譯引擎插件（modx registry/addons/i18n I18nService：L1 靜態表 → L2 async-cache-dedupe → L3 Prisma source_hash → L4 Singleflight LLM）
  ← 原始生產者（Oops 15 個內建工廠 / 業務 8 位碼 OopsError / 未知 500 兜底 UNKNOWN_ERROR_I18N_KEY）
  ```

  ### 核心介面宣告（TypeScript，Zero `any`，附 source / consumer / degrade）
  ```ts
  // nestjs-libs: nest/src/common/i18n.interface.ts

  /**
   * 兩個共用後 4 位碼的 8 位組合碼（Oops.Validation / Oops.Block.NotFound）：
   * 不同呼叫點共享同一 key，禁止按單一 8 位碼寫入全域翻譯快取，防止跨請求串句或洩漏參數。
   * source: Oops.Validation / Oops.Block.NotFound 實作
   * consumer: AnyExceptionFilter 與 modx I18nService
   * degrade: 當 key 在此集合內時，預設標記 cacheableByCode = false
   */
  export const NON_CODE_CACHEABLE_ERROR_KEYS = new Set<string>([
    'errors.0x0101GN01',
    'errors.0x0101GN02',
    'errors.0x0101VALIDATION_ERROR',
  ]);

  /**
   * 系統未知 500 錯誤兜底的穩定翻譯鍵（對應 UNKNOWN_ERROR_PUBLIC_MESSAGE）。
   * source: AnyExceptionFilter 未知異常分支（原始異常僅進日誌與 Sentry）
   * consumer: AnyExceptionFilter 呼叫 II18nService.translateErrorMessage & 各服務靜態目錄
   * degrade: 翻譯關閉或失敗時回退 UNKNOWN_ERROR_PUBLIC_MESSAGE
   */
  export const UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99';

  export interface ErrorTranslationRequest {
    /**
     * 穩定錯誤鍵，格式 `errors.<8位combinedCode>` 或 UNKNOWN_ERROR_I18N_KEY。
     * source: AnyExceptionFilter 從 OopsError.getCombinedCode() 或未知 500 常量產生
     * consumer: I18nService L1 靜態目錄 / L2 async-cache-dedupe / L3 DB 查詢
     * degrade: 非合法鍵格式直接回退 sourceMessage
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
     * 是否允許以錯誤碼 `key` 作為全域快取與靜態目錄命中鍵。
     * source: AnyExceptionFilter 依 !NON_CODE_CACHEABLE_ERROR_KEYS.has(key) 填入（可選以保向後相容）
     * consumer: I18nService 決定是否跳過 L1/L2/L3 按碼快取
     * degrade: 缺省時 I18nService 依 NON_CODE_CACHEABLE_ERROR_KEYS 自行判定
     */
    cacheableByCode?: boolean;
  }

  export interface II18nService {
    /**
     * 讀取指定目標語之平面錯誤對照表（key -> localized string）。
     * source: 各服務之 I18nService 實作
     * consumer: 相容既有呼叫方與管理後台
     * degrade: DB 異常時仍回傳 L1 記憶體靜態表內容
     */
    getMessagesByLocale(locale: string): Promise<Record<string, unknown>>;

    /**
     * 無源語假設、無直返捷徑之錯誤文案翻譯主入口。
     * 不再要求暴露 Prisma delegates（儲存實作完全歸翻譯服務插件自身）。
     * source: AnyExceptionFilter（HTTP / GraphQL 出口）
     * consumer: 對外錯誤回應 message 欄位
     * degrade: 任何異常（DB 斷線、LLM 失敗、逾時）皆 fail-soft 回傳 sourceMessage，絕不二次拋錯
     */
    translateErrorMessage(options: ErrorTranslationRequest): Promise<string>;
  }

  // modx: registry/addons/i18n/files/src/common/i18n/error-catalog.interface.ts
  export type StaticErrorCatalogEntry = {
    /** 穩定錯誤鍵，如 `errors.0x0401GN09` */
    key: string;
    /** 目標語閉集對照表（例如 { en: '...', 'zh-Hans': '...', 'zh-Hant'?: '...' }） */
    messages: Readonly<Record<string, string>>;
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
     * 隨程式碼打包的記憶體靜態錯誤目錄（涵蓋框架 15 碼＋未知 500 兜底＋產品有限碼）。
     * source: 專案 `src/common/i18n/error-messages.ts` + 框架預設種子
     * consumer: I18nService L1 零 I/O 查詢
     * degrade: 找不到時記 `catalog_miss` 結構化告警並進 L2/L3/L4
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
  2. allowCodeCache = req.cacheableByCode ?? !NON_CODE_CACHEABLE_ERROR_KEYS.has(req.key)
     if !allowCodeCache:
       return req.sourceMessage  // 禁止按單一 8 位碼快取，防跨請求串句/個資洩漏
  3. L1 記憶體靜態目錄查詢（0 DB、0 模型、掛庫亦生效）：
     hit = staticMap.get(resolvedLocale)?.get(req.key)
     if hit: return hit
  4. 記結構化告警 fallback/catalog_miss { key, locale: resolvedLocale }（低基數錯誤碼，不含原文與個資）
  5. 若未配置 I18N_TRANSLATION_MODEL：return req.sourceMessage
  6. sourceHash = createHash('sha256').update(req.sourceMessage).digest('hex').slice(0, 16)
     cacheKey = `${req.key}:${resolvedLocale}:${sourceHash}`
  7. L2/L3/L4 透過 async-cache-dedupe（內建 TTL + Singleflight 併發合併）：
     - 先查 Prisma `i18nMessage.findUnique({ where: { key_languageCode: { key: req.key, languageCode: resolvedLocale } } })`
     - 僅當 `row.sourceHash === sourceHash && row.content` 時命中回傳（舊列 `sourceHash === null` 視為需重翻或回退 staticCatalog）
     - 未命中則呼叫 LLM 補譯（帶逾時上限，如 3000ms；失敗即 catch 記 warn 並回退 req.sourceMessage）
     - 成功寫回 Prisma（upsert `i18nTranslationKey` + `i18nMessage` 並記錄 `sourceHash` 與 `isAIGenerated: true`，不覆蓋人工 `isAIGenerated: false` 列）
  ```

  ### AI Context Engineering（L4 表外長尾 LLM 補譯 Prompt 契約）
  - **觸發條件與決策**：僅在 L1 靜態表未命中、L2/L3 無匹配 `sourceHash`、且 `cacheableByCode === true` 時觸發；模型唯一決策是「將輸入錯誤文案準確譯為指定目標語」。
  - **Context Slot 盤點**：
    - `targetLocale`（source: 協商後固定標籤；epistemic: observed；authority: executable truth；lifetime: turn）
    - `key`（source: 8 位錯誤碼；epistemic: observed；authority: descriptive context；lifetime: turn）
    - `sourceMessage`（source: 呼叫點原文；epistemic: observed；authority: descriptive context；lifetime: turn）
    - （刻意**不傳**「sourceLanguage」猜測欄位、**不傳**用戶請求標頭或個資、**不傳**現在時間錨點）
  - **Prompt 注意力與維護註釋分離**：
    - 模型可見指令只留當次生成可執行的要求：「將下列錯誤提示準確翻譯為 `{targetLocaleDisplayName}`；若原文已是該語言則維持自然表達且不可改意；完整保留所有 `{placeholder}` 佔位符；只輸出譯文，不加引號或解釋。」
    - 維護緣由（為何不假設源語言、為何不傳用戶資訊、下游將以 `sourceHash` 快取且人工目錄會覆蓋）只留在程式碼註釋，不塞入模型 Prompt。
  - **輸出邊界校驗**：譯文去除前後多餘空白與引號；若為空或遺失原 `{placeholder}` 集合，視同翻譯失敗 fail-soft 回退 `sourceMessage` 且不寫入快取。

  ### 協議語義與混合版本部署順序（Deployment Ordering）
  - **gRPC**：完全不經過錯誤翻譯，維持原 `GrpcExceptionFilter` 與 `x-oops-error-bin` 傳播契約。
  - **HTTP / GraphQL**：只替換對外展示 `message`（及 GraphQL `extensions.userMessage`），不更動 `code`、`httpStatus`、`internalDetails` 與 Sentry 上報條件。
  - **混合版本安全順序**：
    1. **S1（nestjs-libs）**：所有新增欄位（`cacheableByCode`）設為 optional，移除 `II18nService.prisma` 屬性要求；新 `AnyExceptionFilter` 對舊版 `modx`／Calo `I18nService` 仍完全相容（舊服務忽略額外 optional 欄位）。
    2. **S2（modx）**：Prisma `i18n_messages` 新增可空 `source_hash String? @map("source_hash")`（不破壞舊讀寫器，舊列 `null` 安全降級）；`modx` addon 移除 `detectLanguage` 與 `error-source.ts` 要求。
    3. **S3（calo-server）**：先導入新版 libs 並補套 modx i18n 插件（沿用 Calo 既有 `ERROR_MESSAGES` 作為 `staticCatalog`），驗證雙語／`GN01`／未知 500 後再移除舊 193 行 `I18nService`。
    4. **S4（unee-server）**：升級 libs 與 modx 插件，移除中文直返與正則，並分批給既有 `0x0101GN02`（3 處）與業務專屬 `0x0101GN01`（9 處）獨立後 4 位碼。

architecture_review:
  readers_writers:
    - target: "nestjs-libs: nest/src/common/i18n.interface.ts"
      role: writer
      impact: "移除 prisma delegate 要求，新增 NON_CODE_CACHEABLE_ERROR_KEYS、UNKNOWN_ERROR_I18N_KEY 與 optional cacheableByCode"
    - target: "nestjs-libs: nest/src/exceptions/any-exception.filter.ts"
      role: writer
      impact: "保留 Fetch Headers 讀取；未知 500 固定兜底接翻譯；傳遞 cacheableByCode；保持 gRPC 不翻譯與 Sentry/日誌不變"
    - target: "modx: registry/addons/i18n/files/prisma/schema/i18n.prisma"
      role: writer
      impact: "i18n_messages 新增可空 source_hash 欄位（維持既有 @@unique([key, languageCode]) 與外鍵不變）"
    - target: "modx: registry/addons/i18n/files/src/generic/i18n/i18n.service.ts"
      role: writer
      impact: "移除 detectLanguage 與直返捷徑，改採 L1 靜態表 → L2 async-cache-dedupe → L3 DB sourceHash → L4 Singleflight LLM"
    - target: "modx: registry/addons/i18n/addon.config.ts"
      role: writer
      impact: "宣告 async-cache-dedupe 依賴並新增靜態錯誤目錄 user-files 範本（skipIfExists / skipOnUpgrade）"
    - target: "calo-server: src/infrastructure/i18n/i18n.service.ts & error-messages.ts"
      role: writer
      impact: "S3 補套 modx 插件後移除重複自寫翻譯服務，保留既有靜態 ERROR_MESSAGES 與 proposal-refusal.ts 契約鎖定 gRPC 原文"
    - target: "unee-server: src/generic/i18n/i18n.service.ts"
      role: writer
      impact: "S4 升級 modx 新版插件，消除中文直返與字元正則，遷移 3 處 NotFound 與 9 處 Validation"
  notes: |
    - CFT-01 / DEF-02：目標語在入境邊界即由 canonicalizeLocaleTag 與 defaultTargetLocale 正規化，未知標籤不拋錯也不猜測語種。
    - DEF-01 / DEF-09：L1 靜態目錄保證掛庫／掛 AI 時高頻錯與 UNKNOWN_ERROR_I18N_KEY 仍能輸出目標語；表外 LLM 翻譯僅作長尾補位且記 catalog_miss 告警。
    - 既有 Prisma 唯一鍵 `@@unique([key, languageCode])` 保留不變：因不允許一碼多文進入快取，同碼改字時更新 `source_hash` 覆蓋舊 AI 譯文（保留人工 `isAIGenerated: false` 列權威）。

phases:
  - id: P1
    goal: "完成兩層契約與插件改造（nestjs-libs S1 + modx S2），並以離線故障注入與混合版本測試驗證無源語假設與 3 破口收口。"
    not_in_phase:
      - "calo-server 與 unee-server 實際補套升級（見 P2）"
      - "CALO-SPEC-122 Phase 2 繁體產品文案編寫"
      - "GitHub Billing & plans 帳單修復與 modx 遠端 CI 重跑"
    status: planned
  - id: P2
    goal: "完成 calo-server 補套 modx 插件收斂重複實作（S3）與 unee-server 升級及 GN01/GN02 清債（S4）。"
    not_in_phase:
      - "gRPC 內部契約翻譯"
      - "一般 AI 對話與非錯誤業務文案"
    status: planned

requirements:
  - id: R1
    text: "取消錯誤原文源語言假設與 `if (target === source) return raw` 直返捷徑；`I18N_DEFAULT_LOCALE` 僅作為無請求語言頭時之預設目標語，任何目標語（含 en）皆一律走 L1 靜態目錄查詢流程。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:46892b82, 7a07c1c3, de666873"
    who: code
    scenario: "英文用戶請求遇見 nestjs-libs 內建中文 Oops.Panic.Database (0x0401GN09) 或產品漏改的中文錯句，發生於每次混寫錯誤觸發時。"
    why: "原本直返捷徑把假設源語當成目標語，導致混寫或漏寫直接洩漏錯誤語種給終端用戶。"
  - id: R2
    text: "維持 nestjs-libs（契約、攔截、純工具）與 modx（帶儲存與快取之 i18n 插件實作）兩層分工；II18nService 移除 Prisma delegate 要求，翻譯引擎不得塞進 nestjs-libs。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:bb624cc3, 5ec38b6a"
    who: code
    scenario: "Calo、Unee 與未來專案引用同一份 libs 與 modx 插件，不因 libs 強綁 Prisma 而無法單測或迫使消費倉另寫一套。"
    why: "保護既有分層邊界，讓無 DB 的單測與自訂儲存仍可消費 libs 契約。"
  - id: R3
    text: "記憶體 L1 靜態目錄優先命中（涵蓋框架 15 個內建 Oops 碼與 UNKNOWN_ERROR_I18N_KEY）；表外有限碼改用已安裝套件 async-cache-dedupe 做 L2 快取與併發去重，L3 Prisma i18n_messages 記錄 source_hash（sha256 前 16 hex），改字即失效重翻，徹底移除 detectLanguage 字元正則。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:de666873, b4dd75f1 + 四倉依賴盤點"
    who: code
    scenario: "資料庫離線（GN09）或 AI 模型故障（AI01）當下用戶觸發報錯；以及產品改寫某錯誤碼文案但不改碼時。"
    why: "系統故障時 DB 與 LLM 同時不可用，必須靠 L1 靜態表保底；不綁原文指紋會永久吐出舊譯文，用正則會誤判混合文字。"
  - id: R4
    text: "AnyExceptionFilter 保留 Fetch Headers x-locale 讀取（PR #156），並將系統未知 500 固定兜底（UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99'）接入翻譯層與靜態目錄；非 Oops 之已知框架異常仍維持既有狀態碼與映射，內部細節照常打日誌與進 Sentry。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel #1c600f67 A / inbound:c70d4efc + PR #156"
    who: code
    scenario: "GraphQL Fetch 請求帶 X-Locale，或中文／繁體用戶觸發未捕捉的未知 500 異常時。"
    why: "堵住現有 GraphQL Fetch 漏讀語言頭與未知 500 繞過翻譯直接吐英文 Internal server error 的破口。"
  - id: R5
    text: "明定共用 8 位碼 0x0101GN01（Oops.Validation）與 0x0101GN02（Oops.Block.NotFound）及 0x0101VALIDATION_ERROR 禁止按單一 8 位碼共用翻譯快取（NON_CODE_CACHEABLE_ERROR_KEYS / cacheableByCode=false），避免跨請求串句或洩漏參數。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel #1c600f67 A + unee/calo 實掃（9/3、14/0）"
    who: code
    scenario: "unee-server 同時出現『音量 0-100』與『缺少產品標識』（皆 0x0101GN01），或『設備不存在』與『用戶不存在』（皆 0x0101GN02）。"
    why: "共用後 4 位碼造成同碼異文碰撞，若按單碼快取會張冠李戴並洩漏帶參數錯句。"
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
    text: "P2 階段完成 calo-server 補套新版 modx i18n 插件並移除重複自寫翻譯服務（保留雙語靜態表），以及 unee-server 升級並評估遷移既有 3 處 NotFound 與 9 處 Validation 至獨立後 4 位碼；目標語正規化複用 CALO-SPEC-122 S0 之 @app/utils/locale（對裸 'zh' 做過渡守衛）。"
    level: Need
    state: phase
    phase: P2
    source: "Daniel inbound:bb624cc3, 5ec38b6a + calo:output-designer 4b82264a"
    who: code
    scenario: "Calo 與 Unee 兩套產品正式收斂至單一 modx 插件實作，後續接入 CALO-SPEC-122 Phase 2 繁體目錄。"
    why: "清掉當初未套用 modx 留下的雙套實作分叉債，避免日後每次加語種或改快取都要兩邊同步。"

promises:
  - id: M1
    slice: S1
    title: libs 無源語假設翻譯契約與 Fetch Headers 讀取
    statement: II18nService 移除 Prisma delegate 依賴並新增 optional cacheableByCode，AnyExceptionFilter 完整支援 HTTP 一般 headers 與 GraphQL Fetch Headers 讀取 x-locale，並保持 gRPC 內部契約零翻譯與 Sentry／日誌行為不變。
  - id: M2
    slice: S1
    title: 堵住 3 處有限集破口（未知 500 兜底與 GN01/GN02 禁單碼快取）
    statement: 未知 500 固定兜底透過 UNKNOWN_ERROR_I18N_KEY 進入翻譯層；NON_CODE_CACHEABLE_ERROR_KEYS（0x0101GN01、0x0101GN02、0x0101VALIDATION_ERROR）預設傳遞 cacheableByCode=false。
  - id: M3
    slice: S2
    title: modx 新版 i18n 插件（無直返、L1 靜態優先、指紋快取、去正則）
    statement: modx i18n 插件徹底移除 detectLanguage 與 target===source 直返捷徑，改採 L1 靜態表 → L2 async-cache-dedupe → L3 Prisma source_hash → L4 Singleflight LLM（含佔位符校驗與 fail-soft 保底）。
  - id: M4
    slice: S2
    title: 混合版本與舊列相容性
    statement: i18n_messages 新增可空 source_hash 欄位，舊列 null 不崩潰且優先走 L1 靜態表；人工目錄列（isAIGenerated=false）永不被 AI 譯文覆蓋。
  - id: M5
    slice: S3
    title: calo-server 補套 modx 插件收斂重複引擎
    statement: calo-server 保留既有靜態 ERROR_MESSAGES 與 gRPC proposal-refusal.ts 契約，接入新版 modx i18n 插件後刪除重複自寫 I18nService，並通過覆蓋門禁掃描。
  - id: M6
    slice: S4
    title: unee-server 升級並清理既有混寫與共用碼
    statement: unee-server 升級新版 libs 與 modx 插件，移除硬寫死中文直返與正則，完成既有 3 處 NotFound（0x0101GN02）與關鍵 Validation 遷移評估／更新。

tests:
  - id: T1
    covers: [M1]
    slice: S1
    negative: false
    check: "HTTP Express headers 與 GraphQL Fetch Request Headers 攜帶 X-Locale: en 遇 Oops.Panic.Database (0x0401GN09) → 均傳入相同 key/targetLanguage='en' 並輸出英文；刪除 Fetch Headers 讀取即轉紅。"
  - id: T2
    covers: [M2]
    slice: S1
    negative: true
    check: "未捕捉之未知 Error 進入 HTTP/GraphQL 出口（翻譯開啟、x-locale: zh-Hans）→ 呼叫 translateErrorMessage 帶 UNKNOWN_ERROR_I18N_KEY='errors.0x0405GN99' 且原始異常仍進日誌與 Sentry；移除未知 500 翻譯接線即轉紅。"
  - id: T3
    covers: [M2]
    slice: S1
    negative: true
    check: "Oops.Validation（0x0101GN01）與 Oops.Block.NotFound（0x0101GN02）進入 AnyExceptionFilter → 傳給翻譯層的 cacheableByCode 必為 false；從 NON_CODE_CACHEABLE_ERROR_KEYS 移除任一碼即轉紅。"
  - id: T4
    covers: [M1]
    slice: S1
    negative: true
    check: "gRPC 攔截器遇契約鎖定 OopsError（含中文或英文原文）→ 不呼叫 II18nService，x-oops-error-bin 原樣傳遞；若誤將 gRPC 接入翻譯即轉紅。"
  - id: T5
    covers: [M3]
    slice: S2
    negative: false
    check: "請求 targetLanguage='en'（等於 defaultTargetLocale='en'）但 sourceMessage 為中文（0x0401GN09 或漏寫中文）→ 不直返中文，命中 L1 靜態表輸出英文；加回 target===defaultLocale 直返即轉紅。"
  - id: T6
    covers: [M3]
    slice: S2
    negative: true
    check: "注入 DB 離線與 LLM 失敗／逾時 → 命中 L1 靜態表的 15 碼與 UNKNOWN_ERROR_I18N_KEY 仍輸出目標語且零拋錯；表外碼 fail-soft 回 sourceMessage；改動順序把 DB 查詢移至 L1 之前即轉紅。"
  - id: T7
    covers: [M3, M4]
    slice: S2
    negative: false
    check: "表外碼並發 5 次相同請求 → async-cache-dedupe 僅觸發 1 次 LLM 呼叫；隨後變更 sourceMessage（key 不變）→ sourceHash 改變觸發重翻並更新 DB，不回舊譯文；移除 sourceHash 比對即轉紅。"
  - id: T8
    covers: [M4]
    slice: S2
    negative: true
    check: "混合版本：舊版 Prisma 列（source_hash=null）被新版插件讀取不崩潰；人工列（isAIGenerated=false）永不被 L4 補譯覆寫；新 AnyExceptionFilter 配舊版忽略 cacheableByCode 之 I18nService 仍正常運作。"
  - id: T9
    covers: [M3]
    slice: S2
    negative: true
    check: "L4 LLM 補譯吐出空字串或遺失 `{name}` 佔位符 → 拒絕寫入快取並 fail-soft 回 sourceMessage；同時驗證 Prompt 文字不含源語假設與用戶個資。"
  - id: T10
    covers: [M5, M6]
    slice: S3
    negative: false
    check: "calo-server 補套新版 modx 插件後，通過原有雙語目錄／372 斷言與 gRPC 邊界回歸且移除舊自寫 I18nService；靜態掃描門禁覆蓋 libs 15 碼 + 產品碼 + UNKNOWN_ERROR_I18N_KEY。"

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
    condition: "待 nestjs-libs/architect 核對公開介面與 5 服務混合版本相容性；合併時機須對齊 PR #156 收尾"
    depends_on: []
    note: "承接並擴展 PR #156，保留 Fetch Headers 與去除 Prisma 耦合"
    tasks:
      - { id: S1.1, text: "更新 II18nService、NON_CODE_CACHEABLE_ERROR_KEYS 與 UNKNOWN_ERROR_I18N_KEY", requirements: [R1, R2, R5], done: false }
      - { id: S1.2, text: "更新 AnyExceptionFilter（Fetch Headers、未知 500 接翻譯、cacheableByCode 傳遞、gRPC 隔離）與 T1-T4 測試", requirements: [R4, R5, R6], done: false }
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
    note: "承接並重構 modx PR #28（移除 error-source.ts 單一源語設計）"
    tasks:
      - { id: S2.1, text: "i18n.prisma 新增可空 source_hash 與 addon.config.ts 宣告 async-cache-dedupe + 靜態目錄範本", requirements: [R2, R3], done: false }
      - { id: S2.2, text: "重寫 I18nService（無直返、L1→L2 async-cache-dedupe→L3 sourceHash→L4 Singleflight LLM + 佔位符守衛）與 T5-T9 測試", requirements: [R1, R3, R6], done: false }
  - id: S3
    phase: P2
    kind: core
    stage: Design convergence
    merge_mode: timing
    impl_paths:
      - src/infrastructure/i18n/
      - src/common/exceptions/calo-exception.filter.ts
    condition: "待 S1+S2 準備就緒且與 calo/output-designer（CALO-SPEC-122 S0/Phase 2）對齊後開工；需產品驗收"
    depends_on: [S1, S2]
    note: "calo-server 補套 modx 插件並淘汰重複自寫翻譯服務"
    tasks:
      - { id: S3.1, text: "calo-server 接入新版 libs 與 modx 插件、遷移靜態 ERROR_MESSAGES 並驗證 T10 與覆蓋門禁", requirements: [R7], done: false }
  - id: S4
    phase: P2
    kind: debt
    stage: Design convergence
    merge_mode: timing
    impl_paths:
      - src/generic/i18n/
    condition: "待 S1+S2 穩定並與 unee/developer 對齊升級窗口；不阻塞 P1 驗收"
    depends_on: [S1, S2]
    note: "unee-server 升級並清理 3 處 NotFound（0x0101GN02）與 9 處 Validation（0x0101GN01）"
    tasks:
      - { id: S4.1, text: "unee-server 升級新版 libs + modx 插件並盤點遷移 GN01/GN02 共用碼", requirements: [R7], done: false }

destinations:
  - item: "modx PR #28 遠端 Actions run 50672627238 帳單／額度阻塞（需 Daniel 於 GitHub Billing & plans 處理）"
    kind: 待决定
    to: "task:NESTLIBS-TASK-40"
    detector: "Daniel 處理付款／額度上限後，於 modx PR #28 重跑 5 項 test-templates (*) 並記回 NESTLIBS-TASK-40"
  - item: "CALO-SPEC-122 Phase 2 繁體（zh-Hant）靜態錯誤目錄內容（歸 calo/output-designer）"
    kind: 延后
    to: "spec:CALO-SPEC-122"
    detector: "CALO-SPEC-122 Phase 1 R4 過審且進入 Phase 2（CALO-LANGUAGE-PHASE2-PASSTHROUGH-COPY）時對齊"
  - item: "calo-voice 未在本機，尚未補掃 Oops.Validation / Oops.Block.NotFound"
    kind: 验收
    to: "task:NESTLIBS-TASK-40"
    detector: "取得 calo-voice checkout 後執行 rg 補掃並更新本表（S3/S4 執行前）"
  - item: "MODX-I18N-HANDOFF 首次跨倉協作效果復核（歸 nestjs-libs/architect）"
    kind: 验收
    to: "validation:MODX-I18N-HANDOFF"
    detector: "NESTLIBS-TASK-40 首次跨倉驗收時主動通知 nestjs-libs/architect 復核"

verdicts: []
---

# LIBS-SPEC-004 · Oops 錯誤多語言兩層契約與 modx i18n 插件重構：無源語假設、有限錯誤碼集合、靜態目錄優先與內容指紋快取

狀態：Proposal（`Design convergence`）。待 `nestjs-libs/architect` 核對 `S1` 共用庫公開介面相容性與估點確認後，才進入 `Ready` 審查與實作。本文件目前僅作設計收斂，不授權合併、發布或部署。

## 現狀事實

| 事實 | 位置 | 基線 | probe |
| --- | --- | --- | --- |
| 框架內建 15 個 Oops 工廠 `userMessage` 皆硬寫死中文 | `nest/src/exceptions/oops.ts:157-351` | `main@3d4db5f` | `rg -n "oopsCode:" nest/src/exceptions/oops.ts` 列出 GN01–GN11、AI01/AI02/AI04/AI05 全數中文 |
| `getCombinedCode()` 為完整 8 位碼（前 4 位類型＋後 4 位細節） | `nest/src/exceptions/oops-error.ts:51` | `main@3d4db5f` | 實讀 `oops-error.ts:51` 與 `error-codes.ts:14-56` |
| `I18N_EXCEPTION_ENABLED` 預設關閉且讀 `headers['x-locale']` 遺失 Fetch Headers | `nest/src/exceptions/any-exception.filter.ts:519,587` | `main@3d4db5f` | 實讀 `any-exception.filter.ts:519-595`；PR #156 已補 Fetch Headers 測試 |
| 未知 500 固定回 `'Internal server error'` 且繞過翻譯層 | `nest/src/exceptions/any-exception.filter.ts:147,226-235,316` | `main@3d4db5f` | 實讀 `any-exception.filter.ts` HTTP 與 GraphQL 分支 |
| `modx` 主幹硬寫死中文直返並以正則猜源語言 | `registry/addons/i18n/files/src/generic/i18n/i18n.service.ts:498-553` | `modx main@23ee41d` | 實讀 `i18n.service.ts` 與 `i18n.prisma`（無 `source_hash` 欄） |
| `unee-server` 設 `APP_I18N_DEFAULT_LOCALE=En` 但硬寫死中文直返 | `unee-server/src/env.ts:24-25`、`i18n.service.ts:487-490` | 本機工作樹 | 實讀兩檔 |
| `calo-server` 未套 `modx`，自寫 193 行翻譯服務 | `calo-server/src/infrastructure/i18n/i18n.service.ts:1-193` | 本機工作樹 | 實讀全檔與 `error-messages.ts` |
| 三倉皆已安裝 `async-cache-dedupe: ^3.4.0` | `modx` / `calo-server` / `unee-server` `package.json` | 本機工作樹 | Python 掃描 `package.json` 並確認 `modx` redis/weather/flight 已使用 |
| 四服務實掃 `Oops.Validation(` / `Oops.Block.NotFound(` | `unee-server` 9/3、`unee-ai-persona` 5/0、`calo-server` 14/0、`calo-agents` 13/0 | 本機工作樹 | `rg -c` 統計；`calo-voice` 未在本機 |

## 假設與讀寫盤點

| 類別 | 項目 | 狀態／驗證依據 | 失效時退路／風險 |
| --- | --- | --- | --- |
| 假設（已查） | `@app/utils/locale` 的 `canonicalizeLocaleTag` 拒收裸 `'zh'`／`en_US` 並補齊 5 個中文區書寫體 | `calo:output-designer` 回覆 `4b82264a`（`CALO-SPEC-122 #1066 @13bca6e1`） | 若 `LIBS-SPEC-004` 早於 `S1b` 上線，呼叫端過渡層自行處理裸 `'zh'`，不假設函式自動轉 `'zh-Hans'` |
| 假設（已查） | `i18n_messages` 既有唯一鍵 `@@unique([key, languageCode])` 無其他寫入衝突約束 | 已實讀 `modx` `registry/addons/i18n/files/prisma/schema/i18n.prisma` | 新增可空 `source_hash` 不破壞既有讀寫 |
| 假設（未查） | Calo 與 Unee 線上資料庫既有 `i18n_messages` 歷史列總數與人工覆寫比例 | 尚未查詢線上 DB（僅確認 schema） | S3/S4 遷移時先做唯讀盤點，且程式碼保證絕不覆蓋 `isAIGenerated: false` 列 |
| 假設（未查） | `calo-voice` 是否存在 `Oops.Block.NotFound(`（`0x0101GN02`）呼叫點 | 該倉未在本機磁碟 | 列入 `destinations` 驗收項，S3/S4 開工前補掃 |

## 熵與債務表

| 債務／熵增來源 | 本規格處置 | 歸屬／去向 |
| --- | --- | --- |
| `if (target === source) return raw` 直返捷徑與 `detectLanguage` 字元正則 | `S2` 徹底刪除，改採無源語假設＋L1 靜態表＋`source_hash`（C1） | `modx`（`S2` 清零） |
| `II18nService` 暴露 Prisma delegates 與 Fetch Headers 漏讀 | `S1` 承接 PR #156 移除並修復（C1） | `nestjs-libs`（`S1` 清零） |
| 未知 500 繞過翻譯與 `0x0101GN01`/`0x0101GN02` 單碼快取串句風險 | `S1` 以 `UNKNOWN_ERROR_I18N_KEY` 與 `NON_CODE_CACHEABLE_ERROR_KEYS` 根除（C1/C4） | `nestjs-libs`（`S1` 清零） |
| 手寫 `Map` 快取與 `inflight` 併發鎖重複造輪子 | `S2` 改直接復用既有依賴 `async-cache-dedupe` | `modx`（`S2` 清零） |
| Calo 自寫 193 行翻譯服務與 `modx` 分叉 | `S3` 補套新版 `modx` 插件後刪除重複實作 | `calo-server`（`S3` 清零） |
| `modx` 遠端 Actions 帳單／額度阻塞（run `50672627238`） | 獨立列於 `destinations`，不擋規格設計 | Daniel（GitHub `Billing & plans`） |

## 需求條目

<!-- spec-header:tables begin (generated: spec_header.py tables --write) -->

| Phase | Goal | Not in phase | Points | Status |
| --- | --- | --- | --- | --- |
| P1 | 完成兩層契約與插件改造（nestjs-libs S1 + modx S2），並以離線故障注入與混合版本測試驗證無源語假設與 3 破口收口。 | calo-server 與 unee-server 實際補套升級（見 P2）；CALO-SPEC-122 Phase 2 繁體產品文案編寫；GitHub Billing & plans 帳單修復與 modx 遠端 CI 重跑 | 未估 | planned |
| P2 | 完成 calo-server 補套 modx 插件收斂重複實作（S3）與 unee-server 升級及 GN01/GN02 清債（S4）。 | gRPC 內部契約翻譯；一般 AI 對話與非錯誤業務文案 | 未估 | planned |

| ID | 需求 | Level | State／Phase | Revisit／Reason | 出處 | 誰做 | 場景 | 為什麼 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | 取消錯誤原文源語言假設與 `if (target === source) return raw` 直返捷徑；`I18N_DEFAULT_LOCALE` 僅作為無請求語言頭時之預設目標語，任何目標語（含 en）皆一律走 L1 靜態目錄查詢流程。 | Must | phase P1 | — | Daniel inbound:46892b82, 7a07c1c3, de666873 | code | 英文用戶請求遇見 nestjs-libs 內建中文 Oops.Panic.Database (0x0401GN09) 或產品漏改的中文錯句，發生於每次混寫錯誤觸發時。 | 原本直返捷徑把假設源語當成目標語，導致混寫或漏寫直接洩漏錯誤語種給終端用戶。 |
| R2 | 維持 nestjs-libs（契約、攔截、純工具）與 modx（帶儲存與快取之 i18n 插件實作）兩層分工；II18nService 移除 Prisma delegate 要求，翻譯引擎不得塞進 nestjs-libs。 | Must | phase P1 | — | Daniel inbound:bb624cc3, 5ec38b6a | code | Calo、Unee 與未來專案引用同一份 libs 與 modx 插件，不因 libs 強綁 Prisma 而無法單測或迫使消費倉另寫一套。 | 保護既有分層邊界，讓無 DB 的單測與自訂儲存仍可消費 libs 契約。 |
| R3 | 記憶體 L1 靜態目錄優先命中（涵蓋框架 15 個內建 Oops 碼與 UNKNOWN_ERROR_I18N_KEY）；表外有限碼改用已安裝套件 async-cache-dedupe 做 L2 快取與併發去重，L3 Prisma i18n_messages 記錄 source_hash（sha256 前 16 hex），改字即失效重翻，徹底移除 detectLanguage 字元正則。 | Must | phase P1 | — | Daniel inbound:de666873, b4dd75f1 + 四倉依賴盤點 | code | 資料庫離線（GN09）或 AI 模型故障（AI01）當下用戶觸發報錯；以及產品改寫某錯誤碼文案但不改碼時。 | 系統故障時 DB 與 LLM 同時不可用，必須靠 L1 靜態表保底；不綁原文指紋會永久吐出舊譯文，用正則會誤判混合文字。 |
| R4 | AnyExceptionFilter 保留 Fetch Headers x-locale 讀取（PR #156），並將系統未知 500 固定兜底（UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99'）接入翻譯層與靜態目錄；非 Oops 之已知框架異常仍維持既有狀態碼與映射，內部細節照常打日誌與進 Sentry。 | Must | phase P1 | — | Daniel #1c600f67 A / inbound:c70d4efc + PR #156 | code | GraphQL Fetch 請求帶 X-Locale，或中文／繁體用戶觸發未捕捉的未知 500 異常時。 | 堵住現有 GraphQL Fetch 漏讀語言頭與未知 500 繞過翻譯直接吐英文 Internal server error 的破口。 |
| R5 | 明定共用 8 位碼 0x0101GN01（Oops.Validation）與 0x0101GN02（Oops.Block.NotFound）及 0x0101VALIDATION_ERROR 禁止按單一 8 位碼共用翻譯快取（NON_CODE_CACHEABLE_ERROR_KEYS / cacheableByCode=false），避免跨請求串句或洩漏參數。 | Must | phase P1 | — | Daniel #1c600f67 A + unee/calo 實掃（9/3、14/0） | code | unee-server 同時出現『音量 0-100』與『缺少產品標識』（皆 0x0101GN01），或『設備不存在』與『用戶不存在』（皆 0x0101GN02）。 | 共用後 4 位碼造成同碼異文碰撞，若按單碼快取會張冠李戴並洩漏帶參數錯句。 |
| R6 | 僅在對外 HTTP／GraphQL 出口執行錯誤翻譯，內部服務間 gRPC 錯誤傳播契約（GrpcExceptionFilter、x-oops-error-bin 與契約鎖定字串）保持原樣不動；L4 補譯 Prompt 不含源語假設與個資，且校驗譯文佔位符守恆，任何失敗皆 fail-soft 回退原文。 | Must | phase P1 | — | Daniel inbound:de666873 + calo-server proposal-refusal.ts | code | 服務間 gRPC 呼叫回傳契約鎖定拒絕原因，或表外新錯觸發 LLM 翻譯超時／吐壞佔位符。 | 避免翻譯破壞服務間狀態機比對契約，並保證翻譯故障絕不導致二次崩潰。 |
| R7 | P2 階段完成 calo-server 補套新版 modx i18n 插件並移除重複自寫翻譯服務（保留雙語靜態表），以及 unee-server 升級並評估遷移既有 3 處 NotFound 與 9 處 Validation 至獨立後 4 位碼；目標語正規化複用 CALO-SPEC-122 S0 之 @app/utils/locale（對裸 'zh' 做過渡守衛）。 | Need | phase P2 | — | Daniel inbound:bb624cc3, 5ec38b6a + calo:output-designer 4b82264a | code | Calo 與 Unee 兩套產品正式收斂至單一 modx 插件實作，後續接入 CALO-SPEC-122 Phase 2 繁體目錄。 | 清掉當初未套用 modx 留下的雙套實作分叉債，避免日後每次加語種或改快取都要兩邊同步。 |

<!-- spec-header:tables end -->

## 判斷機制表

| 判斷事項 | 決策者 | 輸入（固定格式 / 開放文本） | 判斷機制 |
| --- | --- | --- | --- |
| 請求目標語正規化與預設目標語兜底 | code | 原始 `x-locale` / `preferredLocale` 字串（可空） | 過渡期裸 `'zh'` 顯式守衛＋`canonicalizeLocaleTag`＋閉集投影（`enabledLocales`），未命中退回 `defaultTargetLocale` |
| 某錯誤鍵是否允許按單一 8 位碼快取 | code | `req.cacheableByCode` 或 `req.key`（固定 8 位碼） | 確定性白／黑名單：`req.cacheableByCode ?? !NON_CODE_CACHEABLE_ERROR_KEYS.has(req.key)` |
| 是否需要觸發 L4 LLM 補譯 | code | `key`、`resolvedLocale`、`sourceHash`（sha256 前 16 hex）、DB 查詢結果 | 確定性順序：L1 靜態命中則返回 → 無 model 設定則回原文 → L3 `row.sourceHash === sourceHash` 則命中 → 否則經 `async-cache-dedupe` singleflight 補譯 |
| L4 LLM 譯文是否可接受並寫入快取 | code | 原始 `sourceMessage` 佔位符集合、LLM 輸出文本 | 確定性檢查：非空、去引號後 `{placeholder}` 集合與原文完全一致；不符合則拒寫快取並 fail-soft 回原文 |
| 是否執行錯誤翻譯（協議邊界分流） | code | `ArgumentsHost.getType()` | 確定性分流：僅 HTTP／GraphQL 進入翻譯層；gRPC 原樣透傳 `x-oops-error-bin` |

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
| `nest/src/common/i18n.interface.ts#NON_CODE_CACHEABLE_ERROR_KEYS` | S1 | 1 |
| `nest/src/common/i18n.interface.ts#UNKNOWN_ERROR_I18N_KEY` | S1 | 1 |
| `nest/src/exceptions/any-exception.filter.ts#AnyExceptionFilter` | S1 | 1 |
| `registry/addons/i18n/files/prisma/schema/i18n.prisma#I18nMessage` | S2 | 2 |
| `registry/addons/i18n/files/src/generic/i18n/i18n.service.ts#I18nService` | S2 | 2 |
| `src/infrastructure/i18n/error-messages.ts#ERROR_MESSAGES` | S3 | 3 |

## 驗收條件（單元測試以外之交付判準）

除 Test Plan A 的自動化測試（T1–T10）外，各切片須通過以下可觀測交付判準方視為符合需求：

1. **S1（`nestjs-libs`）**：
   - `bun run check`、`tsc --noEmit` 與 lint 通過（零新增 `any` 與零未授權破壞性型別變更）。
   - `nestjs-libs/architect` 完成 `II18nService`、`NON_CODE_CACHEABLE_ERROR_KEYS`、`UNKNOWN_ERROR_I18N_KEY` 與 5 服務混合版本相容性把關回覆（無未處置阻斷）。
   - 本地真實 Nest HTTP + GraphQL Yoga（Fetch Headers）端到端請求實測：英文請求遇 `0x0401GN09` 回英文、中文請求遇未知 500 回中文、gRPC 端點 `x-oops-error-bin` 位元組完全不變、且原 Sentry 上報事件仍送達。
2. **S2（`modx`）**：
   - 本地建置 `modx` CLI 後對 5 個模板（`contract`、`monolith`、`nestjs-ddd`、`nestjs-full`、`grpc-service`）執行模板產生與 `modx doctor` 全數通過。
   - Prisma schema 遷移 diff 核對：僅新增可空 `source_hash` 欄，保留既有 `@@unique([key, languageCode])` 與外鍵，對既有 `source_hash = null` 舊列查詢零異常。
   - 遠端 GitHub Actions 恢復後（待 Daniel 處置帳單），重跑 `test-templates (*)` 5 項全綠。
3. **S3（`calo-server`）與 S4（`unee-server`）**：
   - `calo-server` 確認舊自寫 193 行 `I18nService` 已刪除、靜態 `ERROR_MESSAGES` 完整保留，並由 Calo 產品側完成端到端驗收（含 `CALO-SPEC-122` Phase 2 `zh-Hant` 銜接核對）。
   - 首次跨倉驗收完成時主動通知 `nestjs-libs/architect` 復核 `MODX-I18N-HANDOFF`。
   - 交付前以實際Rendered Prompt 檢查 `L4` LLM 補譯輸入：確認僅含可執行生成指令與 `targetLocale`/`key`/`sourceMessage`，不含維護註釋、源語言假設與用戶個資（遵循 `ai-context-engineering`「原始碼註釋與模型可見請求分離」不變量）。

## 作者 Ready 前 `spec-review` 自檢紀錄

- **2026-12-21（Proposal / Design convergence 初檢）**：
  - 已補齊「驗收條件（單元測試以外之交付判準）」（回應 `VER-01:Q1` 缺漏回饋，避免 Ready 前只列單元測試矩陣）。
  - 已確認 `ai-context-engineering` 規範：L4 補譯 Prompt 明確拆分 Context Slot、模型可見指令與維護註釋，且要求驗收時核對真實組裝後的請求。
  - 尚待補齊後才可送 `Ready`：`nestjs-libs/architect` 對 S1 介面與相容性的把關結論、各切片點數估算、以及 `calo-voice` 的 `GN01`/`GN02` 補掃紀錄。
