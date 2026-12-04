import {
  proto,
  initAuthCreds,
  BufferJSON,
  type AuthenticationState,
  type AuthenticationCreds,
  type SignalDataTypeMap,
} from '@whiskeysockets/baileys';
import { query } from '../config/db';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const fixKeyName = (file: string): string => file?.replace(/\//g, '__')?.replace(/:/g, '-');

const getSessionEncryptionKey = (): Buffer => {
  const secret = process.env.WHATSAPP_ENCRYPTION_KEY || process.env.SESSION_SECRET || 'cc-whatsapp-session-enc-key-2026';
  return crypto.scryptSync(secret, 'od-whatsapp-session-salt', 32);
};

export function encryptSessionData(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getSessionEncryptionKey(), iv);
  let encrypted = cipher.update(plainText, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return `enc:v1:${iv.toString('hex')}:${tag}:${encrypted}`;
}

export function decryptSessionData(cipherText: string): string {
  if (!cipherText || !cipherText.startsWith('enc:v1:')) {
    // Unencrypted legacy fallback
    return cipherText;
  }
  const parts = cipherText.split(':');
  if (parts.length !== 5) {
    throw new Error('Invalid encrypted session key payload format');
  }
  const iv = Buffer.from(parts[2], 'hex');
  const tag = Buffer.from(parts[3], 'hex');
  const encrypted = parts[4];
  const decipher = crypto.createDecipheriv('aes-256-gcm', getSessionEncryptionKey(), iv);
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/**
 * PostgreSQL-backed Authentication State Adapter for Baileys.
 * Replaces disk-based multi-file auth so sessions survive Render restarts and container redeploys.
 */
export async function usePostgresAuthState(): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearAuth: () => Promise<void>;
}> {
  // Ensure DB table exists
  await query(`
    CREATE TABLE IF NOT EXISTS whatsapp_session_keys (
      key_id VARCHAR(255) PRIMARY KEY,
      key_data TEXT NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
  `);

  // Migrate existing session files from disk into PostgreSQL if available and not yet stored
  try {
    const diskDir = path.resolve(process.cwd(), 'server/data/whatsapp_session');
    if (fs.existsSync(diskDir)) {
      const credsExist = await query(`SELECT 1 FROM whatsapp_session_keys WHERE key_id = 'creds.json' LIMIT 1`);
      if (credsExist.rows.length === 0) {
        const files = fs.readdirSync(diskDir);
        if (files.length > 0) {
          console.log(`[WhatsApp Postgres Auth] Migrating ${files.length} session files from disk into PostgreSQL...`);
          for (const file of files) {
            if (file.endsWith('.json')) {
              try {
                const content = fs.readFileSync(path.join(diskDir, file), 'utf-8');
                const encrypted = encryptSessionData(content);
                await query(
                  `INSERT INTO whatsapp_session_keys (key_id, key_data, updated_at) 
                   VALUES ($1, $2, NOW()) 
                   ON CONFLICT (key_id) DO NOTHING`,
                  [fixKeyName(file), encrypted]
                );
              } catch {
                // Ignore corrupt individual file
              }
            }
          }
          console.log(`[WhatsApp Postgres Auth] ✅ Disk session successfully migrated to PostgreSQL!`);
        }
      }
    }
  } catch (err: any) {
    console.warn('[WhatsApp Postgres Auth] Auto-migration check warning:', err?.message || err);
  }

  const writeData = async (data: any, key: string): Promise<void> => {
    const fixedKey = fixKeyName(key);
    const jsonStr = JSON.stringify(data, BufferJSON.replacer);
    const encrypted = encryptSessionData(jsonStr);
    await query(
      `INSERT INTO whatsapp_session_keys (key_id, key_data, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key_id) DO UPDATE SET key_data = $2, updated_at = NOW()`,
      [fixedKey, encrypted]
    );
  };

  const readData = async (key: string): Promise<any> => {
    try {
      const fixedKey = fixKeyName(key);
      const res = await query<{ key_data: string }>(
        `SELECT key_data FROM whatsapp_session_keys WHERE key_id = $1 LIMIT 1`,
        [fixedKey]
      );
      if (res.rows.length === 0) return null;
      const decrypted = decryptSessionData(res.rows[0].key_data);
      return JSON.parse(decrypted, BufferJSON.reviver);
    } catch {
      return null;
    }
  };

  const removeData = async (key: string): Promise<void> => {
    try {
      const fixedKey = fixKeyName(key);
      await query(`DELETE FROM whatsapp_session_keys WHERE key_id = $1`, [fixedKey]);
    } catch {}
  };

  const clearAuth = async (): Promise<void> => {
    try {
      await query(`DELETE FROM whatsapp_session_keys`);
      console.log('[WhatsApp Postgres Auth] All session keys purged from PostgreSQL.');
    } catch (err) {
      console.error('[WhatsApp Postgres Auth] Error clearing auth:', err);
    }
  };

  const creds: AuthenticationCreds = (await readData('creds.json')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type: keyof SignalDataTypeMap, ids: string[]) => {
          const data: { [key: string]: any } = {};
          if (!ids || ids.length === 0) return data;

          const keyToId = new Map<string, string>();
          for (const id of ids) {
            keyToId.set(fixKeyName(`${type}-${id}.json`), id);
          }

          try {
            const fixedKeys = Array.from(keyToId.keys());
            const res = await query<{ key_id: string; key_data: string }>(
              `SELECT key_id, key_data FROM whatsapp_session_keys WHERE key_id = ANY($1::text[])`,
              [fixedKeys]
            );
            for (const row of res.rows) {
              const id = keyToId.get(row.key_id);
              if (!id) continue;
              try {
                const decrypted = decryptSessionData(row.key_data);
                let value = JSON.parse(decrypted, BufferJSON.reviver);
                if (type === 'app-state-sync-key' && value) {
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                data[id] = value;
              } catch {
                // Skip corrupt entry
              }
            }
          } catch (err) {
            console.warn('[WhatsApp Postgres Auth] Batch key get error:', err);
          }

          return data;
        },
        set: async (data: any) => {
          const upsertKeys: string[] = [];
          const upsertValues: string[] = [];
          const deleteKeys: string[] = [];

          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const fixedKey = fixKeyName(`${category}-${id}.json`);
              if (value) {
                const jsonStr = JSON.stringify(value, BufferJSON.replacer);
                upsertKeys.push(fixedKey);
                upsertValues.push(encryptSessionData(jsonStr));
              } else {
                deleteKeys.push(fixedKey);
              }
            }
          }

          // Batch upserts in chunks of 200 using UNNEST so we never exhaust the pg pool
          const CHUNK_SIZE = 200;
          for (let i = 0; i < upsertKeys.length; i += CHUNK_SIZE) {
            const keysChunk = upsertKeys.slice(i, i + CHUNK_SIZE);
            const valsChunk = upsertValues.slice(i, i + CHUNK_SIZE);
            await query(
              `INSERT INTO whatsapp_session_keys (key_id, key_data, updated_at)
               SELECT k, v, NOW() FROM UNNEST($1::text[], $2::text[]) AS t(k, v)
               ON CONFLICT (key_id) DO UPDATE SET key_data = EXCLUDED.key_data, updated_at = NOW()`,
              [keysChunk, valsChunk]
            );
          }

          if (deleteKeys.length > 0) {
            await query(
              `DELETE FROM whatsapp_session_keys WHERE key_id = ANY($1::text[])`,
              [deleteKeys]
            );
          }
        },
      },
    },
    saveCreds: async () => {
      return writeData(creds, 'creds.json');
    },
    clearAuth,
  };
}
