---
tpdd: 1
schema_version: 2
id: LIBS-SPEC-005
name: finite-error-set
title: 錯誤有限集：自己的錯誤全部登記，外部的錯誤在接進來時就轉成自己的
keywords: [oops, error-registry, external-error, error-origin, mesh, nest-http-exception, error-leak]
author:
  role: nestjs-libs/modx-maintainer
  session: m3/s-01a29d26-82ad-7673-a65a-dceda54b919f
mode: full
current_step: null
status: Proposal
proposal_stage: Design convergence
serves: 所有基於 nestjs-libs 與 modx 的服務（Calo、Unee 與未來專案）：用戶永遠看不到外部原話，出 500 時分得清該找誰。
priority:
  level: 2
  state: proposed
  set_by: null
  matters: "不做它，拋錯點仍可自己填句子與錯誤碼：供應商原話、其他服務的原話會再進到用戶面前，告警也分不出來源。"
  why_now: null
  interrupts: false
  revisit: "LIBS-SPEC-004 P3 上線後"
efforts:
  open: true
  note: "P1 = 10 點；P2 = 18、P3 = 34、P4 = 8 為粗估，各階段開工前依盤點重估並請 Daniel 定。"
depends_on:
  - ref: LIBS-SPEC-004
    scope: "P3（單一出口 toPublicError、預設句、fixed／verbatim 清單）"
    state: "Ready，未實作"
decisions:
  - id: "inbound:ca3dca12"
    kind: cited
    source: "inbound:ca3dca12-68d8-4927-9a44-402539d3ff26「这里能完善设计个长期方案吗？说白了本质就是我们自己的问题我们可以有限集处理外部的都是无限级的。」"
    decided_by: Daniel
  - id: "#49d712f1"
    kind: cited
    source: "card #49d712f1「错了， 不是外部错误没有信息没有译文，而是不应该把外部的暴露出去。」/ inbound:30cc4a56-15de-4ef2-9392-493b5831cf3e"
    decided_by: Daniel
  - id: "#311549aa"
    kind: cited
    source: "card #311549aa「我忘了哈，这种 500 的情况，服务内部的，我们网格内部的，还有外部的三个能区分吗？」/ inbound:d74370b5-4019-41c1-af1b-88d5ab924ad4"
    decided_by: Daniel
  - id: "#643d6bdd"
    kind: cited
    source: "card #643d6bdd「方案定了就沉淀到spec吧，然后我想了下还是 i18n 优先做。」/ inbound:bd72954e-c6c2-4722-ad75-ab9eb5b78d28；本規格排在 LIBS-SPEC-004 P3 之後"
    decided_by: Daniel
problem:
  goal: "我們自己的錯誤是有限集，每一個都登記、都有譯文；外部錯誤是無限集，在接進來的那一層就轉成有限集裡的一個，原話和對方的碼只進日誌；每個錯誤標明來自本服務、我們的其他服務或外部。"
  xyp:
    surface_symptom_y: "在出口判斷這句話有沒有譯文、像不像外部的話，再決定要不要換掉。"
    root_cause_x: "Oops 讓每個拋錯點自己填 userMessage 與 oopsCode（任意字串），NestJS 內建例外也能帶任意文字，所以有限集只是約定，不是結構。"
    why_not_y:
      - "出口分不出哪句是外部的話，只能猜；不經出口的串流、回執擋不到。"
      - "每句錯誤自動送 AI 翻譯，等於把無限集送進模型，延遲與隱私都不可控。"
  scope: |
    In-Scope:
      - P1：編譯期擋外部原話、跨服務還原的專用入口與來源標記、外露掃描。
      - P2：錯誤登記表、跨服務格式新增可選欄位、接外部服務改用對照表。
      - P3：Calo、Unee 與其他服務的存量清理。
      - P4：移除可自由填寫的舊寫法。
    Out-of-Scope:
      - 顯示語言、預設句與單一出口（LIBS-SPEC-004 P3）。
      - 錯誤碼縮短為 8 位（NESTLIBS-TASK-41）。
      - 標明能不能重試（見正文「以後再說」）。
    Costliest Mistake: 改掉既有錯誤碼。Calo Android 以完整碼比對、Unee iOS 靠 0x0305 開頭決定重試，改了舊版 App 會壞。
