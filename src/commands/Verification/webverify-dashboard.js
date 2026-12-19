import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { buildVerificationAdminPanel } from './verify-auto-setup.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

export default {
  data: new SlashCommandBuilder()
    .setName('webverify-dashboard')
    .setDescription('Open the BoberBot web verification admin dashboard')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  async execute(interaction, _guildConfig, client) {
    if (!interaction.guild) {
      return interaction.reply({
        content: 'This command can only be used in a server.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({
        content: 'You need the Manage Server permission.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    try {
      const dashboard = await buildVerificationAdminPanel(client, interaction.guild);
      if (!dashboard) {
        return InteractionHelper.safeEditReply(interaction, {
          content: 'BoberBot Web Verification is not configured on this server. Run /verify-auto-setup first.',
          components: [],
        });
      }

      const dashboardUrl = new URL('/dashboard', process.env.VERIFY_PUBLIC_URL).toString();
      const components = [
        ...(dashboard.components || []),
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setLabel('Web Dashboard Setup')
            .setStyle(ButtonStyle.Link)
            .setURL(dashboardUrl)
            .setEmoji('🌐'),
        ),
      ];

      return InteractionHelper.safeEditReply(interaction, {
        content: 'Here is the current BoberBot Web Verification dashboard.',
        ...dashboard,
        components,
      });
    } catch (error) {
      return InteractionHelper.safeEditReply(interaction, {
        content: 'Could not load the verification dashboard. Please check the bot logs.',
        components: [],
      });
    }
  },
};
