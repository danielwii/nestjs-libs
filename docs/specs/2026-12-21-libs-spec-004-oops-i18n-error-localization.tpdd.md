---
tpdd: 1
schema_version: 2
id: LIBS-SPEC-004
name: oops-i18n-error-localization
title: Oops 錯誤多語言兩層契約與 modx i18n 插件重構：無源語假設、有限錯誤碼集合、靜態目錄優先與內容指紋快取
keywords: [i18n, oops, modx, error-localization, default-target-locale, source-hash, async-cache-dedupe, any-exception-filter]
author:
  role: nestjs-libs/modx-maintainer
  session: m3/s-01a29d26-82ad-7673-a65a-dceda54b919f
mode: full
current_step: null
status: Ready
proposal_stage: null
serves: 所有基於 nestjs-libs（Oops 錯誤架構）與 modx i18n 插件建構的服務（Calo、Unee 與未來專案），消除跨倉源語種衝突、漏翻、掛庫漏原文與跨請求串句。
priority:
  level: 1
  state: set
  set_by: Daniel
  matters: "框架內建中文 Oops 與專案混寫語種導致英文用戶看到中文、未知 500 繞過翻譯直接吐英文、共用錯誤碼（GN01/GN02/VALIDATION_ERROR/AI04）與表外未知鍵造成用戶輸入外流與串句風險，且 Calo 與 modx 並存兩套分叉翻譯實作。"
  why_now: "Daniel 於 #7785d5dc 選 A 開設 modx-maintainer 專席承接 NESTLIBS-TASK-40，完成兩輪拍板（#1c600f67 A）、於 #07647985 選 A 核定保留存量長碼與 8 位棘輪清債（NESTLIBS-TASK-41），再於 #8b825692 選 A（inbound:558efdad）核定嚴格封閉有限集（復用 staticCatalog 鍵集）。"
  interrupts: false
  revisit: null
efforts:
  open: false
  note: "單一透明初估（Fibonacci）：P1 = 8 點（S1 = 3 [S1.1:1, S1.2:2]；S2 = 5 [S2.1:2, S2.2:3]），P2 = 5 點（S3 = 3 [S3.1:3]；S4 = 2 [S4.1:2]），原核准合計 13 點；2026-12-22 依 Daniel #ba54ec28／#17de3872 新增 P3 = 10 點（S5 = 4 [S5.1:1, S5.2:3]；S6 = 6 [S6.1:3, S6.2:3]）與 P2 增補 8 點（S3.2:5, S4.2:3），現合計 31 點；依獨立審查三輪後的範圍重估。對標 nestjs-libs#156（Fetch Headers＋測試約 2 點）與 modx#28（i18n addon 改版約 3–5 點）；最大不確定性為 S3/S4 線上 DB 歷史列與 Unee 巢狀回傳遷移；2026-12-24 新增 P4 = 11 點（S7 = 3 [S7.1:1, S7.2:2]；S8 = 5 [S8.1:2, S8.2:3]；S9 = 3），合計 42 點；對照 modx#29（改同一支服務與檢查腳本，6 點）。"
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
  - id: "#8b825692"
    kind: cited
    source: "card #8b825692 A / inbound:558efdad-7061-4a08-9771-99d7cf9148c2"
    decided_by: Daniel
  - id: "#ba54ec28"
    kind: cited
    source: "card #ba54ec28 自由回覆「這個問題應該是libs和modx處理的才對吧？」（2026-12-22T10:45:19Z）"
    decided_by: Daniel
  - id: "#17de3872"
    kind: cited
    source: "card #17de3872 自由回覆「那这里我理解应该在libs预设这种的吧，而且我记得有的吧externalerror啥的？」/ inbound:3a6cb336-a1d3-4f53-aa51-366071157819；取代 #8b825692 中「未登錄先顯示原文」部分，「未登錄的原文不送 AI」維持"
    decided_by: Daniel
  - id: "inbound:6f1ea380"
    kind: cited
    source: "inbound:6f1ea380-5ce2-4f9b-aa96-906c85d45de9「libs的是原文啊，给用户输出的是走我们的 i18n 转译的啊。」"
    decided_by: Daniel
  - id: "#49d712f1"
    kind: cited
    source: "card #49d712f1 自由回覆「错了， 不是外部错误没有信息没有译文，而是不应该把外部的暴露出去。」/ inbound:30cc4a56-15de-4ef2-9392-493b5831cf3e"
    decided_by: Daniel
  - id: "#643d6bdd"
    kind: cited
    source: "card #643d6bdd 自由回覆「方案定了就沉淀到spec吧，然后我想了下还是 i18n 优先做。」/ inbound:bd72954e-c6c2-4722-ad75-ab9eb5b78d28；本席讀法：先做 i18n（本規格 P3），錯誤有限集其餘部分移到 LIBS-SPEC-005（12:20Z 已回 Daniel）"
    decided_by: Daniel
  - id: "#d84ff4f6"
    kind: cited
    source: "card #d84ff4f6 A / inbound:b979ed5e-3488-4662-b742-a074ce8f4a69 (核准 13 點＝P1 8＋P2 5，先做底座後接兩產品)"
    decided_by: Daniel
  - id: "inbound:de666873"
    kind: cited
    source: "inbound:de666873-fd44-4fb6-8719-8b8ac4261037 (不偵測語言、對外有限錯誤碼集合、內部錯照常走日誌與 Sentry)"
    decided_by: Daniel
  - id: "inbound:bb624cc3"
    kind: cited
    source: "引用「把這段翻譯引擎直接收進 nestjs-libs」的提議後，inbound:bb624cc3-a55a-47fb-993d-4d663691e7db「因为当时没套用modx导致的，还有个问题就是libs和modx设计的层不同。」；inbound:5ec38b6a-2496-4701-8681-693cdc025eaa「我不确定能不能收进去。我是希望还是使用 modx 的。」"
    decided_by: Daniel
  - id: "inbound:8c3ed38e"
    kind: cited
    source: "inbound:8c3ed38e-863c-4b82-b625-0ba1980a86dd「跟他说一下，他和modx的职责就是标准化，契约优先。识别清理债务，抽象，dry，solid。」"
    decided_by: Daniel
  - id: "#0447c41f"
    kind: cited
    source: "card #0447c41f A / inbound:e6047e3b-e77b-4fa4-ba86-f33c21a2e425 (modx#28 R1：新增 isManualOverride 與全修)"
    decided_by: Daniel
  - id: "#38c68609"
    kind: cited
    source: "card #38c68609 A / inbound:fee7a81c-84dc-4bc8-9d83-a22c856cfef6 (modx#28 R2：同步規格＋fail-safe 回填 SQL＋setManualErrorOverride)"
    decided_by: Daniel
  - id: "#5d4f179f"
    kind: cited
    source: "card #5d4f179f A / inbound:97fb0564-2d8d-496d-8b9f-54017058349b (modx#28 R3：修 3 根因送 R4)"
    decided_by: Daniel
  - id: "#69450be7"
    kind: cited
    source: "card #69450be7 A / inbound:58099bc1-f543-4cc2-ae17-81c9d8174b4a (modx#28 R6：修 N1/N2/N10 送 R7)"
    decided_by: Daniel
  - id: "#c5ced143"
    kind: cited
    source: "card #c5ced143 B / inbound:45244594-cf12-413a-bbfc-82a80aa46e71 (modx#28 R7：修 3 小點豁免 R8)"
    decided_by: Daniel
  - id: "#1000135b"
    kind: cited
    source: "card #1000135b A / inbound:b2273bb3-adea-42e3-aae3-5025b6fd0935 (授權 squash merge modx#28 @ 965f57f 並進 P2 唯讀盤點)"
    decided_by: Daniel

problem:
  goal: "任何導入 nestjs-libs（Oops 錯誤架構）與 modx i18n 插件的服務，只需宣告沒傳語言時的預設目標語（defaultTargetLocale）與自己的靜態雙語錯誤表（staticCatalog 即為嚴格封閉有限集唯一權威），即可在 HTTP／GraphQL 出口將所有已登錄錯誤碼無源語假設地正確顯示為目標語；沒有目標語譯文時（含完全未登錄之未知鍵，零 DB／零 LLM）顯示同類型的 libs 原文經 i18n 轉譯後的文字；外部服務傳來的內容一律不給用戶看，只進日誌；內部錯誤照常打日誌與進 Sentry，gRPC 內部契約不受影響。"
  xyp:
    surface_symptom_y: "各專案設定單一「預設源語言」、執行 `if (target === assumedSource) return raw` 直返捷徑，並用 CJK 字元正則猜源語言（如 modx main 與 PR #28）。"
    root_cause_x: "三種正交語言概念（原文寫的語種／無語言頭預設目標語／當次請求目標語）被混為一談，框架內建中文 Oops 與專案英文文案混寫，加上 0x0101GN01/0x0101GN02/0x0101VALIDATION_ERROR/0x0305AI04 同碼異文共用、表外未知鍵無封閉檢查（如 LIST_ITEM_TAG_STALE 夾帶用戶輸入）與未知 500 繞過翻譯，破壞了對外有限集不變量，且 Calo 未套用 modx 造成兩套實作分叉。"
    why_not_y:
      - "單靠 `if (target === defaultLocale) return raw` 遇混寫中文（如 libs GN09 或漏改產品文案）時，英文用戶仍直接看到中文。"
      - "靠字元正則猜語言對混合文字（如含中文產品名的英文錯句）必然誤判，寫入錯誤快取槽位。"
      - "將 DB/LLM 翻譯引擎塞進 nestjs-libs 會打破 libs（契約／攔截／純工具）與 modx（帶儲存與應用的插件）既有分層；Daniel 希望翻譯引擎沿用 modx（bb624cc3、5ec38b6a，原話見 decisions）。"
  scope: |
    In-Scope:
      - S1（nestjs-libs）：保留 PR #156 的 Fetch Headers 讀取與去除 II18nService Prisma 耦合；私有化不可按碼動態快取清單（0x0101GN01、0x0101GN02、0x0101VALIDATION_ERROR、0x0305AI04）並僅匯出純判斷函式 `isCodeCacheableErrorKey(key)`（只判框架是否禁止，絕不授予表外鍵補譯資格）；新增 optional `cacheableByCode`（僅能額外收緊為 false、絕不可解禁黑名單或表外鍵）；新增 `UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99'`（僅作內部翻譯鍵，非 wire code）；維持 gRPC 不翻譯、內部細節照常進日誌與 Sentry。
      - S2（modx registry/addons/i18n）：重構為無源語假設、無直返捷徑之新版 i18n 插件；執行順序為目標語正規化 → L1 靜態目錄命中即返 → **嚴格封閉有限集檢查 `staticCatalogKeys.has(req.key)`（未登錄鍵零 DB/零 singleflight/零 LLM，走 R8 退路）** → 已登錄缺目標語才檢 `isCodeCacheableErrorKey(key) && cacheableByCode !== false` → L2 `async-cache-dedupe` → L3 Prisma `i18n_messages`（新增可空 `source_hash` 與 `is_manual_override`，預設 `false`＋升級 fail-safe 回填舊 `is_ai_generated=false AND source_hash IS NULL` 列為 `is_manual_override=true`）→ L4 Singleflight LLM 補譯與 fail-soft 保底；徹底移除 `detectLanguage` 與 `error-source.ts`；宣告最低相容 `nestjs-libs` 版本；附可執行 TS AST 雙基線 8 位棘輪門禁腳本（含基線防增）；復用 `zod`、`Intl.Locale`＋`@formatjs/intl-localematcher`、`@formatjs/icu-messageformat-parser` `isStructurallySame`、`ts.sys.readDirectory` 與 `LLM.safeGenerateText({ timeout })`。
      - S3（calo-server）：保留產品雙語靜態錯誤表（含 150 個標記 `deprecated: true` 之存量長碼、不改 wire code）、工單 `translateTemplate(work_order.result.*)` 與契約鎖定 gRPC 原文，配套鎖版補套新版 modx i18n 插件與 `nestjs-libs`，驗收功能等價後移除重複自寫翻譯服務（266 行）；對齊 CALO-SPEC-122 的 `@app/utils/locale`（Phase 1）與 `zh-Hant` 靜態目錄（Phase 2）。
      - S5（nestjs-libs）：每個錯誤類型與 HTTP 狀態各一句中文原文，libs 只放原文；`toPublicError` 依錯誤來源決定可公開的原文，`AnyExceptionFilter` 改走它；`ErrorTranslationRequest` 新增可選 `sourceLocale`、`fallbackKey`。
      - S6（modx registry/addons/i18n）：沒登錄時的顯示規則、預設句譯文、開關只管動態補譯、刪 `getExternalMessage`、`fixed` 清單掃描與 CI 檢查。
      - S4（unee-server）：配套鎖版升級新版 libs 與 modx 插件，移除硬寫死中文直返與正則，保留巢狀 `getMessagesByLocale`，並評估遷移既有 AST 實掃之 1 處 `Oops.Block.NotFound`（0x0101GN02）與 8 處 `Oops.Validation`（0x0101GN01）。
    Out-of-Scope:
      - 編譯期擋外部原話、跨服務來源標記、錯誤登記表與存量清理（見 LIBS-SPEC-005）。
      - 每則錯誤自帶語言標記（要動 Oops 與 gRPC 錯誤描述，牽涉五倉；重開條件：預設文案過多、用戶看不懂發生什麼）。
      - 帶變數句子的登記（例：0x0105PH12「请等待 N 秒」），見 NESTLIBS-TASK-42。
      - 內部服務間 gRPC 錯誤訊息翻譯（如 calo-server `proposal-refusal.ts` 8 處受契約鎖定字串）。
      - 存量超長碼（靜態目錄 150／全倉拋錯點 412［52 表內＋360 表外］／Unee 2）的 Wave 1 換碼與 Wave 2 客戶端雙收退場（已獨立立項 NESTLIBS-TASK-41）。
      - 一般 AI 對話輸出與非錯誤業務文案多語（歸 CALO-SPEC-122 Phase 1/2 與各產品線）。
      - 本規格不包含 PR 合併、發布、生產環境部署或變更 GitHub 帳單／Actions 額度設定。
    Costliest Mistake: |
      1) 在資料庫或 AI 服務同時故障（如 GN09 / AI01）時依賴 DB 查詢或即時翻譯，導致用戶在系統故障當下看到未翻譯原文甚至二次崩潰。
      2) 把「禁按碼動態快取」誤放在 L1 靜態目錄查詢之前，造成 `Oops.Block.NotFound`（0x0101GN02）核准通用英文文案倒退成中文原文。
      3) 允許完全未登錄在 `staticCatalog` 的未知鍵（如 `errors.0x0204LIST_ITEM_TAG_STALE` 夾帶用戶輸入 `Tag "Trip"`）穿透至 AI 補譯或按碼寫入快取，違反對外有限集與隱私底線。
      4) 誤以為「新 libs filter ＋ 舊插件」即可防串句，未配套鎖版啟用新版插件。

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
    - nestjs-libs `nest/src/exceptions/oops.ts:157-351`：內建 **14/15** 個 Oops 工廠的 `userMessage` 硬寫死中文（`oops.ts:157-163` 之 `GN01`／`Oops.Validation` 取呼叫端傳入 `message`，非固定中文）；其中 `0x0305AI04`（`oops.ts:68-72, 279-280`）將 `length`／`content-filter`／`error` 同碼異文映射在同一錯誤碼；`any-exception.filter.ts:519` 之 `SysEnv.I18N_EXCEPTION_ENABLED` 預設 `false`；`:587` 以物件索引讀 `headers['x-locale']` 會遺失 GraphQL Fetch `Headers`。
    - nestjs-libs `nest/src/exceptions/any-exception.filter.ts:147,226-235,316`：未識別 500 異常統一回 `UNKNOWN_ERROR_PUBLIC_MESSAGE = 'Internal server error'`，與 `toErrorDescriptor` 映射異常（401/404 等）皆未經翻譯層。
    - nestjs-libs `nest/src/exceptions/oops-error.ts:51` 與 `oops.ts:61`：`getCombinedCode()` 為 `{errorCode}{oopsCode}` 直接字串拼接，僅檢查非空、未限制後段長度。
    - **靜態目錄與全倉拋錯點雙基線實掃**（架構席 `64da462b`＋`e81e1c97`）：
      - 靜態目錄 `ERROR_MESSAGES`：`calo-server` dev 共 105 鍵中 **90** 個 >8 位；`#1178@246c1d22` 為 **150/166**（含 `:619 0x0401READ_UNAVAILABLE`、`:809 PROPOSAL_MEMBER_ID_REQUIRED`、`0x0106DEVICE_NAME_TAKEN`、`0x0106IDEMPOTENCY_IN_PROGRESS`）。
      - 全倉字面拋錯點（`#1178@246c1d22`，`src/*.ts` 排除 spec/test，限定匯入 `@app/nest/exceptions/` 之 `Oops`/`ErrorCodes`、直接 `new Oops`/`Oops.Block`/`Oops.Panic`）：共 `246` 檔含 `oopsCode`，AST 靜態子集去重 **414 鍵**，其中 **412 個超長碼**（**52 個在靜態目錄內、360 個在目錄外**；未算變數與間接工廠，非線上數）。
      - 表外穿透實例（`e81e1c97`）：Calo `#1178` 編輯清單 `list.controller.ts:197-229 → list.service.ts:970,1029-1039`（`list.service.spec.ts:1324-1337`）產生 `errors.0x0204LIST_ITEM_TAG_STALE`，原文含本次輸入 `Tag "Trip"` 且不在靜態目錄內；R2 缺省／`true` 皆會放行至動態補譯路徑（未實際外送模型，線上頻率未知）。
      - `calo-ios` `IdempotencyInProgressRetry.swift:29` 寫死 `code.hasSuffix("IDEMPOTENCY_IN_PROGRESS")`。gRPC 歷史碼 `VALIDATION_ERROR` 亦非 `GN01`（`libs grpc-exception.filter.ts:181-188`、`calo-contract d087efcd exceptions/grpc-error.ts:223-232`）。
    - `errors.0x0405GN99` 占用核查（架構席 `64da462b`）：五倉 dev、鎖定 libs/contract/core、libs 基線與 #156、modx 基線及 #28 皆未見靜態占用；`0x0405` 已是 `SYSTEM_INTERNAL_ERROR`。
    - 五倉 13:51Z 遠端 dev `src/**/*.ts`（排除 `*.spec.ts`/`*.test.ts`）TS AST 直接呼叫 `Oops.Validation` / `Oops.Block.NotFound` 數（含 CLI 等，非線上流量）：`unee-server@750eb686` **8/1**、`unee-ai-persona@98e49235` **20/0**、`calo-voice@c36de303` **0/0**、`calo-server@d91b69cc` **14/7**、`calo-agents@95d5bdfc` **19/0**。其中 `unee-ai-persona`／`calo-agents` 為 gRPC 啟動、`calo-voice` 為 `cli.runApp`，三者未見直接 i18n provider。
    - 既有消費面相容性（架構席 `64da462b`）：`II18nService` 移除 `prisma` 對三個舊實作可賦給新介面，但反向賦值 `TS2741`、讀 `.prisma` `TS2339`（五倉未見讀者）；`#156@aa289b35` `any-exception.filter.spec.ts:718-720` 的 `errorSourceLocale` 若拿掉會 `TS2353`；`unee-server` `i18n.service.ts:696-727`、`controller:66` 回傳巢狀物件而非平面表；`calo-server` 服務檔實為 **266 行**，工單 `result-text.ts:400-423` 依賴 `translateTemplate(work_order.result.*)`（委派 `translateErrorMessage :218-232`，`#1178` 回歸 `:356-382`）。
    - 三倉依賴實查：`modx`、`calo-server`、`unee-server` 的 `package.json` 皆已安裝 `async-cache-dedupe: ^3.4.0`；`modx` 的 redis/weatherapi/flight 插件已使用該套件。
    - 與 `calo:output-designer` 對齊回覆（`4b82264a`）：`CALO-SPEC-122` Phase 1（`#1066 @13bca6e1`）提供 `@app/utils/locale` `canonicalizeLocaleTag`（刻意拒收裸 `'zh'`／`en_US`、補齊 5 個中文區書寫體）；`zh-Hant` 靜態錯誤目錄已移至 Phase 2（`CALO-LANGUAGE-PHASE2-PASSTHROUGH-COPY`），要求維持 `en`/`zh-Hans`/`zh-Hant` 三套獨立目錄。
    - 存量超長碼本地樣本分桶（已立項 `NESTLIBS-TASK-41`）：Unee 正式碼僅 2 處（`VALIDATION_ERROR`、`DeviceCommandFailed`）；Calo 本地 51 條樣本對 `calo-ios` 實掃為 40 純展示／11 iOS 綁定。