evidence:
  baselines:
    - repo: calo-server
      ref: "dev@344d2d856c1abd89ae463156b6dab07bb4b174ee"
    - repo: unee-server
      ref: "dev@a44e7f102d91bcc590b3df651819b41d2c20d962"
    - repo: unee-contract
      ref: "main@b7e95a4668e7dcd5456102a82a7829ee1da63ec1"
    - repo: calo-contract
      ref: "main@6119406f3d173f5235efd0ada8440c93284ea822"
    - repo: nestjs-libs
      ref: "main@b9e023edf2acb55288c1f82ce8adaf825b14528c"
    - repo: modx
      ref: "main@ed8088d771225c31c1d96a7fb7706a42af2ace12"
  notes: |
    見正文「現況盤點」。
alternatives: |
  見正文「比過的做法」。
design: |
  見正文「不變量」「流向」「契約草案」。單一出口與顯示規則的唯一定義在 LIBS-SPEC-004 R8，本規格不重寫。
architecture_review:
  readers_writers:
    - target: "nest/src/exceptions/oops.ts"
      role: writer
      impact: "P1 對外部類型收緊 userMessage 型別；P4 移除可自由填寫的建構子"
    - target: "unee-contract、calo-contract:exceptions/grpc-error.ts"
      role: both
      impact: "P1 改走還原專用入口並標 mesh；P2 讀寫可選 domain、params"
    - target: "calo-ios、calo-android、calo-device、unee-ios"
      role: reader
      impact: "比對既有錯誤碼；既有碼一律不改，新碼先加進 Hub 已知清單"
  notes: |
    獨立審查三輪與架構席意見見正文「審查紀錄」。
phases:
  - id: P1
    goal: "外部原話寫進給用戶的句子會編譯失敗；跨服務錯誤帶來源標記，沒登記就不直接採用；新增的外露會被 CI 擋下。"
    not_in_phase:
      - "登記表（P2）"
      - "動態內建例外改成具體句子（P3）"
    status: planned
  - id: P2
    goal: "新寫的錯誤一定要登記，沒登記不能合併；接外部服務改用對照表。"
    not_in_phase:
      - "存量清理（P3）"
    status: planned
  - id: P3
    goal: "各倉存量基準歸零。"
    not_in_phase:
      - "移除舊寫法（P4）"
    status: planned
  - id: P4
    goal: "移除可自由填寫的建構子與所有過渡清單。"
    not_in_phase:
      - "NestJS 內建例外無法從型別移除，仍由出口規則與 CI 保證"
    status: planned
