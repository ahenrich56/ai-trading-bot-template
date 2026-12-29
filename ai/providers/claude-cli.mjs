/*
 * Claude Code CLI provider adapter (one-shot `claude -p` call).
 * Uses only the CLI's own saved login/settings or an explicit ANTHROPIC_API_KEY.
 * Binary: env VEST_BOT_CLAUDE_BIN (default "claude").
 */
import { spawn } from 'node:child_process';
import { sanitizeError } from '../sanitize.mjs';

export async function callClaudeCli({ systemPrompt, userPrompt, chartPaths, provider, env }) {
  const chartsDir = chartPaths.length ? path.dirname(chartPaths[0].path) : process.cwd();
  const combined = `${systemPrompt}\n\n===== USER MESSAGE =====\n${userPrompt}`;
  const args = [
    '-p',
    '--output-format',
    'json',
    '--strict-mcp-config',
    '--allowedTools',
    'Read',
    '--add-dir',
    chartsDir,
    '--max-turns',
    '8',
  ];
  const bin = env.VEST_BOT_CLAUDE_BIN || 'claude';
  const useShell = process.platform === 'win32';
  // Use only Claude Code's own saved login/settings (or an explicit ANTHROPIC_API_KEY).
  // Strip ambient gateway/agent tokens so live trading never uses another chat's credentials.
  const childEnv = { ...env };
  for (const k of [
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'OPENROUTER_API_KEY',
    'TOKENROUTER_API_KEY',
    'ANTHROPIC_DEFAULT_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY',
  ]) {
    delete childEnv[k];
  }
  const killTree = () => {
    try {
      if (process.platform === 'win32' && child && child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else if (child) {
        child.kill('SIGKILL');
      }
    } catch {
      try { if (child) child.kill(); } catch {}
    }
  };
  return await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    let child;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killTree();
      finish({ ok: false, error: `claude -p timed out after ${provider.timeoutMs}ms`, raw: null, model: provider.model });
    }, provider.timeoutMs);
    try {
      child = spawn(bin, args, {
        shell: useShell,
        windowsHide: true,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return finish({ ok: false, error: 'cannot start claude CLI: ' + sanitizeError(err), raw: null, model: provider.model });
    }
    child.on('error', (err) => finish({ ok: false, error: 'cannot start claude CLI: ' + sanitizeError(err), raw: null, model: provider.model }));
    child.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 200000) stdout = stdout.slice(-100000); });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 40000) stderr = stderr.slice(-20000); });
    child.on('close', (code) => {
      const out = stdout.trim();
      const errText = stderr.trim();
      if (!out) {
        return finish({ ok: false, error: `claude -p exited ${code} with no output${errText ? ': ' + sanitizeError(errText) : ''}`, raw: null, model: provider.model });
      }
      // --output-format json returns an envelope; prefer its "result" text.
      let envelope = null;
      try { envelope = JSON.parse(out); } catch {}
      if (envelope && typeof envelope === 'object' && !Array.isArray(envelope) && Object.prototype.hasOwnProperty.call(envelope, 'result')) {
        const modelUsed = (envelope.modelUsage && Object.keys(envelope.modelUsage)[0]) || envelope.model || provider.model;
        if (envelope.is_error === true || code !== 0) {
          return finish({ ok: false, error: sanitizeError(envelope.result || errText || `claude -p exited ${code}`), raw: String(envelope.result || ''), model: modelUsed });
        }
        return finish({ ok: true, raw: String(envelope.result === undefined || envelope.result === null ? '' : envelope.result), model: modelUsed });
      }
      if (code !== 0) {
        return finish({ ok: false, error: sanitizeError(errText || out || `claude -p exited ${code}`), raw: out, model: provider.model });
      }
      // Fallback: raw stdout may already be the model answer JSON.
      return finish({ ok: true, raw: out, model: provider.model });
    });
    try {
      child.stdin.write(combined);
      child.stdin.end();
    } catch {}
  });
}
