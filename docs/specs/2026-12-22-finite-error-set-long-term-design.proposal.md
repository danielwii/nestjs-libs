# 錯誤有限集：長期方案（完整版，待獨立審查）

- 提出：nestjs-libs/modx-maintainer，2026-12-22
- 依據：Daniel `inbound:ca3dca12`「这里能完善设计个长期方案吗？说白了本质就是我们自己的问题我们可以有限集处理外部的都是无限级的。」；`#49d712f1`「不应该把外部的暴露出去」；`inbound:6f1ea380`「libs的是原文啊，给用户输出的是走我们的 i18n 转译的啊」
- 關係：`LIBS-SPEC-004` 的 P3 併成本方案第 1 階段；`NESTLIBS-TASK-41`（長碼清理）維持獨立，不併入
- 狀態：Daniel 於 `#a85b2a84` 定「先写方案，然后独立 claude plan review。」本文為完整方案，送獨立審查；審完再請他定。本文不授權實作

## 一句話

我們自己的錯誤是有限集，每一個都登記、都有譯文；外部錯誤是無限集，在接進來的那一層就轉成有限集裡的一個，原話和對方的碼只進日誌。

## 分析

- **問題**：用戶看到供應商原話、看到別種語言，告警也分不出該找誰。
- **為什麼發生**：`Oops` 讓每個拋錯點自己填 `userMessage`（任意字串）和 `oopsCode`（任意字串）。型別上什麼都能進來，所以有限集只是約定，不是結構。後面的登記表、棘輪、退路，都在補這個洞。
- **表面做法 vs 真正要解決的**：在出口判斷「有沒有譯文、像不像外部的話」vs 讓外部內容和未登記的錯誤根本進不了 `userMessage` 與 `oopsCode`。
- **哪一種**：架構問題（契約允許無限集進入有限集），也是舊債。
- **影響到誰**：Calo、Unee 的所有用戶；查 500 告警的人；之後每個用這套範本的產品。

## 現況盤點

2026-12-22 對各倉 `dev`（contract 為 `main`）做 AST 掃描，只數同一物件同時寫 `errorCode` 與 `userMessage` 的地方；用工廠函式拋的沒算在內。

| 事實 | 數字或位置 |
| --- | --- |
| calo-server 沒登記的自有錯誤碼 | 396 個（非外部類型 369、外部類型 27） |
| NestJS 內建例外（`BadRequestException` 等）把文字原樣給用戶，不經 i18n | calo-server 716 處（字面 485，去重後 334 句；動態 228；沒文字 3），全是英文；依檔名粗分 service 448、REST 212、GraphQL 35、guard／internal 15、admin 6；unee-server 58 處（去重 21 句）；unee-ai-persona、unee-marsgate-service、unee-thirdparty-service、calo-agents 為 0。經 `nest/src/exceptions/error-descriptor.ts#toErrorDescriptor` 的 `message` 與 `errors` 兩個欄位外露。動態的會帶出內部資訊，例：calo-server `admin-service.guard.ts`「Caller IP … not in allowlist」。多少是後台專用未分 |
| calo-server 錯誤碼不是字面值 | 71 處（含具名常數，未逐一分辨） |
| 供應商錯誤碼自動拼成我們的碼 | `unee-contract`、`calo-contract` 的 `exceptions/oops.ts#buildExternalOopsCode`、`#MarsgateError`（`MG${code}`） |
| 供應商原話進 `userMessage` | `unee-marsgate-service:src/grpc/marsgate-error.interceptor.ts` 兩處（11:32Z 已於 `dev` 修正，`eff9886d`）；`unee-server:src/core/device/device-command.service.ts` 一處 |
| 不經共用出口直接給用戶 | `unee-server` 三處（`device-command.service.ts` 兩處、`device.service.ts` 一處，後者直接用 `Error.message`） |
| 「外部」類型已不乾淨 | `0x0305` 同時用於供應商錯誤、連不上自家服務（兩個 contract 的 `exceptions/grpc-error.ts`）、Redis 鎖失敗（`lock.service.ts`）、聊天回合失敗 |
| 來源欄位 `provider` | 自由字串；供應商、自家服務、內部模組混用 |
| 錯誤碼清單 | 兩個 contract 各有一份 `OopsCode`，約 210 個，沒有原文與譯文 |
| 客戶端看得到供應商碼 | `unee-server:src/interface/shared/provider-error.view.ts` 輸出 `providerCode`、`businessCode`（例：`MG40001`）；iOS、Android、管理後台都沒有拿它比對（`628b6f0c`） |
| Calo 客戶端大量比對長碼 | 六個客戶端倉盤點（`dbfe9014`）：沒有比對 `MG*` 供應商碼（iOS 有一處比對 `AZURE_STT`）；Android 多為完整碼全等；iOS 多比對後綴；Hub 比對 `extensions.businessCode`，不認得的碼會當成契約漂移上報 Sentry |
| Unee iOS 靠前綴決定重試 | `unee-ios:UascentTokenPolicy.swift#serverTransientCodePrefix`：`0x0305` 開頭就等 1 秒重試一次，含 `0x0305LK01`（鎖）與 `0x0305GRPC_TRANSPORT_ERROR`；`0x0405…`、`0x0401GN09` 不重試 |
| Unee iOS 查詢固定選 `providerError` | `ToggleDeviceSleepMode`、`UpdateDeviceModeSchedule`；`businessCode` 為非空字串，欄位與非空都不能拿掉 |
| 後端比對供應商碼 | `unee-server` 用 `40001` 判斷玩偶離線並標記狀態 |
| 錯誤碼也是控制流程 | `unee-server` 登入備援（`flexible-auth.guard.ts`）、額度判斷（`chat.v3.controller.ts#QUOTA_OOPS_CODES`）；calo-ios 用 `AU02`／`AU03`；calo-device `BusinessCode.kt`；calo-contract browser-task 允許清單；calo-server `ai.controller.ts#DecisionErrorCodeSchema`（`965dc398` 列出，本席未逐一重查） |

