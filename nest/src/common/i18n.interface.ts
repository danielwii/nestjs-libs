import { z } from 'zod';

/**
 * 私有不可變之「禁止按錯誤碼讀寫動態快取」鍵清單（不對外匯出可變 Set，消除雙頭權威）。
 * 涵蓋同碼異文共用鍵：
 * - errors.0x0101GN01 (Oops.Validation)
 * - errors.0x0101GN02 (Oops.Block.NotFound)
 * - errors.0x0101VALIDATION_ERROR (gRPC 歷史校驗碼)
 * - errors.0x0305AI04 (oops.ts: length / content-filter / error 同碼異文)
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
 * 1) 本函式只判「框架是否禁止」，絕不授予表外未知鍵補譯資格（服務端仍必須先過 staticCatalogKeys.has(key)）。
 * 2) 僅控制 L2/L3/L4 動態快取／併發合併／LLM 補譯與寫庫，絕不阻擋 L1 已核准靜態目錄查詢。
 */
export function isCodeCacheableErrorKey(key: string): boolean {
  return !NON_CODE_CACHEABLE_ERROR_KEYS.has(key);
}

/**
 * 系統未知 500 錯誤兜底之內部穩定翻譯鍵（對應 UNKNOWN_ERROR_PUBLIC_MESSAGE）。
 * 僅作翻譯鍵使用，非新增 wire code（HTTP 保持 500 + { statusCode, message }，
 * GraphQL 保持 code=0x0405 / httpStatus=500）。
 */
export const UNKNOWN_ERROR_I18N_KEY = 'errors.0x0405GN99';

/**
 * ErrorTranslationRequest 的唯一權威契約（Schema 與型別單一來源）。
 * - key / sourceMessage：必填非空白字串；缺省、空字串或純空白皆拒收。
 * - targetLanguage：可選／可空；缺省或 null 表示無可用語言信號，由翻譯服務回退 defaultTargetLocale。
 * - cacheableByCode：可選收緊提示，僅控制 L2/L3/L4 動態補譯快取（不擋 L1 核准靜態目錄）；
 *   缺省表示不額外收緊；false 禁止按碼動態快取；true 絕不可推翻表外拒絕或框架禁令。
 */
export const errorTranslationRequestSchema = z.object({
  /** 穩定錯誤鍵，接受任意非空 `errors.<combinedCode>` 或 UNKNOWN_ERROR_I18N_KEY（不做 8 位長度拒收）。 */
  key: z.string().trim().min(1),
  /** 呼叫點提供之非空白可展示原文（不假設為中文或英文）。 */
  sourceMessage: z.string().trim().min(1),
  /** 請求端語言標籤（原始 HTTP/GraphQL 標頭或 request.user.preferredLocale）。 */
  targetLanguage: z.string().nullish(),
  cacheableByCode: z.boolean().optional(),
});

export type ErrorTranslationRequest = z.infer<typeof errorTranslationRequestSchema>;

/**
 * AnyExceptionFilter 使用的翻譯接口。目錄儲存及寫入由翻譯服務負責。
 * 遷移說明：已移除 Prisma delegate 要求（反向賦值 TS2741、讀 .prisma TS2339；五倉已核無讀者）。
 */
export interface II18nService {
  /**
   * 讀取指定目標語之訊息結構。
   * 注意：不承諾所有既有舊實作皆為平面表（例：unee-server 回傳巢狀物件）。
   */
  getMessagesByLocale(locale: string): Promise<Record<string, unknown>>;

  /**
   * 無源語假設、無直返捷徑之錯誤文案翻譯主入口。
   * 任何異常（DB 斷線、LLM 失敗、逾時）皆 fail-soft 回傳 sourceMessage，絕不二次拋錯。
   */
  translateErrorMessage(options: ErrorTranslationRequest): Promise<string>;
}
