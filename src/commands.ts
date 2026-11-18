import { 
  REST, 
  Routes, 
  SlashCommandBuilder, 
  PermissionFlagsBits 
} from 'discord.js';
import dotenv from 'dotenv';

dotenv.config();

export const commands = [
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Post the Orbit matchmaking panel in this channel (Admin only).')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Join the matchmaking queue to find a chat partner.')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('exit')
    .setDescription('Leave your current chat room and close the thread.')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('next')
    .setDescription('Leave your current chat and immediately search for a new match.')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('report')
    .setDescription('Report your current chat partner and close the chat.')
    .setDMPermission(false)
    .addStringOption(option =>
      option
        .setName('reason')
        .setDescription('Why are you reporting this user?')
        .setRequired(true)
    ),
].map(cmd => cmd.toJSON());

export async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN!);
  try {
    console.log('Registering slash commands...');
    await rest.put(
      Routes.applicationCommands(process.env.CLIENT_ID!),
      { body: commands }
    );
    console.log('Slash commands registered successfully.');
  } catch (error) {
    console.error('Error registering commands:', error);
  }
}