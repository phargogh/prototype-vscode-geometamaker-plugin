// Language feature providers: completion, hover, code actions, links.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Analyzer } from './analysis.ts';
import { completionContext } from './core/completionContext.ts';
import { migrateText } from './core/migrate.ts';
import { enumValuesAt, fieldDoc, propertiesAt, type PropInfo } from './core/schemaNav.ts';
import { getSchema, knownReleases } from './core/versions.ts';
import { getValue, pathAtOffset, pathToString, rangeForPath, type YamlPath } from './core/yamlDoc.ts';

export const SELECTOR: vscode.DocumentSelector = [
  { language: 'yaml', scheme: 'file' },
  { language: 'yaml', scheme: 'untitled' },
];

// Common choices for free-text fields that benefit from consistency.
const LICENSES: { title: string; path: string }[] = [
  { title: 'CC-BY-4.0', path: 'https://creativecommons.org/licenses/by/4.0/' },
  { title: 'CC-BY-SA-4.0', path: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  { title: 'CC-BY-NC-4.0', path: 'https://creativecommons.org/licenses/by-nc/4.0/' },
  { title: 'CC0-1.0', path: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  { title: 'ODbL-1.0', path: 'https://opendatacommons.org/licenses/odbl/1-0/' },
  { title: 'PDDL-1.0', path: 'https://opendatacommons.org/licenses/pddl/1-0/' },
  { title: 'Apache-2.0', path: 'https://www.apache.org/licenses/LICENSE-2.0' },
  { title: 'MIT', path: 'https://opensource.org/licenses/MIT' },
];
const CRS_UNITS = ['metre', 'degree', 'US survey foot', 'foot', 'kilometre'];
const COMMON_UNITS = ['m', 'km', 'm^2', 'km^2', 'ha', 'mm', 'mm/yr', 'degrees', 'percent', 'unitless', 'kg/ha', 'Mg/ha', 't/ha/yr', 'm^3/yr', 'USD'];

function toRange(doc: vscode.TextDocument, r: { start: number; end: number }): vscode.Range {
  return new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end));
}

function propSnippet(p: PropInfo): vscode.SnippetString {
  const s = p.schema ?? {};
  const isObj = s.type === 'object' || !!s.properties || !!s._refName;
  const isArr = s.type === 'array';
  if (isObj && s.properties) {
    return new vscode.SnippetString(`${p.name}:\n  $0`);
  }
  if (isArr) {
    return new vscode.SnippetString(`${p.name}:\n- $0`);
  }
  if (s.type === 'string') {
    return new vscode.SnippetString(`${p.name}: \${1:''}`);
  }
  return new vscode.SnippetString(`${p.name}: $0`);
}

function docMarkdown(d: ReturnType<typeof fieldDoc>, selectedLabel: string): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  if (!d) {
    return md;
  }
  md.appendMarkdown(`**${d.name}**: \`${d.typeLabel}\`${d.required ? ' _(required)_' : ''}\n\n`);
  if (d.description) {
    // pydantic docstrings use RST double backticks
    md.appendMarkdown(d.description.replace(/``/g, '`') + '\n\n');
  }
  if (d.default !== undefined && d.default !== '' && !(Array.isArray(d.default) && !d.default.length)) {
    md.appendMarkdown(`Default: \`${JSON.stringify(d.default)}\`\n\n`);
  }
  if (d.missingIn.length) {
    md.appendMarkdown(`Available in geometamaker ${d.availableIn.join(', ') || '(none)'}; not in ${d.missingIn.join(', ')}.\n\n`);
  }
  md.appendMarkdown(`_Validating against geometamaker ${selectedLabel}_`);
  return md;
}

export class GmmCompletionProvider implements vscode.CompletionItemProvider {
  constructor(private analyzer: Analyzer) {}

