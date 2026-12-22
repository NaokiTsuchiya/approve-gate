---
id: human-requested
title: 人のレビューを頼まれていない
severity: human
locked: true
check: labels
with:
  names: ["approve-gate/human"]
  sticky: true
  message: approve-gate/human のラベルで人のレビューを頼まれている
---
作者やレビュアーが `approve-gate/human` のラベルを付けた PR は、ほかのルールに関わらず人に委ねる。ラベルを付けたり外したりすると、同じコミットを判定し直す。

作者以外が付けたラベルは、PR の作者や Bot が外しても、付いているものとして扱う（エージェントが自分の PR のラベルを外して承認に回せないようにするため）。取り消せるのは作者以外の人で、ラベルが残っていれば外し、すでに外されていれば付けてから外す。作者が自分で付けたラベルは、作者が外せる。