alternatives: |
  已查過之業界與本倉現成做法（依 seat-sop #19 預設禁止自寫通用機制）：
  - **目標語正規化**：直接復用平台內建 `Intl.Locale` 與 `CALO-SPEC-122` S0 規劃之 `@app/utils/locale`（`canonicalizeLocaleTag`）；若日後需多語系權重協商再評估 `@formatjs/intl-localematcher`。不自寫標籤解析器。
  - **有限集封閉權威**：直接復用 `staticCatalog` 的鍵集合（`staticCatalogKeys`），零額外名單、零 S1 介面膨脹。
  - **記憶體快取＋併發去重（Singleflight）**：直接復用 `modx`/`calo-server`/`unee-server` 三倉已安裝的 `async-cache-dedupe@^3.4.0`（對齊 Go `singleflight` 語義），淘汰 `modx` 與 `calo-server` 兩份各自手寫的 `Map` 鎖與 60s TTL 邏輯。
  - **原文指紋雜湊**：直接用 Node/Bun 內建 `node:crypto` `createHash('sha256')`，不裝額外套件。
  - **存量命名債務收斂**：採業界標準「棄用標記（deprecation）＋雙基線基準清單棘輪（ratchet）＋客戶端雙收（Expand-and-Contract）」，獨立追蹤於 `NESTLIBS-TASK-41`。
  - **參數化訊息**：固定文案沿用 `calo-server` 既有的平面靜態目錄結構；若錯誤訊息含動態變數／複數，採用業界標準 `intl-messageformat`（ICU MessageFormat），不手寫佔位符替換。
  - **不採用 `i18next` / `@formatjs/intl` 整套框架**：本規格僅涵蓋伺服器端「有限錯誤集合對照＋表內缺語 LLM 補譯快取」，引入整套前端 i18n runtime 與抽提 CLI 反而增加 bundle 與概念冗餘。
  - **不將翻譯引擎收進 `nestjs-libs`**：Daniel 的原話是「我不确定能不能收进去。我是希望还是使用 modx 的。」（`5ec38b6a`）。這是偏好，不是禁令；本規格照偏好走，`nestjs-libs` 維持契約／攔截／純工具層，帶 DB 與快取的翻譯引擎留在 `modx` 插件層。
  - **消除三份翻譯服務（P4）比過的做法**：① 引擎放 `nestjs-libs`：沒有副本，但違反上一條。② `modx` 改成被引用的套件：也沒有副本；每個產品要多一個子模組或私有套件，CI 多一把部署金鑰，`modx` 要多養一種發布方式，現在只有這一個插件需要，所以不選；第二個插件也常走樣時重新評估。③ 維持現狀：同一改動要做兩三遍，已發生三次。④ 選用：照 `modx` 現有方式安裝，加上雜湊檢查擋住私改（R12）。
  - 不保留 PR #28 的 `error-source.ts` 單一源語假設方案。

design: |
  ### 消費者鏈（Consumer Chain）
  ```text
  終端用戶（HTTP / GraphQL 客戶端）
  ← 對外錯誤回應（HTTP JSON body.message / GraphQL GraphQLError.message & extensions）
  ← 協議邊界攔截層（nestjs-libs AnyExceptionFilter：僅 HTTP/GraphQL 翻譯；gRPC 原樣保留；內部明細照常進 Logger/Sentry）
  ← 翻譯契約介面（nestjs-libs II18nService.translateErrorMessage + 框架禁快取純函式 isCodeCacheableErrorKey）
  ← 翻譯引擎插件（modx registry/addons/i18n I18nService：L1 靜態目錄命中 → 嚴格封閉資格檢查 staticCatalogKeys.has(key) → 禁動態快取守衛 → L2 async-cache-dedupe → L3 Prisma source_hash → L4 Singleflight LLM）
  ← 原始生產者（Oops 15 個內建工廠：14 碼固定中文＋GN01 取呼叫端 message，其中 GN01/GN02/AI04 共用 / 業務 OopsError（存量長碼標 deprecated，新增強制 8 位）/ 未知 500 兜底 UNKNOWN_ERROR_I18N_KEY）
  ```

  ### 鍵空間、嚴格封閉有限集與雙基線棘輪門禁（對齊 `e81e1c97` 與 Daniel `#07647985 A` / `#8b825692 A`）
  - **執行期查詢鍵（非 8 位長度白名單）**：`AnyExceptionFilter` 接受既有 `OopsError.getCombinedCode()` 產生之任意非空 `errors.<combinedCode>`，完整保留既有 `code`、`businessCode`、gRPC 契約碼（如 `VALIDATION_ERROR`）與 Calo 存量長碼（如 `0x0401READ_UNAVAILABLE`、`0x0106DEVICE_NAME_TAKEN`、`0x0106IDEMPOTENCY_IN_PROGRESS`、`PROPOSAL_MEMBER_ID_REQUIRED`）。不截短、不改線上協議。
  - **嚴格封閉有限集權威（零額外名單、零 S1 擴充）**：`libs` 的 `isCodeCacheableErrorKey(key)` **只判框架是否禁止動態快取，絕不授予表外鍵補譯資格**。翻譯資格唯一權威是服務 `staticCatalog` 的鍵集合（`staticCatalogKeys`）：
    - **完全未登錄於 `staticCatalog` 之鍵**（如 `errors.0x0204LIST_ITEM_TAG_STALE` 夾帶 `Tag "Trip"`，或未登錄之合格式 8 位短碼）：記 `catalog_miss { key, locale, registered: false }`（不含原文與個資）並**立即走 R8 退路（外部類型不回原文；其他類型同語言回原文，否則換成類型原文再轉譯），零 DB 讀寫、零 singleflight、零 LLM**（即使傳入 `cacheableByCode: true` 亦然）。
    - **已登錄於 `staticCatalog` 但缺該目標語之鍵**：再套用框架禁令與呼叫端收緊提示（`isCodeCacheableErrorKey(key) && cacheableByCode !== false`），通過才進 L2/L3/L4 補譯快取。
  - **CI 8 位命名雙基線棘輪門禁（Ratchet，零執行期破壞）**：新增錯誤碼一律強制 8 位唯一出處格式（`^0x[0-9A-Fa-f]{4}[A-Z0-9]{4}$`）。CI 門禁拆清兩個比較對象與兩份只減不增基線（絕不混用 150 當全倉基線，也絕不只掃目錄漏掉表外新拋錯點）：
    1. **靜態目錄 `deprecated` 基線**（`calo-server#1178` 為 **150** 條超長鍵）。
    2. **全倉 TS AST 字面拋錯點基線**（`calo-server#1178` 為 **412** 個超長碼：52 個表內＋**360 個表外**；不含變數／間接工廠）。
    - 驗證效果：「僅新增表外超長拋錯點未入表」會紅燈攔截；「原有 360 個表外存量長碼不改線上協議」維持綠燈（存量清債統一歸 `NESTLIBS-TASK-41`）。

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
   * 單一權威純判斷函式：某錯誤鍵是否未被框架禁止按單一錯誤碼讀寫 L2/L3/L4 動態翻譯快取。
   * 注意：
   * 1) 本函式只判「框架是否禁止」，絕不授予表外未知鍵補譯資格（服務端仍必須先過 staticCatalogKeys.has(key)）！
   * 2) 僅控制 L2/L3/L4 動態快取／併發合併／LLM 補譯與寫庫，絕不阻擋 L1 已核准靜態目錄查詢！
   * source: libs 私有不可變清單 NON_CODE_CACHEABLE_ERROR_KEYS
   * consumer: AnyExceptionFilter 與新版 modx I18nService
   * degrade: 回傳 false 時呼叫端在 L1 靜態目錄未命中後走 R8 退路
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
     * consumer: I18nService L1 靜態目錄 / staticCatalogKeys 封閉集檢查 / L2-L4
     * degrade: 空鍵或非字串不通過邊界校驗；filter 一律帶非空鍵，空白訊息由 filter 先填該類型原文（R9）
     */
    key: string;
    /**
     * 呼叫點提供之可展示原文（不假設為中文或英文）。
     * source: OopsError.userMessage 或 UNKNOWN_ERROR_PUBLIC_MESSAGE
     * consumer: L3 source_hash 計算、L4 LLM 補譯輸入（僅限表內缺語且通過守衛者）、原文語言與用戶相同時的回傳值
     * degrade: 永不回傳空字串；空白原文由 filter 先填該類型原文（R9）
     */
    sourceMessage: string;
    /**
     * 這一句原文的語言；只有呼叫端確知時才帶，不偵測、不猜。
     * source: AnyExceptionFilter 在自己填句子時帶（空白原文填的類型原文帶 'zh-Hans'；UNKNOWN_ERROR_PUBLIC_MESSAGE 帶 'en'）
     * consumer: modx 依 R8 判斷能否顯示原文，優先於產品宣告的 ERROR_SOURCE_LOCALE
     * degrade: 缺省時改看 ERROR_SOURCE_LOCALE；兩者都沒有就不回原文
     */
    sourceLocale?: string;
    /**
     * 查不到譯文又不能用原文時改用的預設句鍵：`errors.<errorCode>` 或 `errors.http.<狀態>`。
     * source: libs toPublicError
     * consumer: modx R8 最後一步
     * degrade: 舊版 filter 沒帶時，由 key 的前 6 位推出 `errors.<errorCode>`
     */
    fallbackKey?: string;
    /**
     * 只准查隨程式碼打包的目錄，不得讀寫資料庫或呼叫模型。
     * source: AnyExceptionFilter，I18N_EXCEPTION_ENABLED 關閉時帶
     * consumer: modx I18nService
     * degrade: 實作沒宣告 supportsStaticOnly 時，開關關閉就完全不呼叫它
     */
    staticOnly?: true;
    /**
     * 請求端語言標籤（原始 HTTP/GraphQL 標頭或 request.user.preferredLocale）。
     * source: AnyExceptionFilter.getLocaleFromRequest（含 Fetch Headers 支援）
     * consumer: I18nService 經 canonicalizeLocaleTag 與 defaultTargetLocale 協商
     * degrade: null / undefined / 非法標籤 / 裸 'zh' 依過渡規則退回 defaultTargetLocale
     */
    targetLanguage?: string | null;
    /**
     * 可選的額外收緊提示，僅控制 L2/L3/L4 動態補譯快取（不擋 L1 核准靜態目錄）。
     * 只能收緊為 false；缺省或顯式傳 true 絕不可推翻表外鍵拒絕或 isCodeCacheableErrorKey(key) === false。
     * source: AnyExceptionFilter 或呼叫端按動態參數風險傳入 false
     * consumer: 新版 modx I18nService（僅在已登錄 staticCatalog 且缺目標語後生效）
     * degrade: 舊版插件會忽略此欄位，故防串句須靠 libs＋新版插件配套鎖版啟用
     */
    cacheableByCode?: boolean;
  }

  export interface II18nService {
    /** 產品允許給用戶看的框架例外文字；缺省時一律用狀態預設句。要原字輸出的句子由 filter 直接回傳，不進翻譯。 */
    readonly publicMessagePolicy?: PublicMessagePolicy;
    /** 宣告會遵守 staticOnly。沒宣告的舊實作會忽略該欄位而照樣呼叫模型，所以開關關閉時不呼叫它。 */
    readonly supportsStaticOnly?: true;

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
     * degrade: 任何異常（DB 斷線、LLM 失敗、逾時）皆走 R8 退路：回傳可給 targetLanguage 用戶看的文字，外部類型不回原文，其他類型只有確定原文語言與目標相同才回原文；絕不二次拋錯、不回空字串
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
     * 存量超長碼棄用標記（搭配 CI 雙基線只減不增棘輪名單）。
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
     * 同時是唯一允許進入表內缺語動態補譯的封閉資格清單（staticCatalogKeys）。
     * source: 專案 `src/common/i18n/error-messages.ts` + 框架預設種子
     * consumer: I18nService L1 零 I/O 查詢與封閉集資格檢查
     * degrade: 完全未登錄之鍵走 R8 退路（零 DB / 零 LLM）
     */
    staticCatalog: readonly StaticErrorCatalogEntry[];
  }
  ```

  ### 內部偽碼與分層執行順序（modx `I18nService.translateErrorMessage`）
  ```text
  1. resolveTargetLocale(req.targetLanguage):
     - 若為裸 'zh'（過渡期相容 CALO-SPEC-122 S1b 前之存量）：顯式依服務過渡策略處理並記告警；其餘走 @app/utils/locale canonicalizeLocaleTag。
     - 投影至 enabledLocales（複用 calo-contract resolveDisplayLocale 或 modx 閉集投影）；未命中則退回 defaultTargetLocale。
     - 【關鍵不變量】：L1 之前絕不執行 `if (resolvedLocale === sourceLocale) return sourceMessage` 直返捷徑；原文只能由 fallback 回傳。
     - fallback(req, resolvedLocale)（下列各步共用的唯一出口）：
         sameLang = 目錄中 req.key 語言部分與 resolvedLocale 相同的文案（如 zh-Hant 用 zh-Hans）；有則 return sameLang
         src = req.sourceLocale ?? ERROR_SOURCE_LOCALE；src 存在、鍵未登錄、且與 resolvedLocale 語言部分相同則 return req.sourceMessage
         return translatePreset(req.fallbackKey, resolvedLocale)
     - translatePreset(fallbackKey, resolvedLocale)：原文取 libs 的 PRESET_ERROR_SOURCE／PRESET_HTTP_SOURCE（固定句，不含用戶或外部內容）
         依步驟 2、5–8 走同一套 i18n；補譯失敗依同語言、defaultTargetLocale、en 的順序回目錄譯文；不再進 fallback，無遞迴
     - 開關關閉：步驟 2 與 fallback 照跑，跳過步驟 5–8（資料庫與模型）
     - 步驟 7–8 的補譯原文只取目錄或預設句，不用 req.sourceMessage；已登錄但缺目標語時，取目錄中產品原文語言那一欄
  2. L1 記憶體靜態目錄查詢（永遠最先查！0 DB、0 模型、掛庫亦生效）：
     hit = staticMap.get(resolvedLocale)?.get(req.key)
     if hit: return hit
     // 例如 Calo #1178 已核准之 errors.0x0101GN02 通用文案「The requested resource was not found.」/「请求的内容不存在」在此命中，不會倒退回原文！
  3. 嚴格封閉有限集檢查（唯一權威：staticCatalogKeys，絕不放行完全未登錄之未知鍵）：
     if !staticCatalogKeys.has(req.key):
       log.warn('catalog_miss', { key: req.key, locale: resolvedLocale, registered: false }) // 不含原文與個資
       return fallback(req, resolvedLocale)  // 零 DB 讀寫、零 singleflight、零 LLM（即使 req.cacheableByCode === true 亦然！）
  4. 已登錄但缺目標語 → 動態補譯快取守衛（單一權威，僅控 L2/L3/L4）：
     allowDynamicCodeCache = isCodeCacheableErrorKey(req.key) && req.cacheableByCode !== false
     if !allowDynamicCodeCache:
       return fallback(req, resolvedLocale)  // 禁止進 L2/L3 DB、singleflight、L4 LLM 或寫庫（即使 DB 已有舊污染列也絕不讀取！）
  5. 記結構化告警 catalog_miss { key: req.key, locale: resolvedLocale, registered: true }（低基數錯誤鍵，不含原文與個資）
  6. 若未配置 I18N_TRANSLATION_MODEL：return fallback(req, resolvedLocale)
  7. sourceHash = createHash('sha256').update(補譯原文).digest('hex').slice(0, 16)
     cacheKey = `${req.key}:${resolvedLocale}:${sourceHash}`
  8. L2/L3/L4 透過 async-cache-dedupe（內建 TTL + Singleflight 併發合併）：
     - 先查 Prisma `i18nMessage.findUnique({ where: { key_languageCode: { key: req.key, languageCode: resolvedLocale } } })`
     - 僅當 `row.sourceHash === sourceHash && row.content` 時命中回傳（舊列 `sourceHash === null` 視為需重翻或走 fallback）
     - 未命中則呼叫 LLM 補譯（帶逾時上限，如 3000ms；失敗即 catch 記 warn 並走 fallback）
     - 成功寫回 Prisma（upsert `i18nTranslationKey` + `i18nMessage` 並記錄 `sourceHash`、`isAIGenerated: true`、`isManualOverride: false`，永不覆蓋 `isManualOverride: true` 列；寫庫失敗時向外拋錯避免記憶體快取未落庫結果）
  ```

  ### 邊界 Schema / IDL（Zod 執行期邊界與 Prisma 儲存契約，`CFT-01`）
  ```ts
  // nestjs-libs / modx 邊界校驗契約（示意，實作沿用倉內既有 zod 版本；Zero any）
  import { z } from 'zod';

  export const errorTranslationRequestSchema = z.object({
    key: z.string().min(1), // 接受任意非空 errors.<combinedCode>，不做 8 位長度拒收
    sourceMessage: z.string().min(1), // 永不允許空字串進入翻譯層
    targetLanguage: z.string().nullish(),
    cacheableByCode: z.boolean().optional(), // 只能額外收緊為 false
    sourceLocale: z.string().min(1).optional(), // 呼叫端確知原文語言時才帶（S5）
    fallbackKey: z.string().min(1).optional(), // 預設句的鍵（S5）
    staticOnly: z.literal(true).optional(), // 只查靜態目錄（S5）
  });

  // nestjs-libs（S5）：每個錯誤類型的中文原文；譯文不放 libs
  export const PRESET_ERROR_SOURCE_LOCALE = 'zh-Hans';
  export const PRESET_ERROR_SOURCE: Readonly<Record<ErrorCodes, string>>; // 漏寫任一類型即型別錯誤

  export type HttpStatusClass = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | '4xx' | '5xx';
  export const PRESET_HTTP_SOURCE: Readonly<Record<HttpStatusClass, string>>;

  /**
   * 單一出口的第一步（libs）：只依「錯誤從哪裡來」決定翻譯鍵與可公開的原文；永不回 Error.message。
   * 有沒有登記、語言相不相同，由 modx 的翻譯服務接著判斷，因為登記目錄在它那裡。
   */
  declare function toPublicError(error: unknown, policy: PublicMessagePolicy, route: { verbatim: boolean }): {
    /** 查譯文用的鍵；`fixed` 清單的句子還沒登記，用 `errors.builtin.<原文雜湊>`，目錄裡不會有 */
    key: string;
    /** 查不到譯文又不能用原文時改用的預設句：`errors.<類型>` 或 `errors.http.<狀態>` */
    fallbackKey: string;
    source: string;
    /** 確知原文語言才有值 */
    sourceLocale?: string;
    /** 客戶端或裝置靠原字判斷，不翻譯、照原樣輸出；只來自 policy.verbatim 或裝置路由標記 */
    verbatim?: true;
  };

  interface PublicMessagePolicy {
    /** 由程式碼掃出的固定文字，完全相符才放行；仍照語言規則 */
    fixed?: ReadonlySet<string>;
    /** 優先於 fixed，內建例外與 Oops 都適用。客戶端或裝置比對原字的句子（完全相符或指定開頭），每條寫明誰在讀、何時移除 */
    verbatim?: readonly { match: string; kind: 'exact' | 'prefix'; reader: string; exit: string }[];
  }

  // modx（S6）：預設目錄以 `errors.<errorCode>` 與 `errors.http.<狀態>` 為鍵放 en 與 zh-Hans 譯文；此鍵只作翻譯鍵，不上 wire
  // modx user-files/src/common/i18n/error-policy.ts（產品可選填；填了就受 R11 的 CI 檢查）。不放 error-messages.ts：升級不覆蓋產品既有檔案，新匯出會缺
  export const ERROR_SOURCE_LOCALE: 'en' | 'zh-Hans' | undefined;

  export const staticErrorCatalogEntrySchema = z.object({
    key: z.string().min(1),
    messages: z.record(z.string().min(1), z.string().min(1)),
    deprecated: z.boolean().optional(),
  });

  export const i18nPluginConfigSchema = z.object({
    defaultTargetLocale: z.string().min(1),
    enabledLocales: z.array(z.string().min(1)).min(1),
    staticCatalog: z.array(staticErrorCatalogEntrySchema.extend({
      // 啟動校驗須拒收空表 messages: {}，避免空條目憑有鍵取得補譯資格；仍保留「有 en、缺已啟用 zh-Hant」合法案例（5e011910 #3）
      messages: z.record(z.string().min(1), z.string().min(1)).refine((m) => Object.keys(m).length >= 1, {
        message: 'staticCatalog entry messages must contain at least one locale',
      }),
    })).min(1),
  }).refine((c) => c.enabledLocales.includes(c.defaultTargetLocale), {
    message: 'defaultTargetLocale must be included in enabledLocales',
  });
  // S2 實作啟動期亦須對 defaultTargetLocale 與 enabledLocales 複用既定語言正規化函式校驗（拒收 '!' 等非 BCP-47 值）。
  ```
  ```prisma
  // modx: registry/addons/i18n/files/prisma/schema/i18n.prisma（依 Daniel #0447c41f A / #38c68609 A）
  model I18nMessage {
    // 既有欄位、外鍵與 @@unique([key, languageCode]) 保持不變
    isAIGenerated    Boolean @default(false) @map("is_ai_generated")
    isManualOverride Boolean @default(false) @map("is_manual_override")
    sourceHash       String? @map("source_hash")
  }
  ```
  - **Fail-safe 升級遷移與人工覆寫入口（`#38c68609 A`）**：
    - 升級既有資料庫時，執行冪等回填 SQL（或呼叫 `backfillLegacyManualOverrides(prisma)`）：
      `UPDATE "i18n_messages" SET "is_manual_override" = true WHERE "is_ai_generated" = false AND "source_hash" IS NULL AND "is_manual_override" = false;`
      確保既有人工核准文案在未完成 `S3`/`S4` 盤點前絕不被 AI 靜默覆寫（L1 靜態目錄仍永遠最先命中）。
    - 新增顯式寫入口 `I18nService.setManualErrorOverride(key, targetLanguage, content)`（寫入 `isAIGenerated: false, isManualOverride: true, sourceHash: null`）。
    - `S3`/`S4` 上線前先唯讀盤點舊列，將確認屬舊版自動保存原文之列清理或解除 `is_manual_override`。
  - **gRPC 邊界（無 Proto 變更）**：不修改 `.proto` 與 `x-oops-error-bin` metadata IDL，維持原樣透傳。

  ### AI Context Engineering（L4 表內缺語 LLM 補譯 Prompt 契約）
  - **觸發條件與決策**：僅在 `staticCatalogKeys.has(key) === true`、缺該目標語 L1 文案、`allowDynamicCodeCache === true`、且 L2/L3 無匹配 `sourceHash` 時觸發；模型唯一決策是「將輸入錯誤文案準確譯為指定目標語」。
  - **Context Slot 盤點**：
    - `targetLocale`（source: 協商後固定標籤；epistemic: observed；authority: executable truth；lifetime: turn）
    - `key`（source: 錯誤鍵；epistemic: observed；authority: descriptive context；lifetime: turn）
    - `sourceMessage`（source: 呼叫點原文；epistemic: observed；authority: descriptive context；lifetime: turn）
    - （刻意**不傳**「sourceLanguage」猜測欄位、**不傳**用戶請求標頭或個資、**不傳**現在時間錨點）
  - **Prompt 注意力與維護註釋分離**：
    - 模型可見指令只留當次生成可執行的要求：「將下列錯誤提示準確翻譯為 `{targetLocaleDisplayName}`；若原文已是該語言則維持自然表達且不可改意；完整保留所有 `{placeholder}` 佔位符；只輸出譯文，不加引號或解釋。」
    - 維護緣由只留在程式碼註釋，不塞入模型 Prompt。
  - **輸出邊界校驗**：譯文去除前後多餘空白與引號；若為空或遺失原 `{placeholder}` 集合，視同翻譯失敗，走 R8 退路且不寫入快取。

  ### 協議語義、鎖版升級與回滾順序（Deployment Ordering & Rollback）
  - **gRPC**：完全不經過錯誤翻譯，維持原 `GrpcExceptionFilter` 與 `x-oops-error-bin` 傳播契約。
  - **HTTP / GraphQL**：只替換對外展示 `message`（及 GraphQL `extensions.userMessage` 保持一致），不更動 HTTP 狀態碼／GraphQL `code`／`httpStatus`、`internalDetails` 與 Sentry 上報條件；保留 `toErrorDescriptor`、HTTP filter 自身失敗兜底、`ws` 與同步 RPC 分支。
  - **混跑風險誠實邊界**：舊版 `unee-server`（`i18n.service.ts:475-519`）與舊版 `modx@23ee41d`（`:492-524`）會忽略 `cacheableByCode` 提示；舊版 `calo-server`（`:173-190`）會先讀按碼 DB 才查排除表。因此**「新 `libs` filter ＋ 舊插件」僅能保證呼叫不崩潰，絕不可宣稱已防串句或已翻譯未知 500**；防串句由 **`S1 + S2` 配套鎖版清零**。
  - **部署時序（2026-12-22 讀兩倉 CI 與 `mai-infra main` 核實）**：合入 `calo-server`／`unee-server` 的 `dev` 後，CI 通過即自動推進 STG（Calo 另需三服務同一 contract SHA），不是獨立的部署步驟。STG 的 `PRISMA_MIGRATION=true`，新 pod 在 Nest 啟動前自行套用遷移與回填，失敗即拋錯、不啟動。Prod：`unee-server` 為 `true`，發版即遷移正式庫；`calo-server` 為 `false`，須先另行套用遷移才能上新映像。`unee-server` 發 Prod 時先換 server、確認遷移完成後再換 scheduler（scheduler 不跑遷移且為 Recreate，先啟動會讀寫到不存在的欄位）。
  - **開關現況**：程式預設 `I18N_EXCEPTION_ENABLED=false`，但 Unee 的 STG 與 Prod 執行中程序實際都是 `true`（啟動時由 Doppler 注入，Ein 2026-12-22T10:18Z 直讀 pod），所以新版上線即生效，沒有「先關著部署、再打開」這一步。Calo 的實際值待查。判斷開關須讀執行中程序，不可只看 Pod spec。
  - **回滾方式**：線上緊急止血設 `I18N_EXCEPTION_ENABLED=false`（會讓全部錯誤回原文；只有少數鍵退回原文時不要用，改退回上一版映像）；完整回滾須同步回退服務鎖定之 `libs` 與 `modx` 插件版本（可空 `source_hash` 與帶預設值 `is_manual_override` 欄位保留於 DB，無須破壞性 schema 回滾）。

