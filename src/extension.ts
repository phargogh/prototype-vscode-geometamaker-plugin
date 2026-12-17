import * as path from 'node:path';
import * as vscode from 'vscode';
import { Analyzer, type Analysis } from './analysis.ts';
import { compatibility } from './core/validate.ts';
import { getSchema, schemaKeys, schemaLabel } from './core/versions.ts';
import { parseYaml, rangeForPath } from './core/yamlDoc.ts';
import {
  GmmCodeActionProvider,
  GmmCompletionProvider,
  GmmHoverProvider,
  GmmLinkProvider,
  SELECTOR,
} from './providers.ts';
import {
  installedGeometamakerVersion,
  parseValidateOutput,
  pythonCommand,
  runPython,
} from './python.ts';

const SEVERITY: Record<string, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

let analyzer: Analyzer;
let diagnostics: vscode.DiagnosticCollection;
let pyDiagnostics: vscode.DiagnosticCollection;
let statusItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;
const timers = new Map<string, NodeJS.Timeout>();

function cfg() {
  return vscode.workspace.getConfiguration('geometamaker');
}

function toRange(doc: vscode.TextDocument, r: { start: number; end: number }) {
  return new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end));
}

function diagnosticsFor(doc: vscode.TextDocument, a: Analysis): vscode.Diagnostic[] {
  const out: vscode.Diagnostic[] = [];
  for (const p of a.problems) {
    const d = new vscode.Diagnostic(toRange(doc, p.range), p.message, SEVERITY[p.severity]);
    d.source = 'geometamaker';
    d.code = p.code;
    out.push(d);
  }
  const spellSeverity = SEVERITY[cfg().get<string>('spellcheck.severity', 'info')] ?? vscode.DiagnosticSeverity.Information;
  for (const m of a.misspellings) {
    const d = new vscode.Diagnostic(
      toRange(doc, m),
      `Unknown word '${m.word}'`,
      spellSeverity,
    );
    d.source = 'geometamaker-spell';
    d.code = 'spelling';
    out.push(d);
  }
  return out;
}

function refresh(doc: vscode.TextDocument) {
  const a = analyzer.analyze(doc);
  if (!a) {
    diagnostics.delete(doc.uri);
    analyzer.forget(doc.uri);
  } else {
    diagnostics.set(doc.uri, diagnosticsFor(doc, a));
  }
  if (vscode.window.activeTextEditor?.document === doc) {
    updateStatus(a);
  }
}

function scheduleRefresh(doc: vscode.TextDocument) {
  const key = doc.uri.toString();
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      refresh(doc);
    }, cfg().get<number>('validation.delayMs', 300)),
  );
}

