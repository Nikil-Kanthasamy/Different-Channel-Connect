export interface LinkedInProfile {
  id: string;
  name?: string;
  email?: string;
}

function apiVersion(value: string): string {
  if (!/^\d{6}$/.test(value)) throw new Error("LINKEDIN_API_VERSION must use YYYYMM format");
  return value;
}

async function responseError(response: Response): Promise<string> {
  const body = await response.text();
  try {
    const parsed = JSON.parse(body) as { message?: string; error_description?: string };
    return parsed.message ?? parsed.error_description ?? body.slice(0, 300);
  } catch {
    return body.slice(0, 300);
  }
}

/** Fetches the authenticated member identity using LinkedIn OpenID Connect. */
export async function getLinkedInProfile(accessToken: string, fetcher: typeof fetch = fetch): Promise<LinkedInProfile> {
  if (!accessToken.trim()) throw new Error("LinkedIn access token is required");
  const response = await fetcher("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: "Bearer " + accessToken },
    redirect: "error",
  });
  if (!response.ok) throw new Error("LinkedIn profile lookup failed (" + response.status + "): " + await responseError(response));
  const profile = await response.json() as { sub?: string; name?: string; email?: string };
  if (!profile.sub || !/^[A-Za-z0-9_-]{3,200}$/.test(profile.sub)) throw new Error("LinkedIn profile response did not include a valid member ID");
  return { id: profile.sub, name: profile.name, email: profile.email };
}

/** Publishes a text-only member post. Requires the self-service w_member_social permission. */
export async function createLinkedInMemberPost(input: {
  accessToken: string;
  memberId: string;
  text: string;
  version: string;
}, fetcher: typeof fetch = fetch): Promise<{ postId: string; acceptedAt: Date }> {
  if (!input.accessToken.trim()) throw new Error("LinkedIn access token is not configured");
  if (!/^[A-Za-z0-9_-]{3,200}$/.test(input.memberId)) throw new Error("LinkedIn member ID is invalid");
  if (!input.text.trim() || input.text.length > 3000) throw new Error("LinkedIn post text must contain between 1 and 3000 characters");
  const version = apiVersion(input.version);
  const response = await fetcher("https://api.linkedin.com/rest/posts", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + input.accessToken,
      "Content-Type": "application/json",
      "LinkedIn-Version": version,
      "X-Restli-Protocol-Version": "2.0.0",
    },
    redirect: "error",
    body: JSON.stringify({
      author: "urn:li:person:" + input.memberId,
      commentary: input.text,
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    }),
  });
  if (!response.ok) throw new Error("LinkedIn post failed (" + response.status + "): " + await responseError(response));
  const postId = response.headers.get("x-restli-id");
  if (!postId) throw new Error("LinkedIn accepted the post but did not return an x-restli-id");
  return { postId, acceptedAt: new Date() };
}
