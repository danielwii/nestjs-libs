---
tpdd: 1
schema_version: 2
id: LIBS-SPEC-002
name: otel-flush-export-error
title: 追蹤送不出去時，呼叫端不能再把這次關閉當成成功
keywords: [otel, flush, langfuse, shutdown, export error, __otelFlush]
author:
  role: nestjs-libs/architect
  session: m3/s-01a2512e-91e9-76d8-9c91-21fc9899aaf2
mode: full
current_step: null
status: Proposal
proposal_stage: Proposal
serves: nestjs-libs 的追蹤關閉契約。calo-voice 已在 STG 使用這份函式；匯出失敗必須讓呼叫端看得出來。
priority:
  level: 2
  state: proposed
  set_by: null
  matters: "不做的話，Langfuse 主機失敗或斷網時，呼叫端仍會把這次關閉走完並結束，事後看不出這批 trace 沒送出。"
  why_now: null
  interrupts: false
  revisit: "下一個依賴這次 flush 判斷 STG trace 有沒有送出的 calo-voice 發布之前"
efforts:
  open: false
  note: "未估。規格與經獨立複核的盤點都還沒有，依 VER-08 先不給故事點。"
depends_on:
  - ref: CALO-SPEC-101
    scope: "只承接它已記錄的已知問題：失敗不能看起來像成功。5 秒上限仍歸 calo-voice，不在本規格。"
    state: 已合
decisions: []
problem:
  goal: "sdk.shutdown() 失敗時，__otelFlush 的呼叫端能區分失敗與成功；只看函式正常返回，不能再當成這批 span 已送出。"
  xyp:
    surface_symptom_y: "在 calo-voice 外面再包一層日誌，或維持現在的 catch 後只寫 otelLogger.error。"
    root_cause_x: "共享的 __otelFlush 在 sdk.shutdown() 失敗時仍讓 Promise 成功結束。呼叫端用 Promise<void> 等待，成功結束就被當成送出完成。"
    why_not_y:
      - "只在 calo-voice 補日誌是下游補丁。calo-contract #791 已寫根因在 danielwii/nestjs-libs，calo-agents 與 calo-server 共用同一函式。"
      - "只寫錯誤日誌不夠。本機已核對的 calo-agents 成功路徑是 await flush() 之後 process.exit(0)，不會讀那條日誌。"
  scope: |
    In-Scope: nestjs-libs instrument.ts 的 __otelFlush 失敗契約，以及呼叫端不能再把它編成 () => Promise<void> 後忽略失敗。
    Out-of-Scope: calo-voice 的 5 秒 flush 上限（CALO-SPEC-101）。不在本規格重做逾時。
    Costliest Mistake: 匯出失敗仍被看成成功，STG 上 trace 丟了沒有人知道。
evidence:
  baselines:
    - repo: danielwii/nestjs-libs
      ref: "4154ab84be4e61de3c58cf8c20d5adeed20ff98f instrument.ts shutdown"
  notes: |
    - 已核對的程式事實指向 4154ab84be4e61de3c58cf8c20d5adeed20ff98f：instrument.ts 的 shutdown 在 sdk.shutdown() 失敗時 otelLogger.error 記下訊息，不把錯誤傳出去；__otelFlush 就是這個函式。
    - 已核對本機 calo-agents chat-run.command.ts：成功路徑 await flush() 後 process.exit(0)；呼叫端把函式編成 () => Promise<void>。這個檔不在上述 SHA 裡。
    - calo-contract #791（已合併）寫：Langfuse 主機失敗（例如 STG 404）或斷網時，這個 catch 會讓呼叫端的 otel_flush 日誌仍報成功。本機沒有 calo-voice 工作樹，那句日誌還沒在呼叫端程式裡核到，所以只說相關，不說已找到那條日誌。
    - 2026-12-07 skills/review-runner 對 4154ab84be4e61de3c58cf8c20d5adeed20ff98f 回 review: CONDITIONAL。方向成立，尚不能直接開發。
alternatives: |
  選用：失敗是返回值的一部分，型別不再是 Promise<void>。呼叫端必須改掉 Promise<void> 轉型，不能只靠執行時丟出的例外。
  不選只重新拋出：現有成功路徑的 await 外面還有 catch，拋出後會再 flush 一次，而且舊的 Promise<void> 轉型仍然編譯得過，失敗只在執行時出現。
  不選維持只寫日誌：那就是現在的問題。
design: |
  呼叫端 <- __otelFlush 的型別化結果 <- sdk.shutdown()
  失敗時仍寫一條帶錯誤訊息的錯誤日誌，並且返回值明確是失敗。成功才表示 sdk.shutdown() 沒有拋出。
  具體欄位名在實作時定，不在這份 Proposal 鎖死字串。不變的是：失敗與成功不是同一個返回結果。
