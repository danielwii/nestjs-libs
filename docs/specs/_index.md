# Spec Index

> Single Source of Truth for `nestjs-libs` TPDD specifications.

- **Next ID**: `LIBS-SPEC-004`
- **Prefix**: `LIBS-SPEC`

| ID | Name | Keywords | Status | Efforts | Depends on | Serves | Spec |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIBS-SPEC-002 | 追蹤送不出去時，呼叫端不能再把這次關閉當成成功 | otel, flush, langfuse, shutdown, export error, __otelFlush | Ready · P1 核心 0/1 | 0 / 2（S1.1 為 2。對照：nestjs-libs 沒有已估過的舊任務。不是 1，因為要加結果型別和真實匯出失敗測試。不是 3，因為未聽埠已證明 shutdown 會拋出且被吞掉。） | CALO-SPEC-101 (只承接它已記錄的已知問題：失敗不能看起來像成功。5 秒上限仍歸 calo-voice，不在本規格。)（已合） | nestjs-libs 的追蹤關閉契約。calo-voice 已在 STG 使用這份函式；匯出失敗必須讓呼叫端看得出來。 | [2026-12-07-libs-spec-002-otel-flush-export-error.tpdd.md](2026-12-07-libs-spec-002-otel-flush-export-error.tpdd.md) |
| LIBS-SPEC-003 | Sentry 錯誤上報框架契約：全入口約定捕獲、零配置元數據、退出必刷出與真回執連通探針 | sentry, error-reporting, convention-over-configuration, flush, sentry-debug, afterSendEvent, task-registry, lifecycle, any-exception-filter | Accepting · P1 核心 2/2 | 4 / 4（S1（2 點）＋S2（2 點）共 4 點。對照 LIBS-SPEC-002（單模組 flush 契約＋本地實線測試為 2 點）：S1 建立共享 sentry-runtime 模組（RxJS 分桶節流、std URL 校驗、單一進程錯誤接管入口、精確 eventId/beforeSend 探針追蹤）、重構 instrument.ts 無條件啟動決策入口與 /sentry-debug 真回執探針及 Bun.serve 實線／子程序測試（2 點）；S2 將 AnyExceptionFilter 漏報分支與 user.id、TaskRegistryService 與 lifecycle.ts 全 6 處崩潰／關閉出口統一接入有界退出 flush 與重複異常／多路徑退出回歸測試（2 點）。） | — | 所有基於 nestjs-libs 建構之服務（Unee、Calo、mai-mcp 及未來專案）的開箱即用 Sentry 錯誤上報與端到端可驗收契約。 | [2026-12-18-libs-spec-003-sentry-framework-reporting.tpdd.md](2026-12-18-libs-spec-003-sentry-framework-reporting.tpdd.md) |
| LIBS-SPEC-004 | Oops 錯誤多語言兩層契約與 modx i18n 插件重構：無源語假設、有限錯誤碼集合、靜態目錄優先與內容指紋快取 | i18n, oops, modx, error-localization, default-target-locale, source-hash, async-cache-dedupe, any-exception-filter | Proposal · Design convergence · P1 核心 0/2 · P2 核心 0/1 | 0 / 13（單一透明初估（Fibonacci）：P1 = 8 點（S1 = 3 [S1.1:1, S1.2:2]；S2 = 5 [S2.1:2, S2.2:3]），P2 = 5 點（S3 = 3 [S3.1:3]；S4 = 2 [S4.1:2]），全規格合計 13 點。對標 nestjs-libs#156（Fetch Headers＋測試約 2 點）與 modx#28（i18n addon 改版約 3–5 點）；最大不確定性為 S3/S4 線上 DB 歷史列與 Unee 巢狀回傳遷移；待架構席 e81e1c97 缺口複核放行後連同推導依據正式報 Daniel 確認。） | CALO-SPEC-122 (S0 (@app/utils/locale))（Draft (#1066 @13bca6e1)） | 所有基於 nestjs-libs（Oops 錯誤架構）與 modx i18n 插件建構的服務（Calo、Unee 與未來專案），消除跨倉源語種衝突、漏翻、掛庫漏原文與跨請求串句。 | [2026-12-21-libs-spec-004-oops-i18n-error-localization.tpdd.md](2026-12-21-libs-spec-004-oops-i18n-error-localization.tpdd.md) |
