# Spec Index

> Single Source of Truth for `nestjs-libs` TPDD specifications.

- **Next ID**: `LIBS-SPEC-004`
- **Prefix**: `LIBS-SPEC`

| ID | Name | Keywords | Status | Efforts | Depends on | Serves | Spec |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIBS-SPEC-002 | 追蹤送不出去時，呼叫端不能再把這次關閉當成成功 | otel, flush, langfuse, shutdown, export error, __otelFlush | Ready · P1 核心 0/1 | 0 / 2（S1.1 為 2。對照：nestjs-libs 沒有已估過的舊任務。不是 1，因為要加結果型別和真實匯出失敗測試。不是 3，因為未聽埠已證明 shutdown 會拋出且被吞掉。） | CALO-SPEC-101 (只承接它已記錄的已知問題：失敗不能看起來像成功。5 秒上限仍歸 calo-voice，不在本規格。)（已合） | nestjs-libs 的追蹤關閉契約。calo-voice 已在 STG 使用這份函式；匯出失敗必須讓呼叫端看得出來。 | [2026-12-07-libs-spec-002-otel-flush-export-error.tpdd.md](2026-12-07-libs-spec-002-otel-flush-export-error.tpdd.md) |
| LIBS-SPEC-003 | Sentry 錯誤上報框架契約：全入口約定捕獲、零配置元數據、退出必刷出與真回執連通探針 | sentry, error-reporting, convention-over-configuration, flush, sentry-debug, afterSendEvent, task-registry, lifecycle, any-exception-filter | Proposal · Design convergence · P1 核心 0/2 | 0 / 4（S1（2 點）＋S2（2 點）共 4 點。對照 LIBS-SPEC-002（單模組 flush 契約＋本地實線測試為 2 點）：S1 建立共享 sentry-runtime 模組（RxJS 分桶節流、std URL 校驗、精確 eventId/beforeSend 探針追蹤）、重構 instrument.ts 無條件啟動決策入口與 /sentry-debug 真回執探針及 Bun.serve 實線／子程序測試（2 點，不確定性：@sentry/bun 11.27 在不同 Bun 版本下的 429 鎖窗與 beforeSend 掛鉤行為、已由倉外 SDK 實讀收斂，主要成本在實線子程序驗證）；S2 將 AnyExceptionFilter 漏報分支與 user.id、TaskRegistryService 與 lifecycle.ts 全 6 處崩潰／關閉出口統一接入有界退出 flush 與重複異常回歸測試（2 點，不確定性：@sentry/bun OnUncaughtException 首次鎖門對測試分離之影響，主要成本在多支 Bun 子程序生命週期測試）。） | — | 所有基於 nestjs-libs 建構之服務（Unee、Calo、mai-mcp 及未來專案）的開箱即用 Sentry 錯誤上報與端到端可驗收契約。 | [2026-12-18-libs-spec-003-sentry-framework-reporting.tpdd.md](2026-12-18-libs-spec-003-sentry-framework-reporting.tpdd.md) |
