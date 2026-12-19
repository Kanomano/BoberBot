import { MessageFlags } from 'discord.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getVerificationWebSettings, createWebVerificationSession } from '../services/webVerificationService.js';
import { successEmbed } from '../utils/embeds.js';
import { verifyUser } from '../services/verificationService.js';
import { handleInteractionError } from '../utils/errorHandler.js';
import { logger } from '../utils/logger.js';
import { InteractionHelper } from '../utils/interactionHelper.js';

export async function handleVerificationButton(interaction, client) {
  try {
    await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    if (!interaction.guild) {
      return InteractionHelper.safeEditReply(interaction, { content: 'This button can only be used in a server.' });
    }

    const guild = interaction.guild;
    const userId = interaction.user.id;
    const config = await getGuildConfig(client, guild.id);
    const verification = config?.verification;

    // Legacy buttons must never grant the role directly while web verification is active.
    if (verification?.enabled && verification.mode === 'web') {
      const settings = getVerificationWebSettings(config);
      if (!settings.enabled) {
        return InteractionHelper.safeEditReply(interaction, {
          content: 'Web verification is temporarily paused. Please contact a server administrator.',
        });
      }

      const member = await guild.members.fetch(userId);
      const verifiedRoleId = verification.verifiedRoleId || verification.roleId;
      if (verifiedRoleId && member.roles.cache.has(verifiedRoleId)) {
        return InteractionHelper.safeEditReply(interaction, { content: 'You are already verified.' });
      }

      const session = await createWebVerificationSession(client, guild.id, userId);
      let dmSent = false;
      if (settings.dmEnabled) {
        try {
          await interaction.user.send({
            content: 'Your personal BoberBot verification link for **' + guild.name + '**:\n' +
              session.url + '\nComplete the Cloudflare check, then enter the code sent here.',
            allowedMentions: { parse: [] },
          });
          dmSent = true;
        } catch (error) {
          logger.info('Could not send web verification link from legacy button', {
            guildId: guild.id, userId, reason: error.message,
          });
        }
      }

      return InteractionHelper.safeEditReply(interaction, {
        content: dmSent
          ? 'I sent your personal verification link in a Discord DM.'
          : 'Open your personal verification link in your browser:\n' + session.url +
            '\nAfter the Cloudflare check, allow Discord DMs to receive your one-time code.',
      });
    }

    // Preserve the original main-branch verification behavior for legacy servers.
    const result = await verifyUser(client, guild.id, userId, {
      source: 'button_click',
      moderatorId: null,
    });

    if (result.status === 'already_verified') {
      return InteractionHelper.safeEditReply(interaction, {
        content: 'You are already verified and have access to the server.',
      });
    }

    logger.info('User verified via legacy button', {
      guildId: guild.id, userId, roleName: result.roleName,
    });

    return InteractionHelper.safeEditReply(interaction, {
      embeds: [successEmbed(
        '✅ Verification Successful!',
        'You have been verified and given the **' + result.roleName +
          '** role!\n\nYou now have access to server channels and features. Welcome! 🎉',
      )],
    });
  } catch (error) {
    logger.error('Error in verification button handler', {
      error: error.message, guildId: interaction.guild?.id, userId: interaction.user.id,
    });
    await handleInteractionError(interaction, error, { command: 'verify_button', action: 'verification' });
  }
}

export default {
  customId: 'verify_user',
  execute: handleVerificationButton,
};