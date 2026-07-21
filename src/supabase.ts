import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';

// This loads the secret variables from your .env file
dotenv.config();

// This creates the database connection using your unique URL and Key
export const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_KEY!
);