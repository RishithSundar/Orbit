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
 * Handle user joining the queue or starting a match
 */
export async function handleJoin(interaction: ChatInputCommandInteraction | ButtonInteraction) {
  // 1. IMMEDIATELY defer if it hasn't been deferred yet!
  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }

  const userId = interaction.user.id;

  // 2. Check if user is already in a session
  const { data: existingSession } = await supabase
    .from('active_sessions')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (existingSession) {
    let threadExists = true;
    try {
      const thread = await interaction.client.channels.fetch(existingSession.thread_id);
      if (!thread) threadExists = false;
    } catch {
      threadExists = false;
    }

    if (!threadExists) {
      await supabase.from('active_sessions').delete().eq('user_id', userId);
    } else {
      await interaction.editReply({
        content: 'You are already in an active chat room. Use /leave to leave the chat.',
      });
      return;
    }
  }

  // 3. Check for waiting users in queue
  const { data: waitingUser, error: searchError } = await supabase
    .from('active_sessions')
    .select('*')
    .eq('status', 'WAITING')
    .neq('user_id', userId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (searchError) {
    console.error('❌ Supabase Search Error:', searchError);
  }

  // Safely get the parent text channel
  const currentChannel = interaction.channel;
  const parentChannel = (currentChannel?.isThread() ? currentChannel.parent : currentChannel) as TextChannel;

  if (waitingUser) {
    // --- MATCH FOUND ---
    const threadId = waitingUser.thread_id;
    const partnerId = waitingUser.user_id;

    let thread = null;
    try {
      thread = await interaction.client.channels.fetch(threadId) as ThreadChannel;
    } catch (err) {
      console.error('❌ Failed to fetch thread:', err);
    }

    if (thread) {
      // Update partner's session state
      await supabase
        .from('active_sessions')
        .update({ status: 'MATCHED', partner_id: userId })
        .eq('user_id', partnerId);

      // Insert new user's session state
      await supabase.from('active_sessions').insert({
        user_id: userId,
        thread_id: threadId,
        partner_id: partnerId,
        status: 'MATCHED',
      });

      // CLEANUP: Try to find and delete the old "please wait" message from the queue user
      try {
        const messages = await thread.messages.fetch({ limit: 10 });
        const waitMessage = messages.find(m => m.author.id === interaction.client.user?.id && m.content.includes('please wait'));
        if (waitMessage) {
          await waitMessage.delete();
        }
      } catch (err) {
        console.error('Could not delete waiting message:', err);
      }

      // Send matched notification
      await thread.send(`Hey 👋 <@${partnerId}> and <@${userId}> you've been matched! Start chatting here. 💬`);

      await interaction.editReply({ content: 'Match found! You have been added to your chat thread.' });
    } else {
      // Clean up invalid session and retry
      await supabase.from('active_sessions').delete().eq('user_id', partnerId);
      await interaction.editReply({ content: 'Match error occurred. Please try again.' });
    }

  } else {
    // --- NO MATCH FOUND: CREATE QUEUE THREAD ---
    const thread = await parentChannel.threads.create({
      name: 'Your Chat',
      type: ChannelType.PrivateThread,
      invitable: false,
    });

    // Record session in Supabase
    const { error: insertError } = await supabase.from('active_sessions').insert({
      user_id: userId,
      thread_id: thread.id,
      status: 'WAITING',
    });

    if (insertError) {
      console.error('❌ Supabase Insert Error:', insertError);
    }

    // Send waiting message inside thread
    await thread.send(`Hey 👋 <@${userId}> please wait, we are looking for a match. 👀`);

    await interaction.editReply({ content: 'Started searching for a match. Check your private thread.' });
  }
}

/**
 * Handle user leaving a chat session
 */
export async function handleLeave(interaction: ChatInputCommandInteraction) {
  const userId = interaction.user.id;
  const currentChannel = interaction.channel;

  const { data: session } = await supabase
    .from('active_sessions')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (!session) {
    if (currentChannel?.isThread()) {
      await interaction.reply({ content: 'Cleaning up old thread...', flags: MessageFlags.Ephemeral });
      await currentChannel.delete();
      return;
    }
    return interaction.reply({
      content: 'You are not in an active chat room.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const threadId = session.thread_id;
  await supabase.from('active_sessions').delete().eq('thread_id', threadId);
  await interaction.reply({ content: 'You left the chat. Deleting thread...', flags: MessageFlags.Ephemeral });

  try {
    const thread = await interaction.client.channels.fetch(threadId);
    if (thread) {
      await thread.delete();
    }
  } catch (err) {
    console.error('Failed to delete thread:', err);
  }
}

/**
 * Handle user resetting and looking for a new match
 */
export async function handleNew(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const userId = interaction.user.id;
  const currentChannel = interaction.channel;
  let oldThreadId = null;

  const { data: session } = await supabase
    .from('active_sessions')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (session) {
    oldThreadId = session.thread_id;
    await supabase.from('active_sessions').delete().eq('thread_id', oldThreadId);
  } else {
    await supabase.from('active_sessions').delete().eq('user_id', userId);
  }

  if (currentChannel?.isThread()) {
    oldThreadId = currentChannel.id;
  }

  await handleJoin(interaction);

  if (oldThreadId) {
    try {
      const oldThread = await interaction.client.channels.fetch(oldThreadId);
      if (oldThread) {
        await oldThread.delete();
      }
    } catch (err) {
      console.error('Failed to delete old thread during /new:', err);
    }
  }
}

/**
 * Post setup embed with buttons
 */
export async function handleSetup(interaction: ChatInputCommandInteraction) {
  const embed = new EmbedBuilder()
    .setTitle('Chitchat')
    .setDescription(
      '**Chat with strangers**\n' +
      '• Start a private chat with a stranger inside or outside this server.\n' +
      '• Use `/leave` to leave the chat or use `/new` to start a new chat.\n' +
      '• Please be respectful to others.'
    )
    .setColor('#5865F2');

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('btn_chat_random')
      .setLabel('Chat with random person')
      .setEmoji('💬')
      .setStyle(ButtonStyle.Primary)
  );

  await interaction.reply({ embeds: [embed], components: [row] });
}