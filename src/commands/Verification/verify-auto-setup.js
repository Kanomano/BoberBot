import {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
} from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../../services/config/guildConfig.js';
import { getVerificationWebSettings, getVerificationScanState, startVerificationMemberScan } from '../../services/webVerificationService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';

function validateEnvironment() {
  const required = ['VERIFY_PUBLIC_URL', 'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'VERIFY_CODE_SECRET'];
  const missing = required.filter(name => !process.env[name]?.trim());
  if (missing.length) throw new Error('Missing environment variables: ' + missing.join(', ') + '. Add them in your hosting panel and restart the bot.');
  if (process.env.VERIFY_CODE_SECRET.length < 32) throw new Error('VERIFY_CODE_SECRET must contain at least 32 characters.');
  const publicUrl = new URL(process.env.VERIFY_PUBLIC_URL);
  if (publicUrl.protocol !== 'https:') throw new Error('VERIFY_PUBLIC_URL must start with https://.');
  const verifyHostname = process.env.VERIFY_HOSTNAME?.trim();
  if (!verifyHostname || verifyHostname.toLowerCase() !== publicUrl.hostname.toLowerCase()) {
    throw new Error('VERIFY_HOSTNAME must exactly match the hostname in VERIFY_PUBLIC_URL, without https:// or a path.');
  }
}

async function findOrCreateRole(guild, existingId, name, color) {
  let role = existingId ? guild.roles.cache.get(existingId) : null;
  if (!role) role = guild.roles.cache.find(item => item.name.toLowerCase() === name.toLowerCase() && !item.managed);
  if (!role) role = await guild.roles.create({
    name, color, permissions: [], hoist: false, mentionable: false,
    reason: 'BoberBot web verification setup',
  });
  return role;
}

function publicPanel() {
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x3978df)
      .setTitle('🦫 Server Verification')
      .setDescription([
        'Welcome! To unlock the server, complete the secure web verification.',
        '',
        '1. Press **Start verification** below.',
        '2. Complete the Cloudflare security check.',
        '3. Enter the one-time code sent to your Discord direct messages.',
        '',
        'Your verified role will be assigned automatically.',
      ].join('\n'))
      .setFooter({ text: 'BoberBot secure verification' })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('webverify_start').setLabel('Start verification').setStyle(ButtonStyle.Success).setEmoji('✅'),
    )],
  };
}

function adminPanel(guild, settings, scan, restrictions = null) {
  const scanText = scan?.status === 'running'
    ? 'Running · ' + scan.processed + ' processed'
    : scan?.status === 'completed'
      ? 'Completed · ' + scan.processed + ' processed'
      : scan?.status === 'failed'
        ? 'Failed · check the status and try again'
        : 'Not started';
  return {
    embeds: [new EmbedBuilder()
      .setColor(0x3978df)
      .setTitle('BoberBot Verification · Admin')
      .setDescription('Web verification is active for **' + guild.name + '**.')
      .addFields(
        { name: 'Status', value: settings.enabled ? 'Enabled' : 'Paused', inline: true },
        { name: 'Link lifetime', value: settings.linkTtlMinutes + ' minutes', inline: true },
        { name: 'Code lifetime', value: settings.codeTtlMinutes + ' minutes', inline: true },
        { name: 'Code attempts', value: String(settings.maxCodeAttempts), inline: true },
        { name: 'Member scan', value: scanText, inline: false },
        { name: 'Last scan summary', value: scan ? 'Verified: ' + scan.verified + ' · Unverified: ' + scan.unverified + ' · DMs sent: ' + scan.dmsSent + ' · DMs failed: ' + scan.dmsFailed + ' · Verification DMs deleted: ' + (scan.deletedDms || 0) : 'No scan data yet', inline: false },
        { name: 'Channel restrictions', value: restrictions ? restrictions.changed + ' updated · ' + restrictions.failed + ' failed during setup' : 'Configured during setup', inline: false },
      )
      .setFooter({ text: 'Manage Server permission required for controls.' })],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('webverify_admin_toggle').setLabel('Pause / Resume').setStyle(ButtonStyle.Danger).setEmoji('⏯️'),
        new ButtonBuilder().setCustomId('webverify_admin_settings').setLabel('Settings').setStyle(ButtonStyle.Primary).setEmoji('⚙️'),
        new ButtonBuilder().setCustomId('webverify_admin_rescan').setLabel('Rescan members').setStyle(ButtonStyle.Secondary).setEmoji('👥'),
        new ButtonBuilder().setCustomId('webverify_admin_resend').setLabel('Resend DMs').setStyle(ButtonStyle.Secondary).setEmoji('✉️'),
        new ButtonBuilder().setCustomId('webverify_admin_stats').setLabel('Statistics').setStyle(ButtonStyle.Secondary).setEmoji('📊'),
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('webverify_admin_reset_dms').setLabel('Delete verification DMs + send new links').setStyle(ButtonStyle.Danger).setEmoji('🧹'),
      ),
    ],
  };
}

