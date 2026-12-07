function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

function snowflake(name: string, value = required(name)): string {
  if (!/^\d{17,20}$/.test(value)) throw new Error(`Invalid Discord ID in ${name}.`);
  return value;
}

export function discordConfig() {
  const botsRole = process.env.DISCORD_BOTS_ROLE_ID?.trim();
  return {
    applicationId: snowflake('DISCORD_APPLICATION_ID'),
    guildId: snowflake('DISCORD_GUILD_ID'),
    roleId: snowflake('DISCORD_DJ_ROLE_ID'),
    botsRoleId: botsRole ? snowflake('DISCORD_BOTS_ROLE_ID', botsRole) : undefined,
    token: required('DISCORD_BOT_TOKEN'),
  };
}

export function jellyfinConfig() {
  const address = URL.parse(required('JELLYFIN_URL'));
  if (!address || !['http:', 'https:'].includes(address.protocol)
    || address.username || address.password || address.search || address.hash) {
    throw new Error('JELLYFIN_URL must be an HTTP(S) base URL without credentials or query parameters.');
  }
  if (!address.pathname.endsWith('/')) address.pathname += '/';

  const token = required('JELLYFIN_ACCESS_TOKEN');
  if (!/^[a-z0-9]+$/i.test(token)) throw new Error('Invalid JELLYFIN_ACCESS_TOKEN.');
  const guildId = snowflake('DISCORD_GUILD_ID');
  return { address, token, library: required('JELLYFIN_LIBRARY'), deviceId: `discord-music-${guildId}` };
}
