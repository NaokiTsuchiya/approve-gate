---
id: gate-config-change
title: gate の設定を変えていない
severity: human
locked: true
check: changed-paths
with:
  paths: [".github/approve-gate.yml"]
  message: approve-gate の設定を変えている
---
gate の設定は base ブランチのものを使うので、設定を変える PR は、変えた後の設定で判定されない。人が確認する。
