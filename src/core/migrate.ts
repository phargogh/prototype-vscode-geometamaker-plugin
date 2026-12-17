// Migrations between geometamaker data models.  These mirror
// ``geometamaker.models._migrate_schema``, which geometamaker only applies when
// re-describing a dataset.  Offering them in the editor lets an author bring a
// hand-edited document up to date without re-running ``describe``.
import { isMap, isScalar, parseDocument } from 'yaml';
import { getSchema } from './versions.ts';

export interface Migration {
  id: 'crs' | 'layers';
  title: string;
}

type Data = Record<string, any>;

export function applicableMigrations(data: unknown, targetSchemaKey: string): Migration[] {
  const d = data as Data;
  const out: Migration[] = [];
  if (!d || typeof d !== 'object') {
    return out;
  }
  const defs = getSchema(targetSchemaKey).$defs;
  if (defs.CoordinateReferenceSystem && typeof d.spatial?.crs === 'string') {
    out.push({
      id: 'crs',
      title: "Convert 'spatial.crs' string and 'crs_units' to a CoordinateReferenceSystem",
    });
  }
  const vectorHasLayers = !!defs.VectorSchema?.properties?.layers;
  if (
    vectorHasLayers &&
    d.type === 'vector' &&
    d.data_model &&
    typeof d.data_model === 'object' &&
    !('layers' in d.data_model)
  ) {
    out.push({ id: 'layers', title: "Move vector 'data_model' fields into 'data_model.layers'" });
  }
  return out;
}

/**
 * Apply migrations and return the new document text.  ``newVersion`` (if
 * given) replaces ``geometamaker_version`` so that "auto" version detection
 * validates the result against the models it now follows.
 */
export function migrateText(
  text: string,
  migrations: Migration['id'][],
  newVersion?: string,
): string {
  const doc = parseDocument(text, { version: '1.2' });
  const data = doc.toJS() as Data;

  if (migrations.includes('crs') && typeof data.spatial?.crs === 'string') {
    const crsString: string = data.spatial.crs;
    const units: string = data.spatial.crs_units ?? '';
    const m = /^\s*EPSG:(\d+)\s*$/i.exec(crsString);
    const crs = doc.createNode(
      m
        ? { epsg: Number(m[1]), wkt: '', units }
        : // Not an EPSG code; geometamaker gives up here, but keeping the
          // original string as WKT is more useful than dropping it.
          { epsg: null, wkt: crsString, units },
    );
    doc.setIn(['spatial', 'crs'], crs);
    doc.deleteIn(['spatial', 'crs_units']);
  }

  if (migrations.includes('layers') && data.data_model && !('layers' in data.data_model)) {
    const table = doc.getIn(['data_model'], true);
    const nFeatures = data.n_features ?? 0;
    const layer = doc.createNode({ name: '', table: null, n_features: nFeatures });
    if (isMap(layer)) {
      (layer as any).set('table', table);
    }
    const dataModel = doc.createNode({ layers: [] });
    if (isMap(dataModel)) {
      const seq: any = dataModel.get('layers', true);
      seq.items.push(layer);
    }
    doc.set('data_model', dataModel);
    doc.delete('n_features');
  }

  if (newVersion) {
    const node = doc.get('geometamaker_version', true);
    if (isScalar(node)) {
      node.value = newVersion;
    } else {
      doc.set('geometamaker_version', newVersion);
    }
  }

  // PyYAML (which geometamaker uses) writes block sequences without extra
  // indentation, so match that to keep diffs small.
  return doc.toString({ indentSeq: false, lineWidth: 0, singleQuote: true });
}
