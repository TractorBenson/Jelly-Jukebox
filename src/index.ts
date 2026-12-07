import { Client, Events, GatewayIntentBits, Routes } from 'discord.js';
import { discordConfig, jellyfinConfig } from './config.js';
import { Jellyfin } from './jellyfin.js';
import { commands, installMusicHandlers } from './commands.js';

async function main() {
  const jellyfin = new Jellyfin(jellyfinConfig());
  await jellyfin.connect();
  console.info('Connected to the configured Jellyfin music library.');
  if (process.argv.includes('--check-jellyfin')) return;

  const config = discordConfig();
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  const stopMusic = installMusicHandlers(client, config, jellyfin);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopMusic();
    void client.destroy().catch(() => console.warn('Could not close the Discord Gateway connection.'));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  client.on(Events.Error, () => console.warn('Discord Gateway reported an error.'));
  client.once(Events.ClientReady, async (readyClient) => {
    try {
      if (readyClient.application.id !== config.applicationId || !readyClient.guilds.cache.has(config.guildId)) {
        console.error('Check DISCORD_APPLICATION_ID and install the bot in DISCORD_GUILD_ID.');
        process.exitCode = 1;
        shutdown();
        return;
      }
      await readyClient.rest.put(Routes.applicationGuildCommands(config.applicationId, config.guildId), { body: commands });
      console.info('Discord music commands registered and ready.');
    } catch (error) {
      const status = typeof error === 'object' && error && 'status' in error ? error.status : undefined;
      console.error('Discord command registration failed.', typeof status === 'number' ? `HTTP ${status}` : '');
      process.exitCode = 1;
      shutdown();
    }
  });

  try {
    await client.login(config.token);
  } catch {
    shutdown();
    throw new Error('Could not sign in to Discord. Check the bot token and network access.');
  }
}

void main().catch((error: unknown) => {
  // Configuration and connectivity should be actionable without logging upstream response bodies.
  if (error instanceof SyntaxError) console.error('Jellyfin did not return valid API JSON.');
  else console.error(error instanceof Error ? error.message : 'Music Bot startup failed.');
  process.exitCode = 1;
});
