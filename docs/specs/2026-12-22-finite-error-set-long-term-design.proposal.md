# 錯誤有限集：長期方案（獨立審查通過，待 Daniel 定）

- 提出：nestjs-libs/modx-maintainer，2026-12-22
- 依據：Daniel `inbound:ca3dca12`「这里能完善设计个长期方案吗？说白了本质就是我们自己的问题我们可以有限集处理外部的都是无限级的。」；`#49d712f1`「不应该把外部的暴露出去」；`inbound:6f1ea380`「libs的是原文啊，给用户输出的是走我们的 i18n 转译的啊」
- 關係：`LIBS-SPEC-004` 的 P3 併成本方案第 1 階段；`NESTLIBS-TASK-41`（長碼清理）維持獨立，不併入
- 狀態：Daniel 於 `#a85b2a84` 定「先写方案，然后独立 claude plan review。」本文為完整方案，獨立審查第 3 輪 PASS（見文末審查紀錄）。本文不授權實作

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
| 不經共用出口直接給用戶（`unee-server`） | AI 供應商錯誤原文寫進聊天串流：`group10-chat-stream.app-service.ts`、`group11-chat-stream.app-service.ts`；指令回執含錯誤原文與 **stack**：`device-command.service.ts` 的 `ackPayload`（GraphQL 有 `ackMessage`、`ackPayload`）；`device-tts.service.ts` 的 `ackPayload`；`provider-error.view.ts` 的 `rawMessage`；`device.service.ts` 的 `stateQueryWarning`；`reach-out.grpc.controller.ts` 的正常回應 |
| 不經共用出口（calo-server） | 初掃 7 處候選，未逐一確認；倉內已有客戶端出口清單 `src/contract-ownership/client-exit-census.table.ts` 可當起點；它盤點的是提案內容，錯誤文字要另外搜 |
| 客戶端靠英文句子走流程（calo-server） | `auth.service.ts` 註解：App 比對「Email already registered」（四處拋出）；同檔測試要求「not registered」可辨識；`CALENDAR_ACCOUNT_LIMIT_REACHED` 只存在於動態句子裡（`calendar-sync.controller.ts`、`mutation.resolver.ts`）。六個客戶端現行分支盤點（`42fa6361`）：都沒有比對這三句；只有 `calo-device` 四處比對文字——配對滿員的「device limit」（舊伺服器沒給錯誤碼時才用），其餘三處比對 GraphQL 引擎自己的校驗訊息，不經錯誤過濾器。已安裝的舊版 App 是否比對，查不到 |
| 翻譯開關 | `I18N_EXCEPTION_ENABLED` 程式預設 `false`；Calo、Unee 的 STG 與 Prod 執行中實際都是 `true`（Ein 2026-12-22 直讀）。關閉時過濾器直接回原文，不查任何譯文 |
| 內建例外的類型碼不準 | `error-descriptor.ts`：`NotFoundException` 對到 `0x0103`（身分驗證），一般 403 對到 `0x0101`。calo-server 的 `NotFoundException` 有 147 處 |
| 給裝置看的機器代號 | `unee-server` 58 處內建例外中 43 處是韌體錯誤契約（`SESSION_EXPIRED`、`BATCH_GAP_<清單>` 等；`resource-ota-*.service.ts`、`firmware.controller.ts`），不是給人看的 |
| 範本自帶會外露的方法 | modx `i18n.service.ts#getExternalMessage` 把供應商原話存庫、送模型並回傳；目前沒有呼叫者 |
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

1. **I1 有限集**：拋錯只能選登記過的錯誤。原文、狀態碼都從登記表來，拋錯點不能自己寫給用戶的句子。NestJS 內建例外只有列在清單裡的固定文字可以給用戶（清單就是有限集），其餘一律換成預設句。
2. **I2 外部不外露**：外部的原話、對方的錯誤碼只存在 `external` 欄位，只進日誌與 Sentry。其他服務傳來的句子也不直接採用：那個服務可能還沒升級，它寫了什麼我們管不到。
3. **I3 外部必轉換**：每個接外部服務的地方都有一張對照表，認得的對方碼轉成我們的錯誤；不認得的一律轉成該外部服務的預設錯誤。對照表可以不完整，結果仍然是有限集。
4. **I4 來源明確**：每個錯誤帶 `origin`（`internal`／`mesh`／`external`）與 `domain`（最初出錯的服務，固定清單；中途轉拋不改）。來源由接入的程式標，不從錯誤碼或文字猜；沒標就是「未標」，不當成 `internal`，免得告警指錯人。
5. **I5 單一出口**：給用戶的文字只由一個函式產生，再由 i18n 轉譯。所有輸出（HTTP、GraphQL、NestJS 內建例外的 `message` 與 `errors`、正常回應裡夾帶的錯誤、即時訊息）都用它。

