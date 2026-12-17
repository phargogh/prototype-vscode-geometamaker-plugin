// Optional integration with a Python environment that has geometamaker
// installed.  The bundled schemas cover most needs, but running the real
// library is the authoritative check (pydantic's lax coercion, validators we
// haven't mirrored, etc.) and is needed to ``describe`` a dataset.
import { execFile } from 'node:child_process';
import * as vscode from 'vscode';

export interface PyResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function pythonCommand(resource?: vscode.Uri): Promise<string> {
  const configured = vscode.workspace
    .getConfiguration('geometamaker', resource)
    .get<string>('pythonPath', '')
    .trim();
  if (configured) {
    return configured;
  }
  // Fall back to the interpreter selected in the Python extension, if any.
  const pyExt = vscode.extensions.getExtension('ms-python.python');
  if (pyExt) {
    try {
      const api: any = pyExt.isActive ? pyExt.exports : await pyExt.activate();
      const env = api?.environments?.getActiveEnvironmentPath?.(resource);
      if (env?.path) {
        return env.path;
      }
    } catch {
      // ignore; fall through to a plain ``python``
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

export function runPython(
  python: string,
  args: string[],
  cwd?: string,
  timeoutMs = 120_000,
): Promise<PyResult> {
  return new Promise((resolve) => {
    execFile(
      python,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } },
      (err, stdout, stderr) => {
        const code = err ? ((err as any).code ?? 1) : 0;
        resolve({ code: typeof code === 'number' ? code : 1, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

export async function installedGeometamakerVersion(resource?: vscode.Uri): Promise<string | undefined> {
  const python = await pythonCommand(resource);
  const r = await runPython(python, ['-c', 'import geometamaker; print(geometamaker.__version__)'], undefined, 60_000);
  if (r.code === 0) {
    return r.stdout.trim().split(/\r?\n/).pop();
  }
  return undefined;
}

export interface PyValidationError {
  loc: (string | number)[];
  message: string;
}

/**
 * Parse ``geometamaker validate`` output.  For an invalid document the CLI
 * prints a summary line, then for each error a dotted location line followed
 * by an indented message line.
 */
export function parseValidateOutput(stdout: string): { valid: boolean; errors: PyValidationError[] } {
  const lines = stdout.split(/\r?\n/);
  const errors: PyValidationError[] = [];
  const valid = lines.some((l) => l.includes('✓')) && !lines.some((l) => l.includes('✕'));
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.includes('✕') || l.includes('✓')) {
      continue;
    }
    const next = lines[i + 1] ?? '';
    if (!/^\s/.test(l) && /^\s+/.test(next)) {
      const loc = l.trim().split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s));
      errors.push({ loc, message: next.trim() });
      i++;
    }
  }
  return { valid, errors };
}
