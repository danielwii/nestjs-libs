import { SysEnv } from '@app/env';

/**
 * Checks whether any AWS credential chain environment variable (EKS Pod Identity,
 * ECS container credentials, or IRSA web identity token) is set to a non-blank value.
 */
export function hasAwsCredentialChainEnv(): boolean {
  return (
    (process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim().length ?? 0) > 0 ||
    (process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim().length ?? 0) > 0 ||
    (process.env.AWS_WEB_IDENTITY_TOKEN_FILE?.trim().length ?? 0) > 0
  );
}

/**
 * Single source of truth for whether AWS Bedrock credentials are configured via any supported mode:
 * 1. SysEnv.AI_BEDROCK_API_KEY
 * 2. AWS_BEARER_TOKEN_BEDROCK
 * 3. AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY
 * 4. AWS credential chain (EKS Pod Identity / IRSA / ECS)
 */
export function isBedrockConfigured(): boolean {
  return (
    !!SysEnv.AI_BEDROCK_API_KEY ||
    !!process.env.AWS_BEARER_TOKEN_BEDROCK ||
    (!!process.env.AWS_ACCESS_KEY_ID && !!process.env.AWS_SECRET_ACCESS_KEY) ||
    hasAwsCredentialChainEnv()
  );
}