**各條靠什麼保證**（不是每一條都能靠型別）

| 不變量 | 型別 | 執行期出口 | CI |
| --- | --- | --- | --- |
| I1 自己的錯誤要登記 | 第 4 階段移除舊建構子後成立 | 沒登記的：同語言回原文，其餘換成預設句；內建例外只放行清單裡的固定文字。第 4 階段後不再有沒登記的 | 新增未登記的擋下；清單由程式碼掃出，只減不增 |
| I2 外部不外露 | 外部類型的句子只能寫死 | 清單外的內建例外、其他服務傳來的句子一律不輸出 | 掃描把 `getErrorMessage()`、`error.message`、`userMessage`、`stack` 放進回應或存庫欄位的地方 |
| I3 外部必轉換 | `external` 是原話唯一能放的欄位 | — | 接外部服務的入口清單，新增沒列的擋下 |
| I4 來源明確 | 還原跨服務錯誤只有一個入口，由它標 `mesh` | 沒標顯示「未標」 | — |
| I5 單一出口 | — | 錯誤過濾器只走它 | 同 I2 的掃描，涵蓋串流、回執、正常回應 |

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
  /** 確知原文語言才有值；其他服務傳來的一律換成預設句，所以必有值 */
  sourceLocale?: string;
  params?: Record<string, string | number>;
  /** 客戶端或裝置靠原字判斷，不翻譯、照原樣輸出；只來自 policy.verbatim 或裝置路由標記 */
  verbatim?: true;
};