## 不變量

1. **I1 有限集**：拋錯只能選登記過的錯誤。原文、狀態碼都從登記表來，拋錯點不能自己寫給用戶的句子。NestJS 內建例外也算在內：不能再用它帶文字給用戶。
2. **I2 外部不外露**：外部的原話、對方的錯誤碼只存在 `external` 欄位，只進日誌與 Sentry；出口函式拿不到它。
3. **I3 外部必轉換**：每個接外部服務的地方都有一張對照表，認得的對方碼轉成我們的錯誤；不認得的一律轉成該外部服務的預設錯誤。對照表可以不完整，結果仍然是有限集。
4. **I4 來源明確**：每個錯誤帶 `origin`（`internal`／`mesh`／`external`）與 `domain`（最初出錯的服務，固定清單；中途轉拋不改）。來源由接入的程式標，不從錯誤碼或文字猜；沒標就是「未標」，不當成 `internal`，免得告警指錯人。
5. **I5 單一出口**：給用戶的文字只由一個函式產生，再由 i18n 轉譯。所有輸出（HTTP、GraphQL、NestJS 內建例外的 `message` 與 `errors`、正常回應裡夾帶的錯誤、即時訊息）都用它。

## 流向

```mermaid
flowchart LR
  subgraph 無限集
    V[供應商／第三方<br/>原話、任意錯誤碼]
  end
  subgraph 邊界
    A[接外部服務的轉接層<br/>對照表＋預設錯誤]
    M[跨服務還原<br/>contract 用戶端]
  end
  subgraph 有限集
    R[(錯誤登記表<br/>碼、原文、參數)]
    E[Oops 錯誤<br/>domain＋reason＋origin]
  end
  V --> A
  A -- 認得 --> E
  A -- 不認得：預設錯誤 --> E
  A -. 原話、對方碼 .-> L[日誌／Sentry]
  S[自家其他服務] --> M -- origin=mesh --> E
  I[本服務] -- origin=internal --> E
  R --- E
  E --> O[單一出口函式] --> T[i18n 轉譯] --> U[用戶]
  E --> L
```

## 契約草案

```ts
// nestjs-libs：只定義形狀與規則，不放產品錯誤
type ErrorOrigin = 'internal' | 'mesh' | 'external';

interface ErrorDef<P extends z.ZodType> {
  /** 有限集內唯一；沿用 errorCode＋4 位 oopsCode 的 8 位格式 */
  code: `0x${string}`;
  /** 422 為業務拒絕、4xx 為攔截、5xx 為故障；類別由它推得，不另設欄位 */
  httpStatus: number;
  /** 原文，ICU 格式，語言為登記表的 sourceLocale；變動內容只能用具名參數 */
  source: string;
  params?: P;
}

/** 產品用它登記；拋錯點只能 `throw errors.DEVICE_OFFLINE({ params, external })`，沒有 userMessage 可填 */
declare function defineErrors<D extends string, T extends Record<string, ErrorDef<z.ZodType>>>(
  config: { domain: D; sourceLocale: 'zh-Hans' | 'en' },
  defs: T,
): ErrorFactories<D, T>;

// 接外部服務：不需要專用函式。對照表可以不完整，預設錯誤必填；原話只能放 external
throw (DEVICE_ERRORS[raw.code] ?? errors.DEVICE_UNAVAILABLE)({ external: { provider, code: raw.code, message: raw.message } });

/** 單一出口：輸入 unknown，輸出翻譯鍵、原文與參數；永不回 Error.message */
declare function toPublicError(error: unknown): { key: string; source: string; params?: Record<string, string | number> };
```

