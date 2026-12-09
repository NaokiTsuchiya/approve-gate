---
id: ci-definition-change
title: CI とレビューの定義を変えていない
severity: human
check: changed-paths
with:
  paths:
    - ".github/workflows/**"
    - ".github/actions/**"
    - "CODEOWNERS"
    - ".github/CODEOWNERS"
    - "docs/CODEOWNERS"
  message: CI の定義（workflow・action）または CODEOWNERS を変えている
---
workflow と composite action は、秘密値と書き込みの権限を持って動く。CODEOWNERS は、誰のレビューが要るかを決める。どちらも、変更の影響が差分の行数から読み取りにくいので、Claude の判定（`no-gate-weakening`・`permission-widening`）に頼らず、変えたら人に委ねる。

依存の更新で workflow がよく変わるリポジトリは、`disable` で外せる。