requirements:
  - id: R1
    text: "外部服務的原話與對方錯誤碼只能放 external／internalDetails，只進日誌與 Sentry。errorCode 為 0x0301–0x0305 時，Oops、Oops.Block、Oops.Panic 的 userMessage 只收字面值或常數；errorCode 是變數時同樣受限。例外只有跨服務還原的專用入口，且只准兩個 contract 呼叫。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel #49d712f1；型別做法 architect 324a13e8、2a519d61；專用入口 獨立審查 7 + architect 059961aa"
    who: code
    scenario: "有人把供應商回傳的 message 接進 0x0305 錯誤的 userMessage。"
    why: "寫錯就編譯不過，不靠人記得。"
  - id: R2
    text: "每個錯誤帶可選 origin（internal／mesh／external）；還原跨服務錯誤與連不上自家服務時由專用入口標 mesh；沒標顯示為未標，不當成 internal。標為 mesh 且沒登記的錯誤，不採用對方的 userMessage，改用類型預設句；對方是內建例外（businessCode 等於 errorCode）時改用狀態預設句。這條加進 LIBS-SPEC-004 R8，排在 ① 之後。把其他服務的話包成內部類型的地方也要標。每個服務的 libs 與 contract 同一次升級。"
    level: Must
    state: phase
    phase: P1
    source: "Daniel #311549aa；獨立審查 2、R3-3；architect 059961aa"
    who: code
    scenario: "還沒升級的服務傳來 0x0305 與供應商中文原話；出 500 告警時要知道找供應商還是自家哪個服務。"
    why: "型別管不到別的服務；0x0305 混了供應商、連線失敗與 Redis 鎖，不能靠錯誤碼判斷。"
  - id: R3
    text: "CI 掃描把 getErrorMessage()、error.message、userMessage、stack 放進回應、串流、回執或存庫欄位的地方；存量列基準，只減不增。這項掃描長期保留。"
    level: Must
    state: phase
    phase: P1
    source: "獨立審查 3、12、R2-6"
    who: code
    scenario: "新增一個串流端點，出錯時直接寫出 error.message。"
    why: "不經共用出口的輸出沒有型別能擋。"
  - id: R4
    text: "拋錯只能選登記過的錯誤：原文、狀態碼由登記表提供，變動內容用具名參數；原文只寫一份，用產品的語言。接外部服務用對照表，不認得的用必填的預設錯誤。跨服務格式新增可選 domain（最初出錯的服務，轉拋不改）與 params，舊欄位保留。新增未登記的錯誤、內建例外或未列的外部入口，CI 擋下。"
    level: Must
    state: phase
    phase: P2
    source: "Daniel inbound:ca3dca12；architect 965dc398；AIP-193"
    who: code
    scenario: "供應商回了一個沒見過的錯誤碼。"
    why: "有限集由結構保證，對照表可以不完整。"
  - id: R5
    text: "既有錯誤碼一律不改；一碼多句的舊碼（GN01、GN02、AI04、SMSSendLimit）保留為通用句，需要具體文案的拋錯點改用新碼；已登記的 7 個 MG 碼保留，禁止把沒見過的供應商碼自動拼成新碼。新增 businessCode 前先加進 Hub 已知清單。"
    level: Must
    state: phase
    phase: P2
    source: "客戶端盤點 628b6f0c、dbfe9014；獨立審查 10、11"
    who: code
    scenario: "Android 以完整碼比對；Hub 遇到不認得的碼會上報 Sentry。"
    why: "錯誤碼同時是控制流程。"
  - id: R6
    text: "Calo、Unee 與其他服務的未登記錯誤、內建例外逐批改成登記過的錯誤，各倉基準歸零。會改掉對外 code 的逐條確認沒有客戶端比對舊碼。"
    level: Must
    state: phase
    phase: P3
    source: "Daniel inbound:ca3dca12"
    who: code
    scenario: "Calo 228 處動態內建例外在 LIBS-SPEC-004 P3 後只剩籠統的預設句。"
    why: "補回具體說明，並清掉舊債。"
  - id: R7
    text: "移除可自由填寫的建構子、FixedUserMessage、buildExternalOopsCode、provider 自由字串、基準與 fixed／verbatim 清單；libs 升主版本。"
    level: Must
    state: phase
    phase: P4
    source: "獨立審查 12；architect 965dc398"
    who: code
    scenario: "過渡用的清單與型別留著沒人拆。"
    why: "舊寫法還在，有限集就只是約定。"
promises:
  - id: M1
    slice: S1
    title: 外部原話寫不進給用戶的句子
    statement: nestjs-libs 匯出 FixedUserMessage 並套用到外部類型；提供只給 contract 用的還原入口，標 mesh；OopsError 有可選 origin。
  - id: M2
    slice: S2
    title: 跨服務錯誤標得出來源
    statement: 兩個 contract 的還原與連線失敗都走專用入口；外部錯誤工廠套用型別限制。
  - id: M3
    slice: S3
    title: 各服務同步並擋住新增外露
    statement: 範本提供外露掃描；Calo、Unee、玩偶平台與第三方服務同步 libs 與 contract，標出包成內部類型的其他服務錯誤。
  - id: M4
    slice: S4
    title: 錯誤登記表
    statement: 新錯誤只能從登記表拋出；接外部服務用對照表；跨服務格式帶可選 domain 與 params。
  - id: M5
    slice: S5
    title: 存量歸零
    statement: 各倉未登記錯誤、內建例外與外部入口的基準都是零。
  - id: M6
    slice: S6
    title: 舊寫法移除
    statement: 拋錯點自己寫句子會編譯失敗；過渡清單全部刪除。
