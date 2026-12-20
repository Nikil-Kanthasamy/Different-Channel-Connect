export interface OAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function getGoogleOAuthConfig(env: NodeJS.ProcessEnv = process.env): OAuthProviderConfig | undefined {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI } = env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) return undefined;
  return {
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    redirectUri: GOOGLE_REDIRECT_URI,
  };
}

export function getMicrosoftOAuthConfig(env: NodeJS.ProcessEnv = process.env): OAuthProviderConfig | undefined {
  const { MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, MICROSOFT_REDIRECT_URI } = env;
  if (!MICROSOFT_CLIENT_ID || !MICROSOFT_CLIENT_SECRET || !MICROSOFT_REDIRECT_URI) return undefined;
  return {
    clientId: MICROSOFT_CLIENT_ID,
    clientSecret: MICROSOFT_CLIENT_SECRET,
    redirectUri: MICROSOFT_REDIRECT_URI,
  };
}

export function emailOAuthReadiness(env: NodeJS.ProcessEnv = process.env) {
  return {
    gmail: Boolean(getGoogleOAuthConfig(env)),
    outlook: Boolean(getMicrosoftOAuthConfig(env)),
  };
}
