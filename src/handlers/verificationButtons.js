import { MessageFlags } from 'discord.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { createWebVerificationSession } from '../services/webVerificationService.js';
import { logger } from '../utils/logger.js';
import { InteractionHelper } from '../utils/interactionHelper.js';

export async function handleVerificationButton(interaction, client) {
  try {
    await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    if (!interaction.guild) {
      return InteractionHelper.safeEditReply(interaction, { content: 'This button can only be used in a server.' });
    }

    const config = await getGuildConfig(client, interaction.guild.id);
    if (!config?.verification?.web?.enabled) {
      return InteractionHelper.safeEditReply(interaction, {
        content: 'This older verification panel is no longer active. Ask a server administrator to run /verify-auto-setup.',
      });
    }

    const member = await interaction.guild.members.fetch(interaction.user.id);
    const verifiedRoleId = config.verification.verifiedRoleId || config.verification.roleId;
    if (verifiedRoleId && member.roles.cache.has(verifiedRoleId)) {
      return InteractionHelper.safeEditReply(interaction, { content: 'You are already verified.' });
    }

    const session = await createWebVerificationSession(client, interaction.guild.id, interaction.user.id);
    let dmSent = false;
    try {
      await interaction.user.send({
        content: 'Your personal BoberBot verification link for **' + interaction.guild.name + '**:\n' + session.url + '\nComplete the Cloudflare check, then enter the code sent here.',
        allowedMentions: { parse: [] },
      });
      dmSent = true;
    } catch (error) {
      logger.info('Could not send verification link from legacy button', {
        guildId: interaction.guild.id, userId: interaction.user.id, reason: error.message,
      });
    }
    return InteractionHelper.safeEditReply(interaction, {
      content: dmSent ? 'I sent your personal verification link in a Discord DM.' : 'I could not DM you. Open this personal link in your browser:\n' + session.url,
    });
  } catch (error) {
    logger.error('Error in legacy verification button handler', {
      error: error.message, guildId: interaction.guild?.id, userId: interaction.user.id,
    });
    return InteractionHelper.safeEditReply(interaction, {
      content: 'I could not start web verification. Please contact a server administrator.',
    });
  }
}

export default {
  customId: 'verify_user',
  execute: handleVerificationButton,
};
