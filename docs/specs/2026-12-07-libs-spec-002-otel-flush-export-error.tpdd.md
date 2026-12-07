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
status: Ready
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
  note: "S1.1 為 2。對照：nestjs-libs 沒有已估過的舊任務。不是 1，因為要加結果型別和真實匯出失敗測試。不是 3，因為未聽埠已證明 shutdown 會拋出且被吞掉。尚未 Ready。"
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
    In-Scope: nestjs-libs instrument.ts 的 flush 結果契約，含舊 __otelFlush 的相容與退出。
    Out-of-Scope: 各呼叫端倉庫的切換。那些改動由下游 Task 承接，不在本規格許諾。calo-voice 的 5 秒 flush 上限（CALO-SPEC-101）也不在這裡。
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
  支援的取得方式是匯出函式，不是把 globalThis 轉成 () => Promise<void>。
  export type OtelFlushResult = { readonly ok: true } | { readonly ok: false; readonly reason: string }
  export function flushOtel(): Promise<OtelFlushResult>
  支援的取得方式是 import flushOtel。把 globalThis 編成 () => Promise<void> 仍可編譯，所以不是支援的取得方式。
  呼叫端改 import、並只在 result.ok 為 true 時走成功分支，不由本規格交付。見下游依賴表。
  失敗時仍寫一條帶 reason 的錯誤日誌。ok: true 只表示 sdk.shutdown() 沒有拋出，不表示 Langfuse 或 OTLP 已送達。
architecture_review:
  readers_writers:
    - target: "instrument.ts shutdown / __otelFlush"
      role: writer
      impact: "失敗不再被吞成成功結束"
    - target: "呼叫端把 __otelFlush 編成 () => Promise<void> 的地方"
      role: reader
      impact: "呼叫端改看結果不在本規格。下游依賴表列出位置與 Task。"
  notes: |
    - 判斷和動手分開：這個函式只報告這次關閉送出沒有；呼叫端決定退出碼。
    - 失敗路徑要留下原因。現有錯誤日誌保留，但不能代替呼叫端看得到的失敗。
phases:
  - id: P1
    goal: "匯出失敗時，libs 的 flush 結果是失敗，不再以成功結束"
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
    check: "測試呼叫 flushOtel()，不呼叫別的入口。假的 sdk.shutdown() 拋出時，結果是失敗。把失敗改回成功結束，這條必須變紅。"
  - id: T2
    covers: [M1]
    slice: S1
    negative: false
    check: "測試呼叫 flushOtel()。假的 sdk.shutdown() 正常結束時，結果是成功。"
  - id: T3
    covers: [M1]
    slice: S1
    negative: true
    check: "測試呼叫 flushOtel()。失敗那次仍寫出含 reason 的錯誤日誌。拿掉這條日誌，測試必須變紅。"
  - id: T4
    covers: [M1]
    slice: S1
    negative: true
    check: "測試呼叫 flushOtel()。OTLP 指到 127.0.0.1 上沒有程序聽的埠，產生並結束一個 span。結果是失敗。把這次失敗改成成功，測試必須變紅。這不是假的 shutdown。"
  - id: T5
    covers: [M1]
    slice: S1
    negative: true
    check: "__otelFlush 就是 flushOtel。同一輪 shutdown 拋出時，兩個入口的結果都是失敗，而且 reason 相同。讓其中一個仍成功結束，這條必須變紅。"
slices:
  - id: S1
    phase: P1
    kind: core
    stage: Ready
    merge_mode: auto
    impl_paths: ["instrument.ts"]
    condition: null
    depends_on: []
    note: "2 點。只覆蓋 libs 的結果契約。呼叫端切換不在本規格。"
    tasks:
      - id: S1.1
        text: 讓 __otelFlush 的失敗結果與成功結果不同，並保留失敗日誌
        points: 2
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
  - scope: all
    step: review
    status: CONDITIONAL
    condition: "Ready 前必須補齊共享結果的取得方式、具 SHA 的完整呼叫端盤點，以及真實入口失敗時呼叫端不再報成功的驗收。S2 只記錄缺口還不夠。"
    sha: c48511f337c59daaa53d8f7ad485bdb376bb43d2
    reviewer: skills/review-runner
    date: 2026-12-07
    src: "mesh:a52c3d44-b5f3-59ae-917d-bc6be372316f"
    summary: "維持 CONDITIONAL。S2 記錄了缺口，尚未完成呼叫端契約與驗收。"
  - scope: all
    step: review
    status: CONDITIONAL
    condition: "測試要寫明從 flushOtel 進入，並與舊 global 共用結果。這不是跨倉交付。"
    sha: 19da29e4babdf7e271934bd46da995a9b7dd6a6b
    reviewer: skills/review-runner
    date: 2026-12-07
    src: "mesh:27eec9b7-34e7-4f1b-b0a9-b02972db0f93"
    summary: "維持 CONDITIONAL。沒有新的架構發現。入口驗收尚未寫明。"
  - scope: all
    step: review
    status: PASS
    condition: null
    sha: 1cbb374942147552b3bfb105aae8668f0246f60c
    reviewer: skills/review-runner
    date: 2026-12-07
    src: "mesh:67d4e8c9-f2e6-4338-be52-738dbedd0265"
    summary: "PASS。T1 到 T5 已寫明入口。這張 PASS 不是 Ready，測試還沒跑。"
  - scope: all
    step: review
    status: PASS
    condition: null
    sha: bde62c102a877077fcd795847bc0c516a31bb969
    reviewer: skills/review-runner
    date: 2026-12-07
    src: "mesh:4e7e5863-329b-4bb3-b2d7-206933abceb4"
    summary: "PASS。現狀事實表已在。這張 PASS 本身不是 Ready。"
