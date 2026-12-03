---
id: diff-size
title: 差分が大きすぎない
severity: human
check: max-changed-lines
with:
  max: 1500
---
追加と削除の行数の合計が上限を超える PR は、自動では承認しない。リポジトリの `override` で `with.max` を変えられる。
