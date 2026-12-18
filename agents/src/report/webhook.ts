/** Hosts a Discord webhook may live on; anything else would send the report somewhere else. */
export const DISCORD_HOSTS: readonly string[] = [
  "discord.com",
  "discordapp.com",
  "ptb.discord.com",
  "canary.discord.com",
];

/**
 * Why `url` is not a Discord webhook (https, a Discord host, the default port and an
 * `/api/webhooks/` path), or undefined when it is. Never echoes the URL: it holds a token.
 */
export function discordWebhookProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "not a URL";
  }
  if (parsed.protocol !== "https:") return "not https";
  if (parsed.username !== "" || parsed.password !== "") return "has a user name or password";
  if (parsed.port !== "") return "names a port";
  if (!DISCORD_HOSTS.includes(parsed.hostname.toLowerCase())) return "not a Discord host";
  if (!/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/.test(parsed.pathname))
    return "not a /api/webhooks/<id>/<token> path";
  return undefined;
}