---

# LIBS-SPEC-002 · 追蹤送不出去時，呼叫端不能再把這次關閉當成成功

狀態：Proposal。skills/review-runner 對 1cbb374942147552b3bfb105aae8668f0246f60c 回 review: PASS。審查寫明這張 PASS 不是 Ready。S1.1 估 2 點。尚未 Ready。

## 現狀事實

| 事實 | 位置 | 基線 | probe |
| --- | --- | --- | --- |
| shutdown 拋出後仍讓呼叫成功結束 | instrument.ts#shutdown failed | origin/main a2752b0b047389a64cc8eff34ec86f6953fa0517 | 127.0.0.1:9 連線被拒，__otelFlush 仍 resolved，8598 毫秒 |
| 同一個函式寫入 global | instrument.ts#__otelFlush | origin/main a2752b0b047389a64cc8eff34ec86f6953fa0517 | 同上 |

## 需求條目

<!-- spec-header:tables begin (generated: spec_header.py tables --write) -->

| Phase | Goal | Not in phase | Points | Status |
| --- | --- | --- | --- | --- |
| P1 | 匯出失敗時，libs 的 flush 結果是失敗，不再以成功結束 | calo-voice 的 5 秒上限 | 2 | planned |

| ID | 需求 | Level | State／Phase | Revisit／Reason | 出處 | 誰做 | 場景 | 為什麼 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | sdk.shutdown() 失敗時，__otelFlush 不得以成功結束 | Must | phase P1 | — | calo-contract #791；本機 instrument.ts 與 calo-agents chat-run.command.ts | code | STG Langfuse 返回錯誤或網路中斷，程序要關閉並送出尚未匯出的 span | 現在 Promise 會成功結束，成功路徑接著就退出，事後看不出這批 trace 沒送出 |

<!-- spec-header:tables end -->

## 判斷

shutdown 拋出，結果是失敗，並寫一條帶 reason 的錯誤日誌。shutdown 沒有拋出，結果是成功。成功只表示這次呼叫沒有拋出，不表示 Langfuse 或 OTLP 已送達。

舊的 __otelFlush 仍指到同一個函式。把它編成 () => Promise<void> 還能編譯，但那不是支援的取得方式。拿掉這個 global 要等下游 Task 都改完，不在本規格。

## 去向

呼叫端切換不在本規格。去向是 CALO-VOICE-OTEL-FLUSH-CALLER 與 CALO-AGENTS-OTEL-FLUSH-CALLER。calo-agents-bump 還沒有 Task ID。

## 為什麼沒有 S2

S2 不留在本規格。本規格不能替別的倉庫許諾改動。呼叫端切換由各倉自己的 Task 承接。

## 下游依賴

以下是讀到的呼叫，不是本規格要改的地方。搜尋命令是 rg __otelFlush，排除 node_modules 與 md。SHA 是當時的工作樹或 GitHub 提交，不是各倉庫的 origin/main。沒有 Task ID 的，不在這裡編。本規格不改這些呼叫。

- calo-voice，MeetMissionAI/calo-voice dev 7a06a27d3b3b02e655844918aa35c902c4980cf3，src/otel-flush.ts:31 與 :35。Task CALO-VOICE-OTEL-FLUSH-CALLER，BLOCKED，等 libs 新版。負責人 calo/voice-designer。
- calo-agents 本機 dev 8228f58a9824fa9ad5aa917da64ecf50aec500ad：chat-run.command.ts:402 與 :411，context-run.command.ts:102，context-harness.command.ts:135，root-harness.command.ts:75，turn-run.command.ts:92。libs/instrument.ts:382 只是寫入，不是命令呼叫。Task CALO-AGENTS-OTEL-FLUSH-CALLER，BLOCKED，calo/designer 持有。行號是這台工作樹的，不是 origin/dev。
- calo-agents-bump chore/bump-libs-contract 9782c06bff643361b41c36f05c1b8ed742d121de：chat-run.command.ts:454 與 :463，libs/instrument.ts:382。Task 未開。
- calo-server dev 7d2b830bf42343a20d6b70fd5bf756f910fd8874：只在 libs/instrument.ts:382 寫入 __otelFlush，沒有命令呼叫端。這是 libs 副本，不是下游切換。
- calo-server-grpc-boundary fix/grpc-microservice-boundary 7df0242e5e61a43155fbbd9ef7fcad44a857324d：同樣只在 libs/instrument.ts:382 寫入，沒有命令呼叫端。

位置：仍放 `docs/specs`。`.gitignore` 不再忽略 `docs/specs/`，其餘 `docs/` 維持不進 Git。理由：規格要能推上去審；把整份文件目錄都放進來沒有必要。

## 真實 exporter 失敗怎麼驗

修正前的紅燈已在本機跑過，不是 STG。程式與 origin/main a2752b0b047389a64cc8eff34ec86f6953fa0517 的 instrument.ts 相同。OTLP 指到 http://127.0.0.1:9/v1/traces，該埠連線被拒。產生並結束 span red-baseline，traceId ae831c7104cd91b41ebce3c8f1770bb0。匯出器收到這個 span，重試超過剩餘時間，shutdown 記 shutdown failed: connect ECONNREFUSED 127.0.0.1:9。__otelFlush 仍 resolved，耗時 8598 毫秒，沒有拋出。所以現況是匯出失敗，__otelFlush 仍 resolved。這是修正前的紅燈，不是修正後的通過結果。本規格只保證 libs 的返回結果能區分這次失敗。呼叫端是否改看結果，由下游 Task 驗。

## 還沒定的

欄位名已在 design 寫成 ok 與 reason。calo-agents-bump 的呼叫端 Task 還沒有 ID。
