// Per-document analysis shared by diagnostics, completion, hover, etc.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { lintDoc, completeness, type LintOptions, type Completeness } from './core/lint.ts';
import { applicableMigrations, type Migration } from './core/migrate.ts';
import { propertiesAt } from './core/schemaNav.ts';
import {
  createSpellChecker,
  parseWordList,
  spellcheckDoc,
  DEFAULT_SPELLCHECK_KEYS,
  type Misspelling,
  type SpellChecker,
} from './core/spell.ts';
import { validateDoc, type Problem } from './core/validate.ts';
import { resolveSetting, getSchema, type ResolvedVersion } from './core/versions.ts';
import { isGeometamakerData, parseYaml, rangeForPath, type ParsedDoc } from './core/yamlDoc.ts';

export const PROFILE_FILENAME = 'geometamaker_profile.yml';

export interface Analysis {
  version: number;
  pd: ParsedDoc;
  isProfile: boolean;
  docType?: string;
  resolved: ResolvedVersion;
  problems: Problem[];
  misspellings: Misspelling[];
  migrations: Migration[];
  completeness: Completeness;
}

function config() {
  return vscode.workspace.getConfiguration('geometamaker');
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) {
    dp[0][j] = j;
  }
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

export class Analyzer {
  private cache = new Map<string, Analysis>();
  // The most recent analysis of each document that was recognized as
  // geometamaker metadata.  While typing, the text often doesn't parse, and
  // completion still needs to know the version and resource type.
  private good = new Map<string, Analysis>();
  private spell?: SpellChecker;
  private spellLoadFailed = false;
  installedVersion?: string;

  constructor(private readonly extensionPath: string) {}

  lastGood(doc: vscode.TextDocument): Analysis | undefined {
    return this.good.get(doc.uri.toString());
  }

  forget(uri: vscode.Uri) {
    this.cache.delete(uri.toString());
    this.good.delete(uri.toString());
  }

  invalidate(uri?: vscode.Uri) {
    if (uri) {
      this.cache.delete(uri.toString());
    } else {
      this.cache.clear();
    }
  }

  isProfileFile(doc: vscode.TextDocument): boolean {
    return path.basename(doc.uri.fsPath) === PROFILE_FILENAME;
  }

  /** Is this a document we should analyze at all? */
  isCandidate(doc: vscode.TextDocument): boolean {
    return doc.languageId === 'yaml' || /\.ya?ml$/i.test(doc.uri.fsPath);
  }

  private spellChecker(): SpellChecker | undefined {
    if (this.spell || this.spellLoadFailed) {
      return this.spell;
    }
    try {
      const dictDir = path.join(this.extensionPath, 'dist', 'dictionaries');
      const aff = fs.readFileSync(path.join(dictDir, 'en_US.aff'));
      const dic = fs.readFileSync(path.join(dictDir, 'en_US.dic'));
      const extra = parseWordList(
        fs.readFileSync(path.join(this.extensionPath, 'dictionaries', 'geospatial.txt'), 'utf8'),
      );
      this.spell = createSpellChecker(aff, dic, extra);
    } catch (err) {
      this.spellLoadFailed = true;
      void vscode.window.showWarningMessage(
        `GeoMetaMaker: could not load spellcheck dictionary: ${err}`,
      );
    }
    return this.spell;
  }

  /** Suggestions are slow-ish, so they're computed on demand in code actions. */
  suggest(word: string): string[] {
    return this.spellChecker()?.suggest(word) ?? [];
  }