architecture_review:
  readers_writers:
    - target: "nestjs-libs: nest/src/common/i18n.interface.ts"
      role: writer
      impact: "移除 prisma delegate 要求；私有化不可變清單並僅匯出 isCodeCacheableErrorKey(key)（只判框架禁令、不授予表外補譯資格）；新增 UNKNOWN_ERROR_I18N_KEY 與只能收緊之 optional cacheableByCode"
    - target: "nestjs-libs: nest/src/exceptions/any-exception.filter.ts"
      role: writer
      impact: "保留 Fetch Headers 讀取；未知 500 固定兜底接翻譯鍵（非 wire code）；傳遞 cacheableByCode；保留 descriptor/ws/sync-RPC/HTTP 自毀兜底、gRPC 不翻譯與 Sentry/日誌不變"
    - target: "nestjs-libs: nest/src/exceptions/any-exception.filter.spec.ts"
      role: writer
      impact: "承接 #156@aa289b35 時移除 :718-720 errorSourceLocale（防 TS2353）並更新 :745-751 精準參數斷言"
    - target: "modx: registry/addons/i18n/files/prisma/schema/i18n.prisma"
      role: writer
      impact: "i18n_messages 新增可空 source_hash 與帶預設值 is_manual_override 欄位（維持既有 @@unique([key, languageCode]) 與外鍵不變）；附 fail-safe 升級回填 SQL"
    - target: "modx: registry/addons/i18n/files/src/generic/i18n/i18n.service.ts"
      role: writer
      impact: "移除 detectLanguage 與直返捷徑；L1 最先 → staticCatalogKeys 封閉資格檢查 → 禁動態快取守衛 → L2 async-cache-dedupe → L3 DB sourceHash → L4 Singleflight LLM"
    - target: "modx: registry/addons/i18n/addon.config.ts"
      role: writer
      impact: "宣告 async-cache-dedupe 與最低相容 nestjs-libs 版本，新增靜態錯誤目錄 user-files 範本與雙基線 8 位棘輪門禁範本"
    - target: "calo-server: src/infrastructure/i18n/i18n.service.ts & error-messages.ts"
      role: writer
      impact: "S3 配套鎖版補套新版 modx 插件並驗證功能等價後拆除舊 266 行自寫服務；保留 ERROR_MESSAGES（150 長碼標 deprecated）、translateTemplate(work_order.result.*) 與 proposal-refusal.ts"
    - target: "unee-server: src/generic/i18n/i18n.service.ts"
      role: writer
      impact: "S4 配套鎖版升級，消除中文直返與正則，保留既有巢狀 getMessagesByLocale 行為，評估遷移 AST 實掃 1 處 NotFound 與 8 處 Validation"
  notes: |
    - CFT-01 / DEF-02：目標語在入境邊界正規化；完全未登錄於 staticCatalog 之鍵於服務端零 DB/LLM 拒絕補譯，消除用戶輸入外流面。
    - DEF-01 / DEF-09：L1 靜態目錄永遠最先查詢，保證掛庫／掛 AI 時 12 個單義內建碼、已核准通用文案之共用碼與 UNKNOWN_ERROR_I18N_KEY 仍輸出目標語。
    - 既有 Prisma 唯一鍵 `@@unique([key, languageCode])` 保留不變：因不允許同碼異文進入動態快取，同碼改字時更新 `source_hash` 覆蓋舊 AI 譯文（僅保留 `isManualOverride: true` 列權威；升級時先以 fail-safe 回填保護舊 `is_ai_generated=false AND source_hash IS NULL` 列）。

phases:
  - id: P1
    goal: "完成兩層契約與插件改造（nestjs-libs S1 + modx S2），並以離線故障注入、混合版本邊界測試、嚴格封閉有限集與雙基線 8 位棘輪門禁驗證無源語假設與全部破口收口。"
    not_in_phase:
      - "calo-server 與 unee-server 實際補套升級（見 P2）"
      - "存量超長碼（靜態表 150／全倉拋錯點 412［52 表內＋360 表外］／Unee 2）Wave 1 換碼與 Wave 2 客戶端雙收退場（見 NESTLIBS-TASK-41）"
      - "CALO-SPEC-122 Phase 2 繁體產品文案編寫"
      - "GitHub Billing & plans 帳單修復與 modx 遠端 CI 重跑"
    status: planned
  - id: P2
    goal: "完成 calo-server 配套鎖版補套 modx 插件收斂重複實作（S3）與 unee-server 升級及 GN01/GN02 清債評估（S4）。"
    not_in_phase:
      - "gRPC 內部契約翻譯"
      - "一般 AI 對話與非錯誤業務文案"
    status: planned
  - id: P3
    goal: "用戶看到的錯誤都是自己的語言：沒有譯文時換成 libs 同類型的原文（S5），再經 modx i18n 轉譯（S6）；P2 的 S3.2、S4.2 同步後 Unee #364 與 Calo 才上線。"
    not_in_phase:
      - "每則錯誤自帶語言標記"
      - "帶變數句子的登記（NESTLIBS-TASK-42）"
      - "編譯期擋外部原話、來源標記、登記表、清存量（LIBS-SPEC-005）"
    status: planned
  - id: P4
    goal: "翻譯服務只剩 modx 一份來源：裝進產品的插件檔被私改就紅（S7），翻譯插件拆成產品裝得下的大小（S8），calo-server 改用裝來的插件並刪掉自己那份（S9）。"
    not_in_phase:
      - "unee-server 換裝：Unee 依 Daniel 指示暫停（inbound 61f886c4）；重開時要先在 unee-contract 補 is_manual_override、source_hash 兩欄"
      - "把翻譯引擎放進 nestjs-libs，或把 modx 改成被引用的套件"
      - "已安裝但沒有雜湊的舊插件（Unee 兩倉的 redis）補登雜湊"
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
    text: "執行順序固定為：目標語正規化 → L1 記憶體靜態目錄永遠最先命中（12 個單義內建碼 1-to-1 + 已核准通用文案之共用碼 + UNKNOWN_ERROR_I18N_KEY）→ 嚴格封閉有限集檢查 `staticCatalogKeys.has(key)`（完全未登錄鍵零 DB/零 singleflight/零 LLM，走 R8 退路）→ 已登錄缺目標語才檢 `isCodeCacheableErrorKey(key) && cacheableByCode !== false` → 可動態快取者改用 async-cache-dedupe 與 Prisma `source_hash`（sha256 前 16 hex）補譯快取，徹底移除 detectLanguage 字元正則。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:de666873, b4dd75f1, #8b825692 A + architect 64da462b/e81e1c97"
    who: code
    scenario: "資料庫離線（GN09）或 AI 模型故障（AI01）；產品改寫已登錄錯誤碼文案；Oops.Block.NotFound（0x0101GN02）命中 Calo 核准通用英文文案；以及完全未登錄之 LIST_ITEM_TAG_STALE 夾帶用戶輸入 Tag \"Trip\"。"
    why: "系統故障時靠 L1 靜態表永遠最先保底；嚴格封閉有限集徹底擋住未登錄未知鍵與用戶輸入外流到 AI 與共用快取。"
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
    text: "libs 私有化不可變清單（涵蓋 0x0101GN01、0x0101GN02、0x0101VALIDATION_ERROR、0x0305AI04），僅匯出純判斷函式 `isCodeCacheableErrorKey(key)`（只判框架禁令、不授予表外鍵資格）；可選 `cacheableByCode` 只能收緊為 false、缺省或顯式 true 絕不可解禁黑名單或表外鍵；執行期保留任意非空 `errors.<combinedCode>` 不做 8 位長度拒收；CI 8 位命名棘輪門禁拆清「靜態目錄基線（150）」與「全倉 AST 字面拋錯點基線（412，含 360 表外舊碼）」，新增未列基線之表內或表外超長碼皆轉紅，原有表外舊長碼不改協議維持綠燈。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel #1c600f67 A + #07647985 A + #8b825692 A + architect 64da462b/e81e1c97"
    who: code
    scenario: "共用碼或完全未登錄鍵進入翻譯層；既有 150 個目錄長碼與 360 個表外舊長碼（如 0x0401READ_UNAVAILABLE、LIST_ITEM_TAG_STALE）維持協議不變；或新 PR 新增未入表之超長拋錯點。"
    why: "消除雙頭權威、表外漏入與串句風險，保護既有協議，並用雙基線結構性擋住新增表內與表外超長碼。"
  - id: R6
    text: "僅在對外 HTTP／GraphQL 出口執行錯誤翻譯，內部服務間 gRPC 錯誤傳播契約（GrpcExceptionFilter、x-oops-error-bin 與契約鎖定字串）保持原樣不動；L4 補譯 Prompt 不含源語假設與個資，且校驗譯文佔位符守恆，任何失敗皆 fail-soft 走 R8 退路。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel inbound:de666873 + calo-server proposal-refusal.ts"
    who: code
    scenario: "服務間 gRPC 呼叫回傳契約鎖定拒絕原因，或表內缺語鍵觸發 LLM 翻譯超時／吐壞佔位符。"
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
  - id: R8
    text: "沒有目標語譯文時，用戶不得看到別種語言。分兩步：libs 依錯誤來源決定可公開的原文，modx 決定顯示哪種語言。libs（由上往下，先符合先用）：① 裝置路由或文字在 verbatim 清單 → 原字，不翻譯；② Oops → userMessage，空白時用類型預設句；③ NestJS 內建例外且文字在 fixed 清單 → 原文字；④ 其他內建例外 → 狀態預設句；⑤ Zod、Prisma、Fetch 錯誤 → 類型預設句，裝置路由上只有 Zod 照原樣；⑥ 其他任何例外 → 未知錯誤那句，裝置路由也一樣。其他服務傳來的錯誤在 LIBS-SPEC-005 R2 加上來源標記前，與 ② 相同。永不輸出 Error.message。modx：鍵已登錄 → 目錄譯文（同語言部分也算，zh-Hant 用 zh-Hans）；沒登錄但原文語言與用戶相同 → 原文；沒登錄但原文是程式碼裡寫死的句子（掃描產生的清單，完全相符）→ 補譯那一句，譯不出來才用預設句；其餘 → fallbackKey 的預設句轉成用戶語言。原文語言取請求的 sourceLocale，沒有才看產品可選宣告的 ERROR_SOURCE_LOCALE；不偵測。"
    level: Must
    state: phase
    phase: P3
    source: "Daniel #ba54ec28 + #17de3872 + inbound:6f1ea380 + #49d712f1 + #643d6bdd；規則經獨立審查三輪（見 LIBS-SPEC-005 審查紀錄）"
    who: code
    scenario: "Unee 英文用戶遇 0x0305MG30015 看到中文；Calo 簡中用戶遇 0x0101USER_REMINDER_NOT_FOUND 看到英文（STG 10:58Z 實測）；Calo 716 處內建例外對所有語言都是英文。"
    why: "漏登記不可避免，要由出口保證語言正確，不靠逐碼登記。"
  - id: R9
    text: "nestjs-libs 只放原文：每個 ErrorCodes 值一句（PRESET_ERROR_SOURCE）與每個 HTTP 狀態一句（400、401、403、404、409、413、422、429、其他 4xx、5xx；PRESET_HTTP_SOURCE），中文，漏寫即型別錯誤；既有 Oops 工廠文案不變。譯文由 modx 預設目錄提供（鍵 errors.<errorCode>、errors.http.<狀態>，不上 wire），其他語言走既有補譯並存庫。對外的 code、HTTP 狀態、欄位結構不變；errors 欄位保留結構與 path，文字用同一套規則；gRPC 內容不變；原文連同請求路徑照樣進日誌，欄位驗證的每一條（最多 10 條）也要進，因為回應不再寫出欄位名。"
    level: Must
    state: phase
    phase: P3
    source: "Daniel inbound:6f1ea380「libs的是原文啊，给用户输出的是走我们的 i18n 转译的啊。」+ 獨立審查 1、5、R2-4"
    who: code
    scenario: "404 現在對到 0x0103（身分驗證類），若依 code 選句，用戶打開已刪除的內容會看到「验证未通过」。"
    why: "原文歸 libs、轉譯歸 i18n；固定句不含用戶或外部內容，可以安全補譯。"
  - id: R10
    text: "I18N_EXCEPTION_ENABLED 只管動態補譯：關閉時靜態目錄照樣查，只停資料庫與模型。補譯只用目錄、預設句或程式碼裡寫死的句子當原文，會變的文字（可能帶用戶輸入或外部內容）不送模型也不存庫；刪除會把供應商原話存庫並送模型的 getExternalMessage。"
    level: Must
    state: phase
    phase: P3
    source: "獨立審查 13、R2-2、R2-3 + architect 059961aa"
    who: code
    scenario: "線上止血關掉開關，英文用戶立刻看到中文預設句。"
    why: "止血開關不能變成換語言或外露的開關。"
  - id: R11
    text: "CI 把關：fixed 清單由程式碼掃出、只減不增，語言不符產品宣告的句子不列入（改顯示預設句）；產品宣告 en 時字面 userMessage 出現漢字即紅，宣告 zh-Hans 時沒有漢字即紅；非字面 userMessage 記入基準，只減不增；宣告 en 時 0x0101GN02 與 0x0305AI04 必須登錄；預設句的 en 與 zh-Hans 譯文缺一即紅。漢字規則分不出英文與法文、簡中與繁中，報錯文字照實寫。"
    level: Need
    state: phase
    phase: P3
    source: "architect 1fafc8f0、9abb6fc5 + 獨立審查 R3-1"
    who: code
    scenario: "Calo 宣告 en 後，有人新增中文 userMessage。"
    why: "宣告填錯時沒有東西會擋。"
  - id: R12
    text: "modx 安裝或升級插件時，在 modx.json 記下每個插件自有檔的雜湊；nestjs-libs 的 scripts/check-modx-files.ts 在產品 CI 比對，檔案被改或被刪就紅，訊息指明要改 modx。產品自有檔（skipIfExists、skipOnUpgrade、protectedFiles）與會被 patch 的檔不列入。沒有雜湊的舊安裝略過並印出未受保護，不紅，也不把現有內容補記成原版。"
    level: Must
    state: phase
    phase: P4
    source: "Daniel inbound:8c3ed38e + architect dab860cd 第 1、2 點"
    who: code
    scenario: "有人在 calo-server 直接修 src/generic/i18n 裡的插件檔，或產品跑了一次格式化。"
    why: "複製進產品的檔沒有東西擋住私改，是三份翻譯服務分岔的來源。"
  - id: R13
    text: "modx 的 i18n 插件拆成兩個：i18n-errors（錯誤翻譯、帶變數範本、目錄驗證、語言比對、錯誤碼與句子檢查）與 i18n（一般訊息與管理網址，依賴前者）。i18n 的 I18nService 對外方法不變，內部持有錯誤翻譯服務並轉呼叫，不用繼承。"
    level: Must
    state: phase
    phase: P4
    source: "Daniel inbound:8c3ed38e、5ec38b6a + architect cb3d5359 第三節"
    who: code
    scenario: "calo-server 只需要錯誤翻譯；照裝現有插件會帶進約 450 行用不到的一般訊息功能與四個管理網址。"
    why: "插件太大，產品就會自己抄一份需要的部分。"
  - id: R14
    text: "i18n-errors 收進 calo-server 較好的做法：translateTemplate；人工改過的句子不被 AI 譯文蓋掉；存量舊碼補譯文不算新增長碼。模型、預設語言、是否強制預設語言與備援紀錄由產品以函式傳入，插件不讀產品的設定名。寫庫不用原生 SQL，不寫死 schema。資料表檔已存在就不動。沒有呼叫端的 setManualErrorOverride 與 backfillLegacyManualOverrides 移除，回填 SQL 只留在遷移說明。"
    level: Must
    state: phase
    phase: P4
    source: "architect cb3d5359 第三節、dab860cd"
    who: code
    scenario: "Calo 的表在 infra schema 並由 calo-contract 管理，模型設定名是 APP_I18N_TRANSLATE_MODEL 且存在正式庫；人工改句子的同時 AI 譯文正要寫入。"
    why: "插件寫死設定名、schema 或資料表位置，產品就裝不進去。"
  - id: R15
    text: "calo-server 建立 modx.json，安裝 i18n-errors，刪除 src/infrastructure/i18n 內的引擎與自己那份檢查腳本；錯誤目錄、名單、政策仍歸產品。每則錯誤顯示的文字、錯誤碼、狀態與資料庫內容不變，設定名不變，不需遷移。"
    level: Must
    state: phase
    phase: P4
    source: "Daniel inbound:8c3ed38e + architect dab860cd"
    who: code
    scenario: "Calo 用戶在換裝前後看到同一句錯誤；工單結果文字照常是用戶的語言。"
    why: "S3 原定補套插件並移除自寫服務，實際交付成移植，兩份仍並存。"