function updateStatus(a: Analysis | undefined) {
  if (!a) {
    statusItem.hide();
    return;
  }
  const errors = a.problems.filter((p) => p.severity === 'error').length;
  const icon = errors ? '$(error)' : '$(check)';
  const c = a.completeness;
  const compl = c.total ? ` · ${c.filled}/${c.total}` : '';
  statusItem.text = `${icon} geometamaker ${schemaLabel(a.resolved.schemaKey)}${compl}`;
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**GeoMetaMaker** ${a.isProfile ? 'profile' : a.docType ?? 'document'}\n\n`);
  md.appendMarkdown(`Validating against **${schemaLabel(a.resolved.schemaKey)}** (${a.resolved.reason})\n\n`);
  md.appendMarkdown(`${errors} error(s), ${a.misspellings.length} spelling issue(s)\n\n`);
  if (c.total) {
    md.appendMarkdown(`Recommended fields filled: ${c.filled}/${c.total}`);
    if (c.missing.length) {
      md.appendMarkdown(` (missing: ${c.missing.join(', ')})`);
    }
    md.appendMarkdown('\n\n');
  }
  md.appendMarkdown('_Click to change the geometamaker version_');
  statusItem.tooltip = md;
  statusItem.show();
}

async function setVersionSetting(value: string) {
  const target = vscode.workspace.workspaceFolders?.length
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  await cfg().update('validation.version', value, target);
}

async function selectVersion() {
  const current = cfg().get<string>('validation.version', 'auto');
  type Item = vscode.QuickPickItem & { value: string };
  const items: Item[] = [
    { label: 'auto', description: "Use each document's geometamaker_version", value: 'auto' },
    { label: 'latest', description: `Always use the newest bundled models (${schemaLabel(schemaKeys().slice(-1)[0])})`, value: 'latest' },
    { label: 'installed', description: 'Use the geometamaker installed in the configured Python environment', value: 'installed' },
    { label: '', kind: vscode.QuickPickItemKind.Separator, value: '' },
    ...[...schemaKeys()].reverse().map((k) => ({
      label: schemaLabel(k),
      description: `pin to ${getSchema(k).releases.slice(-1)[0]}`,
      value: getSchema(k).releases.slice(-1)[0],
    })),
  ];
  for (const it of items) {
    if (it.value === current) {
      it.picked = true;
      it.label = `$(check) ${it.label}`;
    }
  }
  const pick = await vscode.window.showQuickPick(items, { title: 'Validate geometamaker documents against...' });
  if (pick && pick.value) {
    await setVersionSetting(pick.value);
  }
}

async function showCompatibility() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const doc = editor.document;
  const a = analyzer.analyze(doc);
  if (!a) {
    void vscode.window.showInformationMessage('This file is not recognized as a geometamaker document.');
    return;
  }
  const rows = compatibility(a.pd, { isProfileFile: a.isProfile });
  type Item = vscode.QuickPickItem & { version: string };
  const items: Item[] = [...rows].reverse().map((r) => ({
    label: `${r.errorCount ? '$(error)' : '$(pass-filled)'} ${r.label}`,
    description: r.errorCount ? `${r.errorCount} schema error(s)` : 'valid',
    detail: r.firstErrors.map((e) => e.replace(/ \(geometamaker [^)]*\)$/, '')).join(' · ') || undefined,
    version: getSchema(r.schemaKey).releases.slice(-1)[0],
  }));
  const pick = await vscode.window.showQuickPick(items, {
    title: `Compatibility of ${path.basename(doc.uri.fsPath)} with geometamaker releases (pick one to validate against it)`,
    matchOnDetail: true,
  });
  if (pick) {
    await setVersionSetting(pick.version);
  }
}

async function validateWorkspace() {
  const files = await vscode.workspace.findFiles(
    '**/*.{yml,yaml}',
    cfg().get<string>('workspace.exclude', '**/{node_modules,.git,.venv,venv,env}/**'),
  );
  let docs = 0;
  let withErrors = 0;
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Validating geometamaker documents', cancellable: true },
    async (progress, token) => {
      for (const [i, uri] of files.entries()) {
        if (token.isCancellationRequested) {
          break;
        }
        progress.report({ message: path.basename(uri.fsPath), increment: 100 / files.length });
        const doc = await vscode.workspace.openTextDocument(uri);
        const a = analyzer.analyze(doc);
        if (a) {
          docs++;
          const ds = diagnosticsFor(doc, a);
          diagnostics.set(uri, ds);
          if (ds.some((d) => d.severity === vscode.DiagnosticSeverity.Error)) {
            withErrors++;
          }
        }
        if (i % 20 === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    },
  );
  void vscode.window.showInformationMessage(
    `Validated ${docs} geometamaker document(s); ${withErrors} with errors. See the Problems panel.`,
  );
  if (withErrors) {
    void vscode.commands.executeCommand('workbench.actions.view.problems');
  }
}

async function validateWithPython() {
  const doc = vscode.window.activeTextEditor?.document;
  if (!doc) {
    return;
  }
  if (doc.isDirty) {
    await doc.save();
  }
  const python = await pythonCommand(doc.uri);
  output.appendLine(`$ ${python} -m geometamaker validate ${doc.uri.fsPath}`);
  const r = await runPython(python, ['-m', 'geometamaker', 'validate', doc.uri.fsPath], path.dirname(doc.uri.fsPath));
  output.append(r.stdout);
  output.append(r.stderr);
  if (r.code !== 0 && !r.stdout.trim()) {
    output.show(true);
    void vscode.window.showErrorMessage(
      `Could not run geometamaker with '${python}'. Set geometamaker.pythonPath to a Python that has geometamaker installed.`,
    );
    return;
  }
  const parsed = parseValidateOutput(r.stdout);
  const pd = parseYaml(doc.getText());
  pyDiagnostics.set(
    doc.uri,
    parsed.errors.map((e) => {
      const d = new vscode.Diagnostic(toRange(doc, rangeForPath(pd, e.loc)), e.message, vscode.DiagnosticSeverity.Error);
      d.source = 'geometamaker (python)';
      return d;
    }),
  );
  const version = await installedGeometamakerVersion(doc.uri);
  void vscode.window.showInformationMessage(
    parsed.valid
      ? `geometamaker ${version ?? ''}: ${path.basename(doc.uri.fsPath)} is valid.`
      : `geometamaker ${version ?? ''}: ${parsed.errors.length} validation error(s).`,
  );
}

async function describeDataset(uri?: vscode.Uri) {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target) {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Dataset to describe' });
    if (!picked?.length) {
      return;
    }
    return describeDataset(picked[0]);
  }
  const python = await pythonCommand(target);
  const args = ['-m', 'geometamaker', 'describe', target.fsPath];
  output.appendLine(`$ ${python} ${args.join(' ')}`);
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Describing ${path.basename(target.fsPath)}...` },
    () => runPython(python, args, path.dirname(target.fsPath), 10 * 60_000),
  );
  output.append(r.stdout);
  output.append(r.stderr);
  if (r.code !== 0) {
    output.show(true);
    void vscode.window.showErrorMessage(`geometamaker describe failed (see the GeoMetaMaker output).`);
    return;
  }
  // describe writes <dataset>.yml (or <dir>-metadata.yml for a collection).
  const candidates = [`${target.fsPath}.yml`, `${target.fsPath.replace(/[\\/]$/, '')}-metadata.yml`];
  for (const c of candidates) {
    try {
      const doc = await vscode.workspace.openTextDocument(c);
      await vscode.window.showTextDocument(doc);
      return;
    } catch {
      // try next
    }
  }
}