interface PublicMessagePolicy {
  /** 由程式碼掃出的固定文字，完全相符才放行；仍照語言規則 */
  fixed: ReadonlySet<string>;
  /** 優先於 fixed，內建例外與 Oops 都適用。客戶端或裝置比對原字的句子（完全相符或指定開頭），每條寫明誰在讀、何時移除 */
  verbatim: readonly { match: string; kind: 'exact' | 'prefix'; reader: string; exit: string }[];
}
```

- **登記表放哪裡**：會跨服務傳的錯誤放 contract（現有 `OopsCode` 補上原文），只在本服務用的放本服務。
- **原文只有一份**：原文用該產品的語言（libs `zh-Hans`、Calo `en`），只寫在登記表；modx 目錄裡該語言那一欄由登記表產生，目錄只手寫其他語言。第 1 階段的 `ERROR_SOURCE_LOCALE` 之後直接沿用 `sourceLocale`。
- **跨服務格式**：錯誤描述新增可選 `domain`、`params`，舊欄位保留；`origin` 不上 wire，由接收端標。送出端一份手寫的 `GrpcError` 與接收端兩處（`grpc-error.ts`、`oops-error-middleware.ts`）要一起改；舊版接收端的 schema 會忽略新欄位，不會拒收。中間的舊服務轉拋時會丟掉新欄位：收到登記過的碼但缺參數，就改用類型原文，不顯示「{seconds}」。
- **來源與類型分開**：`0x0305` 混了供應商、自家服務與鎖失敗，但 iOS 靠它重試，所以不改碼，只用 `origin`、`domain` 標來源。
- **`providerError` 欄位**：保留欄位與非空，`rawMessage` 固定輸出 `null`。
- **已登記的 `MG` 碼保留**：`MG40001` 等 7 個已在 `OopsCode`（`MG_DEVICE_OFFLINE` 等），數量有限，就是我們自己的碼，不必換。要禁止的是把沒見過的供應商碼自動拼成新碼；沒見過的一律用預設錯誤，原碼進日誌。
- **一碼多句的舊碼**：`GN01`、`GN02`、`AI04`、`SMSSendLimit` 保留為通用句；需要具體文案的拋錯點改用新碼。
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

現成做法：Google AIP-193 要求每個錯誤都帶 `ErrorInfo`，以 `(reason, domain)` 識別，`domain` 通常是產生錯誤的服務名，變動內容放 `metadata`；同一組不得用於不同錯誤。本方案的 `code`、`domain`、`params` 對應這三者。參數校驗用 Zod；佔位符檢查用範本已裝的 `icu-messageformat-parser`，代入數值要在第 2 階段加裝同一家的 `intl-messageformat`，不自寫格式。

## 階段

每一階段結束都能單獨上線；讀舊欄位的人搬完，才拆舊的。

| 階段 | 做什麼 | 結束時成立 | 還在讀舊做法的 |
| --- | --- | --- | --- |
| 1 堵住外露 | 外部類型的句子只能寫死；出口永不輸出內建例外的文字、也不直接採用其他服務傳來的未登記句子；還原跨服務錯誤時標 `mesh`；修已知外露點；刪 `getExternalMessage` | I2、I5 對已列出的出口成立；告警分得出「自家其他服務」；`unee-marsgate-service` 已上 Prod | 自由填寫的 `userMessage`、拼接的供應商碼 |
| 2 建有限集 | `defineErrors`；contract 錯誤補原文；接外部的地方改用對照表；新錯誤只能用登記表（CI 擋新增，內建例外也計入） | I1、I3、I4 對新程式成立 | 存量拋錯點 |
| 3 清存量 | Calo 約 396 個錯誤碼與 716 處內建例外、Unee 58 處內建例外，逐批登記；沒見過的供應商碼改用預設錯誤 | 存量基準歸零 | 舊版 Unee iOS 靠 `0x0305` 前綴重試；Calo 三個客戶端比對既有碼（碼不改，所以不受影響） |
| 4 拆舊 | 移除自由填寫的建構子、`FixedUserMessage`、`buildExternalOopsCode`、`provider` 自由字串、基準清單 | I1–I5 依「各條靠什麼保證」表成立；CI 掃描長期保留 | 無 |

Unee #364 只等 1a，Calo 正式版只等 1b。

## 各階段細節

### 第 1 階段：堵住外露（約 27 點，分兩段）

| 段 | 內容 | 點數 | 誰在等 |
| --- | --- | --- | --- |
| 1a | libs、modx、兩個 contract、unee-marsgate-service、Unee | 20 | Unee #364 |
| 1b | Calo 三個服務、`fixed` 清單 | 7 | Calo 正式版 |

兩段共用的介面在 1a 就定好。

**出口規則**（分兩步：libs 決定可公開的原文，modx 決定顯示哪種語言）

| 錯誤（由上往下，先符合先用） | 可公開的原文（libs） |
| --- | --- |
| 裝置路由，或文字在 `verbatim` 清單（`Oops` 與內建例外都算） | 原文字，不翻譯 |
| 本服務自己拋的 `Oops` | 它的 `userMessage`（外部類型已由型別限制成寫死的句子；`errorCode` 是變數時也當外部類型限制） |
| 其他服務傳來的 | 該類型的預設句。`businessCode` 等於 `errorCode` 的是對方的內建例外，改依 HTTP 狀態選句 |
| 內建例外，文字在 `fixed` 清單 | 原文字，語言為產品宣告的語言，帶自己的鍵與該狀態的 `fallbackKey` |
| 其他內建例外（含所有動態文字） | 依 HTTP 狀態的預設句：400、401、403、404、409、413、422、429、其他 4xx、5xx，鍵為 `errors.http.<狀態>`；不看 `code`，因為 404 現在對到身分驗證 |
| 其他任何例外 | 未知錯誤那句 |

接著由 modx 決定顯示什麼：
1. 鍵已登記（第 1 階段指「在產品靜態目錄裡」）→ 目錄譯文。
2. 沒登記，但原文語言和用戶相同 → 原文。
3. 其餘 → `fallbackKey` 的預設句，再轉成用戶語言。

- **開關只管動態補譯**：`I18N_EXCEPTION_ENABLED` 關閉時，隨程式碼打包的靜態譯文照樣查，只停掉資料庫與模型。這樣止血時仍顯示正確語言。沒有安裝 i18n 的服務，預設句用 libs 的中文原文，和現在的工廠文案一致。
- **補譯只用目錄或預設句當原文**：不把拋錯當下傳入的文字送模型或存庫。
- **`errors` 欄位**：保留結構與 `path`，文字用同一套規則；Zod 的細節只進日誌。
- `toErrorDescriptor` 維持原樣給日誌與 gRPC 用，只在 HTTP 與 GraphQL 出口轉換，所以 gRPC 內容不變。
- 對外的 `code`、HTTP 狀態、欄位結構都不變。第 1 階段不把內建例外改成 `Oops`，因為那會改掉 `code`。
- libs 自己的固定英文句（如 `Invalid parameters`）改用登記鍵；`AI04` 的句子改成以固定原因為鍵。
- 裝置端點用路由標記，由過濾器讀出後傳入，機器代號照舊輸出。
- **原文照樣進日誌**，附請求路徑；客戶端回報「請求無法處理」時查得到。
- **別的服務的話不能包成自己的**：calo-server 把 browser agent 的 `err.details` 放進 `userMessage`、類型又是內部的（`browser-agent-call.ts`），這種要標 `origin: 'mesh'`，出口就會換成預設句。不改 `userMessage` 本身，calo-agents 會讀它。
- **還原入口只准兩個 contract 用**，由 CI 檢查；它可以收變數，別處用就等於繞過型別限制。

| 倉 | 改哪裡 | 點數 |
| --- | --- | --- |
| nestjs-libs | 新增 `preset-error-source.ts`（類型句與 HTTP 狀態句的中文原文）、`public-error.ts`（`toPublicError`）、還原跨服務錯誤的專用入口（標 `mesh`，可收變數）；內建例外清單的介面與裝置路由標記；`oops.ts` 的 `FixedUserMessage` 與 `AI04`；`oops-error.ts` 可選 `origin`；`any-exception.filter.ts` 改走新出口；`i18n.interface.ts` 可選 `sourceLocale`；MIGRATIONS | 7 |
| modx | `i18n.service.ts` 無譯文出口收成一個、開關改成只管動態補譯、補譯只用目錄原文、刪 `getExternalMessage`；產生 `fixed` 清單的掃描；`error-catalog.ts` 補預設句譯文；可選 `ERROR_SOURCE_LOCALE`；CI：漢字檢查、非字面基準、預設句完整性、外露掃描 | 6 |
| 兩個 contract | 還原與連不上都改走 libs 的專用入口；外部工廠套 `FixedUserMessage`；`browser-task/index.ts` 的回傳型別收窄 | 3 |
| Calo | calo-server 同步範本、整理 29 處中文原文、修出口清單查出的外露、更新 `AGENTS.md` 範例；產生 `fixed` 清單（約 334 句）並列出 `verbatim`；browser agent 的錯誤標 `mesh`；共用錯誤函式（語音、裝置配對、任務）配合型別收緊；人工看完非字面的 `userMessage`；把 calo-agents 會傳來的碼補進目錄，用 STG 的 `catalog_miss` 日誌對帳；calo-agents、calo-voice 同步 contract，三個服務一致 STG 才會推進 | 7 |
| Unee | `#364` 帶入新範本；外露點由 Unee 先行單獨修（`29a4a86f`）；歷史 `ackPayload` 的 `message` 與 `providerError.message` 讀取時依錯誤碼重出文案；把會跨服務傳來的碼（含 7 個 `MG` 碼）補進目錄；上 Prod 前宣告 `zh-Hans` | 4 |

