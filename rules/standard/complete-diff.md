---
id: complete-diff
title: 差分をすべて読める
severity: human
locked: true
check: complete-diff
---
GitHub は大きなファイルの差分の本文（`patch`）を返さず、変更したファイルの一覧も 3000 件までしか返さない。読めない差分は確かめようがないので、人に委ねる。行数の変わらないファイル（バイナリやモードの変更）は、`unreadable-change` が見る。
