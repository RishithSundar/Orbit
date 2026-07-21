import { Client, GatewayIntentBits, Interaction, Events, ThreadChannel } from 'discord.js';
import dotenv from 'dotenv';
import { registerCommands } from './commands';
import { 
  handleJoin, 
  handleLeave, 
  handleNew, 
  handleSetup 
} from './matchmaking';
import { supabase } from './supabase';

dotenv.config();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user?.tag}!`);
  // This registers your slash commands with Discord when the bot turns on
  await registerCommands();

  // BACKGROUND TASK: Check for inactive matched threads every 2 minutes
  setInterval(async () => {
    try {
      const { data: matchedSessions } = await supabase
        .from('active_sessions')
        .select('*')
        .eq('status', 'MATCHED');

      if (!matchedSessions || matchedSessions.length === 0) return;

      const checkedThreads = new Set<string>();

      for (const session of matchedSessions) {
        if (checkedThreads.has(session.thread_id)) continue;
        checkedThreads.add(session.thread_id);

        try {
          const channel = await client.channels.fetch(session.thread_id) as ThreadChannel | null;
          if (!channel) {
            // Thread already deleted on Discord, wipe from DB
            await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
            continue;
          }

          const messages = await channel.messages.fetch({ limit: 1 });
          const lastMessage = messages.first();

          const inactivityLimitMs = 15 * 60 * 1000; // 15 Minutes
          const now = Date.now();

          if (lastMessage && (now - lastMessage.createdTimestamp > inactivityLimitMs)) {
            // Expired due to inactivity
            await channel.send('⏳ This chat session has expired due to inactivity and is now closing.');
            
            // Delete DB records for both users
            await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
            
            // Delete the thread
            await channel.delete('Closed due to inactivity.');
            console.log(`🗑️ Auto-deleted inactive thread: ${session.thread_id}`);
          }
        } catch (err) {
          console.error(`Error checking thread ${session.thread_id}:`, err);
        }
      }
    } catch (err) {
      console.error('Background inactivity checker error:', err);
    }
  }, 2 * 60 * 1000); // Runs every 2 minutes
});

client.on('interactionCreate', async (interaction: Interaction) => {
  // Handle Slash Commands
  if (interaction.isChatInputCommand()) {
    switch (interaction.commandName) {
      case 'setup':
        await handleSetup(interaction);
        break;
      case 'join':
        await handleJoin(interaction);
        break;
      case 'leave':
        await handleLeave(interaction);
        break;
      case 'new':
        await handleNew(interaction);
        break;
    }
  } 
  // Handle Button Clicks
  else if (interaction.isButton()) {
    if (interaction.customId === 'btn_chat_random') {
      await handleJoin(interaction);
    }
  }
});

client.login(process.env.DISCORD_TOKEN);