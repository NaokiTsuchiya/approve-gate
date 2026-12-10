---
id: unreadable-change
title: 中身を読めない変更がない
severity: human
check: unreadable-change
---
バイナリの追加や差し替え、モードだけの変更、サブモジュールの指すコミットの変更は、差分に中身が出ない。Claude にも機械のチェックにも見えないので、人に委ねる。リネームだけのファイル、削除、空のファイルの追加は対象にしない。

画像のようにバイナリを置く場所が決まっているリポジトリは、`override` の `with.allow`（glob の配列）でその場所を外せる。