tests:
  - id: T1
    covers: [M1]
    slice: S1
    negative: true
    check: "型別測試：0x03xx 的 userMessage 用變數、樣板字串、`raw || '固定句'`，或 errorCode 為 ErrorCodeValue 變數時，編譯失敗；字面值、const 常數、兩個字面值二選一、其他類型的動態句子可編譯；還原入口收變數可編譯。"
  - id: T2
    covers: [M2]
    slice: S2
    negative: true
    check: "模擬沒升級的服務傳來 0x0305 與供應商中文原話 → 還原後 origin 為 mesh，中文與英文用戶都看到預設句；對方的內建例外（businessCode 等於 errorCode）依 HTTP 狀態選句；連不上自家服務標 mesh。還原入口在 contract 以外被呼叫時 CI 轉紅。舊版接收端收到新欄位不拒收。"
  - id: T3
    covers: [M3]
    slice: S3
    negative: true
    check: "供應商回一段可辨識的字：HTTP、GraphQL、聊天串流、ackMessage、ackPayload、rawMessage、正常 gRPC 回應、送模型的內容、資料庫都找不到，日誌找得到；開關開與關各一次。新增一處把 error.message 寫進串流時掃描轉紅。沒標來源的錯誤在日誌與 Sentry 顯示未標，不是 internal。"
  - id: T4
    covers: [M4]
    slice: S4
    negative: true
    check: "新增未登記的錯誤、內建例外或未列的外部入口，檢查失敗；登記後缺譯文也失敗；供應商回沒見過的碼得預設錯誤，原碼只在日誌；新舊服務互傳四種組合（含經過舊的中間服務）不出現「{參數名}」也不拒收，domain 保留最初出錯的服務。"
  - id: T5
    covers: [M5]
    slice: S5
    negative: true
    check: "各倉基準為零；九個客戶端比對的既有碼逐一核對沒有改名，因登記而變更的碼依清單核對；抽掉清單中任一既有碼時核對轉紅。"
  - id: T6
    covers: [M6]
    slice: S6
    negative: true
    check: "全倉搜不到舊建構子、FixedUserMessage、buildExternalOopsCode 與過渡清單；拋錯點自己寫句子編譯失敗；外露掃描仍在且會紅。"
slices:
  - id: S1
    phase: P1
    kind: core
    stage: Design convergence
    merge_mode: timing
    impl_paths:
      - nest/src/exceptions/oops.ts
      - nest/src/exceptions/oops-error.ts
    condition: "LIBS-SPEC-004 S5 合入後。分兩個 PR：先還原入口與 origin，等 S2 搬完再收緊型別，因為 unee-contract 的 CI 跟著 libs main 走"
    depends_on: []
    note: "收緊前掃一次各倉會編譯失敗的地方；AI04 的句子改成以固定原因為鍵。"
    tasks:
      - { id: S1.1, text: "可選 origin、還原專用入口；T2 的 libs 部分", points: 1, requirements: [R2], done: false }
      - { id: S1.2, text: "FixedUserMessage 套用到 Oops、Block、Panic 與 AI04；MIGRATIONS；T1", points: 2, requirements: [R1], done: false }
  - id: S2
    phase: P1
    kind: core
    stage: Design convergence
    impl_paths: []
    condition: "S1.1 合入後"
    depends_on: [S1]
    note: "unee-contract、calo-contract 各一個 PR；calo 另含 clients/browser-task/index.ts。"
    tasks:
      - { id: S2.1, text: "兩個 contract 的還原、連線失敗改走專用入口，外部工廠套型別；T2", points: 3, requirements: [R1, R2], done: false }
  - id: S3
    phase: P1
    kind: core
    stage: Design convergence
    impl_paths: []
    condition: "S2 合入後；unee-marsgate-service 先上 Prod"
    depends_on: [S2]
    note: "順序：unee-marsgate-service、unee-thirdparty-service → unee-server；Calo 三個服務一起，STG 才會推進。"
    tasks:
      - { id: S3.1, text: "modx 範本的外露掃描與基準；T3", points: 1, requirements: [R3], done: false }
      - { id: S3.2, text: "Calo 三個服務同步；browser agent 錯誤標 mesh；語音、裝置配對、任務的共用錯誤函式配合型別", points: 2, requirements: [R1, R2, R3], done: false }
      - { id: S3.3, text: "unee-server、unee-marsgate-service、unee-thirdparty-service 同步", points: 1, requirements: [R1, R2, R3], done: false }
  - id: S4
    phase: P2
    kind: core
    stage: Design convergence
    impl_paths: []
    condition: "開工前重估並請 Daniel 定"
    depends_on: [S3]
    note: "粗估。"
    tasks:
      - { id: S4.1, text: "libs：defineErrors、external 欄位、參數校驗、跨服務格式送出端", points: 5, requirements: [R4], done: false }
      - { id: S4.2, text: "兩個 contract：登記跨服務錯誤並補原文、一碼多句逐碼決定、接收端讀新欄位", points: 5, requirements: [R4, R5], done: false }
      - { id: S4.3, text: "modx：由登記表產生原文欄、新增未登記即紅、外部入口清單、加裝 intl-messageformat", points: 8, requirements: [R4, R5], done: false }
  - id: S5
    phase: P3
    kind: debt
    stage: Design convergence
    impl_paths: []
    condition: "開工前重估並請 Daniel 定"
    depends_on: [S4]
    note: "粗估，不確定性最大。每批一個 PR，可單獨退。"
    tasks:
      - { id: S5.1, text: "Calo 396 個未登記錯誤碼，先做用戶看得到的 29 個；27 個外部類型改用對照表", points: 13, requirements: [R6], done: false }
      - { id: S5.2, text: "Calo 內建例外：334 句固定文字與 228 處動態", points: 13, requirements: [R6], done: false }
      - { id: S5.3, text: "Unee 15 處給人看的內建例外、43 處裝置代號改機器錯誤型別；玩偶平台、第三方服務、ai-persona 的動態 Validation", points: 8, requirements: [R6], done: false }
  - id: S6
    phase: P4
    kind: debt
    stage: Design convergence
    impl_paths: []
    condition: "各倉基準為零，且線上連續 14 天沒有未登記告警"
    depends_on: [S5]
    note: "不相容變更，libs 升主版本。"
    tasks:
      - { id: S6.1, text: "移除舊建構子、過渡型別與清單，各倉同步", points: 8, requirements: [R7], done: false }