promises:
  - id: M1
    slice: S1
    title: libs 無源語假設翻譯契約、單一判斷函式與 Fetch Headers 讀取
    statement: II18nService 移除 Prisma delegate 依賴（附 TS2741/TS2339 遷移說明），僅匯出純判斷函式 isCodeCacheableErrorKey(key)（只判框架禁令、不授予表外補譯資格）並約束 optional cacheableByCode 只能收緊；AnyExceptionFilter 完整支援 HTTP 與 GraphQL Fetch Headers 讀取 x-locale，接受任意非空 errors.<combinedCode>，保持 gRPC 隔離與 Sentry／日誌不變。
  - id: M2
    slice: S1
    title: 堵住未知 500 兜底與共用碼（GN01/GN02/VALIDATION_ERROR/AI04）禁動態快取
    statement: 未知 500 固定兜底僅透過內部翻譯鍵 UNKNOWN_ERROR_I18N_KEY='errors.0x0405GN99' 進入翻譯層且維持原 HTTP/GraphQL wire 結構；四個共用碼在私有不可變清單內，isCodeCacheableErrorKey 固定回傳 false。
  - id: M3
    slice: S2
    title: modx 新版 i18n 插件（L1 最先、封閉有限集、指紋快取、雙基線棘輪範本）
    statement: modx i18n 插件徹底移除 detectLanguage 與 target===source 直返捷徑，固定順序為 L1 靜態目錄最先 → staticCatalogKeys 封閉資格檢查（未登錄零 DB/LLM 回退）→ 禁動態快取守衛 → L2 async-cache-dedupe → L3 Prisma source_hash → L4 Singleflight LLM（含佔位符校驗與 fail-soft 保底），並提供 CI 雙基線 8 位錯誤碼棘輪門禁範本。
  - id: M4
    slice: S2
    title: 鎖版配套啟用、混合版本安全邊界與舊列相容性
    statement: 新版 modx 宣告最低相容 libs 版本，i18n_messages 新增可空 source_hash 與帶預設值 is_manual_override 欄位，舊列 null 不崩潰；升級以 fail-safe 回填保護既有 is_ai_generated=false AND source_hash IS NULL 列，僅 isManualOverride=true 永不被 AI 覆蓋（並提供 setManualErrorOverride 顯式寫入口）；防串句須由 libs＋新版插件配套鎖版啟用，且新版插件絕不讀取共用碼之舊污染快取列。
  - id: M5
    slice: S3
    title: calo-server 配套鎖版補套 modx 插件收斂重複引擎
    statement: calo-server 保留既有靜態 ERROR_MESSAGES（存量 150 長碼標 deprecated）、工單 translateTemplate(work_order.result.*) 單次插值入口與 gRPC proposal-refusal.ts 契約，配套接入新版 libs＋modx 插件並通過功能等價回歸後移除舊 266 行 I18nService。
  - id: M6
    slice: S4
    title: unee-server 配套升級並清理既有混寫與共用碼
    statement: unee-server 配套升級新版 libs＋modx 插件，移除硬寫死中文直返與正則，保留既有巢狀 getMessagesByLocale 行為，並完成 1 處 NotFound（0x0101GN02）與 8 處 Validation 遷移評估／更新。
  - id: M7
    slice: S5
    title: libs 決定可公開的原文
    statement: nestjs-libs 提供類型與 HTTP 狀態的中文原文、toPublicError（回 key、fallbackKey、source、sourceLocale、verbatim）與可公開文字的清單介面；AnyExceptionFilter 的 HTTP 與 GraphQL 出口只走它，與翻譯開關無關；既有工廠文案、code、狀態、結構與 gRPC 內容不變。
  - id: M8
    slice: S6
    title: modx 保證顯示用戶語言
    statement: modx i18n 範本依 R8 決定顯示內容；開關只管動態補譯；補譯只用目錄或預設句；getExternalMessage 刪除；CI 依 R11 檢查。
  - id: M9
    slice: S7
    title: 插件檔被私改就紅
    statement: modx.json 記錄插件自有檔的雜湊，libs 的檢查腳本在產品 CI 比對；格式化、被 patch 的檔、產品自有檔與沒有雜湊的舊安裝都不誤報。
  - id: M10
    slice: S8
    title: 翻譯插件拆成兩個，收進 Calo 較好的做法
    statement: i18n-errors 可單獨安裝，不帶一般訊息與管理網址；i18n 對外方法不變；設定由產品傳入，不依賴 schema 名稱；人工改過的句子在併發時不被蓋掉。
  - id: M11
    slice: S9
    title: calo-server 只用裝來的翻譯插件
    statement: calo-server 刪除自己的翻譯引擎，用戶看到的文字、錯誤碼、狀態、資料庫內容與設定名都不變。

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
    check: "isCodeCacheableErrorKey 對 errors.0x0101GN01、errors.0x0101GN02、errors.0x0101VALIDATION_ERROR、errors.0x0305AI04 一律回傳 false；模組無公開可變 Set；任意非空存量長鍵（如 errors.0x0106DEVICE_NAME_TAKEN、errors.0x0401READ_UNAVAILABLE［#1178 error-messages.ts:619］）不被長度檢查拒收。"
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
    check: "注入 DB 離線與 LLM 失敗／逾時 → L1 命中之 12 個單義內建碼、已登錄通用文案之共用碼與 UNKNOWN_ERROR_I18N_KEY 仍輸出目標語且零拋錯；未登錄 L1 之共用碼、表內缺語不可快取碼與未登錄鍵走 R8 退路；把動態禁快取攔截移至 L1 之前或把 DB 移至 L1 之前即轉紅。"
  - id: T7
    covers: [M3, M4]
    slice: S2
    negative: false
    check: "已登錄於 staticCatalog（含 en）、缺目標語（如 zh-Hant）且允許動態快取之錯誤碼並發 5 次相同請求 → async-cache-dedupe 僅觸發 1 次 LLM 呼叫；隨後變更 sourceMessage（key 不變）→ sourceHash 改變觸發重翻並更新 DB，不回舊譯文；移除 sourceHash 比對即轉紅。"
  - id: T8
    covers: [M4]
    slice: S2
    negative: true
    check: "涵蓋 7 類邊界與混跑場景：(a) 新 filter 配舊插件呼叫不崩潰（明註舊插件未防串句）；(b) I18N_EXCEPTION_ENABLED=false 關閉直回原文；(c) 未註冊 II18nService 安全回退；(d) 同碼異文連續與併發（GN01、無 L1 通用表之 GN02、AI04 length vs content-filter）絕不互串且零 LLM/寫庫；(e) DB 已存在共用碼舊污染快取列時新版插件絕不讀取或回傳；(f) 缺省或顯式傳 cacheableByCode=true 皆不可解禁黑名單鍵，而對表內缺語一般鍵傳 cacheableByCode=false 可額外收緊；(g) 完全未登錄之未知鍵（含超長碼 errors.0x0204LIST_ITEM_TAG_STALE［原文含 Tag \"Trip\"］與未登錄合格式 8 位短碼）即使顯式傳 cacheableByCode=true 仍記 registered:false 並走 R8 退路，零 DB 讀寫、零 singleflight、零 LLM。"
  - id: T9
    covers: [M3]
    slice: S2
    negative: true
    check: "L4 LLM 補譯吐出空字串或遺失 `{name}` 佔位符 → 拒絕寫入快取並走 R8 退路，且 Prompt 文字不含源語假設與用戶個資；CI 雙基線 8 位棘輪門禁驗證：(1) 僅新增表外超長拋錯點未入 staticCatalog 也轉紅；(2) 原有 360 個表外存量長碼不改協議維持綠燈。"
  - id: T10
    covers: [M5]
    slice: S3
    negative: false
    check: "calo-server 配套鎖版補套新版 modx 插件並移除舊 266 行自寫 I18nService 後，通過原有雙語目錄／gRPC 邊界回歸、工單 translateTemplate(work_order.result.*) 單次插值回歸（#1178 :356-382）與靜態覆蓋＋雙基線 8 位棘輪門禁。"
  - id: T11
    covers: [M6]
    slice: S4
    negative: false
    check: "unee-server 配套鎖版升級新版 libs＋modx 插件後，確認中文直返與正則已移除、巢狀 getMessagesByLocale（:696-727 / controller:66）契約不破壞、表外鍵零 LLM 外流，並完成 1 處 Oops.Block.NotFound 與 8 處 Oops.Validation 之盤點與遷移回歸。"
  - id: T12
    covers: [M5]
    slice: S3
    negative: false
    check: "calo-server STG 上線驗收（非單元測試；唯讀查庫＋讀執行中 pod＋實際請求；防止「合併即上線但欄位、回填或開關與預期不符」）。全部符合才算過：(1) STG 執行的映像對應合併後 commit，pod 正常；(2) _prisma_migrations 中 20261221230000 這支 finished_at 非空、rolled_back_at 為空；未解決列（finished_at 與 rolled_back_at 皆空）為 0；相對合併前沒有新增退回列（歷史退回列不算）；(3) infra.i18n_messages 中 created_at 早於該遷移 finished_at 的列：is_ai_generated=false 者 is_manual_override=true 占 100%，is_ai_generated=true 者 is_manual_override=false 占 100%；errors.* 列一列不少；少掉的列須逐列說明原因；12-21 盤點為非 AI 245、AI 35（其中 errors.* 為 241／29）；之後新增的列另計；(4) 新映像 pod 啟動後 15 分鐘內，server 與 scheduler 的 i18n 欄位不存在錯誤為 0 次（欄位應已由前一版映像加好）；(5) 讀執行中程序得到的 I18N_EXCEPTION_ENABLED 為 true（若為 false，錯誤翻譯未啟用，(6) 不得判過，先回報）；(6) 以英文語系實打 HTTP 與 GraphQL 各一個已登記錯誤碼，回傳英文；S3.2 同步後，未登記錯誤碼以 zh-Hans 與 en 各打一次（例：0x0101USER_REMINDER_NOT_FOUND）：回傳文字都是請求的語言，且 DB 與 LLM 呼叫皆為 0；工單 translateTemplate 一例，結果與升級前相同；並取得 Calo 產品 UAT 簽收。任一不符即未通過：該切片維持 done: false，先退回上一版映像或回報，不以單元測試或 CI 綠代替。依據：Prisma migrate 的完成紀錄欄位、ein/operations ec2a1250 基線、migration.sql 回填條件。"
  - id: T13
    covers: [M6]
    slice: S4
    negative: false
    check: "unee-server STG 上線驗收（非單元測試；唯讀查庫＋讀執行中 pod＋實際請求；防止「合併即上線但欄位、回填或開關與預期不符」）。全部符合才算過：(1) STG 執行的映像對應合併後 commit，pod 正常；(2) _prisma_migrations 中 20261221230000 這支 finished_at 非空、rolled_back_at 為空；未解決列（finished_at 與 rolled_back_at 皆空）為 0；相對合併前沒有新增退回列（歷史退回列不算）；(3) public.i18n_messages 中 created_at 早於該遷移 finished_at 的列：is_ai_generated=false 者 is_manual_override=true 占 100%，is_ai_generated=true 者 is_manual_override=false 占 100%；errors.* 列一列不少；一般訊息中鍵已不再使用的列，啟動時本來就會刪除，少掉的列須逐列對上這個原因；合併前基線 2026-12-22T10:24:44Z 為非 AI 30、AI 32（12-21 盤點其中 errors.* 為 18／20）；之後新增的列另計；(4) 從該遷移 finished_at 起算 15 分鐘內，server 與 scheduler 的 i18n 欄位不存在錯誤為 0 次；在那之前 scheduler 的同類錯誤另記次數（scheduler 未設 PRISMA_MIGRATION，可能早於 server 的遷移啟動），且 scheduler 最後須 ready、其後重啟次數不再增加；(5) 讀執行中程序得到的 I18N_EXCEPTION_ENABLED 為 true；(6) 以英文語系實打一個已登記錯誤碼，回傳英文；S4.2 同步後，一個未登記錯誤碼以 en 與 zh-Hans 各打一次，回傳文字都是請求的語言，且 DB 與 LLM 呼叫皆為 0；GET /i18n/download-messages 不含 errors.*。任一不符即未通過：該切片維持 done: false，先退回上一版映像或回報，不以單元測試或 CI 綠代替。依據：Prisma migrate 的完成紀錄欄位、ein/operations ec2a1250 基線、migration.sql 回填條件。"
  - id: T14
    covers: [M7]
    slice: S5
    negative: true
    check: "逐一列舉 ErrorCodes 全部值與十種 HTTP 狀態類別：都有非空中文原文；刪掉任一個時型別檢查轉紅；libs 不匯出譯文。所有固定文案工廠的 userMessage 與改動前逐字相同。"
  - id: T15
    covers: [M7]
    slice: S5
    negative: true
    check: "toPublicError 逐列對照 R8 ①–⑥：verbatim 優先於 fixed 且對 Oops 也生效；fixed 句子的 key 不在目錄且帶狀態 fallbackKey；含 ID、IP 或函式庫錯誤文字的動態內建例外不輸出該文字；OopsError 同時有 userMessage 與 internalDetails 時不含 internalDetails；一般 Error 不輸出 message 與 stack。"
  - id: T16
    covers: [M7]
    slice: S5
    negative: true
    check: "HTTP 與 GraphQL 出口、開關開與關：NotFoundException 得「找不到」類句子而非身分驗證類，422 有句子；errors 欄位結構與 path 不變、文字與 message 同一套規則，聯集與 record 驗證錯誤的內層也算，沒有 message 的物件只送出預設句；code、HTTP 狀態、gRPC 內容與改動前相同；日誌有原文、請求路徑與每個驗證失敗的欄位；空白 userMessage 得類型句，4xx 不出現「Internal server error」。取代 any-exception.filter.spec.ts A2。"
  - id: T17
    covers: [M8]
    slice: S6
    negative: true
    check: "語言矩陣：原文 en／zh-Hans × 用戶 en／zh-Hans／zh-Hant × 已登錄／未登錄 Oops／fixed 內建例外／其他內建例外／libs 固定句 × 宣告（無、en、zh-Hans）× 開關開／關，沒有一格顯示別種語言（verbatim 除外）；fixed 句子對同語言用戶逐字不變。把未登錄分支改回直接回原文即轉紅。"
  - id: T18
    covers: [M8]
    slice: S6
    negative: true
    check: "拋錯時傳入一段可辨識的外部字串：送模型的請求與寫入資料庫的內容都不含它（未登錄、已登錄但缺目標語兩種都測）。zh-Hant 的預設句只補譯一次並存庫；補譯失敗回 zh-Hans；fr 補譯失敗回 defaultTargetLocale 譯文。開關關閉時資料庫與模型呼叫為 0，靜態譯文照出。範本內搜不到 getExternalMessage。寫死的句子補譯後存庫，重啟不再呼叫模型；補譯失敗回預設句；把清單比對拿掉即轉紅。"
  - id: T19
    covers: [M8]
    slice: S6
    negative: true
    check: "CI 檢查逐條轉紅：新增固定內建例外文字未列 fixed；宣告 en 出現漢字、宣告 zh-Hans 沒有漢字；新增非字面 userMessage 未列基準；基準增加；宣告 en 而缺 0x0101GN02 或 0x0305AI04；預設句缺任一語言。未宣告時漢字規則不生效。報錯文字寫「有沒有漢字」。"

  - id: T20
    covers: [M9]
    slice: S7
    negative: true
    check: "改掉、刪掉一個插件自有檔，檢查腳本以非零碼結束並指出檔名與插件名；還原後通過。"
  - id: T21
    covers: [M9]
    slice: S7
    negative: false
    check: "產品有自己的 prettier 設定：安裝時照該設定格式化後才寫檔與記雜湊，之後產品再跑一次格式化，檢查仍通過。"
  - id: T22
    covers: [M9]
    slice: S7
    negative: false
    check: "被其他插件 patch 的檔（generic.domain.ts、env.ts）與產品自有檔改動後仍通過；一個檔安裝後才被別的插件 patch，雜湊隨即移除。"
  - id: T23
    covers: [M9]
    slice: S7
    negative: false
    check: "沒有雜湊的舊安裝：印出未受保護與插件名、結束碼 0，modx.json 不變。modx 的測試直接讀 libs 子模組內同一份範例檔，格式一邊改了另一邊就紅。"
  - id: T24
    covers: [M10]
    slice: S8
    negative: false
    check: "只裝 i18n-errors 的專案能啟動並翻譯錯誤，沒有 /i18n 網址與一般訊息程式；五個模板 verify 與 doctor 通過，i18n 既有測試不改斷言仍通過。"
  - id: T25
    covers: [M10]
    slice: S8
    negative: true
    check: "人工改過的句子不被蓋掉：在讀取之後、寫入之前插入人工改寫，最後留下人工的句子並回給用戶；記錄實際送出的 SQL，確認條件寫在同一句更新裡。用真的 Postgres 或 PGlite 跑，不用替身。"
  - id: T26
    covers: [M10]
    slice: S8
    negative: false
    check: "translateTemplate 只插值一次，變數值裡的大括號原樣輸出；缺佔位符的譯文不採用。模型、預設語言由函式讀取，執行中改設定，下一次呼叫就生效。"
  - id: T27
    covers: [M11]
    slice: S9
    negative: true
    check: "換裝前後對照：對 calo-server 現有目錄的每個鍵與名單的每一句，以三種語言經真的例外過濾器各取一次，換裝前存成基準，換裝後逐字相同，含未登錄、內建例外、Zod 與未知錯誤；工單結果文字同樣對照。"
  - id: T28
    covers: [M11]
    slice: S9
    negative: false
    check: "測試環境驗收：映像含換裝提交、15 分鐘內翻譯錯誤日誌為 0；登入錯誤句、不存在的路徑、不存在的提醒三種語言與換裝前相同；i18n_messages 列數不因換裝減少，已存譯文不重翻。任一不符即退回上一版映像。"

