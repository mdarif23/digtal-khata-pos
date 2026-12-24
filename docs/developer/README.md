# English developer library

The six PDFs are static site assets. A visitor does not need an account, database connection, API key or PDF rendering service. The interactive API explorer and sample store downloads remain available. The website's existing language switcher is unchanged. These guides and their index are English only.

## Work locally

Use Python 3.12 or newer in a virtual environment and Node.js 22.13 or newer. Run `npm ci` at the repository root for the API and web POS, then `npm ci --prefix apps/website` for the website. On Windows the Python command may be `py` or a full path. The normal website build uses the files in the repository and does not require Python.

```sh
python -m pip install -r docs/developer/requirements.txt
cd apps/api
node scripts/storefront-reference.mjs
node --import tsx scripts/webhook-docs.ts --check
node scripts/channel-starters.mjs --check
cd ../..
node --test docs/developer/example.test.mjs
python docs/developer/test_library.py
python docs/developer/build.py
python docs/developer/inspect_pages.py --proofs
python docs/developer/build.py --check
```

The default build writes a candidate set into `output/pdf`. Review sheets go into `tmp/pdfs`. Neither directory is published. The job in `.github/workflows/ci.yml` builds candidates for pull requests and the configured push branches. The job uploads a short-lived review artifact in CI and checks the current public edition. It does not push changes or deploy a website.

## Update the documentation

1. For API changes, update the backend generator and operation-specific implementation notes together. Run `npm run docs:storefront` in `apps/api`. For webhook changes run `node --import tsx scripts/webhook-docs.ts` from that folder. Review generated public examples before release. The API explorer and reference consume the same OpenAPI file. The event reference, receiver explorer and event samples come from the same catalog.
2. Check behavioral changes against the storefront, permissions, connector and webhook source files. Run `python docs/developer/build.py --review`. Review the affected workflow and its tests before replacing that group's fingerprint in `release.json`. These fingerprints flag a subset of implementation files for review. Changes in payment providers, job scheduling, policy, database rules and the surrounding UI also require editorial review.
3. Edit shared topics in `merchant.py`, `commerce.py`, `reference.py`, `events.py` and `stores.py`. Each topic supplies a printed page, a bookmark and the website search index. Avoid personal information, production account details, secrets and local addresses. Keep a topic within one physical page or split it into two. The layout fails on overflow. Internal code examples use fabricated data.
4. Refresh screenshots only with the intercepted integration fixture. In PowerShell from `apps/website` set `$env:EZPOS_GUIDE_IMAGES="1"`, run `node integrations.browser.cjs` and then `Remove-Item Env:EZPOS_GUIDE_IMAGES`. Review the blank sandbox and connection forms before including them.
5. Update the edition, release date and change list in `release.json`. Check the website origin against the authorized public website. The initial value follows `SITE_ORIGIN` in `.env.production.example`. Links inside the PDFs use that origin. Portal links and the copy button use the current website origin.
6. Rebuild the candidate and review the contact sheets. Check examples, bookmarks, images, line wrapping, printing, keyboard access, current browser links, and screen reader behavior. Rerun the tests above. A stale edition is expected to fail the last check before a new local release.
7. Run `python docs/developer/build.py --release` from the root. This records a local edition in `apps/website/public/documentation/<version>` and then switches the active manifest. It makes no external changes. Existing versions are immutable. Repeating the same release validates the files. A content change needs a higher version. Rerun `--check`. Include the PDF files, manifests and sources in the same review.
8. Restart the local Next.js preview after changing the edition so the latest rewrites reload. From `apps/website` run `node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 3301`. In another shell run `node documentation.browser.cjs` from that folder. Set `DOCS_TEST_URL` for another loopback origin.

## Delivery and recovery

- `/documentation/latest/ezpos-complete-guide.pdf` resolves to the active immutable edition. The other files follow the same pattern. Browser previews open the exact edition and chapter links use PDF page fragments. Some PDF viewers ignore fragments, so the portal also shows page numbers.
- `/documentation/manifest.json` includes the current edition, compatible API version, publication date, guide sizes, page index, checksums, source fingerprint and release history. Archived manifests are available alongside the corresponding files. The source fingerprint covers the sorted repository paths and normalized contents of the guide inputs.
- A failed candidate never replaces the public files. An interrupted release can leave an unreferenced edition directory. Compare checksums before recovering it. For a correction to an already shared release, restore the last reviewed sources, increase the edition number and prepare a new set. Keep older download URLs valid.
- No generator, preview process or scheduled job writes to GitHub. The project release process remains responsible for making approved website assets public.

## Edition 1.0.0 source relocation

The website move changed the root-relative paths of public inputs and two generator files. The six released PDFs and both manifests retain their original bytes. [The relocation record](relocation-1.0.0.json) pairs the original edition’s source ID with the complete input digest after that move. It lives outside the hashed inputs because the digest includes the generator itself.

The build uses the archived ID only when the edition is 1.0.0 and the entire relocated digest matches. A different digest or a later edition uses the calculated source ID. Run `python -c "from build import input_fingerprint; print(input_fingerprint())"` from `docs/developer` to inspect the current digest. The normal `--check` still verifies the public manifests, PDF checksums and behavior review.

For a later source move, compare each input with the previous reviewed revision, account for every path and generator change, and verify the archived files independently before reviewing any change to the relocation record. Content changes require a new edition.
