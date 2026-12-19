import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  EmbedBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../services/config/guildConfig.js';
import {
  createWebVerificationSession,
  getVerificationScanState,
  getVerificationWebSettings,
  startVerificationMemberScan,
} from '../services/webVerificationService.js';
import { InteractionHelper } from '../utils/interactionHelper.js';
import { logger } from '../utils/logger.js';

function isAdmin(interaction) {
  return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));
}

async function startPersonalLink(interaction, client) {
  if (!interaction.guild) {
    return interaction.reply({ content: 'Use this button in the server where you need to verify.', flags: MessageFlags.Ephemeral });
  }
  await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
  try {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const config = await getGuildConfig(client, interaction.guild.id);
    const verification = config.verification || {};
    const settings = getVerificationWebSettings(config);
    const verifiedRole = verification.verifiedRoleId || verification.roleId;
    if (!verification.web?.enabled) {
      return InteractionHelper.safeEditReply(interaction, {
        content: 'Web verification is temporarily paused. Please try again later or contact a server administrator.',
      });
    }
    if (verifiedRole && member.roles.cache.has(verifiedRole)) {
      return InteractionHelper.safeEditReply(interaction, { content: 'You are already verified.' });
    }
    const session = await createWebVerificationSession(client, interaction.guild.id, interaction.user.id);
    let dmSent = false;
    if (settings.dmEnabled) {
      try {
        await interaction.user.send({
          content: 'Your personal BoberBot verification link for **' + interaction.guild.name + '**:\n' + session.url + '\nComplete the Cloudflare check, then enter the code sent here.',
          allowedMentions: { parse: [] },
        });
        dmSent = true;
      } catch (error) {
        logger.info('Could not DM personal verification link from panel button', {
          guildId: interaction.guild.id, userId: interaction.user.id, reason: error.message,
        });
      }
    }
    return InteractionHelper.safeEditReply(interaction, {
      content: dmSent
        ? 'I sent your personal verification link in a Discord DM.'
        : 'Open your personal verification link in this private message:\n' + session.url + '\n\nAfter completing Cloudflare, you must allow Discord DMs to receive the one-time code.',
    });
  } catch (error) {
    logger.warn('Could not create personal web verification link', {
      guildId: interaction.guild.id, userId: interaction.user.id, error: error.message,
    });
    return InteractionHelper.safeEditReply(interaction, {
      content: 'I could not create your verification link. Please contact a server administrator.',
    });
  }
}


async function toggleVerification(interaction, client) {
  if (!isAdmin(interaction)) {
    return interaction.reply({ content: 'Manage Server permission is required.', flags: MessageFlags.Ephemeral });
  }

  await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
  try {
    const current = await getGuildConfig(client, interaction.guild.id);
    const verification = current.verification || {};
    const settings = getVerificationWebSettings(current);
    const nextEnabled = !settings.enabled;

    current.verification = {
      ...verification,
      enabled: true,
      mode: 'web',
      web: { ...settings, enabled: nextEnabled },
    };
    await setGuildConfig(client, interaction.guild.id, current);

    if (!nextEnabled) {
      return InteractionHelper.safeEditReply(interaction, {
        content: [
          '**Web verification paused.**',
          'New members will still receive the Unverified role, but the bot will not issue new links.',
          'Existing verification links and codes remain valid until they expire.',
          'Press **Pause / Resume** again to resume and resend links to members who still have Unverified.',
        ].join('\n'),
      });
    }

    const scan = await startVerificationMemberScan(client, interaction.guild, { resendOnly: true });
    return InteractionHelper.safeEditReply(interaction, {
      content: scan.started
        ? '**Web verification resumed.** A background task is sending fresh links to members who still have Unverified.'
        : '**Web verification resumed.** A member scan is already running; check Statistics for progress.',
    });
  } catch (error) {
    logger.error('Could not toggle BoberBot web verification', {
      guildId: interaction.guild.id,
      userId: interaction.user.id,
      error: error.message,
    });
    return InteractionHelper.safeEditReply(interaction, {
      content: 'The verification setting could not be changed. Please try again or check the logs.',
    });
  }
}