slices:
  - id: S1
    phase: P1
    kind: core
    stage: Ready
    merge_mode: timing
    impl_paths:
      - nest/src/common/i18n.interface.ts
      - nest/src/exceptions/any-exception.filter.ts
      - nest/src/exceptions/any-exception.filter.spec.ts
    condition: "待 nestjs-libs/architect 複核 e81e1c97 缺口放行；合併時機須對齊 PR #156 收尾"
    depends_on: []
    note: "承接並擴展 PR #156，保留 Fetch Headers、去除 Prisma 耦合、匯出 isCodeCacheableErrorKey 與 UNKNOWN_ERROR_I18N_KEY"
    tasks:
      - { id: S1.1, text: "更新 II18nService、私有不可變清單＋isCodeCacheableErrorKey 與 UNKNOWN_ERROR_I18N_KEY（僅翻譯鍵）", requirements: [R1, R2, R5], points: 1, done: true }
      - { id: S1.2, text: "更新 AnyExceptionFilter 與 #156 any-exception.filter.spec.ts:718-720,745-751，補齊 T1-T4 測試", requirements: [R4, R5, R6], points: 2, done: true }
  - id: S2
    phase: P1
    kind: core
    stage: Ready
    merge_mode: timing
    impl_paths:
      - registry/addons/i18n/addon.config.ts
      - registry/addons/i18n/files/prisma/schema/i18n.prisma
      - registry/addons/i18n/files/src/generic/i18n/i18n.service.ts
      - registry/addons/i18n/files/src/common/i18n/
    condition: "待 S1 介面鎖定；遠端 Actions 驗證另受 modx GitHub Billing & plans 額度恢復影響"
    depends_on: [S1]
    note: "承接並重構 modx PR #28（移除 error-source.ts 單一源語設計）；宣告最低相容 libs 版本與雙基線棘輪範本"
    tasks:
      - { id: S2.1, text: "i18n.prisma 新增可空 source_hash 與 is_manual_override（含 fail-safe 回填 SQL）與 addon.config.ts 宣告依賴 + 最低 libs 版本 + 靜態目錄／可執行 AST 雙基線棘輪腳本", requirements: [R2, R3, R5], points: 2, done: true }
      - { id: S2.2, text: "重寫 I18nService（L1 最先→staticCatalogKeys 封閉集→禁動態快取守衛→L2/L3/L4＋isManualOverride 保護與 setManualErrorOverride）與 T5-T9 測試", requirements: [R1, R3, R5, R6], points: 3, done: true }
  - id: S3
    phase: P2
    kind: core
    stage: Ready
    merge_mode: timing
    impl_paths:
      - prisma/schema/infra/i18n.prisma
      - src/infrastructure/i18n/
      - src/common/exceptions/calo-exception.filter.ts
    condition: "已完成四庫唯讀盤點（ein/operations ec2a1250：infra.i18n_messages Prod 206/0、STG 245/35，兩庫皆缺 source_hash 與 is_manual_override）與 calo/output-designer 159f7225 核對（無 A2/A5/N5/download-messages 風險、#1178 正交、保留 ErrorMessageDef 與 translateTemplate）。經 calo:designer（跨塊契約審核與分派）指派 calo-contract/calo-server 開發席執行。"
    depends_on: [S1, S2]
    note: "因 schema 位於 calo-contract 與實作 calo-server 分屬兩倉，拆兩支 PR：PR1 calo-contract 新增欄位與 fail-safe 回填 SQL；PR2 calo-server 基於 dev 配套鎖版（libs@30009bec、modx@ed8088d）補套新版插件、保留 ErrorMessageDef（150 長碼標 deprecated）與工單 translateTemplate，移除舊 266 行自寫服務。"
    tasks:
      - { id: S3.1, text: "calo-contract 遷移 PR＋calo-server 配套接入新版 libs＋modx 插件、遷移靜態 ERROR_MESSAGES（150 長碼標 deprecated）、保留 translateTemplate 並驗證 T10（calo-contract 遷移與 calo-server#1191 已交付；插件是移植進產品，不是安裝，未做到的部分移到 S9）", requirements: [R7], points: 3, done: true }
      - { id: S3.2, text: "calo-server 同步 S6 範本並鎖新 libs（含 #158、#160），calo-agents、calo-voice 同步 contract；整理 29 處漢字 userMessage 後宣告 en；產生 fixed 清單（約 334 句）與 verbatim（Email already registered、device limit）；人工看完非字面 userMessage；管理端 IP 錯誤不再帶 IP；calo-agents 會傳來的碼補進目錄；更新 AGENTS.md 範例；完成 T12 後才發 Prod", requirements: [R7, R8, R9, R11], points: 5, done: true }
  - id: S4
    phase: P2
    kind: debt
    stage: Ready
    merge_mode: timing
    impl_paths:
      - prisma/schema/infra/i18n.prisma
      - src/generic/i18n/
      - src/env.ts
    condition: "已完成四庫唯讀盤點（ein/operations ec2a1250：public.i18n_messages Prod 32/32 errors 19/19、STG 30/32 errors 18/20，兩庫皆缺兩欄）與 unee/developer 59f047f0 核對（origin/dev@750eb686、libs@7b0aa103 差 1 commit、open PR=0、LocalOnlyGuard、A2 無衝突、A5 有落差、getAllMessages 僅 controller/service 讀）。由 unee:developer 執行。"
    depends_on: [S1, S2]
    note: "因 schema 位於 unee-contract 與實作 unee-server 分屬兩倉，拆兩支 PR：PR1 unee-contract 新增欄位與 fail-safe 回填 SQL；PR2 unee-server 基於 origin/dev@750eb686 配套升級、對齊 A5（APP_I18N_DEFAULT_LOCALE 與 I18nLanguage.isEnabled）、保留巢狀 getMessagesByLocale、補登欲翻譯鍵，並評估遷移已定位之 1 處 NotFound（voiceprint.service.ts:230）與 8 處 Validation。"
    tasks:
      - { id: S4.1, text: "unee-contract 遷移 PR＋unee-server 配套升級新版 libs＋modx 插件、對齊 A5、補登欲翻譯鍵並驗證 T11（含 9 處 GN01/GN02 遷移評估）", requirements: [R7], points: 2, done: false }
      - { id: S4.2, text: "unee-server#364 帶入 S6 範本並鎖新 libs；裝置端點掛路由標記；7 個 MG 碼與會跨服務傳來的碼補進目錄；歷史 ackPayload 的文字依錯誤碼重出；完成 T13 後才發 Prod，Prod 前置：unee-marsgate-service#45 已上 Prod、非字面 userMessage 人工看完、宣告 zh-Hans。現存外露點由 Unee 另開 PR 先修（29a4a86f）", requirements: [R7, R8, R9, R11], points: 3, done: false }
  - id: S5
    phase: P3
    kind: core
    stage: Ready
    merge_mode: timing
    impl_paths:
      - nest/src/exceptions/oops-error.ts
      - nest/src/exceptions/any-exception.filter.ts
      - nest/src/exceptions/any-exception.filter.spec.ts
      - nest/src/exceptions/error-descriptor.ts
      - nest/src/common/i18n.interface.ts
    condition: "nestjs-libs#160 先合入，以其後的 main 為基底"
    depends_on: [S1]
    note: "新增 nest/src/exceptions/preset-error-source.ts 與 public-error.ts。libs 只放中文原文，不含譯文、儲存、快取與模型。介面一次定好，LIBS-SPEC-005 P1 沿用。PR 由 nestjs-libs/architect 把關合併。"
    tasks:
      - { id: S5.1, text: "PRESET_ERROR_SOURCE 與 PRESET_HTTP_SOURCE；工廠文案不變的對照測試；T14", requirements: [R9], points: 1, done: true }
      - { id: S5.2, text: "toPublicError、可公開文字清單與裝置路由標記、AnyExceptionFilter 兩個出口與 errors 欄位、ErrorTranslationRequest 可選 sourceLocale／fallbackKey／staticOnly、開關語意、約定與 MIGRATIONS；T15、T16", requirements: [R8, R9, R10], points: 3, done: true }
  - id: S6
    phase: P3
    kind: core
    stage: Ready
    merge_mode: timing
    impl_paths:
      - registry/addons/i18n/files/src/generic/i18n/i18n.service.ts
      - registry/addons/i18n/files/src/common/i18n/error-catalog.ts
      - registry/addons/i18n/files/scripts/check-error-code-naming.ts
      - registry/addons/i18n/files/scripts/error-text-scan.ts
      - registry/addons/i18n/user-files/src/common/i18n/error-policy.ts
      - registry/addons/i18n/user-files/src/common/i18n/fixed-error-messages.ts
    condition: "待 S5 合入並可鎖版"
    depends_on: [S2, S5]
    note: "譯文留在 modx 預設目錄；addon.config.ts 提高最低 libs 版本。"
    tasks:
      - { id: S6.1, text: "R8 顯示規則、開關只管動態補譯、補譯只用目錄或預設句、刪 getExternalMessage、可選 ERROR_SOURCE_LOCALE、預設句譯文；T17、T18", requirements: [R8, R9, R10], points: 3, done: true }
      - { id: S6.2, text: "fixed 清單掃描與產生、漢字檢查、非字面基準、預設句完整性；T19", requirements: [R11], points: 3, done: true }
  - id: S7
    phase: P4
    kind: core
    stage: Ready
    merge_mode: timing
    impl_paths:
      - scripts/check-modx-files.ts
      - src/core/addon-installer.ts
      - src/core/config.ts
    condition: "無；與 S8 互不相依"
    depends_on: []
    note: "分屬兩倉，兩支 PR：先 nestjs-libs（檢查腳本與範例 modx.json），再 modx（記錄雜湊，升 libs 子模組後用同一份範例檔測試）。腳本不隨插件複製進產品，否則它自己也會被私改。雜湊只防誤改，不防連雜湊一起改。"
    tasks:
      - { id: S7.1, text: "nestjs-libs scripts/check-modx-files.ts 與範例檔；T20、T23", requirements: [R12], points: 1, done: false }
      - { id: S7.2, text: "modx 安裝、升級、移除與 patch 時維護雜湊，照產品的 prettier 設定格式化後才記；T21、T22、T23", requirements: [R12], points: 2, done: false }
  - id: S8
    phase: P4
    kind: debt
    stage: Ready
    merge_mode: timing
    impl_paths:
      - registry/addons/i18n-errors/
      - registry/addons/i18n/
    condition: "無；與 S7 互不相依"
    depends_on: [S6]
    note: "沒有產品透過 modx.json 安裝過 i18n，拆開不影響既有安裝。併發保護預定用 Prisma updateMany 帶 isManualOverride: false，沒更新到再 createMany skipDuplicates；T25 通過前視為未驗證，通不過就停下改設計。"
    tasks:
      - { id: S8.1, text: "拆出 i18n-errors，i18n 改為依賴並持有它；資料表檔改成已存在就不動；模板同步；T24", requirements: [R13], points: 2, done: false }
      - { id: S8.2, text: "收進 translateTemplate、併發保護、設定由函式傳入、舊碼補譯門禁，移除沒有呼叫端的方法；T25、T26", requirements: [R14], points: 3, done: false }
  - id: S9
    phase: P4
    kind: debt
    stage: Ready
    merge_mode: timing
    impl_paths:
      - modx.json
      - src/generic/i18n/
      - src/common/i18n/
      - src/infrastructure/i18n/
    condition: "calo-server 這次正式環境發版完成後才開工，不進這一批"
    depends_on: [S7, S8]
    note: "合進 dev 會自動上測試環境。引擎測試移到 modx，產品只留自己的行為測試；引用路徑約 17 處（多為測試）一起改。退回方式：退回上一版映像，資料庫不用動。"
    tasks:
      - { id: S9.1, text: "建 modx.json、安裝 i18n-errors、搬目錄與名單、刪引擎與檢查腳本副本、CI 加檢查；T27、T28", requirements: [R15], points: 3, done: false }

destinations:
  - item: "帶變數的錯誤句子（0x0103PH13、0x0105PH12、0x0105PH17）無法登記，非原文語言用戶只看到類型原文的譯文"
    kind: 延后
    to: "task:NESTLIBS-TASK-42"
    detector: "正式環境出現這類錯誤的非原文語言請求（近 7 天 0 次）"
  - item: "modx PR #28 遠端 Actions run 50672627238 帳單／額度阻塞（需 Daniel 於 GitHub Billing & plans 處理）"
    kind: 待决定
    to: "task:NESTLIBS-TASK-40"
    detector: "Daniel 處理付款／額度上限後，於 modx PR #28 重跑 5 項 test-templates (*) 並記回 NESTLIBS-TASK-40"
  - item: "存量超長錯誤碼（靜態目錄 150／全倉拋錯點 412［52 表內＋360 表外］／Unee 2）標記 deprecated、Wave 1 純展示碼換 8 位與 Wave 2 客戶端雙收遷移"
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
  - item: "unee-server 換裝新版翻譯插件（現有自己的 905 行）"
    kind: 延后
    to: "task:NESTLIBS-TASK-42"
    detector: "Daniel 說 Unee 再開始；先在 unee-contract 補 is_manual_override、source_hash 兩欄"
  - item: "LocalOnlyGuard 可被叢集內的人用假的 X-Forwarded-For 繞過"
    kind: 延后
    to: "task:NESTLIBS-TASK-62"
    detector: "NESTLIBS-TASK-62 結案"

verdicts: []
---

# LIBS-SPEC-004 · Oops 錯誤多語言兩層契約與 modx i18n 插件重構：無源語假設、有限錯誤碼集合、靜態目錄優先與內容指紋快取

狀態：**Ready**。`P1`、`P3` 已合入主幹；`P2` 的 `S3` 已在 Calo 測試環境，正式環境隨下次發版，`S4`（Unee）依 Daniel 指示暫停；`P4` 可開工：`S7`、`S8` 並行，`S9` 等 Calo 正式環境發版後。

## 現狀事實

