---
id: shared-head
title: head のコミットをほかの PR と共有していない
severity: human
locked: true
check: shared-head
---
check run は PR ではなくコミットに付く。同じコミットを head にする open な PR が複数あると、片方の判定がもう片方の required check も満たしてしまうので、どの PR も人に委ねる。base の違う PR を同じコミットで開いて、緩い設定で通した判定を使い回すことを防ぐ。
