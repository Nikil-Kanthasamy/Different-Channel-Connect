export function isWhatsAppProviderConfigured(
  env: NodeJS.ProcessEnv,
  credentialEncryptionConfigured: boolean,
): boolean {
  return Boolean(
    /^v\\d+\\.\\d+$/.test(env.WHATSAPP_GRAPH_API_VERSION || "") &&
    env.META_APP_SECRET?.trim() &&
    env.WHATSAPP_WEBHOOK_VERIFY_TOKEN?.trim() &&
    credentialEncryptionConfigured &&
    env.API_BASE_URL?.startsWith("https://")
  );
}