- **登記表放哪裡**：會跨服務傳的錯誤放 contract（現有 `OopsCode` 補上原文），只在本服務用的放本服務。
- **原文只有一份**：原文用該產品的語言（libs `zh-Hans`、Calo `en`），只寫在登記表；modx 目錄裡該語言那一欄由登記表產生，目錄只手寫其他語言。第 1 階段的 `ERROR_SOURCE_LOCALE` 之後直接沿用 `sourceLocale`。
- **跨服務格式**：錯誤描述新增可選 `domain`、`params`，舊欄位保留；`origin` 不上 wire，由接收端標。送出端一份手寫的 `GrpcError` 與接收端兩處（`grpc-error.ts`、`oops-error-middleware.ts`）要一起改；舊版接收端的 schema 會忽略新欄位，不會拒收。中間的舊服務轉拋時會丟掉新欄位：收到登記過的碼但缺參數，就改用類型原文，不顯示「{seconds}」。
- **來源與類型分開**：`0x0305` 混了供應商、自家服務與鎖失敗，但 iOS 靠它重試，所以不改碼，只用 `origin`、`domain` 標來源。
- **`providerError` 欄位**：保留欄位與非空，值換成我們自己的碼；供應商碼只留在日誌。
- **對方比較新、出口服務不認得這個碼**：改用該類型的原文再轉譯。這是退路唯一還需要的場合，另一個是完全沒預料到的例外。
- **帶數字的句子**：用具名參數登記，例如「请等待 {seconds} 秒后重试」，`NESTLIBS-TASK-42` 記的缺口一併解決。
- **既有錯誤碼一律不改**：它們同時是客戶端與後端的控制流程，Calo Android 以完整碼比對；舊版 Unee iOS 靠 `0x0305` 開頭決定重試，所以這個前綴不動。用錯類型的（Redis 鎖、聊天回合）也先留著。
- **新增錯誤碼要先告知 Hub**：內建例外登記後會帶新的 `businessCode`，Hub 的已知清單沒加就會上報 Sentry；登記時同步加清單，或讓 Hub 不把新碼當異常。

## 比過的做法

| 做法 | 好處 | 不採用的原因 |
| --- | --- | --- |
| 只在出口擋（前幾版方案） | 改動小 | 出口分不出哪句是外部的話，只能猜；不經出口的地方擋不到 |
| 只用型別禁止外部類型接變數 | 編譯期擋得住 | 有效，列為第 1 階段；但錯誤碼仍可任意，自有錯誤仍可不登記 |
| 每句錯誤自動送 AI 翻譯 | 不必登記 | 把無限集送進模型，延遲與隱私都不可控 |
| **登記表＋邊界轉換（本方案）** | 有限集由結構保證 | 要清 Calo 約 396 個存量；分階段做 |

現成做法：Google AIP-193 要求每個錯誤都帶 `ErrorInfo`，以 `(reason, domain)` 識別，`domain` 通常是產生錯誤的服務名，變動內容放 `metadata`；同一組不得用於不同錯誤。本方案的 `code`、`domain`、`params` 對應這三者。參數與佔位符沿用範本已裝的 FormatJS ICU 與 Zod，不自寫格式。

## 階段

每一階段結束都能單獨上線；讀舊欄位的人搬完，才拆舊的。

