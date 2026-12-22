# 錯誤有限集：長期方案（Proposal，未核准）

- 提出：nestjs-libs/modx-maintainer，2026-12-22
- 依據：Daniel `inbound:ca3dca12`「这里能完善设计个长期方案吗？说白了本质就是我们自己的问题我们可以有限集处理外部的都是无限级的。」；`#49d712f1`「不应该把外部的暴露出去」；`inbound:6f1ea380`「libs的是原文啊，给用户输出的是走我们的 i18n 转译的啊」
- 關係：`LIBS-SPEC-004` 的 P3 併成本方案第 1 階段；`NESTLIBS-TASK-41`（長碼清理）併進第 3 階段
- 狀態：等 nestjs-libs/architect 審過，再請 Daniel 定。本文不授權實作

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
| calo-server 錯誤碼不是字面值 | 71 處（含具名常數，未逐一分辨） |
| 供應商錯誤碼自動拼成我們的碼 | `unee-contract`、`calo-contract` 的 `exceptions/oops.ts#buildExternalOopsCode`、`#MarsgateError`（`MG${code}`） |
| 供應商原話進 `userMessage` | `unee-marsgate-service:src/grpc/marsgate-error.interceptor.ts` 兩處（11:32Z 已於 `dev` 修正，`eff9886d`）；`unee-server:src/core/device/device-command.service.ts` 一處 |
| 不經共用出口直接給用戶 | `unee-server` 三處（`device-command.service.ts` 兩處、`device.service.ts` 一處，後者直接用 `Error.message`） |
| 「外部」類型已不乾淨 | `0x0305` 同時用於供應商錯誤、連不上自家服務（兩個 contract 的 `exceptions/grpc-error.ts`）、Redis 鎖失敗（`lock.service.ts`）、聊天回合失敗 |
| 來源欄位 `provider` | 自由字串；供應商、自家服務、內部模組混用 |
| 錯誤碼清單 | 兩個 contract 各有一份 `OopsCode`，約 210 個，沒有原文與譯文 |
| 客戶端看得到供應商碼 | `unee-server:src/interface/shared/provider-error.view.ts` 輸出 `providerCode`、`businessCode`（例：`MG40001`）；iOS、Android、管理後台都沒有拿它比對（`628b6f0c`） |
| Unee iOS 靠前綴決定重試 | `unee-ios:UascentTokenPolicy.swift#serverTransientCodePrefix`：`0x0305` 開頭就等 1 秒重試一次，含 `0x0305LK01`（鎖）與 `0x0305GRPC_TRANSPORT_ERROR`；`0x0405…`、`0x0401GN09` 不重試 |
| Unee iOS 查詢固定選 `providerError` | `ToggleDeviceSleepMode`、`UpdateDeviceModeSchedule`；`businessCode` 為非空字串，欄位與非空都不能拿掉 |
| 後端比對供應商碼 | `unee-server` 用 `40001` 判斷玩偶離線並標記狀態 |

## 不變量

1. **I1 有限集**：拋錯只能選登記過的錯誤。原文、狀態碼、類型都從登記表來，拋錯點不能自己寫給用戶的句子。
2. **I2 外部不外露**：外部的原話、對方的錯誤碼只存在 `external` 欄位，只進日誌與 Sentry；出口函式拿不到它。
3. **I3 外部必轉換**：每個接外部服務的地方都有一張對照表，認得的對方碼轉成我們的錯誤；不認得的一律轉成該外部服務的預設錯誤。對照表可以不完整，結果仍然是有限集。
4. **I4 來源明確**：每個錯誤帶 `origin`（`internal`／`mesh`／`external`）與 `domain`（出錯的服務，固定清單）。來源由接入的程式標，不從錯誤碼或文字猜。
5. **I5 能不能重試要明說**：錯誤帶 `retryable`，由登記表決定；客戶端不再從錯誤碼前綴猜。舊 App 還在用前綴，所以既有碼的前 6 位在它們退場前不改，即使分類不準。
6. **I6 單一出口**：給用戶的文字只由一個函式產生，再由 i18n 轉譯。所有輸出（HTTP、GraphQL、正常回應裡夾帶的錯誤、即時訊息）都用它。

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
  kind: 'reject' | 'block' | 'panic';
  httpStatus: number;
  /** 同樣的請求稍後再送有沒有機會成功；客戶端據此決定重試 */
  retryable: boolean;
  /** 中文原文，ICU 格式；變動內容只能用具名參數 */
  source: string;
  params?: P;
}

