import { 
  ButtonInteraction, 
  ChatInputCommandInteraction, 
  ChannelType, 
  TextChannel, 
  ThreadChannel, 
  EmbedBuilder, 
  ActionRowBuilder, 
  ButtonBuilder, 
  ButtonStyle,
  MessageFlags
} from 'discord.js';
import { supabase } from './supabase';

/**
 * Safely defer an interaction without crashing the bot if it timed out (10062)
 */
async function safeDefer(interaction: ChatInputCommandInteraction | ButtonInteraction): Promise<boolean> {
  if (interaction.deferred || interaction.replied) return true;
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    return true;
  } catch (err) {
    console.warn('⚠️ Interaction expired or already handled before deferring:', err);
    return false;
  }
}

/**
 * Verify if a thread was created by Orbit before fallback-deleting it
 */
function isOrbitThread(channel: unknown, botId?: string): channel is ThreadChannel {
  if (!channel || typeof channel !== 'object' || !('isThread' in channel)) return false;
  const thread = channel as ThreadChannel;
  const isValidName = thread.name === 'yourchat' || thread.name === 'Orbit Chat';
  return thread.isThread() && isValidName && (!botId || thread.ownerId === botId);
}

/**
 * Handle user joining the queue or starting a match
 */
export async function handleJoin(interaction: ChatInputCommandInteraction | ButtonInteraction, skipExistingCheck = false) {
  const deferred = await safeDefer(interaction);
  if (!deferred) return;

  const userId = interaction.user.id;
  const currentChannel = interaction.channel;
  const parentChannel = (currentChannel?.isThread() ? currentChannel.parent : currentChannel) as TextChannel | null;

  if (!parentChannel || parentChannel.type !== ChannelType.GuildText) {
    await interaction.editReply({
      content: '❌ Matchmaking can only be started inside a standard server text channel.',
    });
    return;
  }

  // 1. Check if the user is already in an active session
  if (!skipExistingCheck) {
    const { data: existingSession } = await supabase
      .from('active_sessions')
      .select('thread_id')
      .eq('user_id', userId)
      .maybeSingle();

    if (existingSession) {
      const existingThread = interaction.client.channels.cache.get(existingSession.thread_id) ||
        await interaction.client.channels.fetch(existingSession.thread_id).catch(() => null);

      if (existingThread) {
        await interaction.editReply({
          content: `You are already in a chatroom! 👉 <#${existingSession.thread_id}>\nUse \`/exit\` to leave it before starting a new one.`,
        });
        return;
      } else {
        // Stale DB record (thread was manually deleted); clean it up before continuing
        await supabase.from('active_sessions').delete().eq('user_id', userId);
      }
    }
  }

  // 2. Look for the oldest waiting user in the queue
  const { data: waitingUser } = await supabase
    .from('active_sessions')
    .select('user_id, thread_id')
    .eq('status', 'WAITING')
    .neq('user_id', userId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (waitingUser) {
    const threadId = waitingUser.thread_id;
    const partnerId = waitingUser.user_id;

    let thread = interaction.client.channels.cache.get(threadId) as ThreadChannel | undefined;
    if (!thread) {
      thread = (await interaction.client.channels.fetch(threadId).catch(() => null)) as ThreadChannel | undefined;
    }

    if (thread) {
      // Atomic claim: only match if the partner is STILL in 'WAITING' status
      const { data: claimedPartner } = await supabase
        .from('active_sessions')
        .update({ 
          partner_id: userId, 
          status: 'MATCHED',
          created_at: new Date().toISOString()
        })
        .eq('user_id', partnerId)
        .eq('status', 'WAITING')
        .select('user_id')
        .maybeSingle();

      if (claimedPartner) {
        await Promise.all([
          supabase.from('active_sessions').upsert({
            user_id: userId,
            thread_id: threadId,
            partner_id: partnerId,
            status: 'MATCHED',
            created_at: new Date().toISOString(),
          }),
          thread.send(`Match found! 🎉 <@${partnerId}> and <@${userId}>, you're up. Say hi!`),
          interaction.editReply({ content: `Match found! Dropping you into your private chat thread: <#${threadId}>` })
        ]);

        // Clean up the initial "Looking for a match..." message
        thread.messages.fetch({ limit: 5 }).then(messages => {
          const waitMessage = messages.find(
            m => m.author.id === interaction.client.user?.id && m.content.includes('hang tight')
          );
          if (waitMessage) waitMessage.delete().catch(() => {});
        }).catch(() => {});

        return;
      }
    } else {
      // Waiting user's thread was manually deleted; wipe their stale row and fall through to create a new thread
      await supabase.from('active_sessions').delete().eq('user_id', partnerId);
    }
  }

  // 3. No valid waiting user found — create a new private waiting thread named "yourchat"
  const newThread = await parentChannel.threads.create({
    name: 'yourchat',
    type: ChannelType.PrivateThread,
    invitable: false,
    autoArchiveDuration: 1440, // 24 Hours
  });

  await Promise.all([
    supabase.from('active_sessions').upsert({
      user_id: userId,
      thread_id: newThread.id,
      partner_id: null,
      status: 'WAITING',
      created_at: new Date().toISOString(),
    }),
    newThread.send(`Looking for a match... 👀 <@${userId}>, hang tight!`),
    interaction.editReply({ content: `Started searching! Check your private thread: <#${newThread.id}>` })
  ]);
}

/**
 * Handle user leaving a chat session
 */
export async function handleLeave(interaction: ChatInputCommandInteraction) {
  const deferred = await safeDefer(interaction);
  if (!deferred) return;

  const userId = interaction.user.id;
  const currentChannel = interaction.channel;

  const { data: session } = await supabase
    .from('active_sessions')
    .select('thread_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (!session) {
    if (isOrbitThread(currentChannel, interaction.client.user?.id)) {
      await supabase.from('active_sessions').delete().eq('thread_id', currentChannel.id);
      await interaction.editReply({ content: 'Cleaning up the chat...' });
      currentChannel.delete('Orbit fallback cleanup.').catch(() => {});
      return;
    }
    await interaction.editReply({ content: 'You aren\'t in an active chat right now.' });
    return;
  }

  const threadId = session.thread_id;

  await Promise.all([
    supabase.from('active_sessions').delete().eq('thread_id', threadId),
    interaction.editReply({ content: 'You left the chat. Closing this thread... 👋' })
  ]);

  const thread = interaction.client.channels.cache.get(threadId) || 
    await interaction.client.channels.fetch(threadId).catch(() => null);
  if (thread) {
    thread.delete('User exited chat.').catch(() => {});
  }
}

/**
 * Handle user resetting and looking for a new match
 */
export async function handleNew(interaction: ChatInputCommandInteraction) {
  const deferred = await safeDefer(interaction);
  if (!deferred) return;

  const userId = interaction.user.id;
  const currentChannel = interaction.channel;

  const { data: session } = await supabase
    .from('active_sessions')
    .select('thread_id')
    .eq('user_id', userId)
    .maybeSingle();

  const fallbackThreadId = isOrbitThread(currentChannel, interaction.client.user?.id) ? currentChannel.id : null;
  const oldThreadId = session?.thread_id || fallbackThreadId;

  if (oldThreadId) {
    await supabase.from('active_sessions').delete().eq('thread_id', oldThreadId);
  } else {
    await supabase.from('active_sessions').delete().eq('user_id', userId);
  }

  await handleJoin(interaction, true);

  if (oldThreadId) {
    const oldThread = interaction.client.channels.cache.get(oldThreadId) || 
      await interaction.client.channels.fetch(oldThreadId).catch(() => null);
    if (oldThread) {
      oldThread.delete('User skipped to next match.').catch(() => {});
    }
  }
}

/**
 * Post setup embed with buttons
 */
export async function handleSetup(interaction: ChatInputCommandInteraction) {
  const embed = new EmbedBuilder()
    .setTitle('Orbit 🪐')
    .setDescription(
      '**Meet someone new!**\n' +
      '• Click the button below to start a private chat with a random person.\n' +
      '• Use `/next` to skip to someone else.\n' +
      '• Use `/exit` when you want to leave the chat entirely.\n' +
      '• Use `/report` if someone is being inappropriate.\n' +
      '• Type `#yourchat` in any channel if you lose track of your active thread.\n' +
      '• Inactive chats automatically close after 6 hours if nobody sends a message.\n' + 
      '• Keep it chill and be respectful to others! ✌️'
    )
    .setColor('#FF7A7A');

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('btn_chat_random')
      .setLabel('Start chatting')
      .setEmoji('🚀')
      .setStyle(ButtonStyle.Danger)
  );

  await interaction.reply({ embeds: [embed], components: [row] });
}