  analyze(doc: vscode.TextDocument): Analysis | undefined {
    if (!this.isCandidate(doc)) {
      return undefined;
    }
    const key = doc.uri.toString();
    const cached = this.cache.get(key);
    if (cached && cached.version === doc.version) {
      return cached;
    }
    const pd = parseYaml(doc.getText());
    const isProfile = this.isProfileFile(doc);
    // Fall back to a text search so that a document with a syntax error
    // still gets diagnostics (the error itself, at least).
    const looksLikeGmm =
      isGeometamakerData(pd.data) || /^(geometamaker_version|metadata_version)\s*:/m.test(pd.text);
    if (!isProfile && !looksLikeGmm) {
      this.cache.delete(key);
      return undefined;
    }
    const data = (pd.data ?? {}) as Record<string, any>;
    const cfg = config();
    const resolved = resolveSetting(
      cfg.get<string>('validation.version', 'auto'),
      data.geometamaker_version,
      this.installedVersion,
    );

    const problems: Problem[] = [];
    for (const e of pd.syntaxErrors) {
      problems.push({ message: e.message, range: e.range, severity: 'error', code: 'yaml-syntax', path: [] });
    }
    if (pd.syntaxErrors.length === 0 && cfg.get<boolean>('validation.enable', true)) {
      const schemaProblems = validateDoc(pd, resolved.schemaKey, { isProfileFile: isProfile });
      this.addDidYouMean(schemaProblems, resolved.schemaKey, data.type, isProfile);
      problems.push(...schemaProblems);
    }
    if (pd.syntaxErrors.length === 0 && cfg.get<boolean>('lint.enable', true)) {
      const lintOpts: LintOptions = {
        recommendedFields: cfg.get<string[]>('lint.recommendedFields', []),
        recommendedSeverity: cfg.get<LintOptions['recommendedSeverity']>('lint.recommendedSeverity', 'info'),
        describeFieldsAndBands: cfg.get<boolean>('lint.describeFieldsAndBands', true),
      };
      problems.push(...lintDoc(pd, resolved.schemaKey, lintOpts, { isProfileFile: isProfile }));
    }

    const migrations = isProfile ? [] : applicableMigrations(data, resolved.schemaKey);
    if (migrations.length) {
      const anchor = migrations[0].id === 'crs' ? ['spatial', 'crs'] : ['data_model'];
      problems.push({
        message:
          `This document uses data models from an older geometamaker. ` +
          `Quick fix available: ${migrations.map((m) => m.title).join('; ')}.`,
        range: rangeForPath(pd, anchor, 'key'),
        severity: 'info',
        code: 'migration-available',
        path: anchor,
      });
    }

    let misspellings: Misspelling[] = [];
    if (cfg.get<boolean>('spellcheck.enable', true)) {
      const checker = this.spellChecker();
      if (checker) {
        const ignore = new Set(
          cfg.get<string[]>('spellcheck.words', []).map((w) => w.toLowerCase()),
        );
        misspellings = spellcheckDoc(pd, checker, {
          keys: cfg.get<string[]>('spellcheck.keys', DEFAULT_SPELLCHECK_KEYS),
          ignore,
          minLength: cfg.get<number>('spellcheck.minWordLength', 3),
        });
      }
    }

    const analysis: Analysis = {
      version: doc.version,
      pd,
      isProfile,
      docType: typeof data.type === 'string' ? data.type : undefined,
      resolved,
      problems,
      misspellings,
      migrations,
      completeness: completeness(data, cfg.get<string[]>('lint.recommendedFields', [])),
    };
    this.cache.set(key, analysis);
    this.good.set(key, analysis);
    return analysis;
  }

  private addDidYouMean(problems: Problem[], schemaKey: string, docType: string | undefined, isProfile: boolean) {
    for (const p of problems) {
      if (p.code !== 'extra-property') {
        continue;
      }
      const bad = String(p.path[p.path.length - 1]);
      const parent = p.path.slice(0, -1);
      const allowed = propertiesAt(schemaKey, docType, isProfile, parent).map((x) => x.name);
      let best: string | undefined;
      let bestD = Infinity;
      for (const a of allowed) {
        const d = editDistance(bad.toLowerCase(), a.toLowerCase());
        if (d < bestD) {
          bestD = d;
          best = a;
        }
      }
      if (best && bestD <= Math.max(2, Math.floor(bad.length / 3))) {
        p.message += `. Did you mean '${best}'?`;
        p.data = { ...(p.data ?? {}), rename: best };
      }
    }
  }

  schemaFor(a: Analysis) {
    return getSchema(a.resolved.schemaKey);
  }
}