**`verbatim` 清單初稿**（客戶端盤點已完成，1b 前置解除）：「Email already registered」（舊版 App 可能比對）、「device limit」（Hub 舊伺服器相容）。GraphQL 引擎的校驗訊息（`Cannot query field …`、`clientSubmissionId`）不經錯誤過濾器，維持原樣，並加一條測試防止誤改。

**上線順序**
1. libs 第一個 PR：還原入口、可選欄位、出口規則。都是新增，舊版照常運作。
2. modx 範本、兩個 contract 改用新入口。
3. libs 第二個 PR：外部類型的句子只收寫死的。放在 contract 之後，因為 `unee-contract` 的 CI 跟著 libs `main` 走，先收緊會讓它全部變紅。收緊前先掃各倉會編譯失敗的地方。
4. unee-marsgate-service（含 Prod）、unee-thirdparty-service。
5. unee-server；Calo 三個服務一起。

每個服務的 libs 與 contract 必須同一次升級：只升 libs 的話，跨服務錯誤沒有標記，會被當成自己的句子放出去。

**驗收**
1. 外部字串：讓供應商回一段可辨識的字，HTTP、GraphQL、聊天串流、`ackMessage`、`ackPayload`、`rawMessage`、正常 gRPC 回應、送模型的內容、翻譯資料表都找不到；日誌找得到。翻譯開關開、關各跑一次。另測一句動態內建例外（帶 ID 與函式庫錯誤文字），都不出現。
2. 還原：模擬還沒升級的服務傳來 `0x0305` 與供應商中文原話，中文用戶看到預設句。
3. 編譯：外部類型接變數、樣板字串或 `raw || '固定句'`，型別檢查必須失敗；還原入口照常可編譯。
4. 語言矩陣：原文 en／zh-Hans × 用戶 en／zh-Hans／zh-Hant × 已登記／未登記／內建例外（清單內、清單外）／libs 固定句／跨服務（含對方的內建例外）× 開關開／關，沒有一格顯示別種語言；404 顯示「找不到」類的句子，422 有句子。`verbatim` 清單不在此限。`fixed` 清單的句子對同語言用戶逐字不變。
5. 相容：既有錯誤碼、HTTP 狀態、`extensions` 與 `errors` 結構、gRPC 內容、裝置端點回應、`verbatim` 清單的文字，逐一和改動前相同。
6. 來源：自家服務回錯與連不上都標 `mesh`；沒標的顯示「未標」。
7. STG：依 `LIBS-SPEC-004` T12、T13 對帳。