async function protectExistingChannels(guild, verifyChannel, unverifiedRole) {
  let changed = 0;
  let failed = 0;
  for (const channel of guild.channels.cache.values()) {
    if (channel.id === verifyChannel.id || !channel.permissionOverwrites?.edit) continue;
    try {
      await channel.permissionOverwrites.edit(unverifiedRole.id, { ViewChannel: false }, {
        reason: 'BoberBot: only verified members can access this channel',
      });
      changed += 1;
    } catch (error) {
      failed += 1;
      logger.warn('Could not protect channel from unverified members', {
        guildId: guild.id, channelId: channel.id, error: error.message,
      });
    }
  }
  return { changed, failed };
}

export async function buildVerificationAdminPanel(client, guild) {
  const current = await getGuildConfig(client, guild.id);
  const verification = current?.verification;
  if (!verification?.enabled || verification.mode !== 'web') {
    return null;
  }

  const settings = getVerificationWebSettings(current);
  const scan = await getVerificationScanState(client, guild.id);
  return adminPanel(guild, settings, scan, null);
}

export default {
  data: new SlashCommandBuilder()
    .setName('verify-auto-setup')
    .setDescription('Automatically set up BoberBot web verification')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  async execute(interaction, _guildConfig, client) {
    if (!interaction.guild) {
      return interaction.reply({ content: 'This command can only be used in a server.', flags: MessageFlags.Ephemeral });
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: 'You need Manage Server permission.', flags: MessageFlags.Ephemeral });
    }

    await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    try {
      validateEnvironment();
      const guild = interaction.guild;
      await guild.roles.fetch();
      await guild.channels.fetch();
      const botMember = guild.members.me;
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles) || !botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
        throw new Error('I need Manage Roles and Manage Channels permissions.');
      }

      const current = await getGuildConfig(client, guild.id);
      const old = current.verification || {};
      const verifiedRole = await findOrCreateRole(guild, old.verifiedRoleId || old.roleId, 'Verified', 0x43b581);
      const unverifiedRole = await findOrCreateRole(guild, old.unverifiedRoleId, 'Unverified', 0x747f8d);
      const unsafeVerifiedPermissions = [
        PermissionFlagsBits.Administrator,
        PermissionFlagsBits.ManageGuild,
        PermissionFlagsBits.ManageRoles,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ManageWebhooks,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ManageThreads,
        PermissionFlagsBits.ManageNicknames,
        PermissionFlagsBits.ManageEvents,
        PermissionFlagsBits.ViewAuditLog,
        PermissionFlagsBits.MentionEveryone,
        PermissionFlagsBits.BanMembers,
        PermissionFlagsBits.KickMembers,
        PermissionFlagsBits.ModerateMembers,
        PermissionFlagsBits.MuteMembers,
        PermissionFlagsBits.DeafenMembers,
        PermissionFlagsBits.MoveMembers,
        PermissionFlagsBits.ManageGuildExpressions,
      ].filter(permission => verifiedRole.permissions.has(permission));
      if (unsafeVerifiedPermissions.length > 0) {
        throw new Error('The Verified role has administrator or moderation permissions. Choose a normal member role without elevated permissions before continuing.');
      }
      await unverifiedRole.setPermissions([], 'BoberBot Unverified role must not grant server permissions');
      const botTop = botMember.roles.highest.position;
      if (
        verifiedRole.id === guild.id ||
        unverifiedRole.id === guild.id ||
        verifiedRole.id === unverifiedRole.id ||
        verifiedRole.managed ||
        unverifiedRole.managed ||
        verifiedRole.position >= botTop ||
        unverifiedRole.position >= botTop
      ) {
        throw new Error('Move the BoberBot role above two separate, normal Verified and Unverified roles, then run setup again.');
      }

      let channel = old.channelId ? guild.channels.cache.get(old.channelId) : null;
      if (channel?.type !== ChannelType.GuildText) channel = null;
      if (!channel) channel = guild.channels.cache.find(item => item.type === ChannelType.GuildText && item.name === 'verify');
      if (!channel) {
        channel = await guild.channels.create({
          name: 'verify',
          type: ChannelType.GuildText,
          topic: 'Complete BoberBot web verification to access the server.',
          permissionOverwrites: [
            { id: guild.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: [PermissionFlagsBits.SendMessages] },
            { id: unverifiedRole.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: [PermissionFlagsBits.SendMessages] },
            { id: verifiedRole.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
            { id: botMember.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory] },
          ],
          reason: 'BoberBot web verification setup',
        });
      } else {
        await channel.permissionOverwrites.edit(guild.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false });
        await channel.permissionOverwrites.edit(unverifiedRole.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false });
        await channel.permissionOverwrites.edit(botMember.id, {
          ViewChannel: true,
          ReadMessageHistory: true,
          SendMessages: true,
          EmbedLinks: true,
        });
      }
      const botChannelPermissions = channel.permissionsFor(botMember);
      if (!botChannelPermissions?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
      ])) {
        throw new Error('I need View Channel, Send Messages and Embed Links in #verify.');
      }

      const restrictions = await protectExistingChannels(guild, channel, unverifiedRole);
      current.verification = {
        ...old,
        enabled: true,
        mode: 'web',
        channelId: channel.id,
        messageId: null,
        roleId: verifiedRole.id,
        verifiedRoleId: verifiedRole.id,
        unverifiedRoleId: unverifiedRole.id,
        autoVerify: { ...(old.autoVerify || {}), enabled: false },
        web: {
          ...getVerificationWebSettings(current),
          enabled: old.mode === 'web' && old.web ? old.web.enabled !== false : true,
        },
      };
      await setGuildConfig(client, guild.id, current);

      let panelMessage = old.messageId ? await channel.messages.fetch(old.messageId).catch(() => null) : null;
      if (panelMessage) await panelMessage.edit(publicPanel());
      else panelMessage = await channel.send(publicPanel());

      current.verification.messageId = panelMessage.id;
      await setGuildConfig(client, guild.id, current);

      const previousScan = await getVerificationScanState(client, guild.id);
      const scan = previousScan
        ? (previousScan.status === 'running'
          ? await startVerificationMemberScan(client, guild, { resume: true })
          : { started: false, state: previousScan, reason: 'scan_already_recorded' })
        : await startVerificationMemberScan(client, guild);
      const scanState = scan.state || previousScan || await getVerificationScanState(client, guild.id);
      await InteractionHelper.safeEditReply(interaction, {
        content: scan.started
          ? 'Verification configured. The existing-member scan is running in the background.'
          : scan.reason === 'scan_already_recorded'
            ? 'Verification configured. The previous member scan is preserved; use Rescan members if you want to run it again.'
            : 'Verification configured. A member scan is already running.',
        ...adminPanel(guild, getVerificationWebSettings(current), scanState, restrictions),
      });
    } catch (error) {
      logger.error('verify-auto-setup failed', { guildId: interaction.guild.id, userId: interaction.user.id, error: error.message });
      await InteractionHelper.safeEditReply(interaction, {
        content: 'Setup could not be completed. Check the bot permissions and server configuration, then try again.',
        components: [],
      });
    }
  },
};
