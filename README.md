# approve-gate

Claude で pull request の差分をレビューし、GitHub App 名義の check run（`approve-gate`）で判定を返す。全体像は [docs/architecture.md](docs/architecture.md)、設計の判断は `NaokiTsuchiya/infra` の ADR-0043。

## 判定

| 判定 | check run の結論 | 条件 |
|---|---|---|
| 承認 | `success` | 指摘なし、または `warning` の指摘だけ |
| 修正が必要 | `failure` | `blocking` のルールに反している |
| 人の確認が必要 | `action_required` | `human` のルールに反している、モデルが判断できない、gate の設定を変えている、差分が上限を超えている、gate がエラーで止まった（API のクレジット切れを含む） |
| — | `neutral` | draft（Ready for review でレビューする） |

ルールの重さはモデルではなくルールの定義で決まる。モデルが返すのは「どのルールに反しているか」だけ。

## ルール

標準ルールは `rules/<セット名>/*.md`（front matter に `id` / `title` / `severity` / `locked`）。

各リポジトリは `.github/approve-gate.yml` で上書きする。gate はこのファイルを **PR の base** から読むので、PR が自分に効くルールを変えることはできない。このファイルを変える PR は必ず人の確認になる。

```yaml
extends: standard
max_diff_lines: 1500
disable:
  - tests-for-logic
override:
  description-matches-diff:
    severity: warning
rules:
  - id: adr-for-design-change
    title: 設計の変更には ADR がある
    severity: human
    description: |
      CI の構成、認証の方式、root の分け方を変える PR には、docs/adr/ の追加か更新がある。
```

`locked: true` の標準ルールは `disable` も `override` もできない（無視して check run に警告を出す）。標準ルールと同じ `id` のルールは足せない。

## 実行環境

EventBridge の Webhook Events → subscriber → SQS → この Lambda（`pnpm run build` が作る `dist/function.zip`、ハンドラーは `handler.handler`）。

| 環境変数 | 内容 |
|---|---|
| `GITHUB_APP_ID` | App の ID |
| `GITHUB_APP_PRIVATE_KEY_PARAMETER` | App の秘密鍵を持つ SSM パラメーター名 |
| `ANTHROPIC_API_KEY_PARAMETER` | Anthropic の API キーを持つ SSM パラメーター名 |
| `REVIEW_EFFORT` | `low` / `medium` / `high`（既定 `medium`） |
| `RULES_DIR` | 標準ルールの置き場（既定は作業ディレクトリの `rules`） |
| `GITHUB_API_URL` | GitHub API の URL（既定 `https://api.github.com`。e2e で偽物に向ける） |
| `ANTHROPIC_BASE_URL` | Anthropic API の URL（SDK が読む。e2e で偽物に向ける） |

API の利用額の上限は Anthropic 側（前払いのクレジットと Console のワークスペースの上限）で決める。超えると API がエラーを返し、gate は人の確認にする。

同じ PR への連続した push では、PR の最新でなくなったコミットはレビューしない。同じコミットに approve-gate の check run がすでにあればレビューしない（check run の Re-run は除く）。

App の権限: Checks (write)、Pull requests (write、PR へのコメント)、Contents (read)。購読するイベント: Pull request、Check run。

## 開発

Node と pnpm のバージョンは `.mise.toml` で決める（`mise install`）。

```sh
pnpm install
pnpm test
pnpm run typecheck
pnpm run lint      # Biome の整形と lint の確認
pnpm run format    # Biome で整形し、直せる lint を直す
pnpm run build
```

`pnpm-workspace.yaml` の `minimumReleaseAge` により、公開から 7 日たっていない版は入らない。

### テスト

- `pnpm test`: 単体テスト。GitHub と Claude API は `fakes/` の偽物（状態を持ち、型は `@octokit/openapi-types` と SDK の型から取る）を MSW で差し込む。ネットワークには出ない
- `pnpm run e2e`: docker compose で MiniStack（SQS・SSM・Lambda）、GitHub API の代わりの WireMock、偽の Claude API を立てる。SQS に webhook を入れて、Lambda が check run を完了させ、PR にコメントするまでを確かめる。GitHub への呼び出しは WireMock の記録（`/__admin/requests`）で確かめる

```sh
pnpm run build
docker pull public.ecr.aws/lambda/nodejs:26
pnpm run e2e:up
pnpm run e2e
pnpm run e2e:down
```

e2e の注意:

- AWS は MiniStack（MIT）で再現する。Lambda は `LAMBDA_EXECUTOR=docker` と `LAMBDA_STRICT=1` で、AWS 公式の Node 26 のランタイムイメージのコンテナの中で動かす（既定の in-process 実行は、ランタイムに入っている AWS SDK がなく本番と違う）
- 比べたもの（2026-12）: LocalStack は 2026 年 3 月以降のイメージに認証トークンが要り、それより前の 4.14.0 は `nodejs26.x` を受け付けない。AWS 公式の AWS Emulator（v1 系）は、Lambda の中で `node:events` の `once` が見つからずバンドルが読み込めず、関数から外へ HTTP も出せなかった

GitHub の共通の応答は `e2e/wiremock/mappings/` に置き、PR ごとの応答はテストが WireMock の管理 API で足す。偽の Claude API（`fakes/server.ts`、`fakes/Dockerfile`）は `/v1/messages` を受け、`/_control/*`（`POST /reset`、`POST /scenarios`、`GET /requests`）で応答の筋書きを入れる。