/**
 * Handle reporting a chat partner and closing the session
 */
export async function handleReport(interaction: ChatInputCommandInteraction) {
  const deferred = await safeDefer(interaction);
  if (!deferred) return;

  const userId = interaction.user.id;
  const reason = interaction.options.getString('reason', true);

  const { data: session } = await supabase
    .from('active_sessions')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (!session || session.status !== 'MATCHED' || !session.partner_id) {
    await interaction.editReply({
      content: 'You can only use `/report` while you are actively matched with someone.',
    });
    return;
  }

  const partnerId = session.partner_id;
  const threadId = session.thread_id;

  const thread = (interaction.client.channels.cache.get(threadId) || 
    await interaction.client.channels.fetch(threadId).catch(() => null)) as ThreadChannel | null;

  let chatLog = 'No messages found.';
  if (thread) {
    try {
      const messages = await thread.messages.fetch({ limit: 25 });
      chatLog = messages
        .reverse()
        .filter(m => !m.author.bot)
        .map(m => `${m.author.username}: ${m.content.replace(/`/g, "'")}`)
        .join('\n') || 'No user messages sent.';
    } catch {
      chatLog = 'Could not fetch message history.';
    }
  }

  await Promise.all([
    supabase.from('reports').insert({
      reporter_id: userId,
      reported_partner_id: partnerId,
      thread_id: threadId,
      reason: reason,
    }).then(({ error }) => {
      if (error) console.warn('⚠️ Report not saved to DB:', error.message);
    }),
    supabase.from('active_sessions').delete().eq('thread_id', threadId),
    interaction.editReply({
      content: '🚨 **Report submitted.** Thank you for keeping Orbit safe! Closing this chat now...',
    })
  ]);

  if (process.env.REPORT_CHANNEL_ID) {
    const modChannel = (interaction.client.channels.cache.get(process.env.REPORT_CHANNEL_ID) ||
      await interaction.client.channels.fetch(process.env.REPORT_CHANNEL_ID).catch(() => null)) as TextChannel | null;

    if (modChannel) {
      const reportEmbed = new EmbedBuilder()
        .setTitle('🚨 New Orbit Chat Report')
        .setColor('#FF0000')
        .addFields(
          { name: 'Reporter', value: `<@${userId}> (\`${userId}\`)`, inline: true },
          { name: 'Reported User', value: `<@${partnerId}> (\`${partnerId}\`)`, inline: true },
          { name: 'Reason', value: reason },
          { name: 'Recent Chat Log', value: `\`\`\`\n${chatLog.slice(0, 1000)}\n\`\`\`` }
        )
        .setTimestamp();

      modChannel.send({ embeds: [reportEmbed] }).catch(() => {});
    }
  }

  if (thread) {
    thread.delete('Closed due to user report.').catch(() => {});
  }
}