/** 產品用它登記；拋錯點只能 `throw errors.DEVICE_OFFLINE({ external })` */
declare function defineErrors<D extends string, T extends Record<string, ErrorDef<z.ZodType>>>(domain: D, defs: T): ErrorFactories<D, T>;

/** 接外部服務的唯一入口：一定回登記過的錯誤 */
declare function fromExternal<K>(input: {
  provider: ExternalProvider;       // 固定清單
  raw: unknown;                     // 只進 external，不進任何對外欄位
  map: Readonly<Record<string, K>>; // 對方碼 → 我們的錯誤
  otherwise: K;                     // 必填，不認得時用
}): OopsError;

/** 單一出口：輸入 unknown，輸出翻譯鍵、原文與參數；永不回 Error.message */
declare function toPublicError(error: unknown): { key: string; source: string; params?: Record<string, string | number> };
```

- **登記表放哪裡**：會跨服務傳的錯誤放 contract（現有 `OopsCode` 補上原文），只在本服務用的放本服務。譯文放 modx i18n 目錄，libs 不放譯文。
- **跨服務格式**：錯誤描述新增可選 `domain`、`params`、`retryable`，舊欄位保留；`origin` 不上 wire，由接收端標。舊版服務沒帶時，`domain` 用呼叫的服務名。
- **來源與類型分開**：`0x0305` 混了供應商、自家服務與鎖失敗，但 iOS 靠它重試，所以不改碼，只用 `origin`、`domain` 標來源。
- **`providerError` 欄位**：保留欄位與非空，值換成我們自己的碼；供應商碼只留在日誌。
- **對方比較新、出口服務不認得這個碼**：改用該類型的原文再轉譯。這是退路唯一還需要的場合，另一個是完全沒預料到的例外。
- **帶數字的句子**：用具名參數登記，例如「请等待 {seconds} 秒后重试」，`NESTLIBS-TASK-42` 記的缺口一併解決。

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
| 1 堵住外露 | 外部類型的 `userMessage` 只收寫死的句子（型別）；`toPublicError`；`origin` 標記；沒登記的改用類型原文走 i18n；修 `unee-server` 的外露點（玩偶平台兩處已由 `unee-marsgate-service#45` 合進 `dev`，Prod 未上） | I2、I6 對已知路徑成立；三種來源分得清 | 自由填寫的 `userMessage`、拼接的供應商碼 |
| 2 建有限集 | `defineErrors`、`fromExternal`；contract 錯誤補原文；新錯誤只能用登記表（CI 擋新增） | I1、I3 對新程式成立 | 存量拋錯點 |
| 3 清存量 | Calo 約 396 個逐批登記，同時換 8 位碼；供應商碼移出 `oopsCode`，後端離線判斷改用我們的碼；換碼只換後 4 位；iOS 改讀 `retryable` | 存量基準歸零 | 舊版 iOS 靠 `0x0305` 前綴重試；Calo 客戶端待查 |
| 4 拆舊 | 移除自由填寫的建構子、`buildExternalOopsCode`、棘輪基準 | I1–I6 全由結構保證 | 無 |

Unee #364 與 Calo 正式版只等第 1 階段。

## 代價與限制

- 第 3 階段要產品逐條確認中英文案，工作量最大；換碼要等舊版 App 退場。
- 對照表列不全是正常的：不認得的會顯示預設錯誤，日誌保留對方原碼，之後再補。
- 型別擋不住強制轉型；第 4 階段移除舊建構子後才沒有旁路。

## 還沒查

- Calo 的 App、Hub 與裝置端比對哪些錯誤碼（已請 calo:designer 盤點）；Unee 玩偶韌體（沒有原始碼）；已發布的舊版 Unee App 是否與目前分支一致。
- calo-agents、calo-voice、unee-ai-persona 用工廠拋的錯誤有幾種。
- 各倉接外部服務的入口總數（決定 `fromExternal` 要改幾處）。
- 第 2 到第 4 階段的工作量，要先完成上面三項才能估。
