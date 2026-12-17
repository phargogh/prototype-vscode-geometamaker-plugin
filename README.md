# GeoMetaMaker YAML Tools (prototype)

A VS Code extension for editing [geometamaker](https://github.com/natcap/geometamaker)
metadata documents (`*.yml` sidecars and `geometamaker_profile.yml`).

## Trying it locally

```sh
npm install
npm run build
```

Then either:

* **Run from source:** open this folder in VS Code and press <kbd>F5</kbd>
  ("Run Extension").  An Extension Development Host opens on `examples/`.
* **Install a `.vsix`:** `npm run package`, then in VS Code run
  *Extensions: Install from VSIX...* and pick `geometamaker-yaml-0.0.1.vsix`.

`examples/` has documents that show off most features.  `broken_table.csv.yml`
has deliberate errors; `watersheds.geojson.yml` and `legacy_vector.geojson.yml`
were written by older geometamaker releases.

## Features

A YAML file is treated as a geometamaker document if it has a top-level
`geometamaker_version` (or `metadata_version`) key, the same test geometamaker
uses, or if it's named `geometamaker_profile.yml`.

* **Validation against multiple geometamaker versions.**  JSON Schemas for every
  release on PyPI are bundled in `schemas/` (6 distinct model sets across 11
  releases).  The status bar shows which version is in use; click it to
  choose:
  * `auto` (default): use each document's own `geometamaker_version`.  Dev
    builds like `0.1.2.post2+g8f5982e` map to their base release.
  * `latest`, `installed` (asks your Python environment), or pin a release.
* **Version compatibility** (*GeoMetaMaker: Show Version Compatibility*):
  validates the current document against every release and lists the errors
  for each.
* **Migration quick fix**: when validating an older document against newer
  models, offers to migrate it (CRS string to a `CoordinateReferenceSystem`,
  vector `data_model` to `layers`), the same migrations geometamaker applies
  on `describe`.
* **Extra checks** beyond the schema: the `epsg`-or-`wkt` CRS validator,
  bounding box order (with a swap quick fix) and geographic range, nodata vs.
  numpy dtype range, duplicate keywords and fields, `primaryKey` naming
  unknown fields, email/DOI/URL format, band index order, and recommended
  fields left empty (title, description, keywords, license, contact, lineage;
  configurable).  The status bar shows how many recommended fields are filled.
* **"Did you mean...?"** for misspelled property names, with a rename quick fix.
* **Spellchecking** of prose values only (title, description, purpose, lineage,
  citation, keywords, placenames, field/band descriptions...).  URLs, emails,
  DOIs, paths, `code`, ALLCAPS acronyms, camelCase and `snake_case`
  identifiers are skipped.  Uses the Hunspell en_US dictionary plus a
  geospatial word list (`dictionaries/geospatial.txt`).  Quick fixes suggest
  corrections or add the word to the user or workspace dictionary.
* **Completion** of property names (with types, docs, and required-ness) and
  values (enums, resource `type`, releases, common licenses, CRS units).
* **Hover docs** from geometamaker's own attribute docstrings, including which
  releases a property exists in.  EPSG codes link to epsg.io.
* **Links**: `url`, `doi`, `license.path`, keyword URLs, EPSG codes, the
  described dataset (`path`), and collection items.
* **Python integration** (optional; needs geometamaker installed):
  *Validate with Installed geometamaker* runs `python -m geometamaker
  validate` and shows its errors as diagnostics; *Describe Dataset* (also on
  the explorer right-click menu for geospatial files) runs `geometamaker
  describe` and opens the result.  The interpreter comes from
  `geometamaker.pythonPath`, then the Python extension, then `python3`.
* **Workspace validation** (*GeoMetaMaker: Validate All Metadata in Workspace*).
* **Snippets**: `gmm-keyword`, `gmm-contact`, `gmm-license`, `gmm-field`,
  `gmm-profile`.

## How the schemas are made

`scripts/generate_schemas.py` downloads each geometamaker sdist from PyPI,
reads its `RESOURCE_MODELS` registry, imports its `models.py` with GDAL and
fsspec stubbed out, and writes pydantic's JSON Schema for each resource model
and `Profile`.  Releases with identical models share a schema.  After a new
geometamaker release:

```sh
npm run schemas      # needs uv
npm run crosscheck   # re-validates examples/fixtures with the real pydantic models
npm test
```

and add the new schema file to `src/core/versions.ts`.

Some behaviors the schemas can't express are handled separately:

* pydantic's lax mode accepts e.g. `bytes: '2048'`, so that's a warning
  rather than an error.
* `keywords` is a set in pydantic, so duplicates are silently dropped rather
  than rejected.  We warn instead.
* The 0.4 CRS model validator (`epsg` or `wkt` required) is mirrored in lint.

`npm test` includes a cross-check: for every example and fixture, at every
bundled version, our verdict (valid or not) must match pydantic's.

## Proposed next features

* **Bounding box map preview**: a webview (Leaflet) drawing
  `spatial.bounding_box`, reprojected with proj4js from the CRS, to catch
  swapped axes or wrong CRS at a glance.  Same for a collection's items.
* **Check against the actual data**: via Python/GDAL, compare `data_model`
  fields, bands, CRS and bounding box with the file at `path` and flag drift
  ("field `lucode` no longer exists", "bytes changed; re-describe?").
* **Controlled vocabularies**: keyword completion from GCMD Science Keywords
  or a team vocabulary file, filling in `vocabulary`, `url` and `aliases`.
* **Profile management**: show the active user profile (from
  `platformdirs.user_config_dir()`), apply its contact/license to the current
  document, or create one from the current document's values.
* **Table field helpers**: a code lens on `data_model` to fill field titles,
  descriptions and units from a CSV data dictionary.
* **Outline and breadcrumbs** that label list items by `name`/`index`, which
  helps in long field lists.
* **Bulk edits**: set license/contact/keywords across every document in a
  folder or collection.
* **More spellcheck dictionaries** (en_GB, es, ...) and integration with the
  Code Spell Checker extension's dictionaries.
* **Red Hat YAML integration**: contribute the bundled schemas via
  `yamlValidation` for users who prefer that extension, choosing the schema
  by `geometamaker_version`.
* **Rendered preview**: an HTML "data sheet" view of the document, like what a
  data catalog would show.
* **Per-version changelog hovers**: on a migration diagnostic, link to the
  relevant `HISTORY.rst` entry.
