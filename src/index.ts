import http from 'http';
import { 
  Client, 
  GatewayIntentBits, 
  Interaction, 
  Events, 
  ThreadChannel, 
  DiscordAPIError,
  Message
} from 'discord.js';
import dotenv from 'dotenv';
import { registerCommands } from './commands';
import { 
  handleJoin, 
  handleLeave, 
  handleNew, 
  handleSetup,
  handleReport 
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

let isChecking = false;

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user?.tag}!`);
  await registerCommands();

  // BACKGROUND TASK: Check for inactive matched threads AND expired queues every 2 minutes
  setInterval(async () => {
    if (isChecking) return;
    isChecking = true;

    try {
      const now = Date.now();

      // --- 1. CLEAN UP INACTIVE MATCHED CHATS (6 HOURS) ---
      const { data: matchedSessions } = await supabase
        .from('active_sessions')
        .select('*')
        .eq('status', 'MATCHED');

      if (matchedSessions && matchedSessions.length > 0) {
        const checkedThreads = new Set<string>();
        const inactivityLimitMs = 6 * 60 * 60 * 1000; // 6 Hours

        for (const session of matchedSessions) {
          if (checkedThreads.has(session.thread_id)) continue;
          checkedThreads.add(session.thread_id);

          try {
            const channel = await client.channels.fetch(session.thread_id) as ThreadChannel | null;
            if (!channel) {
              await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
              continue;
            }

            const messages = await channel.messages.fetch({ limit: 1 });
            const lastMessage = messages.first();

            // Fallback to thread or session creation time if all messages were deleted
            const lastActivity = lastMessage?.createdTimestamp 
              ?? channel.createdTimestamp 
              ?? new Date(session.created_at).getTime();

            if (now - lastActivity > inactivityLimitMs) {
              await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
              await channel.delete('Closed due to 6 hours of inactivity.');
              console.log(`🗑️ Auto-deleted inactive thread: ${session.thread_id}`);
            }
          } catch (err) {
            if (err instanceof DiscordAPIError && err.code === 10003) {
              await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
              console.log(`🧹 Cleaned up missing matched thread from database: ${session.thread_id}`);
            } else {
              console.error(`Error checking matched thread ${session.thread_id}:`, err);
            }
          }
        }
      }

      // --- 2. CLEAN UP EXPIRED OR DELETED QUEUES (23 HOURS) ---
      const { data: waitingSessions } = await supabase
        .from('active_sessions')
        .select('*')
        .eq('status', 'WAITING');

      if (waitingSessions && waitingSessions.length > 0) {
        const queueLimitMs = 23 * 60 * 60 * 1000; // 23 Hours

        for (const session of waitingSessions) {
          const joinedAt = new Date(session.created_at).getTime();

          try {
            const channel = await client.channels.fetch(session.thread_id) as ThreadChannel | null;
            if (!channel) {
              await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
              continue;
            }

            if (now - joinedAt > queueLimitMs) {
              await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
              await channel.delete('Queue expired due to 23-hour limit.');
              console.log(`⏱️ Auto-deleted expired queue for thread: ${session.thread_id}`);
            }
          } catch (err) {
            if (err instanceof DiscordAPIError && err.code === 10003) {
              await supabase.from('active_sessions').delete().eq('thread_id', session.thread_id);
              console.log(`🧹 Cleaned up missing waiting thread from database: ${session.thread_id}`);
            } else {
              console.error(`Error checking waiting thread ${session.thread_id}:`, err);
            }
          }
        }
      }

    } catch (err) {
      console.error('Background inactivity checker error:', err);
    } finally {
      isChecking = false;
    }
  }, 2 * 60 * 1000);
});

client.on(Events.InteractionCreate, async (interaction: Interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      switch (interaction.commandName) {
        case 'setup':
          await handleSetup(interaction);
          break;
        case 'join':
          await handleJoin(interaction);
          break;
        case 'exit':
          await handleLeave(interaction);
          break;
        case 'next':
          await handleNew(interaction);
          break;
        case 'report':
          await handleReport(interaction);
          break;
      }
    } else if (interaction.isButton()) {
      if (interaction.customId === 'btn_chat_random') {
        await handleJoin(interaction);
      }
    }
  } catch (err) {
    console.error('⚠️ Error handling interaction:', err);
  }
});

// Listen for "#yourchat" in normal channels, delete the public message, and reply privately
client.on(Events.MessageCreate, async (message: Message) => {
  if (message.author.bot) return;

  if (message.content.trim().toLowerCase() === '#yourchat') {
    // 1. Immediately delete the user's message so the public channel stays clean
    await message.delete().catch(() => {});

    try {
      const { data: session } = await supabase
        .from('active_sessions')
        .select('thread_id')
        .eq('user_id', message.author.id)
        .maybeSingle();

      if (session) {
        const thread = client.channels.cache.get(session.thread_id) ||
          await client.channels.fetch(session.thread_id).catch(() => null);

        if (thread) {
          // 2. Try to DM the user privately first; if DMs are closed, send a 5-second self-destructing message
          try {
            await message.author.send(`👉 Here is the link to your active chatroom: <#${session.thread_id}>`);
          } catch {
            if ('send' in message.channel) {
              const tempMsg = await message.channel.send(
                `<@${message.author.id}> 👉 Here is your active chatroom: <#${session.thread_id}> *(deleting in 5s)*`
              );
              setTimeout(() => tempMsg.delete().catch(() => {}), 5000);
            }
          }
          return;
        } else {
          await supabase.from('active_sessions').delete().eq('user_id', message.author.id);
        }
      }

      // If they don't have an active chat, send a 5-second self-destructing reminder
      if ('send' in message.channel) {
        const tempMsg = await message.channel.send(
          `<@${message.author.id}> You aren't in an active chatroom right now! Click **Start chatting** to begin. *(deleting in 5s)*`
        );
        setTimeout(() => tempMsg.delete().catch(() => {}), 5000);
      }
    } catch (err) {
      console.error('Error fetching session for #yourchat:', err);
    }
  }
});

// Prevent network blips from crashing the bot
client.on(Events.Error, (error) => {
  console.error('⚠️ Discord client encountered a network error:', error.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Promise Rejection:', reason);
});

client.login(process.env.DISCORD_TOKEN);

// Health-check HTTP server for Render port binding and Cron-job.org pings
const port = process.env.PORT || 3000;
http.createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Orbit is online!');
}).listen(port, () => {
  console.log(`🌐 Health-check server listening on port ${port}`);
});