destinations:
  - item: "標明能不能重試（retryable）"
    kind: 延后
    to: "task:NESTLIBS-TASK-40"
    detector: "有客戶端需要改掉 0x0305 前綴重試時重開；前提見正文「以後再說」"
  - item: "錯誤碼縮短為 8 位"
    kind: 延后
    to: "task:NESTLIBS-TASK-41"
    detector: "NESTLIBS-TASK-41 自己的完成條件"
verdicts: []
---

# LIBS-SPEC-005 · 錯誤有限集：自己的錯誤全部登記，外部的錯誤在接進來時就轉成自己的

狀態：**Proposal**。方向由 Daniel 定（`inbound:ca3dca12`、`#643d6bdd`），排在 LIBS-SPEC-004 P3（i18n 優先）之後。方案經三輪獨立審查，第 3 輪 PASS。各階段開工前另請 Daniel 定。

## 分析

- **問題**：用戶看到供應商原話、看到別種語言，告警也分不出該找誰。
- **為什麼發生**：`Oops` 讓每個拋錯點自己填 `userMessage`（任意字串）和 `oopsCode`（任意字串）。型別上什麼都能進來，所以有限集只是約定，不是結構。後面的登記表、棘輪、退路，都在補這個洞。
- **表面做法 vs 真正要解決的**：在出口判斷「有沒有譯文、像不像外部的話」vs 讓外部內容和未登記的錯誤根本進不了 `userMessage` 與 `oopsCode`。
- **哪一種**：架構問題（契約允許無限集進入有限集），也是舊債。
- **影響到誰**：Calo、Unee 的所有用戶；查 500 告警的人；之後每個用這套範本的產品。

## 現狀事實（現況盤點）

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

// 單一出口 toPublicError 與 PublicMessagePolicy 的唯一定義在 LIBS-SPEC-004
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

## 需求條目

<!-- spec-header:tables begin (generated: spec_header.py tables --write) -->

| Phase | Goal | Not in phase | Points | Status |
| --- | --- | --- | --- | --- |
| P1 | 外部原話寫進給用戶的句子會編譯失敗；跨服務錯誤帶來源標記，沒登記就不直接採用；新增的外露會被 CI 擋下。 | 登記表（P2）；動態內建例外改成具體句子（P3） | 10 | planned |
| P2 | 新寫的錯誤一定要登記，沒登記不能合併；接外部服務改用對照表。 | 存量清理（P3） | 18 | planned |
| P3 | 各倉存量基準歸零。 | 移除舊寫法（P4） | 34 | planned |
| P4 | 移除可自由填寫的建構子與所有過渡清單。 | NestJS 內建例外無法從型別移除，仍由出口規則與 CI 保證 | 8 | planned |

