import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../../../services/config/guildConfig.js';
import { getVerificationWebSettings } from '../../../services/webVerificationService.js';
import { logger } from '../../../utils/logger.js';

function readInteger(interaction, field, min, max) {
  const value = Number(interaction.fields.getTextInputValue(field).trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(field + ' must be a whole number between ' + min + ' and ' + max + '.');
  }
  return value;
}

export default {
  name: 'webverify_settings_modal',
  async execute(interaction) {
    if (!interaction.guild || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: 'Manage Server permission is required.', flags: MessageFlags.Ephemeral });
    }
    try {
      const current = await getGuildConfig(interaction.client, interaction.guild.id);
      const oldSettings = getVerificationWebSettings(current);
      const dmInput = interaction.fields.getTextInputValue('dm_enabled').trim().toLowerCase();
      if (!['yes', 'no', 'true', 'false'].includes(dmInput)) {
        throw new Error('DM setting must be yes or no.');
      }
      current.verification = current.verification || {};
      current.verification.web = {
        ...oldSettings,
        linkTtlMinutes: readInteger(interaction, 'link_ttl', 10, 1440),
        codeTtlMinutes: readInteger(interaction, 'code_ttl', 1, 15),
        maxCodeAttempts: readInteger(interaction, 'max_attempts', 3, 10),
        lockoutMinutes: readInteger(interaction, 'lockout', 1, 1440),
        dmEnabled: ['yes', 'true'].includes(dmInput),
      };
      await setGuildConfig(interaction.client, interaction.guild.id, current);
      return interaction.reply({
        content: 'BoberBot verification settings saved. New links and codes will use these values.',
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.warn('Could not update web verification settings', {
        guildId: interaction.guild.id, error: error.message,
      });
      return interaction.reply({
        content: 'Settings were not saved: ' + String(error.message || error).slice(0, 800),
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};