| 事實 | 位置 | 基線 | probe |
| --- | --- | --- | --- |
| 框架內建 **14/15** 個 Oops 工廠 `userMessage` 硬寫死中文（`GN01` 取呼叫端 `message`）；其中 `0x0305AI04` 為同碼異文（`length`/`content-filter`/`error`） | `nest/src/exceptions/oops.ts#AIObjectGenerationFailed`<br>`nest/src/exceptions/oops.ts#export function Validation` | `main@3d4db5f` | `64da462b` / `e81e1c97` 實測工廠 |
| `getCombinedCode()` 直接字串拼接、僅驗非空未限長度 | `nest/src/exceptions/oops-error.ts#getCombinedCode` | `main@3d4db5f` | `64da462b` 實讀 |
| `calo-server` 既有 `ERROR_MESSAGES` 約九成為超長鍵（dev 90/105、`#1178` 150/166）且 `calo-ios` 寫死比對 | `calo-server:src/infrastructure/i18n/error-messages.ts#ERROR_MESSAGES`<br>`calo-ios:Packages/Client/Sources/Client/Base/IdempotencyInProgressRetry.swift#IDEMPOTENCY_IN_PROGRESS` | `dev@d91b69cc` / `#1178@246c1d22` | `64da462b` TS AST 掃描＋本地 `rg` |
| 全倉字面拋錯點（246 檔）AST 靜態子集 414 鍵中 **412 個超長碼**（52 表內＋360 表外）；`LIST_ITEM_TAG_STALE` 未入表且夾帶 `Tag "Trip"` | `calo-server:src/modules/list/list.service.ts#LIST_ITEM_TAG_STALE` | `#1178@246c1d22` | `e81e1c97` AST＋離線攔截器探針 |
| `I18N_EXCEPTION_ENABLED` 預設關閉且讀 `headers['x-locale']` 遺失 Fetch Headers | `nest/src/exceptions/any-exception.filter.ts#I18N_EXCEPTION_ENABLED`<br>`nest/src/exceptions/any-exception.filter.ts#getLocaleFromRequest` | `main@3d4db5f` | 實讀與 PR #156 |
| 未知 500 固定回 `'Internal server error'` 且繞過翻譯層；`GN99` 五倉無靜態占用 | `nest/src/exceptions/any-exception.filter.ts#UNKNOWN_ERROR_PUBLIC_MESSAGE` | `main@3d4db5f` | `64da462b` 五倉＋libs/modx 掃描 |
| `modx` 主幹硬寫死中文直返並以正則猜源語言；舊 `unee-server`/`modx` 忽略 hint，舊 `calo-server` 先讀 DB 再查排除表 | `modx:registry/addons/i18n/files/src/generic/i18n/i18n.service.ts#detectLanguage` | 遠端基線 | `64da462b` 實讀 |
| `calo-server` 未套 `modx`，自寫服務實為 **266 行**，含工單 `translateTemplate` 依賴 | `calo-server:src/infrastructure/i18n/i18n.service.ts#translateTemplate` | `dev@d91b69cc` / `#1178` | `64da462b` 實讀 |
| `unee-server` `getMessagesByLocale` 回傳巢狀物件而非平面表 | `unee-server:src/generic/i18n/i18n.service.ts#getMessagesByLocale` | `dev@750eb686` | `64da462b` 實讀 |
| 三份翻譯服務：`calo-server` 556 行、`modx` 1053 行、`unee-server` 905 行；Calo 與 `modx` 同一改動做兩遍三次（calo-server#1191／modx#28、#1211／#29、#1217／#30）；沒有產品的 `modx.json` 裝過 i18n | `calo-server:src/infrastructure/i18n/i18n.service.ts#translateTemplate`<br>`modx:registry/addons/i18n/files/src/generic/i18n/i18n.service.ts#translateMissingMessages` | `calo-server dev@3ee74883`、`modx main@d3e6ddb` | 2026-12-24 逐方法比對；`unee-server` 行數由架構席 `cb3d5359` 量 |
| 三倉皆已安裝 `async-cache-dedupe: ^3.4.0`；五倉 dev `Oops.Validation`/`NotFound` 為 `unee-server` 8/1、`persona` 20/0、`voice` 0/0、`calo-server` 14/7、`agents` 19/0 | `modx:package.json#async-cache-dedupe`<br>`nest/src/exceptions/oops.ts#export function NotFound` | 遠端 dev 固定提交 | `64da462b` TS AST 掃描＋`package.json` |

## 假設與讀寫盤點

| 類別 | 項目 | 狀態／驗證依據 | 失效時退路／風險 |
| --- | --- | --- | --- |
| 假設（已查） | `@app/utils/locale` 的 `canonicalizeLocaleTag` 拒收裸 `'zh'`／`en_US` 並補齊 5 個中文區書寫體 | `calo:output-designer` 回覆 `4b82264a`（`CALO-SPEC-122 #1066 @13bca6e1`） | 若 `LIBS-SPEC-004` 早於 `S1b` 上線，呼叫端過渡層自行處理裸 `'zh'`，不假設函式自動轉 `'zh-Hans'` |
| 假設（已查） | 五倉皆無讀 `II18nService.prisma` 之讀者；移除後舊三實作仍可賦給新介面 | `64da462b` 記憶體 TS strict 探針與五倉靜態掃描 | 反向賦值 `TS2741`、讀 `.prisma` `TS2339` 已列入遷移說明 |
| 假設（未查） | Calo 與 Unee 線上資料庫既有 `i18n_messages` 歷史列總數、污染列數與人工覆寫比例 | 尚未查詢線上 DB（僅確認 schema） | S3/S4 遷移前先唯讀盤點；升級時先跑 fail-safe 回填 SQL 將 `is_ai_generated=false AND source_hash IS NULL` 舊列標為 `is_manual_override=true`（絕不靜默覆寫舊人工列），盤點後再清理確認屬舊自動保存之原文列 |
| 假設（未查） | `calo-server#1178` 全部 412 個超長拋錯點（52 表內＋360 表外）對硬體端（`calo-device`/`calo-subscreen`）之引用分桶與線上觸發頻率 | 目前僅掃本地 51 條樣本對 `calo-ios`（40/11） | 列入 `NESTLIBS-TASK-41` 開工前全量補掃，不阻塞 `LIBS-SPEC-004` |

## 熵與債務表

| 債務／熵增來源 | 本規格處置 | 歸屬／去向 |
| --- | --- | --- |
| `if (target === source) return raw` 直返捷徑與 `detectLanguage` 字元正則 | `S2` 徹底刪除，改採無源語假設＋L1 最先＋`source_hash`（C1） | `modx`（`S2` 清零） |
| `II18nService` 暴露 Prisma delegates 與 Fetch Headers 漏讀 | `S1` 承接 PR #156 移除並修復（C1） | `nestjs-libs`（`S1` 清零） |
| 未知 500 繞過翻譯與公開可變 `Set` 雙頭權威 | `S1` 改匯出 `isCodeCacheableErrorKey` 與僅作翻譯鍵之 `UNKNOWN_ERROR_I18N_KEY`（C1/C4） | `nestjs-libs`（`S1` 清零） |
| `GN01`/`GN02`/`VALIDATION_ERROR`/`AI04` 動態快取與表外未知鍵外流／跨請求串句風險 | 嚴格封閉有限集（`staticCatalogKeys`）＋`isCodeCacheableErrorKey`＋雙版鎖版升級（C1/C4） | **`S1 + S2` 配套鎖版清零** |
| 手寫 `Map` 快取與 `inflight` 併發鎖重複造輪子 | `S2` 改直接復用既有依賴 `async-cache-dedupe` | `modx`（`S2` 清零） |
| Calo、`modx`、Unee 三份翻譯服務並存 | `S3` 只做成移植。`S7` 擋私改、`S8` 拆插件、`S9` 換裝並刪除 Calo 那份；Unee 重開後換裝 | `calo-server`（`S9` 清零）；`unee-server`（NESTLIBS-TASK-42） |
| 存量超長錯誤碼（靜態表 150／全倉拋錯點 412［52 表內＋360 表外］／Unee 2）命名混用債務 | 本規格落 CI 雙基線 8 位棘輪門禁＋標 `deprecated: true`；Wave 1/Wave 2 清零獨立追蹤 | `NESTLIBS-TASK-41` |
| `modx` 遠端 Actions 帳單／額度阻塞（run `50672627238`） | 獨立列於 `destinations`，不擋規格設計 | Daniel（GitHub `Billing & plans`） |

## 類型原文與譯文（R9）

libs 只放中文原文（S5）；譯文在 modx 預設目錄（S6）。標「新」的三句沒有現成文案，其餘與既有工廠文案相同。

| errorCode | 類型 | en 譯文（modx） | zh-Hans 原文（libs） | 來源 |
| --- | --- | --- | --- | --- |
| 0x0101、0x0102 | 輸入錯誤 | This request couldn't be processed. Please check it and try again. | 无法处理这个请求，请检查后重试 | 新 |
| 0x0103 | 身分驗證 | Verification failed. Please try again. | 验证未通过，请重试 | 新（GN04 的「请重新登录」套在驗證碼錯誤會誤導） |
| 0x0104 | 無權限 | You do not have permission to access this resource. | 无权访问 | GN05 |
| 0x0105 | 限流 | Too many requests. Please try again later. | 请求过于频繁，请稍后再试 | GN07 |
| 0x0106、0x0204、0x0504 | 衝突 | The action conflicted with the current state. Please try again. | 操作冲突，请重试 | GN06 |
| 0x0201、0x0202、0x0203、0x0205 | 業務規則 | This action can't be completed right now. | 暂时无法完成这项操作 | 新 |
| 0x0301–0x0305 | 外部服務（含供應商認證與配額） | Service is temporarily unavailable. Please try again later. | 服务暂时不可用，请稍后重试 | GN03／GN10 |
| 0x0401–0x0405、0x0501–0x0503 | 系統與資料 | The system is busy. Please try again later. | 系统繁忙，请稍后重试 | GN09 |

依據：2026-12-22 對 `calo-server dev` 與 `unee-server#364@e9d3766c` 做 AST 盤點（只數同時有 errorCode、oopsCode、userMessage 的物件字面值）。Calo 未登記碼落在 0x0101（158 碼）、0x0104（23）、0x0203（21）、0x0403（42）、0x0405（46）等 19 個類型；Unee 未登記的只有 0x0305（非字面碼）與 0x0202。`0x0405GN99` 的「Internal server error」是未知 500 專用，不作類型預設。

其他語言（如 zh-Hant、fr）第一次出現時補譯一次並存庫；補譯失敗依同語言、產品預設語言、en 的順序回目錄譯文。

### HTTP 狀態預設句（給 NestJS 內建例外）

| 狀態 | en 譯文（modx） | zh-Hans 原文（libs） | 來源 |
| --- | --- | --- | --- |
| 400、其他 4xx | This request couldn't be processed. Please check it and try again. | 无法处理这个请求，请检查后重试 | 同輸入錯誤 |
| 401 | Authentication failed. Please sign in again. | 认证失败，请重新登录 | GN04 |
| 403 | You do not have permission to access this resource. | 无权访问 | GN05 |
| 404 | The requested resource was not found. | 请求的内容不存在 | Calo 已核准的 GN02 通用句 |
| 409 | The action conflicted with the current state. Please try again. | 操作冲突，请重试 | GN06 |
| 413 | This content is too large. Please make it smaller and try again. | 内容太大，请缩小后重试 | 新 |
| 422 | This action can't be completed right now. | 暂时无法完成这项操作 | 同業務規則 |
| 429 | Too many requests. Please try again later. | 请求过于频繁，请稍后再试 | GN07 |
| 5xx | The system is busy. Please try again later. | 系统繁忙，请稍后重试 | GN09 |

已知限制：
- 出口規則只管 `AnyExceptionFilter`；直接把 `userMessage` 或 `Error.message` 放進正常回應、串流或回執的地方擋不到，由產品修（Unee `29a4a86f`），掃描把關在 LIBS-SPEC-005。
- 其他服務傳來的錯誤要等 LIBS-SPEC-005 P1 才有標記。在那之前視為本服務的 `Oops`：語言規則照樣生效，但對方若把外部原話放進 `userMessage`，同語言用戶仍會看到。已知來源（玩偶平台）已由 `unee-marsgate-service#45` 修正。
- 其他語言第一次出現時補譯一次並存庫；補譯失敗依同語言、產品預設語言、en 的順序回目錄譯文。

## 需求條目

<!-- spec-header:tables begin (generated: spec_header.py tables --write) -->

| Phase | Goal | Not in phase | Points | Status |
| --- | --- | --- | --- | --- |
| P1 | 完成兩層契約與插件改造（nestjs-libs S1 + modx S2），並以離線故障注入、混合版本邊界測試、嚴格封閉有限集與雙基線 8 位棘輪門禁驗證無源語假設與全部破口收口。 | calo-server 與 unee-server 實際補套升級（見 P2）；存量超長碼（靜態表 150／全倉拋錯點 412［52 表內＋360 表外］／Unee 2）Wave 1 換碼與 Wave 2 客戶端雙收退場（見 NESTLIBS-TASK-41）；CALO-SPEC-122 Phase 2 繁體產品文案編寫；GitHub Billing & plans 帳單修復與 modx 遠端 CI 重跑 | 8 | planned |
| P2 | 完成 calo-server 配套鎖版補套 modx 插件收斂重複實作（S3）與 unee-server 升級及 GN01/GN02 清債評估（S4）。 | gRPC 內部契約翻譯；一般 AI 對話與非錯誤業務文案 | 13 | planned |
| P3 | 用戶看到的錯誤都是自己的語言：沒有譯文時換成 libs 同類型的原文（S5），再經 modx i18n 轉譯（S6）；P2 的 S3.2、S4.2 同步後 Unee #364 與 Calo 才上線。 | 每則錯誤自帶語言標記；帶變數句子的登記（NESTLIBS-TASK-42）；編譯期擋外部原話、來源標記、登記表、清存量（LIBS-SPEC-005） | 10 | planned |
| P4 | 翻譯服務只剩 modx 一份來源：裝進產品的插件檔被私改就紅（S7），翻譯插件拆成產品裝得下的大小（S8），calo-server 改用裝來的插件並刪掉自己那份（S9）。 | unee-server 換裝：Unee 依 Daniel 指示暫停（inbound 61f886c4）；重開時要先在 unee-contract 補 is_manual_override、source_hash 兩欄；把翻譯引擎放進 nestjs-libs，或把 modx 改成被引用的套件；已安裝但沒有雜湊的舊插件（Unee 兩倉的 redis）補登雜湊 | 11 | planned |

