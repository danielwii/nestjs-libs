/** AnyExceptionFilter 使用的翻译接口。目录存储及写入由翻译服务负责。 */
export interface II18nService {
  /** 服务错误文案的源语言，与默认显示语言、请求语言相互独立。旧实现可在内部声明。 */
  readonly errorSourceLocale?: string;

  getMessagesByLocale(locale: string): Promise<Record<string, unknown>>;

  /**
   * key 是稳定的错误键（如 errors.0x0401GN09），sourceMessage 是可直接展示的原文。
   * 服务负责解析 targetLanguage（缺省时用默认显示语言）、查目录和翻译。
   * 框架通用错误可能有不同语言的原文，存在产品目录时优先使用对应文案。
   * 翻译失败则返回原文。
   */
  translateErrorMessage(options: {
    key: string;
    sourceMessage: string;
    targetLanguage?: string | null;
  }): Promise<string>;
}