architecture_review:
  readers_writers:
    - target: "instrument.ts shutdown / __otelFlush"
      role: writer
      impact: "失敗不再被吞成成功結束"
    - target: "呼叫端把 __otelFlush 編成 () => Promise<void> 的地方"
      role: reader
      impact: "必須改用新的結果型別；本機已看到 calo-agents，calo-voice 工作樹不在這台機器"
  notes: |
    - 判斷和動手分開：這個函式只報告這次關閉送出沒有；呼叫端決定退出碼。
    - 失敗路徑要留下原因。現有錯誤日誌保留，但不能代替呼叫端看得到的失敗。
phases:
  - id: P1
    goal: "匯出失敗時，呼叫端不會再把這次關閉當成成功"
    not_in_phase: ["calo-voice 的 5 秒上限"]
    status: planned
requirements:
  - id: R1
    text: sdk.shutdown() 失敗時，__otelFlush 不得以成功結束
    level: Must
    state: phase
    phase: P1
    source: "calo-contract #791；本機 instrument.ts 與 calo-agents chat-run.command.ts"
    who: code
    scenario: "STG Langfuse 返回錯誤或網路中斷，程序要關閉並送出尚未匯出的 span"
    why: "現在 Promise 會成功結束，成功路徑接著就退出，事後看不出這批 trace 沒送出"
promises:
  - id: M1
    slice: S1
    title: 失敗不會看起來像成功
    statement: sdk.shutdown() 拋出時，__otelFlush 的返回結果是失敗，且錯誤日誌仍含該錯誤訊息；成功結束只發生在 shutdown 沒有拋出時。
tests:
  - id: T1
    covers: [M1]
    slice: S1
    negative: true
    check: "假的 sdk.shutdown() 拋出時，__otelFlush 的結果是失敗。把失敗改回成功結束，這條必須變紅。"
  - id: T2
    covers: [M1]
    slice: S1
    negative: false
    check: "假的 sdk.shutdown() 正常結束時，__otelFlush 的結果是成功。"
  - id: T3
    covers: [M1]
    slice: S1
    negative: true
    check: "失敗那次仍寫出含錯誤訊息的錯誤日誌。拿掉這條日誌，測試必須變紅。"
slices:
  - id: S1
    phase: P1
    kind: core
    stage: Proposal
    merge_mode: auto
    impl_paths: ["instrument.ts"]
    condition: null
    depends_on: []
    note: "未估點。只覆蓋 producer。呼叫端切換在 S2，Ready 前必須做完。"
    tasks:
      - id: S1.1
        text: 讓 __otelFlush 的失敗結果與成功結果不同，並保留失敗日誌
        requirements: [R1]
        done: false
  - id: S2
    phase: P1
    kind: core
    stage: Proposal
    merge_mode: auto
    impl_paths: []
    condition: null
    depends_on: [S1]
    note: "未估點。Ready 前的設計收斂：共享結果型別、具 SHA 的呼叫端盤點、切換順序，以及真實入口失敗時呼叫端不再報成功。舊的 () => Promise<void> 轉型仍可編譯，不算做完。"
    tasks:
      - id: S2.1
        text: 把呼叫端切換與失敗驗收寫進交付承諾，不只測 producer
        requirements: [R1]
        done: false
destinations: []
verdicts:
  - scope: all
    step: review
    status: CONDITIONAL
    condition: "Ready 前必須補齊可編譯的共享結果型別、具 SHA 的呼叫端盤點、切換責任，以及真實入口失敗時呼叫端不再報成功的驗收。只有 producer 的假 SDK 測試不够。"
    sha: 4154ab84be4e61de3c58cf8c20d5adeed20ff98f
    reviewer: skills/review-runner
    date: 2026-12-07
    src: "mesh:e77f3704-7731-59f9-8fb3-54793cbe4d7a"
    summary: "Proposal 方向成立，尚不能直接開發。呼叫端契約未成為完整交付承諾。"
---

# LIBS-SPEC-002 · 追蹤送不出去時，呼叫端不能再把這次關閉當成成功

狀態：Proposal。skills/review-runner 對 4154ab84be4e61de3c58cf8c20d5adeed20ff98f 回 review: CONDITIONAL。尚未 Ready，沒有故事點。

位置：仍放 `docs/specs`。`.gitignore` 不再忽略 `docs/specs/`，其餘 `docs/` 維持不進 Git。理由：規格要能推上去審；把整份文件目錄都放進來沒有必要。

## 還沒定的

calo-voice 的呼叫端不在這台機器，#791 說的「呼叫端日誌仍報成功」只依該 PR 正文，還沒在程式裡核到。型別的欄位名留到實作，不在這裡鎖死。