| ID | 需求 | Level | State／Phase | Revisit／Reason | 出處 | 誰做 | 場景 | 為什麼 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | 外部服務的原話與對方錯誤碼只能放 external／internalDetails，只進日誌與 Sentry。errorCode 為 0x0301–0x0305 時，Oops、Oops.Block、Oops.Panic 的 userMessage 只收字面值或常數；errorCode 是變數時同樣受限。例外只有跨服務還原的專用入口，且只准兩個 contract 呼叫。 | Must | phase P1 | — | Daniel #49d712f1；型別做法 architect 324a13e8、2a519d61；專用入口 獨立審查 7 + architect 059961aa | code | 有人把供應商回傳的 message 接進 0x0305 錯誤的 userMessage。 | 寫錯就編譯不過，不靠人記得。 |
| R2 | 每個錯誤帶可選 origin（internal／mesh／external）；還原跨服務錯誤與連不上自家服務時由專用入口標 mesh；沒標顯示為未標，不當成 internal。標為 mesh 且沒登記的錯誤，不採用對方的 userMessage，改用類型預設句；對方是內建例外（businessCode 等於 errorCode）時改用狀態預設句。這條加進 LIBS-SPEC-004 R8，排在 ① 之後。把其他服務的話包成內部類型的地方也要標。每個服務的 libs 與 contract 同一次升級。 | Must | phase P1 | — | Daniel #311549aa；獨立審查 2、R3-3；architect 059961aa | code | 還沒升級的服務傳來 0x0305 與供應商中文原話；出 500 告警時要知道找供應商還是自家哪個服務。 | 型別管不到別的服務；0x0305 混了供應商、連線失敗與 Redis 鎖，不能靠錯誤碼判斷。 |
| R3 | CI 掃描把 getErrorMessage()、error.message、userMessage、stack 放進回應、串流、回執或存庫欄位的地方；存量列基準，只減不增。這項掃描長期保留。 | Must | phase P1 | — | 獨立審查 3、12、R2-6 | code | 新增一個串流端點，出錯時直接寫出 error.message。 | 不經共用出口的輸出沒有型別能擋。 |
| R4 | 拋錯只能選登記過的錯誤：原文、狀態碼由登記表提供，變動內容用具名參數；原文只寫一份，用產品的語言。接外部服務用對照表，不認得的用必填的預設錯誤。跨服務格式新增可選 domain（最初出錯的服務，轉拋不改）與 params，舊欄位保留。新增未登記的錯誤、內建例外或未列的外部入口，CI 擋下。 | Must | phase P2 | — | Daniel inbound:ca3dca12；architect 965dc398；AIP-193 | code | 供應商回了一個沒見過的錯誤碼。 | 有限集由結構保證，對照表可以不完整。 |
| R5 | 既有錯誤碼一律不改；一碼多句的舊碼（GN01、GN02、AI04、SMSSendLimit）保留為通用句，需要具體文案的拋錯點改用新碼；已登記的 7 個 MG 碼保留，禁止把沒見過的供應商碼自動拼成新碼。新增 businessCode 前先加進 Hub 已知清單。 | Must | phase P2 | — | 客戶端盤點 628b6f0c、dbfe9014；獨立審查 10、11 | code | Android 以完整碼比對；Hub 遇到不認得的碼會上報 Sentry。 | 錯誤碼同時是控制流程。 |
| R6 | Calo、Unee 與其他服務的未登記錯誤、內建例外逐批改成登記過的錯誤，各倉基準歸零。會改掉對外 code 的逐條確認沒有客戶端比對舊碼。 | Must | phase P3 | — | Daniel inbound:ca3dca12 | code | Calo 228 處動態內建例外在 LIBS-SPEC-004 P3 後只剩籠統的預設句。 | 補回具體說明，並清掉舊債。 |
| R7 | 移除可自由填寫的建構子、FixedUserMessage、buildExternalOopsCode、provider 自由字串、基準與 fixed／verbatim 清單；libs 升主版本。 | Must | phase P4 | — | 獨立審查 12；architect 965dc398 | code | 過渡用的清單與型別留著沒人拆。 | 舊寫法還在，有限集就只是約定。 |

<!-- spec-header:tables end -->

## 上線與退回

1. libs 第一個 PR（還原入口、`origin`）→ 兩個 contract → libs 第二個 PR（收緊型別）→ 玩偶平台、第三方服務 → Unee → Calo 三個服務一起。
2. 每個服務的 libs 與 contract 同一次升級：只升 libs，跨服務錯誤沒有標記，會被當成自己的句子。
3. P1、P2 都是新增或編譯期限制，任何服務可單獨退回上一版映像；P3 每批一個 PR；P4 退回上一個 libs 主版本。沒有資料庫結構變更。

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