  provideCompletionItems(doc: vscode.TextDocument, pos: vscode.Position): vscode.CompletionItem[] | undefined {
    // Use the last good analysis for the version/type; the current text may
    // not parse while typing.
    const a = this.analyzer.analyze(doc) ?? this.analyzer.lastGood(doc);
    if (!a) {
      return undefined;
    }
    const ctx = completionContext(doc.getText(), pos.line, pos.character);
    if (!ctx) {
      return undefined;
    }
    const key = a.resolved.schemaKey;
    const label = getSchema(key).releases.join(', ');
    if (ctx.mode === 'key') {
      const existing = new Set(ctx.existingKeys);
      return propertiesAt(key, a.docType, a.isProfile, ctx.path)
        .filter((p) => !existing.has(p.name))
        .map((p, i) => {
          const item = new vscode.CompletionItem(p.name, vscode.CompletionItemKind.Property);
          item.detail = p.typeLabel + (p.required ? ' (required)' : '');
          item.documentation = docMarkdown(fieldDoc(key, a.docType, a.isProfile, [...ctx.path, p.name]), label);
          item.insertText = propSnippet(p);
          // required first, then schema order
          item.sortText = `${p.required ? '0' : '1'}${String(i).padStart(3, '0')}`;
          return item;
        });
    }

    const items: vscode.CompletionItem[] = [];
    const last = ctx.path[ctx.path.length - 1];
    const parent = ctx.path[ctx.path.length - 2];
    for (const v of enumValuesAt(key, a.docType, a.isProfile, ctx.path)) {
      items.push(new vscode.CompletionItem(String(v), vscode.CompletionItemKind.EnumMember));
    }
    if (ctx.path.length === 1 && last === 'type' && !a.isProfile) {
      for (const t of Object.keys(getSchema(key).resources)) {
        items.push(new vscode.CompletionItem(t, vscode.CompletionItemKind.EnumMember));
      }
    }
    if (ctx.path.length === 1 && last === 'geometamaker_version') {
      knownReleases().forEach((r, i, arr) => {
        const it = new vscode.CompletionItem(r, vscode.CompletionItemKind.Constant);
        it.sortText = String(arr.length - i).padStart(3, '0');
        items.push(it);
      });
    }
    if (parent === 'license' && (last === 'title' || last === 'path')) {
      for (const l of LICENSES) {
        const it = new vscode.CompletionItem(last === 'title' ? l.title : l.path, vscode.CompletionItemKind.Value);
        it.detail = last === 'title' ? l.path : l.title;
        items.push(it);
      }
    }
    if (parent === 'crs' && last === 'units') {
      CRS_UNITS.forEach((u) => items.push(new vscode.CompletionItem(u, vscode.CompletionItemKind.Unit)));
    }
    if (last === 'units' && parent !== 'crs') {
      COMMON_UNITS.forEach((u) => items.push(new vscode.CompletionItem(u, vscode.CompletionItemKind.Unit)));
    }
    return items;
  }
}

export class GmmHoverProvider implements vscode.HoverProvider {
  constructor(private analyzer: Analyzer) {}

  provideHover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const a = this.analyzer.analyze(doc);
    if (!a) {
      return undefined;
    }
    const hit = pathAtOffset(a.pd, doc.offsetAt(pos));
    if (!hit) {
      return undefined;
    }
    const key = a.resolved.schemaKey;
    const label = getSchema(key).releases.join(', ');
    // Hovering a value: document its key.  For list items, the owning key.
    let p: YamlPath = hit.path;
    while (p.length && typeof p[p.length - 1] === 'number') {
      p = p.slice(0, -1);
    }
    if (!p.length) {
      return undefined;
    }
    const md = docMarkdown(fieldDoc(key, a.docType, a.isProfile, p), label);
    if (!md.value) {
      md.appendMarkdown(`**${pathToString(p)}** is not part of the geometamaker ${label} models.`);
    }
    // Extra context for a few values.
    const value = getValue(a.pd.data, hit.path);
    if (!hit.onKey) {
      const last = hit.path[hit.path.length - 1];
      if (last === 'epsg' && typeof value === 'number') {
        md.appendMarkdown(`\n\n[EPSG:${value} on epsg.io](https://epsg.io/${value})`);
      } else if (last === 'crs' && typeof value === 'string' && /^EPSG:\d+$/i.test(value)) {
        md.appendMarkdown(`\n\n[${value} on epsg.io](https://epsg.io/${value.split(':')[1]})`);
      } else if (last === 'bytes' && typeof value === 'number') {
        md.appendMarkdown(`\n\n${humanBytes(value)}`);
      }
    }
    return new vscode.Hover(md, toRange(doc, rangeForPath(a.pd, hit.path, hit.onKey ? 'key' : 'value')));
  }
}

function humanBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `≈ ${v.toFixed(i ? 1 : 0)} ${units[i]}`;
}

export class GmmCodeActionProvider implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix];

  constructor(private analyzer: Analyzer) {}

  provideCodeActions(
    doc: vscode.TextDocument,
    _range: vscode.Range,
    ctx: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    const a = this.analyzer.analyze(doc);
    for (const diag of ctx.diagnostics) {
      if (diag.source === 'geometamaker-spell') {
        const word = doc.getText(diag.range);
        for (const s of this.analyzer.suggest(word).slice(0, 5)) {
          const act = new vscode.CodeAction(`Change to '${s}'`, vscode.CodeActionKind.QuickFix);
          act.edit = new vscode.WorkspaceEdit();
          act.edit.replace(doc.uri, diag.range, s);
          act.diagnostics = [diag];
          actions.push(act);
        }
        const hasWorkspace = !!vscode.workspace.workspaceFolders?.length;
        if (hasWorkspace) {
          const ws = new vscode.CodeAction(`Add '${word}' to workspace dictionary`, vscode.CodeActionKind.QuickFix);
          ws.command = { title: ws.title, command: 'geometamaker.addToDictionary', arguments: [word, 'workspace'] };
          ws.diagnostics = [diag];
          actions.push(ws);
        }
        const user = new vscode.CodeAction(`Add '${word}' to user dictionary`, vscode.CodeActionKind.QuickFix);
        user.command = { title: user.title, command: 'geometamaker.addToDictionary', arguments: [word, 'user'] };
        user.diagnostics = [diag];
        actions.push(user);
        continue;
      }
      if (diag.source !== 'geometamaker' || !a) {
        continue;
      }
      const code = typeof diag.code === 'object' ? diag.code.value : diag.code;
      if (code === 'migration-available' && a.migrations.length) {
        const target = getSchema(a.resolved.schemaKey).releases.slice(-1)[0];
        const act = new vscode.CodeAction(
          `Migrate document to geometamaker ${target} models`,
          vscode.CodeActionKind.QuickFix,
        );
        act.edit = new vscode.WorkspaceEdit();
        const full = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
        act.edit.replace(doc.uri, full, migrateText(doc.getText(), a.migrations.map((m) => m.id), target));
        act.diagnostics = [diag];
        act.isPreferred = true;
        actions.push(act);
      }
      const problem = a.problems.find(
        (p) => p.code === code && toRange(doc, p.range).isEqual(diag.range),
      );
      if (code === 'extra-property' && problem?.data?.rename) {
        const act = new vscode.CodeAction(`Rename to '${problem.data.rename}'`, vscode.CodeActionKind.QuickFix);
        act.edit = new vscode.WorkspaceEdit();
        act.edit.replace(doc.uri, diag.range, String(problem.data.rename));
        act.diagnostics = [diag];
        act.isPreferred = true;
        actions.push(act);
      }
      if (code === 'bbox-order' && problem?.data?.swap) {
        const axis = problem.data.swap as 'x' | 'y';
        const minR = rangeForPath(a.pd, ['spatial', 'bounding_box', `${axis}min`]);
        const maxR = rangeForPath(a.pd, ['spatial', 'bounding_box', `${axis}max`]);
        const act = new vscode.CodeAction(`Swap ${axis}min and ${axis}max`, vscode.CodeActionKind.QuickFix);
        act.edit = new vscode.WorkspaceEdit();
        const minText = a.pd.text.slice(minR.start, minR.end);
        const maxText = a.pd.text.slice(maxR.start, maxR.end);
        act.edit.replace(doc.uri, toRange(doc, minR), maxText);
        act.edit.replace(doc.uri, toRange(doc, maxR), minText);
        act.diagnostics = [diag];
        actions.push(act);
      }
    }
    return actions;
  }
}

