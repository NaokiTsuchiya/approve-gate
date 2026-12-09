---
id: human-requested
title: 人のレビューを頼まれていない
severity: human
locked: true
check: labels
with:
  names: ["approve-gate/human"]
  message: approve-gate/human のラベルで人のレビューを頼まれている
---
作者やレビュアーが `approve-gate/human` のラベルを付けた PR は、ほかのルールに関わらず人に委ねる。ラベルを付けたり外したりすると、同じコミットを判定し直す。
