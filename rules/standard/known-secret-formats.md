---
id: known-secret-formats
title: 形の決まった秘密値を追加していない
severity: blocking
locked: true
check: added-pattern
with:
  patterns:
    - "-----BEGIN [A-Z ]*PRIVATE KEY-----"
    - "\\b(AKIA|ASIA)[0-9A-Z]{16}\\b"
    - "\\bgh[pousr]_[A-Za-z0-9]{36,}\\b"
    - "\\bgithub_pat_[A-Za-z0-9_]{60,}\\b"
    - "\\bsk-ant-[A-Za-z0-9_-]{32,}"
  message: 秘密値の形をした文字列を追加している
---
秘密鍵、AWS のアクセスキー ID、GitHub のトークン、Anthropic の API キーのように、形で見分けられる秘密値。形で見分けられないもの（パスワードや接続文字列など）は `no-secrets` で Claude が判定する。