**怎麼退**：各服務退回上一版映像；沒有資料庫結構變更。

### 第 2 階段：建登記表（粗估 18 點）

| 倉 | 改哪裡 | 點數 |
| --- | --- | --- |
| nestjs-libs | `defineErrors` 與工廠型別、`external` 欄位、參數校驗；跨服務格式送出端加 `domain`、`params` | 6 |
| 兩個 contract | 會跨服務傳的錯誤改用登記表並補原文（現有約 210 個碼，只搬實際有人拋的；一碼多句的逐碼決定）；接收端讀 `domain`、`params`，轉拋保留最初的 `domain` | 6 |
| modx | 由登記表產生原文那一欄；CI：新增的 `new Oops…`、內建例外、未登記碼一律紅，存量列基準，只減不增；建立「接外部服務的入口清單」，新增沒列的紅；加裝 `intl-messageformat` | 6 |

**驗收**：新增一個沒登記的錯誤，合併前檢查必須失敗；登記後缺譯文也失敗；新舊服務互傳四種組合（新對新、新對舊、舊對新、經過舊的中間服務）都不出現「{參數名}」，也不拒收。
**怎麼退**：登記表與舊寫法並存，任何服務可單獨退版。

### 第 3 階段：清存量（粗估 33 點，不確定性最大）

| 批次 | 內容 | 點數 |
| --- | --- | --- |
| Calo 錯誤碼 | 396 個補登記與中英文案，先做用戶看得到的 29 個 | 8 |
| Calo 內建例外 | 334 句固定文字與 228 處動態，按模組分批改成登記過的錯誤。這會改掉對外的 `code`，屬對外變更：逐條確認沒有客戶端比對舊碼，Hub 清單先加；`verbatim` 的等客戶端改按錯誤碼判斷後再換 | 13 |
| Calo 外部服務 | 27 個外部類型的未登記碼與各接入點改用對照表 | 4 |
| Unee | 15 處給人看的內建例外改登記；43 處裝置代號改成專用的機器錯誤型別；接外部服務改用對照表 | 4 |
| 其他服務 | 玩偶平台、第三方服務、ai-persona 的動態 `Oops.Validation`（21、30、20 處） | 4 |

**驗收**：各倉基準歸零；六個 Calo 客戶端與三個 Unee 客戶端比對的既有碼逐一核對沒有改名，因登記而變更的碼依清單核對；Hub 的已知清單已加新碼。
**怎麼退**：每批一個 PR，單獨退。

### 第 4 階段：拆舊寫法（粗估 8 點）

移除可自由填寫的建構子、`FixedUserMessage`、`buildExternalOopsCode`、`provider` 自由字串、基準清單與 `fixed`／`verbatim` 清單。NestJS 內建例外無法從型別移除，仍由出口規則與 CI 保證。前置：第 3 階段各倉基準都是零，且線上連續 14 天沒有「未登記」告警。這是不相容變更，libs 升主版本並寫 MIGRATIONS。
**驗收**：全倉搜不到舊寫法；拋錯點自己寫句子會編譯失敗。
**怎麼退**：退回上一個 libs 主版本。