| 階段 | 做什麼 | 結束時成立 | 還在讀舊做法的 |
| --- | --- | --- | --- |
| 1 堵住外露 | 外部類型的 `userMessage` 只收寫死的句子（型別，過渡用）；`toPublicError`，NestJS 內建例外也走它；沒登記的錯誤語言不符時改用類型原文走 i18n；還原跨服務錯誤與連不上自家服務時標 `mesh`；修 `unee-server` 的外露點（玩偶平台兩處已由 `unee-marsgate-service#45` 合進 `dev`，Prod 未上） | I2、I5 對已知路徑成立，且 `unee-marsgate-service` 已上 Prod；告警分得出「自家其他服務」 | 自由填寫的 `userMessage`、內建例外、拼接的供應商碼 |
| 2 建有限集 | `defineErrors`；contract 錯誤補原文；接外部的地方改用對照表；新錯誤只能用登記表（CI 擋新增，內建例外也計入） | I1、I3、I4 對新程式成立 | 存量拋錯點 |
| 3 清存量 | Calo 約 396 個錯誤碼與 716 處內建例外、Unee 58 處內建例外，逐批登記；供應商碼移出 `oopsCode`，順序固定：先把 `unee-server` 用 `40001` 判斷離線的地方改讀我們的碼，再換 `providerError` 的輸出值 | 存量基準歸零 | 舊版 Unee iOS 靠 `0x0305` 前綴重試；Calo 三個客戶端比對既有碼（碼不改，所以不受影響） |
| 4 拆舊 | 移除自由填寫的建構子、`FixedUserMessage`、`buildExternalOopsCode`、`provider` 自由字串、基準清單 | I1–I5 全由結構保證 | 無 |

Unee #364 與 Calo 正式版只等第 1 階段。

## 各階段細節

### 第 1 階段：堵住外露（約 17 點）

| 倉 | 改哪裡 | 點數 |
| --- | --- | --- |
| nestjs-libs | 新增 `nest/src/exceptions/preset-error-source.ts`（每個 `ErrorCodes` 一句中文原文）與 `public-error.ts`（`toPublicError`）；`oops.ts` 對 `0x03xx` 只收 `FixedUserMessage`；`oops-error.ts` 加可選 `origin`；`any-exception.filter.ts`、`error-descriptor.ts` 改走 `toPublicError`；`common/i18n.interface.ts` 加可選 `sourceLocale` 並改約定；MIGRATIONS | 6 |
| modx | `registry/addons/i18n`：`i18n.service.ts` 無譯文出口收成一個；`error-catalog.ts` 補類型譯文；`user-files/.../error-messages.ts` 可選 `ERROR_SOURCE_LOCALE`；`scripts/check-error-code-naming.ts` 加漢字檢查、非字面基準、類型譯文完整性；`addon.config.ts` 最低 libs 版本 | 5 |
| unee-contract、calo-contract | `exceptions/grpc-error.ts`、`clients/oops-error-middleware.ts` 還原時標 `origin: 'mesh'`，連不上也標；`exceptions/oops.ts` 收變數的外部工廠套用 `FixedUserMessage`；calo 另有 `clients/browser-task/index.ts` | 2 |
| calo-server | 同步範本；整理 29 處中文原文後宣告 `en`；`admin-service.guard.ts` 不再回呼叫者 IP；確認 `CaloExceptionFilter` 對 `errors` 的整理仍成立；清查直接輸出 `userMessage` 的地方 | 2 |
| unee-server | `#364` 帶入新範本；`device-command.service.ts` 三處與 `device.service.ts` 一處改用 `toPublicError`；上 Prod 前宣告 `zh-Hans` | 2 |

**沒有譯文時的規則**：先查登記過的譯文；沒有就看原文語言是否和用戶相同，相同回原文，不同就換成類型原文再走 i18n。NestJS 內建例外的文字視為我們自己寫的原文，照同一條規則。

**這一階段堵不住的**：228 處動態拼接的內建例外，對同語言用戶仍會顯示拼進去的內容；只先修會露出 IP 的那一處，其餘在第 3 階段登記時處理。

**上線順序**：libs → modx → 兩個 contract → unee-marsgate-service（含 Prod）→ calo-server、unee-server。每一步只依賴前一步；`origin`、`sourceLocale` 都是可選，舊版照常運作。

**驗收**
1. 外部字串測試：在供應商回應放一段可辨識的字，HTTP、GraphQL、`providerError`、送往模型的內容、翻譯資料表都找不到它，日誌找得到。
2. 編譯測試：`0x03xx` 的 `userMessage` 接變數、樣板字串或 `raw || '固定句'`，型別檢查必須失敗。
3. 語言矩陣：原文 en／zh-Hans × 用戶 en／zh-Hans／zh-Hant × 已登記／未登記／內建例外，沒有一格顯示別種語言。
4. 來源：自家服務回錯與連不上，日誌與 Sentry 標 `mesh`；沒標的顯示「未標」。
5. 相容：既有錯誤碼、HTTP 狀態、`extensions` 結構逐一和改動前相同。
6. STG：依 `LIBS-SPEC-004` T12、T13 對帳。