/** Clickable links for URLs, DOIs, EPSG codes and referenced files. */
export class GmmLinkProvider implements vscode.DocumentLinkProvider {
  constructor(private analyzer: Analyzer) {}

  provideDocumentLinks(doc: vscode.TextDocument): vscode.DocumentLink[] {
    const a = this.analyzer.analyze(doc);
    if (!a) {
      return [];
    }
    const links: vscode.DocumentLink[] = [];
    const data = a.pd.data as any;
    const add = (p: YamlPath, target: vscode.Uri, tooltip?: string) => {
      const link = new vscode.DocumentLink(toRange(doc, rangeForPath(a.pd, p)), target);
      link.tooltip = tooltip;
      links.push(link);
    };
    const asUrl = (s: unknown) => (typeof s === 'string' && /^https?:\/\//i.test(s) ? s : undefined);
    const ymlDir = path.dirname(doc.uri.fsPath);

    for (const p of [['url'], ['license', 'path']] as YamlPath[]) {
      const u = asUrl(getValue(data, p));
      if (u) {
        add(p, vscode.Uri.parse(u));
      }
    }
    if (typeof data?.doi === 'string' && data.doi.trim()) {
      const d = data.doi.trim();
      const u = /^https?:/i.test(d) ? d : `https://doi.org/${d.replace(/^doi:/i, '')}`;
      add(['doi'], vscode.Uri.parse(u), 'Resolve DOI');
    }
    if (Array.isArray(data?.keywords)) {
      data.keywords.forEach((k: any, i: number) => {
        const u = asUrl(k?.url);
        if (u) {
          add(['keywords', i, 'url'], vscode.Uri.parse(u));
        }
      });
    }
    const epsg = data?.spatial?.crs?.epsg;
    if (typeof epsg === 'number') {
      add(['spatial', 'crs', 'epsg'], vscode.Uri.parse(`https://epsg.io/${epsg}`), 'Open on epsg.io');
    }

    // The described dataset.  geometamaker writes ``<dataset>.yml`` next to
    // the dataset, and ``path`` is whatever path was given to ``describe``
    // (often relative to some other working directory), so prefer the sibling
    // file and fall back to resolving ``path`` relative to this document.
    if (typeof data?.path === 'string' && data.path) {
      const candidates = [
        doc.uri.fsPath.replace(/\.ya?ml$/i, ''),
        doc.uri.fsPath.replace(/-metadata\.ya?ml$/i, ''),
        path.resolve(ymlDir, data.path),
        path.join(ymlDir, path.basename(data.path)),
      ];
      const hit = candidates.find(
        (c) => c !== doc.uri.fsPath && fs.existsSync(c) && fs.statSync(c).isFile(),
      );
      if (hit) {
        add(['path'], vscode.Uri.file(hit), 'Reveal described dataset');
      }
    }
    if (Array.isArray(data?.items)) {
      data.items.forEach((item: any, i: number) => {
        for (const k of ['metadata', 'path']) {
          if (typeof item?.[k] === 'string' && item[k]) {
            const f = path.resolve(ymlDir, item[k]);
            if (fs.existsSync(f)) {
              add(['items', i, k], vscode.Uri.file(f));
            }
          }
        }
      });
    }
    return links;
  }
}
