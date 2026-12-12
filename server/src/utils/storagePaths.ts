import fs from 'fs';
import path from 'path';

/**
 * Resolves the directory used for storing generated technical audit PDFs.
 * Supports Render Persistent Disk / Docker volume mounts via AUDITS_DIR env var,
 * falling back to <cwd>/server/data/audits.
 */
export function getAuditsDir(): string {
  const configured = (process.env.AUDITS_DIR || '').trim();
  const dir = configured ? path.resolve(configured) : path.resolve(process.cwd(), 'server', 'data', 'audits');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}
