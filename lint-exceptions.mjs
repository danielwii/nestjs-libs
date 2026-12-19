const identifiers = [
  'BusinessException',
  'FatalException',
  'OopsException',
  'BusinessErrorCode',
  'extractBusinessError',
  'businessErrorMiddleware',
];

export const restrictedImports = {
  paths: [
    {
      name: '@app/contract/exceptions',
      importNames: identifiers,
      message: 'The V1 exception model is retired. Import OopsError, Oops, or OopsCode.',
    },
    {
      name: '@/common/exceptions',
      importNames: identifiers,
      message: 'The V1 exception model is retired. Import canonical Oops symbols.',
    },
  ],
  patterns: [
    {
      group: [
        '**/business-exception',
        '**/business-exception/**',
        '**/business.exception',
        '**/business.exception/**',
        '**/business.error-codes',
        '**/business.error-codes/**',
        '**/fatal-exception',
        '**/fatal-exception/**',
        '**/fatal.exception',
        '**/fatal.exception/**',
        '**/oops-exception',
        '**/oops-exception/**',
        '**/oops.exception',
        '**/oops.exception/**',
        '**/business-error-codes',
        '**/business-error-codes/**',
        '**/business-error-middleware',
        '**/business-error-middleware/**',
        '**/business.error-middleware',
        '**/business.error-middleware/**',
      ],
      message: 'The V1 exception module is retired with no compatibility import path.',
    },
  ],
};
export const retiredIdentifier = {
  selector: 'Identifier[name=/^(' + identifiers.join('|') + ')$/]',
  message: 'The V1 exception identifier is retired. Use the canonical Oops model with no compatibility alias.',
};

// Oxlint has no built-in no-restricted-syntax rule.
export default {
  meta: { name: 'libs' },
  rules: {
    'no-retired-exceptions': {
      create(context) {
        return {
          [retiredIdentifier.selector](node) {
            context.report({ node, message: retiredIdentifier.message });
          },
        };
      },
    },
  },
};