| ID | 需求 | Level | State／Phase | Revisit／Reason | 出處 | 誰做 | 場景 | 為什麼 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | 取消錯誤原文源語言假設與 `if (target === source) return raw` 直返捷徑；`I18N_DEFAULT_LOCALE` 僅作為無請求語言頭時之預設目標語，任何目標語（含 en）皆一律先走 L1 靜態目錄查詢流程。 | Must | phase P1 | — | Daniel inbound:46892b82, 7a07c1c3, de666873 | code | 英文用戶請求遇見 nestjs-libs 內建中文 Oops.Panic.Database (0x0401GN09) 或產品漏改的中文錯句，發生於每次混寫錯誤觸發時。 | 原本直返捷徑把假設源語當成目標語，導致混寫或漏寫直接洩漏錯誤語種給終端用戶。 |
| R2 | 維持 nestjs-libs（契約、攔截、純工具）與 modx（帶儲存與快取之 i18n 插件實作）兩層分工；II18nService 移除 Prisma delegate 要求（列公開型別破壞 TS2741/TS2339 遷移說明，且不承諾所有舊 getMessagesByLocale 為平面表），翻譯引擎不得塞進 nestjs-libs。 | Must | phase P1 | — | Daniel inbound:bb624cc3, 5ec38b6a + architect 64da462b | code | Calo、Unee 與未來專案引用同一份 libs 與 modx 插件，不因 libs 強綁 Prisma 而無法單測或迫使消費倉另寫一套。 | 保護既有分層邊界，讓無 DB 的單測與自訂儲存仍可消費 libs 契約。 |
| R3 | 執行順序固定為：目標語正規化 → L1 記憶體靜態目錄永遠最先命中（12 個單義內建碼 1-to-1 + 已核准通用文案之共用碼 + UNKNOWN_ERROR_I18N_KEY）→ 嚴格封閉有限集檢查 `staticCatalogKeys.has(key)`（完全未登錄鍵零 DB/零 singleflight/零 LLM，走 R8 退路）→ 已登錄缺目標語才檢 `isCodeCacheableErrorKey(key) && cacheableByCode !== false` → 可動態快取者改用 async-cache-dedupe 與 Prisma `source_hash`（sha256 前 16 hex）補譯快取，徹底移除 detectLanguage 字元正則。 | Must | phase P1 | — | Daniel inbound:de666873, b4dd75f1, #8b825692 A + architect 64da462b/e81e1c97 | code | 資料庫離線（GN09）或 AI 模型故障（AI01）；產品改寫已登錄錯誤碼文案；Oops.Block.NotFound（0x0101GN02）命中 Calo 核准通用英文文案；以及完全未登錄之 LIST_ITEM_TAG_STALE 夾帶用戶輸入 Tag "Trip"。 | 系統故障時靠 L1 靜態表永遠最先保底；嚴格封閉有限集徹底擋住未登錄未知鍵與用戶輸入外流到 AI 與共用快取。 |
| R4 | AnyExceptionFilter 保留 Fetch Headers x-locale 讀取（PR #156），並將系統未知 500 固定兜底（UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99'，僅作內部翻譯鍵、非 wire code）接入翻譯層與靜態目錄；HTTP 維持 500 + {statusCode,message}、GraphQL 維持 message===extensions.userMessage 且 code=0x0405/httpStatus=500，保留 toErrorDescriptor、HTTP filter 自身失敗兜底、ws 與同步 RPC 分支，內部細節照常進 Logger 與 Sentry。 | Must | phase P1 | — | Daniel #1c600f67 A / inbound:c70d4efc + PR #156 + architect 64da462b N1 | code | GraphQL Fetch 請求帶 X-Locale，或中文／繁體用戶觸發未捕捉的未知 500 異常，或翻譯服務拋錯／回傳空值時。 | 堵住現有 GraphQL Fetch 漏讀語言頭與未知 500 繞過翻譯直接吐英文 Internal server error 的破口，且不破壞既有協議欄位。 |
| R5 | libs 私有化不可變清單（涵蓋 0x0101GN01、0x0101GN02、0x0101VALIDATION_ERROR、0x0305AI04），僅匯出純判斷函式 `isCodeCacheableErrorKey(key)`（只判框架禁令、不授予表外鍵資格）；可選 `cacheableByCode` 只能收緊為 false、缺省或顯式 true 絕不可解禁黑名單或表外鍵；執行期保留任意非空 `errors.<combinedCode>` 不做 8 位長度拒收；CI 8 位命名棘輪門禁拆清「靜態目錄基線（150）」與「全倉 AST 字面拋錯點基線（412，含 360 表外舊碼）」，新增未列基線之表內或表外超長碼皆轉紅，原有表外舊長碼不改協議維持綠燈。 | Must | phase P1 | — | Daniel #1c600f67 A + #07647985 A + #8b825692 A + architect 64da462b/e81e1c97 | code | 共用碼或完全未登錄鍵進入翻譯層；既有 150 個目錄長碼與 360 個表外舊長碼（如 0x0401READ_UNAVAILABLE、LIST_ITEM_TAG_STALE）維持協議不變；或新 PR 新增未入表之超長拋錯點。 | 消除雙頭權威、表外漏入與串句風險，保護既有協議，並用雙基線結構性擋住新增表內與表外超長碼。 |
| R6 | 僅在對外 HTTP／GraphQL 出口執行錯誤翻譯，內部服務間 gRPC 錯誤傳播契約（GrpcExceptionFilter、x-oops-error-bin 與契約鎖定字串）保持原樣不動；L4 補譯 Prompt 不含源語假設與個資，且校驗譯文佔位符守恆，任何失敗皆 fail-soft 走 R8 退路。 | Must | phase P1 | — | Daniel inbound:de666873 + calo-server proposal-refusal.ts | code | 服務間 gRPC 呼叫回傳契約鎖定拒絕原因，或表內缺語鍵觸發 LLM 翻譯超時／吐壞佔位符。 | 避免翻譯破壞服務間狀態機比對契約，並保證翻譯故障絕不導致二次崩潰。 |
| R7 | P2 階段完成 calo-server 配套鎖版補套新版 modx i18n 插件並移除舊 266 行自寫翻譯服務（保留雙語靜態表、deprecated 標記與工單 translateTemplate(work_order.result.*) 單次插值入口），以及 unee-server 升級並評估遷移既有 1 處 NotFound 與 8 處 Validation；目標語正規化複用 CALO-SPEC-122 S0 之 @app/utils/locale（對裸 'zh' 做過渡守衛）。 | Need | phase P2 | — | Daniel inbound:bb624cc3, 5ec38b6a + calo:output-designer 4b82264a + architect 64da462b N3/N4 | code | Calo 與 Unee 兩套產品正式收斂至單一 modx 插件實作，後續接入 CALO-SPEC-122 Phase 2 繁體目錄。 | 清掉當初未套用 modx 留下的雙套實作分叉債，並保護 Calo 工單模板翻譯與 Unee 巢狀回傳不相容面。 |
| R8 | 沒有目標語譯文時，用戶不得看到別種語言。分兩步：libs 依錯誤來源決定可公開的原文，modx 決定顯示哪種語言。libs（由上往下，先符合先用）：① 裝置路由或文字在 verbatim 清單 → 原字，不翻譯；② Oops → userMessage，空白時用類型預設句；③ NestJS 內建例外且文字在 fixed 清單 → 原文字；④ 其他內建例外 → 狀態預設句；⑤ Zod、Prisma、Fetch 錯誤 → 類型預設句，裝置路由上只有 Zod 照原樣；⑥ 其他任何例外 → 未知錯誤那句，裝置路由也一樣。其他服務傳來的錯誤在 LIBS-SPEC-005 R2 加上來源標記前，與 ② 相同。永不輸出 Error.message。modx：鍵已登錄 → 目錄譯文（同語言部分也算，zh-Hant 用 zh-Hans）；沒登錄但原文語言與用戶相同 → 原文；沒登錄但原文是程式碼裡寫死的句子（掃描產生的清單，完全相符）→ 補譯那一句，譯不出來才用預設句；其餘 → fallbackKey 的預設句轉成用戶語言。原文語言取請求的 sourceLocale，沒有才看產品可選宣告的 ERROR_SOURCE_LOCALE；不偵測。 | Must | phase P3 | — | Daniel #ba54ec28 + #17de3872 + inbound:6f1ea380 + #49d712f1 + #643d6bdd；規則經獨立審查三輪（見 LIBS-SPEC-005 審查紀錄） | code | Unee 英文用戶遇 0x0305MG30015 看到中文；Calo 簡中用戶遇 0x0101USER_REMINDER_NOT_FOUND 看到英文（STG 10:58Z 實測）；Calo 716 處內建例外對所有語言都是英文。 | 漏登記不可避免，要由出口保證語言正確，不靠逐碼登記。 |
| R9 | nestjs-libs 只放原文：每個 ErrorCodes 值一句（PRESET_ERROR_SOURCE）與每個 HTTP 狀態一句（400、401、403、404、409、413、422、429、其他 4xx、5xx；PRESET_HTTP_SOURCE），中文，漏寫即型別錯誤；既有 Oops 工廠文案不變。譯文由 modx 預設目錄提供（鍵 errors.<errorCode>、errors.http.<狀態>，不上 wire），其他語言走既有補譯並存庫。對外的 code、HTTP 狀態、欄位結構不變；errors 欄位保留結構與 path，文字用同一套規則；gRPC 內容不變；原文連同請求路徑照樣進日誌，欄位驗證的每一條（最多 10 條）也要進，因為回應不再寫出欄位名。 | Must | phase P3 | — | Daniel inbound:6f1ea380「libs的是原文啊，给用户输出的是走我们的 i18n 转译的啊。」+ 獨立審查 1、5、R2-4 | code | 404 現在對到 0x0103（身分驗證類），若依 code 選句，用戶打開已刪除的內容會看到「验证未通过」。 | 原文歸 libs、轉譯歸 i18n；固定句不含用戶或外部內容，可以安全補譯。 |
| R10 | I18N_EXCEPTION_ENABLED 只管動態補譯：關閉時靜態目錄照樣查，只停資料庫與模型。補譯只用目錄、預設句或程式碼裡寫死的句子當原文，會變的文字（可能帶用戶輸入或外部內容）不送模型也不存庫；刪除會把供應商原話存庫並送模型的 getExternalMessage。 | Must | phase P3 | — | 獨立審查 13、R2-2、R2-3 + architect 059961aa | code | 線上止血關掉開關，英文用戶立刻看到中文預設句。 | 止血開關不能變成換語言或外露的開關。 |
| R11 | CI 把關：fixed 清單由程式碼掃出、只減不增，語言不符產品宣告的句子不列入（改顯示預設句）；產品宣告 en 時字面 userMessage 出現漢字即紅，宣告 zh-Hans 時沒有漢字即紅；非字面 userMessage 記入基準，只減不增；宣告 en 時 0x0101GN02 與 0x0305AI04 必須登錄；預設句的 en 與 zh-Hans 譯文缺一即紅。漢字規則分不出英文與法文、簡中與繁中，報錯文字照實寫。 | Need | phase P3 | — | architect 1fafc8f0、9abb6fc5 + 獨立審查 R3-1 | code | Calo 宣告 en 後，有人新增中文 userMessage。 | 宣告填錯時沒有東西會擋。 |
| R12 | modx 安裝或升級插件時，在 modx.json 記下每個插件自有檔的雜湊；nestjs-libs 的 scripts/check-modx-files.ts 在產品 CI 比對，檔案被改或被刪就紅，訊息指明要改 modx。產品自有檔（skipIfExists、skipOnUpgrade、protectedFiles）與會被 patch 的檔不列入。沒有雜湊的舊安裝略過並印出未受保護，不紅，也不把現有內容補記成原版。 | Must | phase P4 | — | Daniel inbound:8c3ed38e + architect dab860cd 第 1、2 點 | code | 有人在 calo-server 直接修 src/generic/i18n 裡的插件檔，或產品跑了一次格式化。 | 複製進產品的檔沒有東西擋住私改，是三份翻譯服務分岔的來源。 |
| R13 | modx 的 i18n 插件拆成兩個：i18n-errors（錯誤翻譯、帶變數範本、目錄驗證、語言比對、錯誤碼與句子檢查）與 i18n（一般訊息與管理網址，依賴前者）。i18n 的 I18nService 對外方法不變，內部持有錯誤翻譯服務並轉呼叫，不用繼承。 | Must | phase P4 | — | Daniel inbound:8c3ed38e、5ec38b6a + architect cb3d5359 第三節 | code | calo-server 只需要錯誤翻譯；照裝現有插件會帶進約 450 行用不到的一般訊息功能與四個管理網址。 | 插件太大，產品就會自己抄一份需要的部分。 |
| R14 | i18n-errors 收進 calo-server 較好的做法：translateTemplate；人工改過的句子不被 AI 譯文蓋掉；存量舊碼補譯文不算新增長碼。模型、預設語言、是否強制預設語言與備援紀錄由產品以函式傳入，插件不讀產品的設定名。寫庫不用原生 SQL，不寫死 schema。資料表檔已存在就不動。沒有呼叫端的 setManualErrorOverride 與 backfillLegacyManualOverrides 移除，回填 SQL 只留在遷移說明。 | Must | phase P4 | — | architect cb3d5359 第三節、dab860cd | code | Calo 的表在 infra schema 並由 calo-contract 管理，模型設定名是 APP_I18N_TRANSLATE_MODEL 且存在正式庫；人工改句子的同時 AI 譯文正要寫入。 | 插件寫死設定名、schema 或資料表位置，產品就裝不進去。 |
| R15 | calo-server 建立 modx.json，安裝 i18n-errors，刪除 src/infrastructure/i18n 內的引擎與自己那份檢查腳本；錯誤目錄、名單、政策仍歸產品。每則錯誤顯示的文字、錯誤碼、狀態與資料庫內容不變，設定名不變，不需遷移。 | Must | phase P4 | — | Daniel inbound:8c3ed38e + architect dab860cd | code | Calo 用戶在換裝前後看到同一句錯誤；工單結果文字照常是用戶的語言。 | S3 原定補套插件並移除自寫服務，實際交付成移植，兩份仍並存。 |

<!-- spec-header:tables end -->

## 工作量估算與推導依據

全規格初估沿用既有數字（**`P1 = 8`、`P2 = 5`，合計 `13` 點**，Fibonacci 單一透明估算；未執行雙盲估點）。2026-12-22 增補：P2 `+8`、P3 `10`，現合計 `31` 點，推導見表末。

| Slice / Task | Points | 改動規模與行為變更 | 對標基線與檔位推導（為何不是上一檔／下一檔） | 最大不確定性與驗證成本 |
| --- | --- | --- | --- | --- |
| S1.1（`libs` 契約） | 1 | 單檔 `i18n.interface.ts`：去 Prisma delegate、私有 Set＋`isCodeCacheableErrorKey`、`UNKNOWN_ERROR_I18N_KEY`、`errorTranslationRequestSchema` | 單檔純型別＋4 鍵常數＋Zod 邊界，無 DB/IO；小於 PR `#156` 完整改動（2 點），故取 **1**（非 2） | `TS2741`/`TS2339` 說明完整；`typecheck` + `typecheck:tsc` |
| S1.2（`libs` 攔截器＋T1–T4） | 2 | 2 檔（`any-exception.filter.ts`＋`.spec.ts`）：Fetch Headers、未知 500 接翻譯、更新 `#156` 斷言 | 直接對標已完成之 `nestjs-libs#156`（Fetch Headers＋測試約 **2** 點），補 T2 wire 斷言與 T4 gRPC 隔離，不到跨模組 3 點 | 保留 descriptor/ws/sync-RPC 分支；真實 HTTP/GraphQL Yoga 測試 |
| S2.1（`modx` Schema＋Addon＋雙基線範本） | 2 | `i18n.prisma` 可空欄＋`addon.config.ts` 依賴與最低 libs 版本＋1 支雙基線 AST 棘輪範本 | 對標 `modx#28` 結構改動，多 1 支純靜態 AST 棘輪腳本（共 2 個明確產物），超過單檔 1 點、未達核心狀態機 3 點，故取 **2** | 5 模板產生與 `modx doctor`；遠端 CI 受帳單阻塞另追蹤 |
| S2.2（`modx` Service＋T5–T9） | 3 | 重寫 `i18n.service.ts`：L1 最先、`staticCatalogKeys` 封閉集、去正則直返、`async-cache-dedupe`＋`sourceHash`＋L4 守衛 | 牽涉多層快取狀態機＋LLM 佔位符校驗＋7 類負向矩陣（a–g），高於單純結構改動（2 點），但無新基礎設施（已裝 `async-cache-dedupe`），故取 **3**（非 5） | 舊污染列零讀取與併發去重驗證；單測＋離線 mock DB/LLM |
| **P1 小計** | **8** | **兩層契約與插件改造（≤10 點）** | **S1 (1+2=3) + S2 (2+3=5) = 8** | **無單一任務 ≥13 點** |
| S3.1（`calo-server` 收斂＋T10） | 3 | **1 + 2 = 3**：① `calo-contract` PR（**1 點**）：`infra.i18n_messages` 新增可空 `source_hash` 與 `is_manual_override` 欄＋migration SQL＋fail-safe 回填 SQL（對照 `ein/operations ec2a1250`：Prod `206/0`、STG `245/35`）；② `calo-server` PR（**2 點**）：基於 `dev` 配套鎖版 `libs@30009bec`＋`modx@ed8088d`、保留 `ErrorMessageDef`（150 長碼標 `deprecated`）與工單 `translateTemplate`、導入雙基線 AST 門禁、移除舊 266 行自寫服務、查核 `calo-admin-web` 寫入口並驗證 `T10` | 對標 S2.1（單純 schema＋門禁為 2，此處純 schema 遷移取 **1**）與 S1.2（雙層過濾與回歸測試為 **2**），合計 **3**（非 2 因跨 2 倉＋工單模板與 150 條等價回歸；非 5 因 `calo/output-designer 159f7225` 已確認零 `A2`/`A5`/`N5`/`download-messages` 風險且 `#1178` 正交） | `calo-admin-web` 寫入口尚未查證＋STG 遷移回填後核對與產品 UAT 簽收 |
| S4.1（`unee-server` 升級＋T11） | 2 | **1 + 1 = 2**：① `unee-contract` PR（**1 點**）：`public.i18n_messages` 新增可空 `source_hash` 與 `is_manual_override` 欄＋migration SQL＋fail-safe 回填 SQL（對照 `ein/operations ec2a1250`：Prod `32/32` errors `19/19`、STG `30/32` errors `18/20`）；② `unee-server` PR（**1 點**）：基於 `origin/dev@750eb686` 配套升級 `libs`（`7b0aa103→30009bec`）＋`modx@ed8088d`、對齊 `A5`（`APP_I18N_DEFAULT_LOCALE` 與 `I18nLanguage.isEnabled`）、保留巢狀 `getMessagesByLocale` 與 `LocalOnlyGuard`、評估 9 處已定位 Oops（`voiceprint.service.ts:230`＋8 處 `Validation`）並驗證 `T11` | 對標 S1.1（純契約／小範圍升級為 **1**）；`unee/developer 59f047f0` 已確認 `open PR=0`、無 `A2` 碰撞、`getAllMessages` 僅 `controller`/`service` 讀且無 `$$`/`$&` 原文，無 266 行自寫服務拆除，故 `1 + 1 = 2`（低於 S3 的 **3**） | `A5` 設定對齊後一般訊息語言實測、9 處 Oops 遷移範圍與 STG 回填核對 |
| **P2 小計** | **5** | **雙服務收斂與升級** | **S3 (3) + S4 (2) = 5** | **不阻塞 P1 驗收** |
| S3.2（Calo 同步） | 5 | 三個服務同步、29 處漢字、`fixed` 清單、人工核對、補目錄 | 對標 S3.1（3 點），多了清單與人工核對 | 非字面 `userMessage` 的核對量 |
| S4.2（Unee 同步） | 3 | 換範本檔、裝置路由標記、補目錄、歷史回執重出文案 | unee/developer `3afad5ff` 估範本同步 1 點以內，另加三項 | 歷史回執的讀取點 |
| **P2 增補小計** | **8** | **兩產品同步** | **S3.2 (5) + S4.2 (3) = 8** | — |
| S5.1（原文表） | 1 | 兩張中文原文表 | 對標 S1.1（1 點） | 工廠文案逐字對照 |
| S5.2（單一出口） | 3 | `toPublicError`、過濾器兩個出口、`errors` 欄位、清單介面 | 大於 S1.2（2 點）：六種來源、兩個出口，且要證明 code、結構、gRPC 不變 | HTTP 與 GraphQL 實跑 |
| S6.1（顯示規則） | 3 | 無譯文分支、開關語意、補譯來源 | 對標 S2.2（3 點） | T17 語言矩陣 |
| S6.2（清單與檢查） | 3 | AST 掃描產生清單、四條檢查 | 大於 S2.1 的棘輪腳本（2 點）：多了產生清單 | 5 模板產生與 `modx doctor` |
| **P3 小計** | **10** | **用戶看到自己的語言** | **S5 (4) + S6 (6) = 10** | **無單一任務 ≥13 點** |

## 判斷機制表

| 判斷事項 | 決策者 | 輸入（固定格式 / 開放文本） | 判斷機制 |
| --- | --- | --- | --- |
| 請求目標語正規化與預設目標語兜底 | code | 原始 `x-locale` / `preferredLocale` 字串（可空） | 過渡期裸 `'zh'` 顯式守衛＋`canonicalizeLocaleTag`＋閉集投影（`enabledLocales`），未命中退回 `defaultTargetLocale` |
| 是否命中核准靜態文案（L1） | code | 正規化後 `resolvedLocale` 與任意非空 `req.key` | 確定性優先查詢記憶體 `staticMap`（永遠最先執行，不受動態快取開關影響） |
| 是否具備表內缺語補譯資格（封閉有限集） | code | `req.key` 與服務 `staticCatalogKeys` | 確定性白名單：`staticCatalogKeys.has(req.key)`（未登錄鍵一律零 DB/LLM，走 R8 退路，即使 `cacheableByCode: true`） |
| 已登錄缺語鍵是否允許按單碼讀寫 L2/L3/L4 動態快取 | code | `req.key` 與可選 `req.cacheableByCode` | 單一權威純函式＋收緊公式：`isCodeCacheableErrorKey(req.key) && req.cacheableByCode !== false`（缺省或 `true` 絕不可解禁黑名單） |
| 是否需要觸發 L4 LLM 補譯 | code | `key`、`resolvedLocale`、`sourceHash`（sha256 前 16 hex）、DB 查詢結果 | 已登錄缺語且 `allowDynamicCodeCache === true` → 無 model 設定則走 R8 退路 → L3 `row.sourceHash === sourceHash` 則命中 → 否則經 `async-cache-dedupe` singleflight 補譯 |
| 可公開的原文是哪一句（R8，libs） | code | 錯誤類別、文字是否在清單、路由標記 | 確定性，由上往下六條；不判斷文字語意 |
| 顯示哪種語言（R8，modx） | code | 鍵、`resolvedLocale`、`sourceLocale` ?? `ERROR_SOURCE_LOCALE`、`fallbackKey` | 確定性：目錄 → 同語言原文 → 預設句轉譯；語言比對只在 modx，不偵測原文 |
| L4 LLM 譯文是否可接受並寫入快取 | code | 原始 `sourceMessage` 佔位符集合、LLM 輸出文本 | 確定性檢查：非空、去引號後 `{placeholder}` 集合與原文完全一致；不符合則拒寫快取並走 R8 退路 |
| 是否執行錯誤翻譯（協議邊界分流） | code | `ArgumentsHost.getType()` | 確定性分流：僅 HTTP／GraphQL 進入翻譯層；gRPC 原樣透傳 `x-oops-error-bin` |
| 新增錯誤碼是否符合命名規範（CI） | code | 靜態目錄鍵集與全倉 AST 字面拋錯點鍵集 | 雙基線棘輪門禁：符合 `^0x[0-9A-Fa-f]{4}[A-Z0-9]{4}$` 或列於對應基線（目錄 150／AST 拋錯點 412） |

## 介面與實作切片總覽（Slice Matrix & Surface-Landing Index）

### Slice Matrix

| Slice | Order | Stage | Impl Paths | Owner | PR & Merge Mode | Points |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | 1 | Done (`main@30009bec`) | `nest/src/common/i18n.interface.ts`, `nest/src/exceptions/any-exception.filter.ts`, `nest/src/exceptions/any-exception.filter.spec.ts` | `nestjs-libs/modx-maintainer`（介面由 `nestjs-libs/architect` 把關） | `nestjs-libs#156`（已合入） | 3 |
| S2 | 2 | Done (`main@ed8088d`) | `registry/addons/i18n/addon.config.ts`, `registry/addons/i18n/files/prisma/schema/i18n.prisma`, `registry/addons/i18n/files/src/generic/i18n/i18n.service.ts`, `registry/addons/i18n/files/src/common/i18n/` | `nestjs-libs/modx-maintainer` | `modx#28`（已合入，R8 依 `#c5ced143 B` 豁免） | 5 |
| S3 | 6 | 已在測試環境，待正式環境發版 | `calo-contract:prisma/schema/infra/i18n.prisma`, `calo-server:src/infrastructure/i18n/`, `calo-server:src/common/exceptions/calo-exception.filter.ts` | `calo:designer`（跨塊分派開發席）＋Calo 產品驗收 | 跨 2 倉 2 PR（`calo-contract` 先、`calo-server` 後，`timing`） | 8 |
| S4 | 7 | Ready | `unee-contract:prisma/schema/infra/i18n.prisma`, `unee-server:src/generic/i18n/`, `unee-server:src/env.ts` | `unee:developer`＋`nestjs-libs/modx-maintainer` | 跨 2 倉 2 PR（`unee-contract` 先、`unee-server` 後，`timing`） | 5 |
| S5 | 3 | Done (`main@ec705bc1`) | `nest/src/exceptions/oops.ts`, `nest/src/exceptions/any-exception.filter.ts`, `nest/src/common/i18n.interface.ts` | `nestjs-libs/modx-maintainer`（`nestjs-libs/architect` 把關合併） | `nestjs-libs#161`（已合入） | 4 |
| S6 | 4 | Done (`main@e25e5105`) | `registry/addons/i18n/` | `nestjs-libs/modx-maintainer` | `modx#29`、`modx#30`（已合入） | 6 |
| S7 | 8 | Ready | `nestjs-libs:scripts/check-modx-files.ts`, `modx:src/core/addon-installer.ts`, `modx:src/core/config.ts` | `nestjs-libs/modx-maintainer`（`nestjs-libs/architect` 合併） | 跨 2 倉 2 PR（libs 先、modx 後） | 3 |
| S8 | 8 | Ready | `modx:registry/addons/i18n-errors/`, `modx:registry/addons/i18n/` | `nestjs-libs/modx-maintainer`（`nestjs-libs/architect` 合併） | modx 2 PR（S8.1 拆分、S8.2 收進做法，分開才看得出哪個改變行為） | 5 |
| S9 | 9 | Ready（等 Calo 正式環境發版） | `calo-server:modx.json`, `calo-server:src/generic/i18n/`, `calo-server:src/common/i18n/`, `calo-server:src/infrastructure/i18n/` | `nestjs-libs/modx-maintainer`（`calo:designer` 合併） | calo-server 1 PR | 3 |