**怎麼退**：各服務退回上一版映像；沒有資料庫結構變更。

### 第 2 階段：建登記表（粗估 17 點）

| 倉 | 改哪裡 | 點數 |
| --- | --- | --- |
| nestjs-libs | `defineErrors` 與工廠型別、`external` 欄位、參數校驗；跨服務格式送出端加 `domain`、`params` | 6 |
| 兩個 contract | 會跨服務傳的錯誤改用登記表並補原文（現有約 210 個碼，只搬實際有人拋的）；接收端讀 `domain`、`params`，轉拋保留最初的 `domain` | 6 |
| modx | 由登記表產生原文那一欄；CI：新增的 `new Oops…`、內建例外、未登記碼一律紅，存量列基準，只減不增 | 5 |

**驗收**：新增一個沒登記的錯誤，合併前檢查必須失敗；登記後缺譯文也失敗；新舊服務互傳四種組合（新對新、新對舊、舊對新、經過舊的中間服務）都不出現「{參數名}」，也不拒收。
**怎麼退**：登記表與舊寫法並存，任何服務可單獨退版。

### 第 3 階段：清存量（粗估 30 點，不確定性最大）

| 批次 | 內容 | 點數 |
| --- | --- | --- |
| Calo 錯誤碼 | 396 個補登記與中英文案，先做用戶看得到的 29 個 | 8 |
| Calo 內建例外 | 334 句固定文字與 228 處動態，按模組分批；純後台與服務間專用的可只登記原文 | 13 |
| Unee | 58 處內建例外；`unee-server` 先把 `40001` 離線判斷改讀我們的碼，再換 `providerError` 輸出值 | 5 |
| 其他服務 | 玩偶平台、第三方服務、ai-persona 的動態 `Oops.Validation`（21、30、20 處） | 4 |

**驗收**：各倉基準歸零；六個 Calo 客戶端與三個 Unee 客戶端比對的既有碼逐一核對沒有改名；Hub 的已知清單已加新碼。
**怎麼退**：每批一個 PR，單獨退。

### 第 4 階段：拆舊寫法（粗估 8 點）

移除可自由填寫的建構子、`FixedUserMessage`、`buildExternalOopsCode`、`provider` 自由字串與基準清單。前置：第 3 階段各倉基準都是零，且線上連續 14 天沒有「未登記」告警。這是不相容變更，libs 升主版本並寫 MIGRATIONS。
**驗收**：全倉搜不到舊寫法；拋錯點自己寫句子會編譯失敗。
**怎麼退**：退回上一個 libs 主版本。

點數對照：libs 錯誤契約與過濾器改動約 3 點（`LIBS-SPEC-004` S1）、範本 service 重寫 3 點（S2.2）、產品同步 1–2 點（S3、S4）。第 2 到第 4 階段是粗估，開工前依盤點重估。

## 代價與限制

- 第 3 階段工作量最大：Calo 要處理的約 1,100 處，產品要確認中英文案。
- 第 1 階段後，內建例外的英文說明對其他語言的用戶會變成類型句，較籠統；後台人員若用中文介面也一樣。
- 對照表列不全是正常的：不認得的會顯示預設錯誤，日誌保留對方原碼，之後再補。
- 型別擋不住強制轉型；第 4 階段移除舊建構子後才沒有旁路。

## 以後再說

- **明說能不能重試（`retryable`）**：這次不加。前綴已決定不改，現在沒有人需要它；而且錯誤本身不知道請求能不能安全重送，Calo `TURN_OUTCOME_UNKNOWN` 是 `0x0305` 開頭但因可能已寫入而標 `retryable: false`。真要做時先定三件：只表示暫時性，自動重送只給可重複執行的操作；不知道就不給值；和 Calo 現有的 `data.retryable` 合成一個。

## 還沒查

- Unee 玩偶韌體（沒有原始碼）；已發布的舊版 App 是否與盤點的分支一致。
- calo-agents、calo-voice、unee-ai-persona 用工廠拋的錯誤有幾種。
- 各倉接外部服務的入口總數。
- 716 處內建例外中，多少是後台或服務間專用，用戶根本看不到。
- 第 2 到第 4 階段的工作量，要先完成上面幾項才能估。