點數對照：libs 錯誤契約與過濾器改動約 3 點（`LIBS-SPEC-004` S1）、範本 service 重寫 3 點（S2.2）、產品同步 1–2 點（S3、S4）。第 2 到第 4 階段是粗估，開工前依盤點重估。

## 代價與限制

- 第 3 階段工作量最大：Calo 要處理的約 1,100 處，產品要確認中英文案。
- 第 1 階段後，內建例外的動態說明（228 處）會變成依狀態的預設句，較籠統；固定文字的 334 句，同語言用戶照常看到。

## 以後再說

- **明說能不能重試（`retryable`）**：這次不加。前綴已決定不改，現在沒有人需要它；而且錯誤本身不知道請求能不能安全重送，Calo `TURN_OUTCOME_UNKNOWN` 是 `0x0305` 開頭但因可能已寫入而標 `retryable: false`。真要做時先定三件：只表示暫時性，自動重送只給可重複執行的操作；不知道就不給值；和 Calo 現有的 `data.retryable` 合成一個。

## 還沒查

- Unee 玩偶韌體（沒有原始碼）；已發布的舊版 App 是否與盤點的分支一致。
- calo-agents、calo-voice、unee-ai-persona 用工廠拋的錯誤有幾種。
- 各倉接外部服務的入口總數。
- 韌體是否讀取 OTA 端點的 `message`。
- Unee `ackPayload` 查詢給哪些角色用。
- 716 處內建例外中，多少是後台或服務間專用，用戶根本看不到。
- 第 2 到第 4 階段的工作量，要先完成上面幾項才能估。

## 審查紀錄

- **第 1 輪獨立審查**（2026-12-22，Claude Opus 5.6，唯讀，審 `069b9bf2`）：FAIL，3 個 BLOCKER、10 條應改、2 條可延後。15 條全部採納，逐條核實後修改：
  - BLOCKER：內建例外改依 HTTP 狀態選句；其他服務傳來的未登記句子不直接採用；外露點補齊並加 CI 掃描。
  - 主要變更：出口永不輸出內建例外文字（原為比對語言）；已登記的 `MG` 碼保留（原為移出）；不變量逐條標明由什麼保證。
  - 和建議不同的一處：第 2 條建議「外部類型未登記一律不回原文」。本方案只對**其他服務傳來的**這樣做；本服務自己拋的外部類型，句子已由型別限制成寫死的，所以仍可顯示。
- **第 2 輪獨立審查**（同日，另一個全新的 Claude Opus 5.6，審 `e50a484f`）：FAIL，2 個 BLOCKER、4 條應改、2 條可延後；第 1 輪 15 條中 11 條已解決、4 條部分解決。8 條全部採納，逐條核實後修改：
  - BLOCKER：有客戶端靠英文句子走流程 → 固定文字列清單放行，客戶端比對的句子原樣輸出。
  - BLOCKER：翻譯開關關閉時英文用戶會看到中文 → 開關只管動態補譯，靜態譯文永遠查。審查引用的「正式環境開關是關的」是過時註解，實際為開，但設計問題成立。
  - 其餘：登記與語言判斷留在 modx；補 422 與跨服務 404；登記會改對外碼，移到第 3 階段；CI 掃描長期保留。
- **第 3 輪獨立審查**（同日，第三個全新的 Claude Opus 5.6，審 `902189e9`）：**PASS，沒有 BLOCKER**；6 條應改、1 條可延後，全部採納：`fixed` 句子有自己的鍵與 `fallbackKey`；`verbatim` 優先且涵蓋 `Oops`；別的服務的話包成內部類型時標 `mesh`；libs 分兩個 PR；第 2、3 階段補外部入口清單與 Calo 對照表；第 1 階段拆成 1a、1b；Calo 補跨服務的碼。
- **nestjs-libs/architect**（`059961aa`）：同意三處結論變更，附四個條件，已納入（libs 與 contract 同一次升級、還原入口只准 contract 用、原文進日誌附路徑、Calo 沒盤完不套用）。
- 第 3 輪之後的修改沒有再送審。
