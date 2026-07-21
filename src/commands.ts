import { REST, Routes, SlashCommandBuilder } from 'discord.js';
import dotenv from 'dotenv';

dotenv.config();

export const commands = [
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('start text chat that acts similar to /join.'),

  new SlashCommandBuilder()
    .setName('join')
    .setDescription('add the user to the matchmaking queue.'),

  new SlashCommandBuilder()
    .setName('leave')
    .setDescription('leave the thread chat room / thread.'),

  new SlashCommandBuilder()
    .setName('new')
    .setDescription('leave the current chat room / thread and start a new one (join + leave).'),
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