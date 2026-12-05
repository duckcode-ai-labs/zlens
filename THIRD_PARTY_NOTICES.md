# Third-party notices

ZLens is licensed under the Apache License 2.0 (see [LICENSE](LICENSE)). It
ships the following third-party material under its own licence.

## Fonts

**Inter** 3.019, by The Inter Project Authors (https://github.com/rsms/inter),
licensed under the SIL Open Font License, Version 1.1.

- Source: `packages/dql-ui/src/styles/fonts/` (`inter-latin.woff2`,
  `inter-latin-ext.woff2`, Latin subsets of the upright variable font) with
  the licence text in `OFL.txt` beside them.
- Built app: the licence ships beside the font files as `Inter-OFL.txt`
  (`apps/dql-notebook/dist/assets/`, and in the CLI package under
  `dist/assets/dql-notebook/assets/`). Any app that loads the shared styles can
  do the same with the Vite plugin `@zlens/ui/font-licence`.

Code text uses JetBrains Mono only where the computer already has it, else the
system's monospace face; ZLens does not ship that font.

## Compiled code

**Microsoft XPress9 decoder**, from
[`microsoft/Extensible-Storage-Engine`](https://github.com/microsoft/Extensible-Storage-Engine)
(folder `dev/ese/src/_xpress9`, repository commit
`7030fe7407615160e54d152e4ef704eede2fdd7e`), licensed under the MIT License,
Copyright (c) Microsoft Corporation. ZLens uses it to read the model inside a
Power BI .pbix file.

- Source: `apps/cli/vendor/xpress9/microsoft/`, the decoder's files unmodified,
  with Microsoft's licence text in `LICENSE` beside them. The wrapper, build
  script and compatibility header around them are ZLens's own (Apache-2.0); see
  [`apps/cli/vendor/xpress9/README.md`](apps/cli/vendor/xpress9/README.md).
- Built: compiled to WebAssembly and embedded in
  `apps/cli/src/bi-import/xpress9-wasm.ts`, whose header carries the full MIT
  licence text; the CLI package ships it in `dist/bi-import/xpress9-wasm.js`
  with the same header. The root `NOTICE` repeats the licence.

## Packages

Every npm package ZLens depends on carries its own licence in its package.

## Test fixtures

These fixtures are used only by the test suite. They are not part of any npm
package or built app. Upstream licences were checked on 2026-10-13.

**`apps/cli/test/fixtures/bigrepo-arr`** is a reduced slice of the dbt
manifest of GitLab's `snowflake-dbt` project (`transform/snowflake-dbt` in the
`gitlab-data/analytics` repository, dbt project `gitlab_snowflake`): model
names, descriptions and column lists only, with SQL, tests, macros and data
removed. Upstream licence: MIT, Copyright GitLab B.V. The full upstream
licence text is in
[`UPSTREAM-LICENSE`](apps/cli/test/fixtures/bigrepo-arr/UPSTREAM-LICENSE)
beside the fixture. The upstream project on gitlab.com now requires sign-in;
the licence was read from public copies of the repository on GitHub
(for example `tconbeer/gitlab-analytics-sqlfmt`, `LICENSE.md`).

**`apps/cli/test/fixtures/jaffle-golden`** is a dbt project snapshot
(`target/manifest.json`) shaped like dbt Labs' sample project
[`jaffle-shop`](https://github.com/dbt-labs/jaffle-shop), plus a subset of its
sample rows (`seeds/seed.json`). The `jaffle-shop` repository publishes no
licence (GitHub reports none), so the manifest's code was replaced on
2026-10-13; licences below were checked on that date.

- Model SQL, the project's own macros (`cents_to_dollars` and its adapter
  variants, `generate_schema_name`) and the unit-test rows and descriptions in
  the manifest were written for this repository and are covered by the ZLens
  licence. They keep jaffle-shop's model, column, macro and test names and
  produce the same columns, but contain no upstream SQL or unit-test text.
- The manifest's remaining project metadata (model, column, semantic-model,
  metric and saved-query names, descriptions and definitions, and the
  configuration of the generic tests) is as `dbt parse` produced it from
  `jaffle-shop`. It is kept because the golden harness's recorded provider
  responses (`test-cassettes/golden`) are keyed on prompts built from it;
  replacing it means re-recording those cassettes with a live provider.
- The dbt macros the manifest lists come from dbt-core and dbt-adapters
  ([`dbt-labs/dbt-core`](https://github.com/dbt-labs/dbt-core),
  [`dbt-labs/dbt-adapters`](https://github.com/dbt-labs/dbt-adapters)),
  [`dbt-duckdb`](https://github.com/duckdb/dbt-duckdb),
  [`dbt-utils`](https://github.com/dbt-labs/dbt-utils) and
  [`dbt-date`](https://github.com/godatadriven/dbt-date), all Apache-2.0.
- The sample rows are produced by dbt Labs'
  [`jaffle-shop-generator`](https://github.com/dbt-labs/jaffle-shop-generator),
  which is Apache-2.0.

**`apps/cli/test/fixtures/jaffle-warehouse-golden`** holds no dbt metadata. Its
warehouse catalog (`.dql/warehouse-catalog.json`: relation, column and type
names) was read by `zlens sync warehouse` from a DuckDB built from
jaffle-golden's sample rows, and its modeling YAML was drafted from that
catalog by `zlens model discover`. The rows themselves are not copied: the
lane reads jaffle-golden's `seeds/seed.json`.

The Apache-2.0 predecessors
[`jaffle_shop_duckdb`](https://github.com/dbt-labs/jaffle_shop_duckdb) and
[`jaffle-shop-classic`](https://github.com/dbt-labs/jaffle-shop-classic) were
not used: they have only `customers` and `orders` marts, without the
products, supplies, locations, order items and semantic layer the golden
questions are about.

**`apps/cli/test/fixtures/jaffle-semantic`**,
**`apps/cli/test/fixtures/jaffle-supply-chain`** and
**`packages/dql-mcp/src/tools/__tests__/fixtures/jaffle-shop.datalex-manifest.json`**
were written for this repository. They reuse the jaffle-shop table and column
names but no upstream SQL or data, and are covered by the ZLens licence.

**`apps/cli/test/fixtures/xpress9`** holds XPress9 streams of our own text and
of a test model of our own, written by Microsoft's MIT-licensed XPress9 encoder
(same repository and commit as above) with a generator written for this
repository (`generate/`). The encoder is not in this repository. See the
fixture's [`README.md`](apps/cli/test/fixtures/xpress9/README.md).
