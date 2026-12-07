import { spawn } from 'node:child_process';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

function dpapi(value, encrypt) {
  if (process.platform !== 'win32') throw new Error('Use UPSTOX_ANALYTICS_TOKEN on this platform.');
  const action = encrypt
    ? 'ConvertFrom-SecureString (ConvertTo-SecureString $value -AsPlainText -Force)'
    : '([pscredential]::new("TradeGuard",(ConvertTo-SecureString $value))).GetNetworkCredential().Password';
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference="Stop"; $value=[Console]::In.ReadToEnd(); ' + action], { windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', code => code === 0 && output.trim() ? resolve(output.trim()) : reject(new Error('Windows credential vault is unavailable.')));
    child.stdin.end(value);
  });
}

export class Credentials {
  constructor(directory, provider = 'Upstox') {
    const filenames = { Upstox:'upstox.dpapi', 'Angel One':'angel-one.dpapi', FYERS:'fyers.dpapi' };
    this.path = join(directory, filenames[provider]);
    this.provider = provider;
  }
  async load() {
    try {
      const value = await dpapi(await readFile(this.path,'utf8'),false);
      return value.startsWith('{') ? JSON.parse(value) : { token:value };
    }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const token = this.provider === 'Upstox' ? process.env.UPSTOX_ANALYTICS_TOKEN?.trim() : '';
      return token ? { token } : null;
    }
  }
  async save(token) {
    if (!token) {
      await unlink(this.path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      return;
    }
    const encrypted = await dpapi(JSON.stringify(token), true);
    await writeFile(this.path + '.tmp', encrypted);
    await rename(this.path + '.tmp', this.path);
  }
}
