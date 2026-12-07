# Security policy

## 脆弱性の報告 / Reporting a vulnerability

脆弱性を見つけたら、公開の issue や PR ではなく、GitHub の private vulnerability reporting で報告してください。

Please do not open a public issue. Report privately via GitHub's private vulnerability reporting:

https://github.com/NaokiTsuchiya/approve-gate/security/advisories/new

再現手順・影響・該当するコミットを書いてください。個人で保守しているため、返答には数日かかることがあります。

Include reproduction steps, impact, and the affected commit. This project is maintained by one person, so a reply may take a few days.

## 対象 / Scope

main ブランチの最新のコードだけを対象にします。リリースのバージョンはありません。

Only the latest commit on `main` is supported; there are no versioned releases.

gate を迂回して承認を得られる問題（ルールの弱め方・判定の改ざん・webhook の偽装など）は、脆弱性として扱います。

Ways to obtain an approval while bypassing the gate (weakening locked rules, tampering with the verdict, forging webhooks, etc.) are treated as vulnerabilities.