async function addToDictionary(word: string, scope: 'workspace' | 'user') {
  const target = scope === 'workspace' ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  const inspect = cfg().inspect<string[]>('spellcheck.words');
  const existing = (scope === 'workspace' ? inspect?.workspaceValue : inspect?.globalValue) ?? [];
  if (!existing.includes(word)) {
    await cfg().update('spellcheck.words', [...existing, word].sort(), target);
  }
}

async function migrateCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const a = analyzer.analyze(editor.document);
  if (!a || !a.migrations.length) {
    void vscode.window.showInformationMessage('No migrations apply to this document for the selected geometamaker version.');
    return;
  }
  const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    editor.document.uri,
    toRange(editor.document, rangeForPath(a.pd, a.migrations[0].id === 'crs' ? ['spatial', 'crs'] : ['data_model'], 'key')),
  );
  const migrate = actions?.find((x) => x.title.startsWith('Migrate document'));
  if (migrate?.edit) {
    await vscode.workspace.applyEdit(migrate.edit);
  }
}

async function refreshInstalledVersion() {
  if (cfg().get<string>('validation.version') !== 'installed') {
    return;
  }
  analyzer.installedVersion = await installedGeometamakerVersion(
    vscode.window.activeTextEditor?.document.uri,
  );
  if (!analyzer.installedVersion) {
    void vscode.window.showWarningMessage(
      'GeoMetaMaker: could not find an installed geometamaker; validating against the latest bundled models. Set geometamaker.pythonPath.',
    );
  }
  revalidateAll();
}

function revalidateAll() {
  analyzer.invalidate();
  for (const doc of vscode.workspace.textDocuments) {
    refresh(doc);
  }
}

export function activate(context: vscode.ExtensionContext) {
  analyzer = new Analyzer(context.extensionPath);
  diagnostics = vscode.languages.createDiagnosticCollection('geometamaker');
  pyDiagnostics = vscode.languages.createDiagnosticCollection('geometamaker-python');
  output = vscode.window.createOutputChannel('GeoMetaMaker');
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'geometamaker.selectVersion';

  context.subscriptions.push(
    diagnostics,
    pyDiagnostics,
    output,
    statusItem,
    vscode.languages.registerCompletionItemProvider(SELECTOR, new GmmCompletionProvider(analyzer), ':', ' ', '-'),
    vscode.languages.registerHoverProvider(SELECTOR, new GmmHoverProvider(analyzer)),
    vscode.languages.registerCodeActionsProvider(SELECTOR, new GmmCodeActionProvider(analyzer), {
      providedCodeActionKinds: GmmCodeActionProvider.kinds,
    }),
    vscode.languages.registerDocumentLinkProvider(SELECTOR, new GmmLinkProvider(analyzer)),
    vscode.commands.registerCommand('geometamaker.selectVersion', selectVersion),
    vscode.commands.registerCommand('geometamaker.showCompatibility', showCompatibility),
    vscode.commands.registerCommand('geometamaker.validateWorkspace', validateWorkspace),
    vscode.commands.registerCommand('geometamaker.validateWithPython', validateWithPython),
    vscode.commands.registerCommand('geometamaker.describeDataset', describeDataset),
    vscode.commands.registerCommand('geometamaker.migrate', migrateCommand),
    vscode.commands.registerCommand('geometamaker.addToDictionary', addToDictionary),
    vscode.workspace.onDidOpenTextDocument(refresh),
    vscode.workspace.onDidChangeTextDocument((e) => {
      pyDiagnostics.delete(e.document.uri);
      scheduleRefresh(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      // keep workspace-validation results for files that aren't open
      analyzer.forget(doc.uri);
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => updateStatus(ed ? analyzer.analyze(ed.document) : undefined)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('geometamaker.validation.version') || e.affectsConfiguration('geometamaker.pythonPath')) {
        void refreshInstalledVersion();
      }
      if (e.affectsConfiguration('geometamaker')) {
        revalidateAll();
      }
    }),
  );

  void refreshInstalledVersion();
  for (const doc of vscode.workspace.textDocuments) {
    refresh(doc);
  }
  if (vscode.window.activeTextEditor) {
    updateStatus(analyzer.analyze(vscode.window.activeTextEditor.document));
  }
}

export function deactivate() {
  for (const t of timers.values()) {
    clearTimeout(t);
  }
}