async function showSettings(interaction, client) {
  if (!isAdmin(interaction)) {
    return interaction.reply({ content: 'Manage Server permission is required.', flags: MessageFlags.Ephemeral });
  }
  const config = await getGuildConfig(client, interaction.guild.id);
  const settings = getVerificationWebSettings(config);
  const modal = new ModalBuilder()
    .setCustomId('webverify_settings_modal')
    .setTitle('BoberBot verification settings')
    .addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('link_ttl').setLabel('Link lifetime in minutes (10-1440)')
        .setStyle(TextInputStyle.Short).setRequired(true).setValue(String(settings.linkTtlMinutes))),
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('code_ttl').setLabel('Code lifetime in minutes (1-15)')
        .setStyle(TextInputStyle.Short).setRequired(true).setValue(String(settings.codeTtlMinutes))),
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('max_attempts').setLabel('Maximum code attempts (3-10)')
        .setStyle(TextInputStyle.Short).setRequired(true).setValue(String(settings.maxCodeAttempts))),
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('lockout').setLabel('Lockout after failed attempts (1-1440 min)')
        .setStyle(TextInputStyle.Short).setRequired(true).setValue(String(settings.lockoutMinutes))),
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('dm_enabled').setLabel('Send verification DMs? yes/no')
        .setStyle(TextInputStyle.Short).setRequired(true).setValue(settings.dmEnabled ? 'yes' : 'no')),
    );
  return InteractionHelper.safeShowModal(interaction, modal);
}

async function startScan(interaction, client, resendOnly) {
  if (!isAdmin(interaction)) {
    return interaction.reply({ content: 'Manage Server permission is required.', flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await startVerificationMemberScan(client, interaction.guild, { resendOnly });
  return interaction.editReply({
    content: result.started
      ? (resendOnly ? 'A DM resend scan has started.' : 'A full member verification rescan has started.')
      : 'A member scan is already running.',
  });
}

async function resetVerificationDmsAndResend(interaction, client) {
  if (!isAdmin(interaction)) {
    return interaction.reply({ content: 'Manage Server permission is required.', flags: MessageFlags.Ephemeral });
  }
  if (!interaction.guild) {
    return interaction.reply({ content: 'Use this button inside the server.', flags: MessageFlags.Ephemeral });
  }

  const config = await getGuildConfig(client, interaction.guild.id);
  const settings = getVerificationWebSettings(config);
  if (!config.verification?.enabled || config.verification?.mode !== 'web' || !settings.enabled) {
    return interaction.reply({
      content: 'Web verification must be enabled before resetting verification DMs.',
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await startVerificationMemberScan(client, interaction.guild, { resetVerificationDms: true });
  return interaction.editReply({
    content: result.started
      ? [
          '**Verification DM cleanup started.**',
          'BoberBot is deleting its previous verification links and code messages, then sending a fresh link to every member who still needs verification.',
          'Other BoberBot DMs are not deleted. Follow progress with **Statistics**.',
        ].join('\\n')
      : 'A member scan is already running. Check **Statistics** for its progress.',
  });
}

async function showStats(interaction, client) {
  if (!isAdmin(interaction)) {
    return interaction.reply({ content: 'Manage Server permission is required.', flags: MessageFlags.Ephemeral });
  }
  const state = await getVerificationScanState(client, interaction.guild.id);
  if (!state) return interaction.reply({ content: 'No member scan has been recorded yet.', flags: MessageFlags.Ephemeral });
  const embed = new EmbedBuilder()
    .setColor(state.status === 'failed' ? 0xed4245 : 0x3978df)
    .setTitle('Verification statistics')
    .addFields(
      { name: 'Status', value: state.status, inline: true },
      { name: 'Processed', value: String(state.processed || 0), inline: true },
      { name: 'Verified', value: String(state.verified || 0), inline: true },
      { name: 'Unverified', value: String(state.unverified || 0), inline: true },
      { name: 'DMs sent', value: String(state.dmsSent || 0), inline: true },
      { name: 'DMs failed', value: String(state.dmsFailed || 0), inline: true },
      { name: 'Verification DMs deleted', value: String(state.deletedDms || 0), inline: true },
      { name: 'Delete errors', value: String(state.dmDeleteFailed || 0), inline: true },
      { name: 'Last update', value: state.updatedAt ? new Date(state.updatedAt).toISOString() : 'Unknown', inline: false },
    );
  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

export default [
  { name: 'webverify_start', execute: startPersonalLink },
  { name: 'webverify_admin_settings', execute: showSettings },
  { name: 'webverify_admin_toggle', execute: toggleVerification },
  { name: 'webverify_admin_rescan', execute: (interaction, client) => startScan(interaction, client, false) },
  { name: 'webverify_admin_resend', execute: (interaction, client) => startScan(interaction, client, true) },
  { name: 'webverify_admin_reset_dms', execute: resetVerificationDmsAndResend },
  { name: 'webverify_admin_stats', execute: showStats },
];