### Surface-Landing Index

| Surface | Landing Slice | Order |
| --- | --- | --- |
| `nest/src/common/i18n.interface.ts#II18nService` | S1 | 1 |
| `nest/src/common/i18n.interface.ts#isCodeCacheableErrorKey` | S1 | 1 |
| `nest/src/common/i18n.interface.ts#UNKNOWN_ERROR_I18N_KEY` | S1 | 1 |
| `PRESET_ERROR_SOURCE`、`PRESET_HTTP_SOURCE`、`toPublicError`（nestjs-libs，新增） | S5 | 3 |
| `nest/src/common/i18n.interface.ts#errorTranslationRequestSchema`（新增可選 `sourceLocale`） | S5 | 3 |
| `ERROR_SOURCE_LOCALE`、`VERBATIM_ERROR_MESSAGES`（modx user-files `error-policy.ts`，新增）、`FIXED_ERROR_MESSAGES`（`fixed-error-messages.ts`，產生） | S6 | 4 |
| `nest/src/exceptions/any-exception.filter.ts#AnyExceptionFilter` | S1 | 1 |
| `registry/addons/i18n/files/prisma/schema/i18n.prisma#I18nMessage` | S2 | 2 |
| `registry/addons/i18n/files/src/generic/i18n/i18n.service.ts#I18nService` | S2 | 2 |
| `src/infrastructure/i18n/error-messages.ts#ERROR_MESSAGES` | S3 | 3 |
| `scripts/check-modx-files.ts`（nestjs-libs，新增）、`modx.json#installed.*.fileHashes`（modx，新增） | S7 | 8 |
| `registry/addons/i18n-errors/`（modx，新增）：`ErrorTranslationService`、`translateTemplate` | S8 | 8 |

## 驗收條件（單元測試以外之完成判準，`VER-01`）

除 Test Plan A 的自動化測試（T1–T11）、STG 上線驗收（T12、T13，通過條件見該兩列）與靜態語言檢查外，各切片須通過以下可觀測端到端完成判準，方可判定完成：

1. **S1（`nestjs-libs`）完成判準**：
   - `bun run typecheck`、`bun run typecheck:tsc` 與 lint 通過（零新增 `any`、零未授權破壞性型別變更，並附移除 `II18nService.prisma` 之 `TS2741`/`TS2339` 遷移說明）。
   - `nestjs-libs/architect` 完成 R3 缺口複核放行。
   - **真實執行期端到端驗證**：啟動本地真實 Nest HTTP + GraphQL Yoga（Fetch Headers）測試應用送出請求，實際觀測 HTTP JSON／GraphQL 回應內容：英文請求遇 `0x0401GN09` 回英文、中文請求遇未知 500 回中文（且 HTTP `500 + {statusCode,message}` 與 GraphQL `code=0x0405/httpStatus=500` 欄位不變）、gRPC 端點 `x-oops-error-bin` 位元組完全不變、且原 Sentry 上報事件與日誌紀錄仍正常產出。
2. **S2（`modx`）完成判準**：
   - 本地建置 `modx` CLI 後對 5 個模板（`contract`、`monolith`、`nestjs-ddd`、`nestjs-full`、`grpc-service`）實際產生專案並跑通 `modx doctor`（零錯誤）。
   - Prisma migration SQL diff 核對：僅新增可空 `source_hash` 欄與帶預設值 `is_manual_override BOOLEAN NOT NULL DEFAULT false` 欄，保留既有 `@@unique([key, languageCode])` 與外鍵，對既有 `source_hash = null` 舊列查詢零異常，附冪等 fail-safe 回填 SQL（`backfillLegacyManualOverrides`）與顯式 `setManualErrorOverride` 寫入口，且 `addon.config.ts` 已宣告最低相容 `nestjs-libs` 版本與可執行雙基線棘輪腳本。
   - 以實際請求探針驗證 `registered: false` 之表外鍵（如 `errors.0x0204LIST_ITEM_TAG_STALE` 含 `Tag "Trip"`）產出結構化告警且 DB 查詢計數 `0`、LLM 呼叫計數 `0`。
   - 遠端 GitHub Actions 恢復後（待 Daniel 處置帳單），重跑 `test-templates (*)` 5 項全綠。
3. **S3（`calo-server`）與 S4（`unee-server`）完成判準（單元測試以外之可觀測驗收）**：
   - **資料庫遷移與回填實測**：兩份 contract PR 須附 `prisma migrate diff`（僅新增可空 `source_hash` 與帶預設值 `is_manual_override BOOLEAN NOT NULL DEFAULT false`）；合併授權須寫明「合併即部署 STG、寫 STG 庫並立即生效」；合併前唯讀確認 `_prisma_migrations` 無失敗列並重取基線，STG 新 pod 正常且遷移完成後，於 STG 唯讀核對回填前後計數（遷移後新增列分開計）對齊 `ein/operations ec2a1250` 基線（Calo STG `infra.i18n_messages` `245/35`、Unee STG `public.i18n_messages` `30/32`；確認 `is_ai_generated=false AND source_hash IS NULL` 舊列皆受 `is_manual_override=true` 保護），**不以單元測試替代實庫遷移驗證**。
   - **`calo-server` 端到端與產品驗收**：核對鎖版檔同時升級 `libs@30009bec` 與新版 `modx@ed8088d` 插件；查證 `calo-admin-web` 是否存在寫入口；在真實 HTTP／GraphQL／gRPC 與工單 `translateTemplate` 請求下確認舊 266 行 `I18nService` 移除後行為等價（`ERROR_MESSAGES` 150 長碼標 `deprecated: true` 保留），並取得 Calo 產品側 UAT 簽收。
   - **`unee-server` 端到端與設定驗收**：核對鎖版檔同時升級 `libs@30009bec` 與新版 `modx@ed8088d` 插件；以實際呼叫確認巢狀 `getMessagesByLocale` 與 `LocalOnlyGuard` 不破壞、`A5`（`APP_I18N_DEFAULT_LOCALE` 與 `I18nLanguage.isEnabled`）對齊後一般訊息語言正確、已去除中文直返／正則並完成 9 處 Oops 評估及 `T11`。
   - **跨倉協作與 Prompt 檢查**：首次跨倉驗收完成時主動通知 `nestjs-libs/architect` 復核 `MODX-I18N-HANDOFF`；交付前以實際 Rendered Prompt 檢查 `L4` LLM 補譯輸入：確認僅含可執行生成指令與 `targetLocale`/`key`/`sourceMessage`，不含維護註釋、源語言假設與用戶個資。
4. **S7–S9（P4）完成判準**：
   - S7：在一個真的產生出來的模板專案裡改一個插件檔，產品 CI 用的指令轉紅，還原後轉綠。
   - S8：五個模板的 `verify` 與 `modx doctor` 通過；只裝 `i18n-errors` 的專案實際啟動，對 `/i18n/download-messages` 得到 404。
   - S9：T27 的對照零差異才可合併；上測試環境後照 T28 驗收並記下提交號與時間。

## 作者 Ready 前 `spec-review` 自檢紀錄

- **2026-12-21（R1 · Proposal / Design convergence 初檢）**：補齊驗收條件與 L4 Prompt 契約；送 `nestjs-libs/architect` 把關（回執 `64da462b`）。
- **2026-12-21（R2 · 依 `64da462b` 與 `#07647985 A` 修訂）**：關閉 A1–A3 與 N1–N5，提交 `5a086e5` 送複核（回執 `e81e1c97`）。
- **2026-12-22（R3 · 依 `e81e1c97` 與 `#8b825692 A` 修訂）**：
  - **已關閉架構 #1**：導入 `staticCatalogKeys` 嚴格封閉有限集資格檢查；`isCodeCacheableErrorKey` 明確只判框架禁令不授予表外資格；更新 `T7`（表內缺語）與 `T8(g)`（`LIST_ITEM_TAG_STALE` 含 `Tag "Trip"` 與未登錄短碼即使 `true` 亦零 DB/LLM 回退）。
  - **已關閉架構 #2**：區分靜態目錄基線（150）與全倉 AST 拋錯點基線（412＝52 表內＋360 表外），更新 `R5`/`T9` 驗證「只新增表外長碼也紅」且「360 舊碼維持綠燈」。
  - **已關閉非架構 #1–#2**：`現狀事實` 全 10 列補齊可核對之 `path#keyword` / `repo:path#keyword` 錨點；更正 `14/15` 固定中文（`GN01` 取呼叫端訊息）；`T3` 例改 `errors.0x0401READ_UNAVAILABLE`；`T10` 改 `covers: [M5]` 並新增 `T11`（`covers: [M6]`/`S4`）；防串句改標 **`S1 + S2` 配套鎖版清零**；補齊單一透明初估點數（`P1 = 8`、`P2 = 5`，合計 `13` 點）與推導依據。
  - **Stop hook 自檢補強（`VER-01:Q1` / `CFT-01:Q1` / `VER-07:Q1`）**：已自檢並回饋先前缺口——補齊 Zod 執行期邊界 Schema 與 Prisma `I18nMessage` IDL 增量定義（`CFT-01`）；將 `驗收條件` 補強為超越單元測試／語言檢查的可觀測端到端完成判準（含實際 HTTP/GraphQL/gRPC 回應、DB/LLM 零呼叫計數、5 模板 `modx doctor` 與產品 UAT 簽收）；補齊各子項（`S1.1:1, S1.2:2, S2.1:2, S2.2:3, S3.1:3, S4.1:2`）對標基線與檔位選擇理由。
  - **驗證邊界誠實聲明**：截至 R3，已執行架構席 `64da462b`/`e81e1c97` 之工廠實測、TS strict 探針、離線 Filter 探針與靜態 AST 掃描、本地樣本 `calo-ios` 掃描與 TPDD `Ready` 副本錨點驗證；**尚未執行**五倉整包建置、真實 DB/LLM 測試、線上頻率查詢或任何部署動作。
  - **尚待補齊後才可送 `Ready`**：已於 2026-12-22 獲 `nestjs-libs/architect` R3 複核放行（`5e011910`）與 Daniel `#d84ff4f6 A` 核准全案 13 點，`P1`（`S1`、`S2`）已推進至 `Ready`；`S3`/`S4` 維持 `Design convergence` 待進入 `P2` 前完成線上 DB 歷史列唯讀盤點。
- **2026-12-22（`Ready` 推進紀錄 · `#d84ff4f6 A`）**：依 `ADR-0081 rule 1` 與架構席三輪真實探針把關通過（`5e011910` @ `b454c35`，`S2` 啟動校驗非阻擋提醒已同步寫入 `i18nPluginConfigSchema`），推進 `P1`（`S1`、`S2`）至 `Ready`；免額外重跑規格 Codex 審查，程式碼 PR 仍走獨立 Codex 審查。
- **2026-12-22（S2 R1/R2 審查同步修訂 · `#0447c41f A` / `#38c68609 A`）**：依 `modx#28` R1（`#issuecomment-7923787726`）與 R2（`#issuecomment-7924433233`）及 Daniel 拍板，同步寫入 `i18n_messages.is_manual_override BOOLEAN NOT NULL DEFAULT false`、fail-safe 升級回填 SQL（`is_ai_generated=false AND source_hash IS NULL` → `is_manual_override=true`）與 `setManualErrorOverride` 顯式寫入口（不擴 13 點預算），並對齊目錄／請求單一 BCP-47 正規化、AST 雙基線防漏與基線防增門禁、及復用 `ts.sys.readDirectory`＋FormatJS `isStructurallySame`。
- **2026-12-22（P1 合併完成 & P2 `Ready` 收斂紀錄 · `#1000135b A` / `ec2a1250`）**：
  - `P1`（8 點）全數合入 `main`：`S1` `danielwii/nestjs-libs#156 @ 30009bec7a28d26a4bcbaf270fe04de75441a057`；`S2` `danielwii/modx#28 @ ed8088d771225c31c1d96a7fb7706a42af2ace12`（`965f57f` 經 `#c5ced143 B` 豁免 R8、經 `#1000135b A` 授權 squash merge，已通知 `nestjs-libs:architect` `599e1979`）。
  - `P2` 四庫唯讀副本盤點完成（`ein/operations ec2a1250`，`2026-12-21T22:08:12-13Z`，`$0` 僅 `SELECT`）：四庫皆缺 `source_hash`、`is_manual_override`；Unee STG（`public`）`30/32`（`errors.%` `18/20`）、Unee Prod（`public`）`32/32`（`errors.%` `19/19`）、Calo STG（`infra`）`245/35`（`errors.%` `241/29`，`zh-Hant 4`）、Calo Prod（`infra`）`206/0`（`errors.%` `206/0`）。
  - `calo/output-designer` `159f7225` 確認 `calo-server` 無 `A2`/`A5`/`N5`/`download-messages` 風險、`#1178` 與 `S3` 正交（`S3` 直接基於 `dev` 切入，保留 `ErrorMessageDef` 與 `translateTemplate`）；`unee/developer` `59f047f0` 確認 `unee-server origin/dev@750eb686`（`libs@7b0aa103`、open PR=0、`LocalOnlyGuard`、無 `A2` 碰撞、`A5` 有落差、`getAllMessages` 僅 controller/service 讀），另唯讀掃描確認 `unee` 1 處 `Oops.Block.NotFound`（`voiceprint.service.ts:230`）＋8 處 `Oops.Validation` 且無 `$$`/`$&` 錯誤原文。
  - `S3`（`calo-contract`＋`calo-server` 2 PR，經 `calo:designer` 跨塊審核並指派開發席；`calo:hygiene-dev` 已依拓撲邊界退回 `a0eaaba4`）與 `S4`（`unee-contract`＋`unee-server` 2 PR，交 `unee:developer`）推進至 `Ready`。
  - **部署時序與開關更正（2026-12-22T10:22Z）**：原驗收把「合併」與「部署 STG」當成兩步，且先前裁決以「Unee Prod 開關為關」為前提，兩者都與實際不符；已更正「部署時序」「開關現況」「回滾方式」與驗收條件第 3 項。需求、切片、介面與點數不變。`calo-server#1191` 已合入 `dev @ 4bb49728`，STG 對帳與產品 UAT 未完成，故 `S3.1` 維持 `done: false`。同步新增 `T12`／`T13`，把 STG 上線的通過與不通過條件寫成測試計畫列；缺漏原因是 P2 標 Ready 前自檢未套用 `spec-review` 既有的「Done is a row」（安裝與上線也要成列並寫明通過條件），非規則缺失。
  - **P3 新增（2026-12-22，Daniel `#ba54ec28`、`#17de3872`）**：原設計的缺口是「沒譯文一律回原文」，且不知道原文語言，所以 Unee 英文用戶看到中文、Calo 簡中用戶看到英文。改為 R8 退路與 R9 libs 預設文案；取代 `#8b825692` 的「未登錄先顯示原文」，「未登錄不送 AI」維持。架構席 `87a146ab`、`1fafc8f0` 的意見已納入；`60b6fc0b` 同意雙語文案放 libs、語言比對留 modx，已納入；另加可選 `sourceLocale`，補上「產品宣告 zh-Hans 時，框架填入的英文句被當成中文」的漏洞。`9abb6fc5` 同意兩處並補兩點：宣告 en 時 `0x0101GN02`、`0x0305AI04` 必須登錄（R10、T19）；介面說明、偽碼與總目標殘留的「直接回原文」改為 R8 退路。全文「回退原文」敘述已逐條改為 R8 退路。
  - **P3 依 Daniel 兩次更正重寫（2026-12-22，`inbound:6f1ea380`、`#49d712f1`）**：前一版把它當成「缺譯文」，並把雙語文案放進 libs，兩者都錯。正確的規則是外部服務傳來的內容本來就不該給用戶看；libs 只放原文，轉譯歸 i18n。前一版的「宣告原文語言相同就顯示原文」會讓中文用戶看到供應商中文原話，已排除外部類型。
  - **P3 收斂為 i18n 優先（2026-12-22，`#643d6bdd`）**：Daniel 定「方案定了就沉淀到spec吧，然后我想了下还是 i18n 优先做。」P3 只留讓用戶看到自己語言所需的部分，採獨立審查三輪後的出口規則；編譯期擋外部原話、來源標記、登記表與清存量移到 LIBS-SPEC-005。原 R10 拆成 R10（開關語意）與 R11（CI）。
  - **P2 Ready 前 `spec-review` 自檢補強（回饋 `VER-01:Q1` / `VER-07:Q1`）**：① 已於 `驗收條件` 第 3 項補齊單元測試以外的可觀測完成判準（實庫 `prisma migrate diff` 與 STG 回填前後計數對齊 `ec2a1250`、`calo-admin-web` 寫入口核查、真實 HTTP/GraphQL/gRPC/`translateTemplate`/產品 UAT 簽收、Unee `A5` 設定與 `LocalOnlyGuard` 實測、Rendered Prompt 檢查），並納入後續 Ready 前自檢必查項「**是否明列單元測試以外之實庫／端到端／UAT 驗收依據**」；② 已於 `工作量估算與推導依據` 表將 `S3` 拆為 `1 + 2 = 3`（`calo-contract` 遷移＋`calo-server` 接入回歸）及 `S4` 拆為 `1 + 1 = 2`（`unee-contract` 遷移＋`unee-server` 升級回歸），逐項引用 `ec2a1250`、`159f7225`、`59f047f0` 盤點依據。
- **2026-12-24（P4 新增 · 架構席 `cb3d5359`、`dab860cd`）**：第一版提案把引擎放進 `nestjs-libs`，與 R2 相反且沒有引用 Daniel 原話，已撤回。找回原話後改為照 `modx` 安裝並擋私改。方案審查判斷：沒有產品裝過 i18n 插件，不改別人在用的介面，不動資料表，隨時能退回，架構席同意不必先審方案。同步把已交付的 `S3`、`S5`、`S6` 任務標成完成，`S3` 沒做到的部分寫明移到 `S9`。
- **P4 `plan-review` 自查**：現成做法：沿用 `modx` 的安裝、`diff`、`doctor` 與產品的 prettier 設定，只補雜湊。最小正交解：擋私改、拆插件、換裝三件各自可退。長期方案：擋的是「複製檔被私改」這一類，不是只修 Calo；仍是複製，所以靠 CI 偵測（C4），做到 C1 要改成引用，代價見 alternatives。債務與熵：刪掉 Calo 約 1,500 行引擎與腳本副本，新增一支檢查腳本。
