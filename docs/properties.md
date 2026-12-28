# プロパティベーステストが確かめる性質

`src/properties.test.ts` のテスト名から作る一覧。手で編集しない。テストを変えたら `pnpm run test:no-coverage --test-update-snapshots` で書き直し、差分を見て commit する。

- addedLines numbers each added line by its place in the new file
- max-changed-lines reports exactly when the diff is over the limit
- changed-paths reports each matching file once, by its new name
- a repo config can never weaken a locked rule or shadow a standard one
- parseRepoConfig never throws on any YAML document
- decide approves only when nothing asks for a human
- jobFromDelivery returns a job or null for any JSON delivery; only unparseable JSON throws
