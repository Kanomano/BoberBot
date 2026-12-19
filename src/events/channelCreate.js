import { Events } from 'discord.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.ChannelCreate,
  once: false,
  async execute(channel, client) {
    if (!channel.guild || !channel.permissionOverwrites?.edit) return;
    try {
      const config = await getGuildConfig(client, channel.guild.id);
      const verification = config?.verification;
      if (!verification?.enabled || verification.mode !== 'web' || channel.id === verification.channelId || !verification.unverifiedRoleId) return;

      await channel.permissionOverwrites.edit(verification.unverifiedRoleId, {
        ViewChannel: false,
      }, {
        reason: 'BoberBot: restrict new channels until web verification is complete',
      });
    } catch (error) {
      logger.warn('Could not apply web verification restrictions to a new channel', {
        guildId: channel.guild.id,
        channelId: channel.id,
        error: error.message,
      });
    }
  },
};
