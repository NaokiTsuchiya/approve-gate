---
id: no-secrets
title: 秘密値をコミットしない
severity: blocking
locked: true
---
API キー、パスワード、秘密鍵、トークン、接続文字列などの秘密値を、コード・設定・テストのフィクスチャに直接書かない。

ダミーとわかる値（`placeholder`、`example`、`xxx` など）や、秘密値の保存場所の名前（SSM のパラメーター名、環境変数名）は対象外。
