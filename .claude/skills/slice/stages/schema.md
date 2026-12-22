## 3. Schema

`slice.mjs start` prints what `packages/shared-types` exports; open only the files you will reuse or extend. Write the zod schemas the card's "Produces" line names, and nothing else: every request, response and error shape the slice's endpoints use, following the paths, error body and status codes in Handbook §5.3. Run `node scripts/verify.mjs packages --slice <id>`, which typechecks every package that imports the schemas.

Commit and post. Do not wait for a review or a merge. Show the developer each exported schema name with its fields in a short list, since every later stage builds on that contract.
