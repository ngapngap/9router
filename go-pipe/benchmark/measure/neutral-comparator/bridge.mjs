import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEADLINE_MS, GOLDEN } from './fixtures.mjs';

const windows = process.platform === 'win32';
const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'TEMP', 'TMP'].flatMap(
  (key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]
));

async function execute(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'inherit'], signal: AbortSignal.timeout(120_000) });
  const done = once(child, 'close');
  // Install a handler immediately; the stdout loop must also unwind on error.
  void done.catch(() => {});
  let output = '';
  for await (const chunk of child.stdout) {
    output += chunk;
    if (output.length > 8_192) { child.kill(); throw new Error('fixture command output exceeded bound'); }
  }
  if ((await done)[0] !== 0) throw new Error('fixture build or runtime command failed');
  return output.trim();
}

export async function buildWorker(dir) {
  if (!windows && process.platform !== 'linux') throw new Error('fixture Go lane requires Linux or Windows with WSL Ubuntu');
  const binary = join(dir, 'fixture-worker');
  const wsl = ['-d', 'Ubuntu', '--exec'];
  let arch = process.arch;
  if (windows) {
    const machine = await execute('wsl.exe', [...wsl, 'uname', '-m'], { env });
    arch = ({ x86_64: 'x64', aarch64: 'arm64' })[machine];
  }
  const goarch = ({ x64: 'amd64', arm64: 'arm64' })[arch];
  if (!goarch) throw new Error('fixture Go lane needs amd64 or arm64 Linux');
  await execute('go', ['build', '-trimpath', '-buildvcs=false', '-o', binary, fileURLToPath(new URL('./worker.go', import.meta.url))], {
    cwd: dir, env: { ...env, GOTOOLCHAIN: 'local', GOPROXY: 'off', GOSUMDB: 'off', GOENV: 'off', GOWORK: 'off', GOOS: 'linux', GOARCH: goarch, CGO_ENABLED: '0' },
  });
  if (!windows) return { command: binary, args: ['bridge'], transport: 'private stdio bridge → Linux AF_UNIX' };
  const linuxPath = await execute('wsl.exe', [...wsl, 'wslpath', '-u', binary], { env });
  if (!linuxPath.startsWith('/') || /[\r\n]/.test(linuxPath)) throw new Error('invalid WSL binary path');
  return { command: 'wsl.exe', args: [...wsl, linuxPath, 'bridge'], transport: 'private stdio → WSL Ubuntu bridge → Linux AF_UNIX' };
}

// Restrict bridge I/O to one request at a time and bounded, newline-framed data.
export async function startBridge({ command, args }) {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const done = once(child, 'close');
  void done.catch(() => {});
  let pending = '', stopped, waiter, inUse = false;
  const lines = [];
  function end(err) {
    stopped ??= err;
    waiter?.();
  }
  child.on('error', end);
  child.stdin.on('error', end);
  child.stdout.setEncoding('utf8');
  child.stdout.on('error', end);
  child.stdout.on('end', () => end(new Error('fixture bridge ended')));
  child.stdout.on('data', (chunk) => {
    if (stopped) return;
    pending += chunk;
    for (let n; (n = pending.indexOf('\n')) >= 0;) {
      if (n > 4096 || lines.length >= 32) { end(new Error('fixture bridge output bound')); child.stdin.end(); return; }
      lines.push(pending.slice(0, n));
      pending = pending.slice(n + 1);
    }
    if (pending.length > 4096) { end(new Error('fixture bridge line bound')); child.stdin.end(); }
    waiter?.();
  });
  async function readLine() {
    if (!lines.length && !stopped) await new Promise((resolve) => {
      const timer = setTimeout(() => { end(new Error('fixture bridge deadline exceeded')); child.stdin.end(); }, DEADLINE_MS);
      waiter = () => { clearTimeout(timer); waiter = undefined; resolve(); };
    });
    if (lines.length) return lines.shift();
    throw stopped ?? new Error('fixture bridge framing failed');
  }
  async function close() {
    child.stdin.end(); // Graceful first, to let the Go owner reap its worker and remove the socket.
    let timer;
    try {
      const result = await Promise.race([done, new Promise((_, reject) => {
        timer = setTimeout(() => {
          child.kill();
          child.stdin.destroy();
          child.stdout.destroy();
          child.unref();
          reject(new Error('fixture bridge cleanup deadline exceeded'));
        }, 20_000);
      })]);
      if (result[0] !== 0 || lines.length || pending) throw new Error('fixture bridge shutdown failed');
    } finally { clearTimeout(timer); }
  }
  try {
    if (await readLine() !== 'ready') throw new Error('fixture bridge readiness failed');
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }
  return {
    close,
    async *transform(id, items) {
      if (inUse || stopped) throw new Error('fixture bridge already busy or stopped');
      inUse = true;
      try {
        child.stdin.write(`${JSON.stringify({ id, items })}\n`);
        // One item frame per item plus the accounting frame; content checked by the server.
        for (let i = 0; i <= items.length; i++) yield JSON.parse(await readLine());
      } finally { inUse = false; }
    },
  };
}
